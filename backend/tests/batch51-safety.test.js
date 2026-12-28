const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');
const exec = promisify(execFile);

test('Batch 5.1 isolated deployment and security boundaries', async t => {
  process.env.MONGOMS_RUNTIME_DOWNLOAD = 'false';
  const { MongoMemoryReplSet } = require('mongodb-memory-server');
  let server;
  try { server = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } }); }
  catch { t.skip('Private replica-set binary unavailable'); return; }
  const uri = server.getUri('batch51_test');
  Object.assign(process.env, { NODE_ENV: 'test', MONGODB_URI: uri, DEMO_MODE: 'true',
    DISABLE_RATE_LIMIT: 'true', USE_IN_MEMORY_DB: 'false', DISABLE_DB_PERSIST: 'false',
    JWT_ACCESS_SECRET: randomBytes(32).toString('hex'), JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
    INTERNAL_SERVICE_SECRET: randomBytes(32).toString('hex') });
  const mongoose = require('mongoose');
  const { MongoClient } = mongoose.mongo;
  const client = new MongoClient(uri);
  t.after(async () => { await mongoose.disconnect(); await client.close(); await server.stop(); });
  await client.connect();
  const db = client.db('batch51_test');
  const { acquireOwnership } = require('../src/services/migrationOwnership');
  const { runInvoiceMigration, mongoStore } = require('../src/services/invoiceMigration');
  const { factorManifest, deployFactors, verifyFactorDeployment, FACTOR_VERSION } =
    require('../src/services/businessInitialization');
  const invoice = await acquireOwnership(client, db);
  await runInvoiceMigration(mongoStore(db, invoice)); await invoice.release();
  await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
  const entries = await factorManifest();
  const factors = db.collection('emissionfactors');
  // Simulate a complete previous generation, with the same provenance.
  await factors.insertMany(entries.map(e => ({ ...e, value: e.value + 1, version: 1 })));

  await t.test('interruption never publishes a partial generation; retry is atomic and repeatable', async () => {
    const owner = await acquireOwnership(client, db, { resourceId: FACTOR_VERSION });
    try {
      await assert.rejects(deployFactors(db, owner, entries, { afterItem: async i => {
        if (i !== 1) return;
        const visible = await factors.find({ status: 'active' }).toArray();
        assert.equal(visible.length, entries.length);
        assert.ok(visible.every(f => f.version === 1));
        throw Error('interrupted');
      } }));
      assert.equal(await factors.countDocuments({ status: 'active', version: 1 }), entries.length);
      assert.equal(await factors.countDocuments({ version: 2 }), 0);
      await assert.rejects(verifyFactorDeployment(db), { code: 'FACTOR_DEPLOYMENT_REQUIRED' });
      await deployFactors(db, owner, entries);
      await verifyFactorDeployment(db);
      await deployFactors(db, owner, entries);
      assert.equal(await factors.countDocuments({ status: 'active', version: 2 }), entries.length);
      assert.equal(await factors.countDocuments(), entries.length * 2);
      const active = await factors.findOne({ status: 'active' });
      assert.ok(active.validFrom instanceof Date);
      assert.equal(await factors.countDocuments({ status: 'active', validFrom: { $type: 'date' } }), entries.length);
      const Factor = require('../src/models/EmissionFactor');
      assert.equal(await Factor.countDocuments({ status: 'active', validFrom: { $lte: new Date('2100-01-01') } }), entries.length);
      for (const entry of entries) {
        const stored = await factors.findOne({ code: entry.code, status: 'active' });
        assert.equal(stored.verificationStatus, entry.verificationStatus || entry.sourceStatus || 'TODO_VERIFY');
        assert.deepEqual(stored.source, entry.source);
      }
      const extra = await factors.insertOne({ ...entries[0], code: 'SYNTHETIC_EXTRA', version: 1 });
      try {
        await assert.rejects(verifyFactorDeployment(db), { code: 'FACTOR_DEPLOYMENT_REQUIRED' });
        await assert.rejects(deployFactors(db, owner, entries), { code: 'FACTOR_DEPLOYMENT_REQUIRED' });
      } finally {
        await factors.updateOne({ _id: extra.insertedId }, { $set: { status: 'archived' } });
      }
    } finally { await owner.release(); }
  });

  await t.test('reserved registration cannot obtain demo credentials or token access', async () => {
    const request = require('supertest');
    const app = require('../src/app');
    const User = require('../src/models/User');
    const Organization = require('../src/models/Organization');
    const bcrypt = require('bcryptjs');
    const jwt = require('jsonwebtoken');
    const { DEMO_EMAIL } = require('../src/services/demoIdentity');
    const body = { name: 'Synthetic', email: '  ' + DEMO_EMAIL.toUpperCase() + '  ',
      password: 'ExamplePass123!', companyName: 'Synthetic organization' };
    await request(app).post('/api/v1/auth/register').send(body).expect(400);
    // A legacy account may already own the reserved address.
    const org = await Organization.create({ name: 'Legacy fixture' });
    const user = await User.create({ name: 'Synthetic', email: DEMO_EMAIL, role: 'owner',
      organizationId: org._id, passwordHash: await bcrypt.hash(body.password, 4), isVerified: true });
    await request(app).post('/api/v1/auth/demo').send({}).expect(404);
    await request(app).post('/api/v1/auth/login').send({ email: DEMO_EMAIL, password: body.password }).expect(401);
    const token = jwt.sign({ userId: user._id, tokenVersion: 0 }, process.env.JWT_ACCESS_SECRET, { expiresIn: '1m' });
    await request(app).get('/api/v1/auth/me').set('Authorization', 'Bearer ' + token).expect(401);
    for (const env of ['staging', 'production']) {
      process.env.NODE_ENV = env;
      try { await request(app).post('/api/v1/auth/demo').send({}).expect(404); }
      finally { process.env.NODE_ENV = 'test'; }
    }
  });

  await t.test('runtime refuses an incomplete deployment', async () => {
    const request = require('supertest');
    const app = require('../src/app');
    const { assertFactorDeploymentState } = require('../src/services/businessInitialization');
    app.locals.factorDeploymentGuard = () => assertFactorDeploymentState(db);
    const journal = db.collection('ecoledger_business_operations');
    try {
      await request(app).get('/api/v1/auth/me').expect(401);
      await journal.updateOne({ _id: FACTOR_VERSION }, { $set: { state: 'running' } });
      await request(app).get('/api/v1/auth/me').expect(503);
      await assert.rejects(verifyFactorDeployment(db), { code: 'FACTOR_DEPLOYMENT_REQUIRED' });
    } finally {
      await journal.updateOne({ _id: FACTOR_VERSION }, { $set: { state: 'completed' } });
      delete app.locals.factorDeploymentGuard;
    }
  });

  await t.test('runtime rejects live factor drift even with a completed journal', async () => {
    const request = require('supertest');
    const app = require('../src/app');
    const { assertFactorDeploymentState } = require('../src/services/businessInitialization');
    const factor = await factors.findOne({ status: 'active' });
    app.locals.factorDeploymentGuard = () => assertFactorDeploymentState(db);
    try {
      await request(app).get('/api/v1/auth/me').expect(401);
      await factors.updateOne({ _id: factor._id }, { $set: { status: 'superseded' } });
      assert.equal(await factors.countDocuments({ status: 'active' }), entries.length - 1);
      await request(app).get('/api/v1/auth/me').expect(503);
      await factors.updateOne({ _id: factor._id }, { $set: { status: 'active', value: factor.value + 1 } });
      await request(app).get('/api/v1/auth/me').expect(503);
      await factors.updateOne({ _id: factor._id }, { $set: { value: factor.value } });
      const extra = await factors.insertOne({ ...entries[0], code: 'SYNTHETIC_DRIFT', version: 1 });
      try { await request(app).get('/api/v1/auth/me').expect(503); }
      finally { await factors.updateOne({ _id: extra.insertedId }, { $set: { status: 'archived' } }); }
      await request(app).get('/api/v1/auth/me').expect(401);
    } finally {
      await factors.updateOne({ _id: factor._id }, { $set: { status: 'active', value: factor.value } });
      delete app.locals.factorDeploymentGuard;
    }
  });

  await t.test('explicit development demo has a matching journal and cannot be transferred', async () => {
    const demoUri = server.getUri('legitimate_demo_test');
    const demoDb = client.db('legitimate_demo_test');
    const lock = await acquireOwnership(client, demoDb);
    await runInvoiceMigration(mongoStore(demoDb, lock)); await lock.release();
    await exec(process.execPath, ['scripts/initializeBusinessData.js', 'demo', '--apply'], {
      cwd: path.join(__dirname, '..'), env: { ...process.env, NODE_ENV: 'development',
        MONGODB_URI: demoUri, ECOLEDGER_DEMO_DATABASE: 'legitimate_demo_test' }
    });
    const record = await demoDb.collection('ecoledger_business_operations').findOne({ _id: 'demo-company-v1' });
    const user = await demoDb.collection('users').findOne({ _id: record.userId });
    assert.equal(String(record.organizationId), String(user.organizationId));
    const { authorizedDemoUser } = require('../src/services/demoIdentity');
    // The test connection is the original database, so its legacy user cannot use this journal.
    assert.equal(await authorizedDemoUser(user), false);
    await mongoose.disconnect();
    await mongoose.connect(demoUri, { autoIndex: false, autoCreate: false });
    try {
      assert.equal(await authorizedDemoUser(user), true);
      assert.equal(await authorizedDemoUser({ ...user, organizationId: new mongoose.Types.ObjectId() }), false);
      const request = require('supertest');
      const app = require('../src/app');
      const demo = await request(app).post('/api/v1/auth/demo').send({}).expect(200);
      await request(app).get('/api/v1/auth/me').set('Authorization', 'Bearer ' + demo.body.accessToken).expect(200);
      for (const env of ['staging', 'production']) {
        process.env.NODE_ENV = env;
        try { await request(app).post('/api/v1/auth/demo').send({}).expect(404); }
        finally { process.env.NODE_ENV = 'test'; }
      }
    } finally {
      await mongoose.disconnect();
      await mongoose.connect(uri, { autoIndex: false, autoCreate: false });
    }
  });
});

