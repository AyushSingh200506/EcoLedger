const { test } = require('node:test');
const assert = require('node:assert/strict');
const { promisify } = require('node:util');
const { execFile } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const { MongoClient, ObjectId } = require('mongoose').mongo;
const { acquireOwnership } = require('../src/services/migrationOwnership');
const { mongoStore, runInvoiceMigration } = require('../src/services/invoiceMigration');
const { factorManifest, deployFactors, recoverCalculations, FACTOR_VERSION } =
  require('../src/services/businessInitialization');
const exec = promisify(execFile);
const cwd = require('node:path').join(__dirname, '..');

test('explicit business initialization and mutation-free startup', async t => {
  process.env.MONGOMS_RUNTIME_DOWNLOAD = 'false';
  const { MongoMemoryReplSet } = require('mongodb-memory-server');
  let server;
  try { server = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } }); }
  catch { t.skip('Private replica-set binary unavailable'); return; }
  const client = new MongoClient(server.getUri());
  t.after(async () => { await client.close(); await server.stop(); });
  await client.connect();
  const db = client.db('business_init_test');
  const invoice = await acquireOwnership(client, db);
  await runInvoiceMigration(mongoStore(db, invoice));
  await invoice.release();
  const organizationId = new ObjectId();
  await db.collection('organizations').insertOne({ _id: organizationId, name: 'Fixture', address: { country: 'India' } });
  const activity = { organizationId, verificationStatus: 'verified', activityType: 'electricity',
    category: 'purchased_electricity', subType: 'grid', quantity: 100, unit: 'kWh', reportingPeriodKey: '2026-01' };
  const ids = [new ObjectId(), new ObjectId()];
  await db.collection('activities').insertMany(ids.map(_id => ({ ...activity, _id })));
  await db.collection('calculations').insertOne({ organizationId, activityId: ids[0], status: 'pending_calculation' });

  await t.test('production start performs no seeding or recovery writes', async () => {
    const startupDb = client.db('business_startup_test');
    const startupInvoice = await acquireOwnership(client, startupDb);
    await runInvoiceMigration(mongoStore(startupDb, startupInvoice));
    await startupInvoice.release();
    const factors = await acquireOwnership(client, startupDb, { resourceId: FACTOR_VERSION });
    await deployFactors(startupDb, factors, await factorManifest());
    await factors.release();
    await startupDb.collection('calculations').insertOne({ organizationId, activityId: ids[0],
      status: 'pending_calculation' });
    const script = `
      const assert = require('node:assert/strict');
      const envPath = require.resolve('./src/config/env');
      require.cache[envPath] = { id: envPath, filename: envPath, loaded: true,
        exports: { loadEnvFiles() {}, BACKEND_ENV_PATH: '', ROOT_ENV_PATH: '' } };
      const seed = require('./src/services/seedService');
      const calc = require('./src/services/calculationService');
      let called = 0;
      for (const [obj, keys] of [[seed, ['seedDatabase','seedEmissionFactors','seedDemoCompany']],
          [calc, ['recalculatePendingCalculations','recalculatePeriod']]]) {
        for (const key of keys) obj[key] = async () => { called++; throw Error('unexpected initialization'); };
      }
      const mongoose = require('mongoose');
      const writes = [];
      const connect = mongoose.mongo.MongoClient.prototype.connect;
      mongoose.mongo.MongoClient.prototype.connect = function (...args) {
        this.on('commandStarted', e => {
          if (['insert','update','delete','create','createIndexes','findAndModify'].includes(e.commandName)) writes.push(e.commandName);
        });
        return connect.apply(this, args);
      };
      const mongooseConnect = mongoose.connect.bind(mongoose);
      mongoose.connect = (...args) => { args[1].monitorCommands = true; return mongooseConnect(...args); };
      const py = require('./src/services/pythonClient'); py.checkPythonHealth = async () => 'ok';
      const app = require('./src/app');
      app.listen = (_port, cb) => { cb(); return { close: cb => cb() }; };
      const server = require('./src/server');
      (async () => {
        await server.start();
        await server.shutdown('test', 0, { exitFn() {} });
        assert.equal(called, 0); assert.deepEqual(writes, []);
        console.log('STARTUP_READ_ONLY');
      })().catch(() => { process.exitCode = 1; });
    `;
    const env = { ...process.env, NODE_ENV: 'production', MONGODB_URI: server.getUri('business_startup_test'),
      USE_IN_MEMORY_DB: 'false', DISABLE_DB_PERSIST: 'false', DEMO_MODE: 'false',
      JWT_ACCESS_SECRET: randomBytes(32).toString('hex'), JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
      INTERNAL_SERVICE_SECRET: randomBytes(32).toString('hex'), CLIENT_URL: 'https://app.ecoledger.test' };
    const { stdout } = await exec(process.execPath, ['-e', script], { cwd, env });
    assert.match(stdout, /STARTUP_READ_ONLY/);
    assert.equal(await startupDb.collection('emissionfactors').countDocuments(), (await factorManifest()).length);
    assert.equal(await startupDb.collection('calculations').countDocuments({ status: 'pending_calculation' }), 1);
    assert.equal(await startupDb.collection('users').countDocuments(), 0);
  });

  await t.test('factor deployment resumes without duplicates or provenance changes', async () => {
    const entries = await factorManifest();
    const owner = await acquireOwnership(client, db, { resourceId: FACTOR_VERSION });
    try {
      await assert.rejects(deployFactors(db, owner, entries, { afterItem: () => { throw Error('interrupted'); } }));
      assert.equal(await db.collection('emissionfactors').countDocuments(), 0);
      await deployFactors(db, owner, entries);
      await deployFactors(db, owner, entries);
      assert.equal(await db.collection('emissionfactors').countDocuments(), entries.length);
      for (const entry of entries) {
        const stored = await db.collection('emissionfactors').findOne({ code: entry.code, status: 'active' });
        assert.equal(stored.verificationStatus, entry.verificationStatus || entry.sourceStatus || 'TODO_VERIFY');
        assert.deepEqual(stored.source, entry.source);
      }
    } finally { await owner.release(); }
    await exec(process.execPath, ['scripts/initializeBusinessData.js', 'factors', '--apply'], {
      cwd, env: { ...process.env, NODE_ENV: 'test', MONGODB_URI: server.getUri('business_init_test'),
        USE_IN_MEMORY_DB: 'false', DISABLE_DB_PERSIST: 'false' },
    });
    assert.equal(await db.collection('emissionfactors').countDocuments(), entries.length);
  });

  await t.test('failed transactions roll back and unverified factors cannot be promoted', async () => {
    const entries = await factorManifest();
    const isolated = client.db('factor_conflict_test');
    const owner = await acquireOwnership(client, isolated, { resourceId: FACTOR_VERSION });
    try {
      await isolated.collection('emissionfactors').insertOne({ ...entries[0],
        verificationStatus: 'TODO_VERIFY', sourceStatus: 'TODO_VERIFY' });
      await assert.rejects(deployFactors(isolated, owner, entries),
        { code: 'FACTOR_VERIFICATION_UPGRADE_REQUIRES_REVIEW' });
      assert.equal(await isolated.collection('emissionfactors').countDocuments(), 1);
      assert.equal((await isolated.collection('emissionfactors').findOne({})).verificationStatus, 'TODO_VERIFY');
      await assert.rejects(deployFactors(isolated, owner, entries.map(e => ({ ...e, value: e.value + 1 }))),
        { code: 'FACTOR_MANIFEST_MISMATCH' });
    } finally { await owner.release(); }
    const rollback = client.db('factor_rollback_test');
    const second = await acquireOwnership(client, rollback, { resourceId: FACTOR_VERSION });
    try {
      await assert.rejects(deployFactors(rollback, second, entries, {
        afterItem(index) { if (index === 1) throw Error('injected transaction failure'); },
      }));
      assert.equal(await rollback.collection('emissionfactors').countDocuments(), 0);
      assert.equal(await rollback.collection('ecoledger_business_operations').findOne({ _id: FACTOR_VERSION }), null);
      await deployFactors(rollback, second, entries);
    } finally { await second.release(); }
  });

  await t.test('recovery is scoped, resumable and does not overwrite settled calculations', async () => {
    const other = new ObjectId();
    await db.collection('organizations').insertOne({ _id: other, name: 'Other' });
    await db.collection('activities').insertOne({ ...activity, organizationId: other });
    const owner = await acquireOwnership(client, db, { resourceId: 'calculation-recovery-v1:' + organizationId });
    try {
      await assert.rejects(recoverCalculations(db, owner, organizationId, {
        afterItem: () => { throw Error('interrupted'); },
      }));
      assert.equal(await db.collection('calculations').countDocuments(), 1);
      assert.equal((await recoverCalculations(db, owner, organizationId)).processed, 1);
      assert.equal((await recoverCalculations(db, owner, organizationId)).processed, 0);
      assert.equal(await db.collection('calculations').countDocuments({ organizationId }), 2);
      assert.equal(await db.collection('calculations').countDocuments({ organizationId, status: 'calculated' }), 2);
      assert.equal(await db.collection('calculations').countDocuments({ organizationId: other }), 0);
    } finally { await owner.release(); }
  });

  await t.test('demo is explicitly development-only and repeated initialization is stable', async () => {
    const uri = server.getUri('business_init_test');
    const env = { ...process.env, MONGODB_URI: uri, USE_IN_MEMORY_DB: 'false', DISABLE_DB_PERSIST: 'false',
      ECOLEDGER_DEMO_DATABASE: 'business_init_test' };
    const args = ['scripts/initializeBusinessData.js', 'demo', '--apply'];
    await assert.rejects(exec(process.execPath, args, { cwd, env: { ...env, NODE_ENV: 'production' } }),
      error => /DEVELOPMENT_ONLY/.test(error.stderr));
    await exec(process.execPath, args, { cwd, env: { ...env, NODE_ENV: 'development' } });
    await exec(process.execPath, args, { cwd, env: { ...env, NODE_ENV: 'development' } });
    assert.equal(await db.collection('users').countDocuments(), 1);
    assert.equal(await db.collection('activities').countDocuments(), 13);
    assert.equal(await db.collection('calculations').countDocuments(), 2);
  });
});

