const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { runInvoiceMigration, localStore, mongoStore } = require('../src/services/invoiceMigration');

const rows = () => [
  { _id: 'a', organizationId: 'org', reportingPeriodKey: '2026-01', activityType: 'fuel', invoiceNumber: ' a ' },
  { _id: 'b', organizationId: 'org', reportingPeriodKey: '2026-01', activityType: 'fuel', invoiceNumber: ' b ' },
];

async function localFixture(t, activities = rows()) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ecoledger-migration-'));
  const file = path.join(dir, 'db.json');
  await fs.writeFile(file, JSON.stringify({ Activity: activities }));
  t.after(async () => { await fs.rm(dir, { recursive: true, force: true }); });
  return { store: localStore(file), read: async () => JSON.parse(await fs.readFile(file, 'utf8')) };
}

test('interrupted partial normalization resumes and repeated execution verifies again', async t => {
  const { store, read } = await localFixture(t);
  await assert.rejects(runInvoiceMigration(store, { afterUpdate: () => { throw Error('interrupted'); } }));
  let data = await read();
  assert.equal(data.DatabaseMigration[0].state, 'recovery_required');
  assert.equal(data.Activity[0].normalizedInvoiceNumber, 'A');
  assert.equal(data.Activity[1].normalizedInvoiceNumber, undefined);
  const completed = await runInvoiceMigration(localStoreFrom(store));
  assert.equal(completed.state, 'completed');
  assert.equal(completed.processedCount, 2);
  const repeated = await runInvoiceMigration(store);
  assert.equal(repeated.processedCount, 2);
  assert.deepEqual(repeated.verification, { consistency: true, index: true });
  data = await read();
  assert.equal(data.DatabaseMigration.length, 1);
});

function localStoreFrom(store) { return store; }

test('index failure and verification failure remain recoverable', async t => {
  const { store } = await localFixture(t);
  const broken = { ...store, ensureIndex: async () => { throw Error('index'); } };
  await assert.rejects(runInvoiceMigration(broken));
  assert.equal((await store.getRecord()).phase, 'index');
  assert.equal((await store.getRecord()).state, 'recovery_required');
  await assert.rejects(runInvoiceMigration({ ...store, verifyIndex: async () => false }),
    { code: 'FINAL_VERIFICATION_FAILED' });
  assert.equal((await store.getRecord()).state, 'recovery_required');
  assert.equal((await runInvoiceMigration(store)).state, 'completed');
});

test('ambiguous legacy records and changed snapshots are never overwritten', async t => {
  const { store, read } = await localFixture(t, [
    { ...rows()[0], normalizedInvoiceNumber: 'OTHER' }, rows()[1],
  ]);
  await assert.rejects(runInvoiceMigration(store), { code: 'MANUAL_REVIEW_REQUIRED' });
  assert.equal((await read()).Activity[0].normalizedInvoiceNumber, 'OTHER');
  const changed = { ...rows()[1], invoiceNumber: 'changed' };
  assert.equal(await store.update(changed, { normalizedInvoiceNumber: 'B' }), false);
});

test('private MongoDB partial interruption, index failure and retry', async t => {
  process.env.MONGOMS_RUNTIME_DOWNLOAD = 'false';
  const { MongoMemoryReplSet } = require('mongodb-memory-server');
  const { MongoClient } = require('mongoose').mongo;
  let server;
  try { server = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } }); }
  catch { t.skip('Private MongoDB binary unavailable'); return; }
  const client = new MongoClient(server.getUri('invoice_migration_test'));
  t.after(async () => { await client.close(); await server.stop(); });
  await client.connect();
  const db = client.db('invoice_migration_test');
  await db.collection('activities').insertMany(rows());
  const ownership = await require('../src/services/migrationOwnership').acquireOwnership(client, db);
  const store = mongoStore(db, ownership);
  await assert.rejects(runInvoiceMigration(store, { afterUpdate: () => { throw Error('interrupted'); } }));
  assert.equal((await store.getRecord()).state, 'recovery_required');
  await assert.rejects(runInvoiceMigration({ ...store, ensureIndex: async () => { throw Error('index'); } }));
  assert.equal((await store.getRecord()).phase, 'index');
  const completed = await runInvoiceMigration(store);
  assert.equal(completed.state, 'completed');
  assert.equal(await store.verifyIndex(), true);
  assert.equal((await runInvoiceMigration(store)).processedCount, 2);
  await ownership.release();
});