test('Python endpoint logging strips credentials, query, path and fragment', () => {
  const { safePythonEndpoint } = require('../src/services/pythonClient');
  assert.equal(safePythonEndpoint('https://synthetic-user:synthetic-pass@example.invalid/private?token=synthetic#secret'),
    'https://example.invalid');
  assert.equal(safePythonEndpoint('not a URL'), '[configured service]');
});

test('demo opt-in is limited to development and the test runner', () => {
  const { isDemoModeEnabled } = require('../src/config/secrets');
  const previous = { NODE_ENV: process.env.NODE_ENV, DEMO_MODE: process.env.DEMO_MODE,
    NODE_TEST_CONTEXT: process.env.NODE_TEST_CONTEXT };
  try {
    process.env.DEMO_MODE = 'true';
    for (const environment of ['staging', 'production', 'test']) {
      process.env.NODE_ENV = environment;
      delete process.env.NODE_TEST_CONTEXT;
      assert.equal(isDemoModeEnabled(), false);
    }
    process.env.NODE_ENV = 'development';
    assert.equal(isDemoModeEnabled(), true);
    delete process.env.DEMO_MODE;
    assert.equal(isDemoModeEnabled(), false);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('startup warning never logs credential-bearing Python URLs', async () => {
  const script = `
    const assert = require('node:assert/strict');
    const mock = (name, exports) => {
      const id = require.resolve(name);
      require.cache[id] = { id, filename: id, loaded: true, exports };
    };
    mock('./src/config/env', { loadEnvFiles() {} });
    mock('./src/config/db', { connectDB: async () => ({ mode: 'local' }), disconnectDB: async () => {} });
    mock('./src/config/secrets', { validateSecrets() {}, validateRuntimeConfig() {},
      isProduction: () => false, isDemoModeEnabled: () => false });
    mock('./src/app', { listen: (_port, cb) => { cb(); return {}; } });
    const py = require('./src/services/pythonClient');
    py.checkPythonHealth = async () => 'down';
    process.env.PYTHON_SERVICE_URL = 'https://synthetic-user:synthetic-pass@example.invalid/private?token=synthetic-query#synthetic-fragment';
    const warnings = [];
    console.warn = (...args) => warnings.push(args.join(' '));
    (async () => {
      await require('./src/server').start();
      await new Promise(resolve => setImmediate(resolve));
      const text = warnings.join(' ');
      assert.ok(text.includes('https://example.invalid'));
      for (const secret of ['synthetic-user', 'synthetic-pass', 'private', 'synthetic-query', 'synthetic-fragment'])
        assert.ok(!text.includes(secret));
    })().catch(() => { process.exitCode = 1; });
  `;
  await exec(process.execPath, ['-e', script], { cwd: path.join(__dirname, '..'),
    env: { ...process.env, NODE_ENV: 'test', MONGODB_URI: '' } });
});
