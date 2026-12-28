const { test } = require('node:test');
const assert = require('node:assert/strict');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { MongoClient } = require('mongoose').mongo;
const { acquireOwnership } = require('../src/services/migrationOwnership');
const { runInvoiceMigration, mongoStore, ID } = require('../src/services/invoiceMigration');
const { verifyMongoStartup } = require('../src/services/databaseStartupGate');
const exec = promisify(execFile);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

test('replica-set ownership, fencing and startup coordination', async t => {
  process.env.MONGOMS_RUNTIME_DOWNLOAD = 'false';
  const { MongoMemoryReplSet } = require('mongodb-memory-server');
  let server;
  try { server = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } }); }
  catch { t.skip('Private MongoDB replica-set binary unavailable'); return; }
  const client = new MongoClient(server.getUri());
  t.after(async () => { await client.close(); await server.stop(); });
  await client.connect();

  await t.test('competing workers, expiry and stale writes are fenced', async () => {
    const db = client.db('fencing_test');
    const results = await Promise.allSettled([
      acquireOwnership(client, db, { owner: 'one', leaseMs: 300 }),
      acquireOwnership(client, db, { owner: 'two', leaseMs: 300 }),
    ]);
    assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
    const first = results.find(r => r.status === 'fulfilled').value;
    const staleStore = mongoStore(db, first);
    await sleep(400);
    const second = await acquireOwnership(client, db, { owner: 'recovery', leaseMs: 5000 });
    assert.ok(second.fence > first.fence);
    await assert.rejects(staleStore.saveRecord({ _id: ID }, null), { code: 'MIGRATION_OWNERSHIP_LOST' });
    await assert.rejects(first.renew(), { code: 'MIGRATION_OWNERSHIP_LOST' });
    await first.release();
    await second.write(async session => {
      await db.collection('fixture').insertOne({ _id: 'owned' }, { session });
    });
    assert.equal(await db.collection('fixture').countDocuments(), 1);
    await second.release();
  });

  await t.test('uncertain DDL remains locked for manual recovery', async () => {
    const db = client.db('ddl_test');
    const owner = await acquireOwnership(client, db, { leaseMs: 200 });
    await assert.rejects(owner.indexBuild(async () => { throw Error('acknowledgement lost'); }));
    await owner.release();
    await sleep(250);
    await assert.rejects(acquireOwnership(client, db), { code: 'MIGRATION_OWNERSHIP_BUSY' });
    await assert.rejects(verifyMongoStartup(db), { code: 'MIGRATION_OWNERSHIP_UNRESOLVED' });
  });

  await t.test('renewal extends ownership and incomplete migration blocks startup', async () => {
    const db = client.db('renewal_test');
    const owner = await acquireOwnership(client, db, { leaseMs: 1000 });
    await sleep(600);
    await owner.renew();
    await sleep(600);
    await assert.rejects(acquireOwnership(client, db), { code: 'MIGRATION_OWNERSHIP_BUSY' });
    await owner.release();
    await assert.rejects(verifyMongoStartup(db), { code: 'MIGRATION_REQUIRED' });
  });

  await t.test('missing and incompatible indexes fail closed', async () => {
    const db = client.db('bad_indexes');
    await assert.rejects(verifyMongoStartup(db), { code: 'MIGRATION_OWNERSHIP_UNRESOLVED' });
    const owner = await acquireOwnership(client, db);
    await mongoStore(db, owner).saveRecord({ _id: ID, version: 1, revision: 0, state: 'completed',
      phase: 'complete', verification: { consistency: true, index: true } }, null);
    await owner.release();
    await db.collection('activities').createIndex(
      { organizationId: 1, reportingPeriodKey: 1, activityType: 1, normalizedInvoiceNumber: 1 },
      { name: 'uniq_org_period_type_normalized_invoice' });
    await assert.rejects(verifyMongoStartup(db), { code: 'REQUIRED_INDEX_MISSING_OR_INCOMPATIBLE' });
  });

  await t.test('migration provisions indexes and concurrent runtime starts perform no writes', async () => {
    const db = client.db('startup_test');
    await db.collection('activities').insertOne({ _id: 'a', organizationId: 'org',
      reportingPeriodKey: '2026-01', activityType: 'fuel', invoiceNumber: ' inv ' });
    const owner = await acquireOwnership(client, db);
    await assert.rejects(verifyMongoStartup(db), { code: 'MIGRATION_OWNERSHIP_UNRESOLVED' });
    await runInvoiceMigration(mongoStore(db, owner));
    await owner.release();
    await Promise.all([verifyMongoStartup(db), verifyMongoStartup(db)]);
    const script = `
      const assert = require('node:assert/strict');
      const mongoose = require('mongoose');
      const original = mongoose.connect.bind(mongoose);
      const writes = [];
      const driverConnect = mongoose.mongo.MongoClient.prototype.connect;
      mongoose.mongo.MongoClient.prototype.connect = function (...args) {
        this.on('commandStarted', e => {
          if (['insert','update','delete','create','createIndexes','drop','dropIndexes','findAndModify'].includes(e.commandName)) writes.push(e.commandName);
        });
        return driverConnect.apply(this, args);
      };
      mongoose.connect = async (...args) => {
        args[1].monitorCommands = true;
        return original(...args);
      };
      (async () => {
        const { connectDB, disconnectDB } = require('./src/config/db');
        await connectDB(); await disconnectDB(); assert.deepEqual(writes, []);
        console.log('READ_ONLY_START');
      })().catch(() => { process.exitCode = 1; });
    `;
    const env = { ...process.env, NODE_ENV: 'test', MONGODB_URI: server.getUri('startup_test'),
      USE_IN_MEMORY_DB: 'false', DISABLE_DB_PERSIST: 'false' };
    const results = await Promise.all([exec(process.execPath, ['-e', script], { cwd: require('node:path').join(__dirname, '..'), env }),
      exec(process.execPath, ['-e', script], { cwd: require('node:path').join(__dirname, '..'), env })]);
    for (const result of results) assert.match(result.stdout, /READ_ONLY_START/);
    assert.equal((await mongoStore(db, owner).getRecord()).state, 'completed');
  });
});