test('local JSON demo initialization enforces dev-only, migration, and identity checks', async () => {
  const fs = require('node:fs/promises');
  const os = require('node:os');
  const path = require('node:path');
  const cwd = path.join(__dirname, '..');
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ecoledger-local-demo-'));
  const file = path.join(tmpDir, 'db.json');
  const userId = '6a563d4e7f05b21ea0f66c85';
  const orgId = 'da62057ea33837ee8b1958e6';
  const baseData = {
    User: [{ _id: userId, email: 'owner@abcmanufacturing.com', role: 'owner', isVerified: true, organizationId: orgId }],
    Organization: [{ _id: orgId, name: 'ABC Manufacturing Pvt. Ltd.' }],
    DatabaseMigration: [{ _id: 'invoice-identity-v1', version: 1, state: 'completed',
      verification: { consistency: true, index: true } }],
  };
  const args = ['scripts/initializeBusinessData.js', 'demo', '--local', '--file', file, '--apply', '--single-owner'];
  try {
    await fs.writeFile(file, JSON.stringify({ ...baseData, DatabaseMigration: [] }));
    await assert.rejects(exec(process.execPath, args, { cwd, env: { ...process.env, NODE_ENV: 'production', DEMO_MODE: 'true' } }),
      error => /DEVELOPMENT_ONLY/.test(error.stderr));
    await assert.rejects(exec(process.execPath, args, { cwd, env: { ...process.env, NODE_ENV: 'development', DEMO_MODE: 'false' } }),
      error => /DEMO_MODE_REQUIRED/.test(error.stderr));
    await assert.rejects(exec(process.execPath, args, { cwd, env: { ...process.env, NODE_ENV: 'development', DEMO_MODE: 'true' } }),
      error => /LOCAL_MIGRATION_REQUIRED/.test(error.stderr));

    await fs.writeFile(file, JSON.stringify({ ...baseData, Organization: [] }));
    await assert.rejects(exec(process.execPath, args, { cwd, env: { ...process.env, NODE_ENV: 'development', DEMO_MODE: 'true' } }),
      error => /DEMO_STATE_CONFLICT/.test(error.stderr));

    await fs.writeFile(file, JSON.stringify(baseData));
    const first = await exec(process.execPath, args, { cwd, env: { ...process.env, NODE_ENV: 'development', DEMO_MODE: 'true' } });
    assert.deepEqual(JSON.parse(first.stdout.trim()), { state: 'completed' });
    const second = await exec(process.execPath, args, { cwd, env: { ...process.env, NODE_ENV: 'development', DEMO_MODE: 'true' } });
    assert.deepEqual(JSON.parse(second.stdout.trim()), { state: 'already_initialized' });
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    assert.equal(saved.EcoledgerBusinessOperation.length, 1);
    assert.equal(saved.EcoledgerBusinessOperation[0]._id, 'demo-company-v1');
    assert.equal(saved.EcoledgerBusinessOperation[0].userId, userId);
    assert.equal(saved.EcoledgerBusinessOperation[0].organizationId, orgId);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
