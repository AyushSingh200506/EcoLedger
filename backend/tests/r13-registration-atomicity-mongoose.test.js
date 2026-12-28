const { preparePrivateMongo } = require('./support/preparePrivateMongo');
// Focused R13 (H59) registration atomicity and unique-index concurrency tests on Mongoose.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const request = require('supertest');

describe('R13 Mongoose Registration Atomicity & E11000 Concurrency', () => {
  let mongod = null;
  let mongoReady = false;
  let skipReason = '';
  let app;
  let connectDB;
  let disconnectDB;
  let AuditLog;
  let Organization;
  let User;

  const prevEnv = {
    NODE_ENV: process.env.NODE_ENV,
    MONGODB_URI: process.env.MONGODB_URI,
    USE_IN_MEMORY_DB: process.env.USE_IN_MEMORY_DB,
    DISABLE_RATE_LIMIT: process.env.DISABLE_RATE_LIMIT,
    DEMO_MODE: process.env.DEMO_MODE,
    JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET,
    JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET,
    INTERNAL_SERVICE_SECRET: process.env.INTERNAL_SERVICE_SECRET,
  };

  function payload(overrides = {}) {
    return {
      name: 'Mongo R13 Owner',
      companyName: 'Mongo R13 Co ' + randomUUID(),
      email: randomUUID() + '@example.test',
      password: 'StrongPassword!' + randomUUID(),
      ...overrides,
    };
  }

  before(async () => {
    Object.assign(process.env, {
      NODE_ENV: 'test',
      USE_IN_MEMORY_DB: 'false',
      DISABLE_RATE_LIMIT: 'true',
      DEMO_MODE: 'false',
      JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
      JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
      INTERNAL_SERVICE_SECRET: randomBytes(32).toString('hex'),
    });

    let externalUri = process.env.TEST_MONGODB_URI ? process.env.TEST_MONGODB_URI.trim() : '';
    if (!externalUri) {
      try {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 30000 } });
        externalUri = mongod.getUri();
      } catch (err) {
        skipReason = `MongoDB unavailable (${err?.message || 'mongodb-memory-server failed to start'})`;
        return;
      }
    }

    process.env.MONGODB_URI = externalUri;
    app = require('../src/app');
    ({ connectDB, disconnectDB } = require('../src/config/db'));
    AuditLog = require('../src/models/AuditLog');
    Organization = require('../src/models/Organization');
    User = require('../src/models/User');
    await preparePrivateMongo(process.env.MONGODB_URI);
    await connectDB();
    mongoReady = true;
  });

  after(async () => {
    if (mongoReady && disconnectDB) {
      await disconnectDB();
    }
    if (mongod) {
      await mongod.stop();
    }
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('persists refreshTokenHash atomically and rolls back cleanly on User.create or AuditLog.create failure', async (t) => {
    if (!mongoReady) {
      t.skip(skipReason);
      return;
    }

    // 1. User.create failure leaves zero orphan Organization
    const p1 = payload();
    const origUserCreate = User.create.bind(User);
    t.mock.method(User, 'create', async () => {
      throw new Error('Synthetic Mongo User.create failure');
    });
    await request(app).post('/api/v1/auth/register').send(p1).expect(500);
    assert.equal(await Organization.countDocuments({ name: p1.companyName }), 0);

    User.create = origUserCreate;

    // 2. AuditLog.create failure rolls back BOTH User and Organization
    const origAuditCreate = AuditLog.create.bind(AuditLog);
    t.mock.method(AuditLog, 'create', async () => {
      throw new Error('Synthetic Mongo AuditLog.create failure');
    });
    await request(app).post('/api/v1/auth/register').send(p1).expect(500);
    assert.equal(await Organization.countDocuments({ name: p1.companyName }), 0);
    assert.equal(await User.countDocuments({ email: p1.email.toLowerCase() }), 0);

    AuditLog.create = origAuditCreate;

    // 3. Retry succeeds with refreshTokenHash set on initial creation without extra User.prototype.save
    const saveMock = t.mock.method(User.prototype, 'save', async () => {
      throw new Error('User.prototype.save should not run on register');
    });
    const ok = await request(app).post('/api/v1/auth/register').send(p1).expect(201);
    assert.equal(saveMock.mock.callCount(), 0);
    const saved = await User.findById(ok.body.user.id).lean();
    assert.ok(saved.refreshTokenHash);
    await request(app).post('/api/v1/auth/refresh').send({ refreshToken: ok.body.refreshToken }).expect(200);
  });

  it('preserves MongoDB E11000 unique index conflict, rolls back losing org only, and preserves winner', async (t) => {
    if (!mongoReady) {
      t.skip(skipReason);
      return;
    }

    const email = `e11000-${randomUUID()}@example.test`;
    const winnerCompany = `Winner Co ${randomUUID()}`;
    const loserCompany = `Loser Co ${randomUUID()}`;

    // Force an external/cross-process User insert right before the second caller creates its User
    const origOrgCreate = Organization.create.bind(Organization);
    let injectedWinnerOrg = null;
    let injectedWinnerUser = null;
    t.mock.method(Organization, 'create', async function (doc, ...rest) {
      const createdLoserOrg = await origOrgCreate(doc, ...rest);
      injectedWinnerOrg = await origOrgCreate({ name: winnerCompany, industry: 'manufacturing' });
      injectedWinnerUser = await User.create({
        name: 'Winner',
        email: email.toLowerCase(),
        passwordHash: 'hashed',
        role: 'owner',
        organizationId: injectedWinnerOrg._id,
        refreshTokenHash: 'winner-hash',
      });
      Organization.create = origOrgCreate;
      return createdLoserOrg;
    });

    const res = await request(app)
      .post('/api/v1/auth/register')
      .send(payload({ email, companyName: loserCompany }))
      .expect(409);

    assert.match(res.body.error, /already exists/i);
    assert.equal(await Organization.countDocuments({ name: loserCompany }), 0);
    assert.equal(await Organization.countDocuments({ _id: injectedWinnerOrg._id }), 1);
    assert.equal(await User.countDocuments({ _id: injectedWinnerUser._id }), 1);
    assert.equal(await User.countDocuments({ email: email.toLowerCase() }), 1);
  });

  it('rolls back persisted records on ambiguous Organization.create and User.create failures and retry succeeds (Mongoose)', async (t) => {
    if (!mongoReady) {
      t.skip(skipReason);
      return;
    }

    const existing = await request(app).post('/api/v1/auth/register').send(payload()).expect(201);

    // 1. Ambiguous Organization.create
    const p1 = payload();
    const origOrgCreate = Organization.create.bind(Organization);
    t.mock.method(Organization, 'create', async (...args) => {
      await origOrgCreate(...args);
      throw new Error('Ambiguous Mongo Organization.create failure after persistence');
    });
    await request(app).post('/api/v1/auth/register').send(p1).expect(500);
    assert.equal(await Organization.countDocuments({ name: p1.companyName }), 0);
    assert.equal(await Organization.countDocuments({ _id: existing.body.organization._id }), 1);

    Organization.create = origOrgCreate;
    await request(app).post('/api/v1/auth/register').send(p1).expect(201);

    // 2. Ambiguous User.create
    const p2 = payload();
    const origUserCreate = User.create.bind(User);
    t.mock.method(User, 'create', async (...args) => {
      await origUserCreate(...args);
      throw new Error('Ambiguous Mongo User.create failure after persistence');
    });
    await request(app).post('/api/v1/auth/register').send(p2).expect(500);
    assert.equal(await User.countDocuments({ email: p2.email.toLowerCase() }), 0);
    assert.equal(await Organization.countDocuments({ name: p2.companyName }), 0);
    assert.equal(await Organization.countDocuments({ _id: existing.body.organization._id }), 1);
    assert.equal(await User.countDocuments({ _id: existing.body.user.id }), 1);

    User.create = origUserCreate;
    await request(app).post('/api/v1/auth/register').send(p2).expect(201);
    assert.equal(await User.countDocuments({ email: p2.email.toLowerCase() }), 1);
    assert.equal(await Organization.countDocuments({ name: p2.companyName }), 1);

    // 3. Ambiguous AuditLog.create appends linked ORG_REGISTRATION_ROLLED_BACK compensation and preserves append-only log
    const p3 = payload();
    const origAuditCreate = AuditLog.create.bind(AuditLog);
    let persistedAudit = null;
    t.mock.method(AuditLog, 'create', async (doc, ...rest) => {
      if (doc.action === 'ORG_REGISTERED' && !persistedAudit) {
        persistedAudit = await origAuditCreate(doc, ...rest);
        throw new Error('Ambiguous Mongo AuditLog.create failure after persistence');
      }
      return origAuditCreate(doc, ...rest);
    });
    await request(app).post('/api/v1/auth/register').send(p3).expect(500);
    assert.equal(await User.countDocuments({ email: p3.email.toLowerCase() }), 0);
    assert.equal(await Organization.countDocuments({ name: p3.companyName }), 0);
    assert.equal(await AuditLog.countDocuments({ _id: persistedAudit._id, action: 'ORG_REGISTERED' }), 1);
    const compensations = await AuditLog.find({
      organizationId: persistedAudit.organizationId,
      action: 'ORG_REGISTRATION_ROLLED_BACK',
    }).lean();
    assert.equal(compensations.length, 1);
    assert.equal(String(compensations[0].details.originalAuditId), String(persistedAudit._id));
    assert.equal(compensations[0].details.registrationRequestId, persistedAudit.details.registrationRequestId);
    assert.equal(String(compensations[0].details.rolledBackOrganizationId), String(persistedAudit.organizationId));
    assert.equal(String(compensations[0].details.rolledBackUserId), String(persistedAudit.userId));

    // 4. Ambiguous AuditLog.create when compensation also fails still never returns 201 and logs error
    const p4 = payload();
    const errLogs = [];
    const origConsoleError = console.error;
    t.mock.method(console, 'error', (...args) => {
      errLogs.push(args.join(' '));
      origConsoleError(...args);
    });
    let persistedAudit2 = null;
    t.mock.method(AuditLog, 'create', async (doc, ...rest) => {
      if (doc.action === 'ORG_REGISTERED' && !persistedAudit2) {
        persistedAudit2 = await origAuditCreate(doc, ...rest);
        throw new Error('Ambiguous Mongo AuditLog.create failure after persistence');
      }
      if (doc.action === 'ORG_REGISTRATION_ROLLED_BACK') {
        throw new Error('Synthetic Mongo compensation failure');
      }
      return origAuditCreate(doc, ...rest);
    });
    await request(app).post('/api/v1/auth/register').send(p4).expect(500);
    assert.equal(await User.countDocuments({ email: p4.email.toLowerCase() }), 0);
    assert.equal(await Organization.countDocuments({ name: p4.companyName }), 0);
    assert.ok(errLogs.some((m) => m.includes('Registration audit compensation failed')));

    AuditLog.create = origAuditCreate;
    await request(app).post('/api/v1/auth/register').send(p4).expect(201);
  });
});
