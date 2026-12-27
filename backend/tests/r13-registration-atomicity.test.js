// Focused R13 (H59) registration atomicity tests for LocalModel (no disk persistence).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');

Object.assign(process.env, {
  NODE_ENV: 'test',
  USE_IN_MEMORY_DB: 'true',
  DISABLE_DB_PERSIST: 'true',
  DISABLE_RATE_LIMIT: 'true',
  DEMO_MODE: 'false',
  JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
  JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
  INTERNAL_SERVICE_SECRET: randomBytes(32).toString('hex'),
});
delete process.env.MONGODB_URI;

const request = require('supertest');
const { LocalModel } = require('../src/config/localModel');
const app = require('../src/app');
const AuditLog = require('../src/models/AuditLog');
const Organization = require('../src/models/Organization');
const User = require('../src/models/User');

function registrationPayload(overrides = {}) {
  return {
    name: 'R13 Owner',
    companyName: 'R13 Co ' + randomUUID(),
    email: randomUUID() + '@example.test',
    password: 'StrongPassword!' + randomUUID(),
    ...overrides,
  };
}

function synchronizeFirstReads(t, Model, method, count = 2) {
  const original = Model[method];
  let reads = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const timeout = setTimeout(release, 2000);
  t.after(() => clearTimeout(timeout));
  t.mock.method(Model, method, function (...args) {
    const query = original.apply(this, args);
    const exec = query.exec;
    query.exec = async function (...params) {
      const result = await exec.apply(this, params);
      if (++reads === count) release();
      if (reads <= count) await gate;
      return result;
    };
    return query;
  });
}

test('registration persists refreshTokenHash in initial User.create without extra save and supports refresh/me', async (t) => {
  const createSpy = t.mock.method(User, 'create');
  const wrapOrig = LocalModel.prototype._wrapDoc;
  let userDocSaveCalls = 0;
  t.mock.method(LocalModel.prototype, '_wrapDoc', function (raw, ...rest) {
    const wrapped = wrapOrig.call(this, raw, ...rest);
    if (this.name === 'User' && typeof wrapped.save === 'function') {
      const origSave = wrapped.save;
      wrapped.save = async function (...args) {
        userDocSaveCalls += 1;
        return origSave.apply(this, args);
      };
    }
    return wrapped;
  });

  const payload = registrationPayload();
  const res = await request(app).post('/api/v1/auth/register').send(payload).expect(201);

  assert.equal(createSpy.mock.callCount(), 1);
  assert.ok(createSpy.mock.calls[0].arguments[0].refreshTokenHash);
  assert.equal(userDocSaveCalls, 0);
  assert.ok(res.body.accessToken);
  assert.ok(res.body.refreshToken);

  const savedUser = await User.findById(res.body.user.id).lean();
  assert.ok(savedUser.refreshTokenHash);
  assert.equal(String(savedUser.organizationId), String(res.body.organization._id));

  await request(app)
    .get('/api/v1/auth/me')
    .set('Authorization', `Bearer ${res.body.accessToken}`)
    .expect(200);

  const refRes = await request(app)
    .post('/api/v1/auth/refresh')
    .send({ refreshToken: res.body.refreshToken })
    .expect(200);
  assert.ok(refRes.body.accessToken);
  assert.ok(refRes.body.refreshToken);
});

test('User.create failure rolls back Organization without leaving orphans and retry succeeds', async (t) => {
  const payload = registrationPayload();
  const origCreate = User.create;
  t.mock.method(User, 'create', async () => {
    throw new Error('Synthetic User.create failure');
  });

  await request(app).post('/api/v1/auth/register').send(payload).expect(500);
  assert.equal(await Organization.countDocuments({ name: payload.companyName }), 0);
  assert.equal(await User.countDocuments({ email: payload.email.toLowerCase() }), 0);

  User.create = origCreate;
  const retry = await request(app).post('/api/v1/auth/register').send(payload).expect(201);
  assert.equal(await Organization.countDocuments({ _id: retry.body.organization._id }), 1);
  assert.equal(await User.countDocuments({ _id: retry.body.user.id }), 1);
});

test('AuditLog.create failure rolls back User and Organization, never reports success, and retry succeeds', async (t) => {
  const payload = registrationPayload();
  const origAudit = AuditLog.create;
  t.mock.method(AuditLog, 'create', async () => {
    throw new Error('Synthetic AuditLog.create failure');
  });

  await request(app).post('/api/v1/auth/register').send(payload).expect(500);
  assert.equal(await Organization.countDocuments({ name: payload.companyName }), 0);
  assert.equal(await User.countDocuments({ email: payload.email.toLowerCase() }), 0);

  AuditLog.create = origAudit;
  const retry = await request(app).post('/api/v1/auth/register').send(payload).expect(201);
  assert.equal(await Organization.countDocuments({ name: payload.companyName }), 1);
  assert.equal(await User.countDocuments({ email: payload.email.toLowerCase() }), 1);
  assert.equal(
    await AuditLog.countDocuments({ organizationId: retry.body.organization._id, action: 'ORG_REGISTERED' }),
    1
  );
});

test('concurrent same-email registration returns one 201 and one 409 without duplicate orgs or users (LocalModel)', async (t) => {
  const sharedEmail = `concurrent-${randomUUID()}@example.test`;
  const companyA = `Concurrent Co A ${randomUUID()}`;
  const companyB = `Concurrent Co B ${randomUUID()}`;

  synchronizeFirstReads(t, User, 'findOne', 2);

  const [r1, r2] = await Promise.all([
    request(app).post('/api/v1/auth/register').send(registrationPayload({ email: sharedEmail, companyName: companyA })),
    request(app).post('/api/v1/auth/register').send(registrationPayload({ email: sharedEmail, companyName: companyB })),
  ]);

  assert.deepEqual([r1.status, r2.status].sort((a, b) => a - b), [201, 409]);
  assert.equal(await User.countDocuments({ email: sharedEmail.toLowerCase() }), 1);
  const orgCount =
    (await Organization.countDocuments({ name: companyA })) +
    (await Organization.countDocuments({ name: companyB }));
  assert.equal(orgCount, 1);
});

test('tenant-safe rollback never deletes an existing organization or user with the same companyName or email', async (t) => {
  const first = registrationPayload();
  const winnerRes = await request(app).post('/api/v1/auth/register').send(first).expect(201);

  // Sequential duplicate email rejected cleanly with 409 and zero deletions
  await request(app)
    .post('/api/v1/auth/register')
    .send(registrationPayload({ email: first.email, companyName: first.companyName }))
    .expect(409);

  assert.equal(await Organization.countDocuments({ _id: winnerRes.body.organization._id }), 1);
  assert.equal(await User.countDocuments({ _id: winnerRes.body.user.id }), 1);

  // Failed audit for another registration reusing the same companyName rolls back ONLY its own new org
  t.mock.method(AuditLog, 'create', async () => {
    throw new Error('Synthetic audit failure');
  });
  await request(app)
    .post('/api/v1/auth/register')
    .send(registrationPayload({ companyName: first.companyName }))
    .expect(500);

  assert.equal(await Organization.countDocuments({ _id: winnerRes.body.organization._id }), 1);
  assert.equal(await Organization.countDocuments({ name: first.companyName }), 1);
  assert.equal(await User.countDocuments({ _id: winnerRes.body.user.id }), 1);
});

test('ambiguous Organization.create (persists then throws) rolls back Organization and retry succeeds (LocalModel)', async (t) => {
  const existing = await request(app).post('/api/v1/auth/register').send(registrationPayload()).expect(201);
  const payload = registrationPayload();
  const origOrgCreate = Organization.create.bind(Organization);
  t.mock.method(Organization, 'create', async (...args) => {
    await origOrgCreate(...args);
    throw new Error('Ambiguous Organization.create failure after persistence');
  });

  await request(app).post('/api/v1/auth/register').send(payload).expect(500);
  assert.equal(await Organization.countDocuments({ name: payload.companyName }), 0);
  assert.equal(await User.countDocuments({ email: payload.email.toLowerCase() }), 0);
  assert.equal(await Organization.countDocuments({ _id: existing.body.organization._id }), 1);

  Organization.create = origOrgCreate;
  const retry = await request(app).post('/api/v1/auth/register').send(payload).expect(201);
  assert.equal(await Organization.countDocuments({ _id: retry.body.organization._id }), 1);
});

test('ambiguous User.create (persists then throws) rolls back both User and Organization and retry succeeds (LocalModel)', async (t) => {
  const existing = await request(app).post('/api/v1/auth/register').send(registrationPayload()).expect(201);
  const payload = registrationPayload();
  const origUserCreate = User.create.bind(User);
  t.mock.method(User, 'create', async (...args) => {
    await origUserCreate(...args);
    throw new Error('Ambiguous User.create failure after persistence');
  });

  await request(app).post('/api/v1/auth/register').send(payload).expect(500);
  assert.equal(await User.countDocuments({ email: payload.email.toLowerCase() }), 0);
  assert.equal(await Organization.countDocuments({ name: payload.companyName }), 0);
  assert.equal(await Organization.countDocuments({ _id: existing.body.organization._id }), 1);
  assert.equal(await User.countDocuments({ _id: existing.body.user.id }), 1);

  User.create = origUserCreate;
  const retry = await request(app).post('/api/v1/auth/register').send(payload).expect(201);
  assert.equal(await User.countDocuments({ email: payload.email.toLowerCase() }), 1);
  assert.equal(await Organization.countDocuments({ name: payload.companyName }), 1);
  assert.equal(await User.countDocuments({ _id: retry.body.user.id }), 1);
});

test('ambiguous AuditLog.create appends linked ORG_REGISTRATION_ROLLED_BACK compensation and preserves append-only log (LocalModel)', async (t) => {
  const payload = registrationPayload();
  const origAuditCreate = AuditLog.create.bind(AuditLog);
  let persistedAudit = null;
  t.mock.method(AuditLog, 'create', async (doc, ...rest) => {
    if (doc.action === 'ORG_REGISTERED' && !persistedAudit) {
      persistedAudit = await origAuditCreate(doc, ...rest);
      throw new Error('Ambiguous AuditLog.create failure after persistence');
    }
    return origAuditCreate(doc, ...rest);
  });

  await request(app).post('/api/v1/auth/register').send(payload).expect(500);
  assert.equal(await User.countDocuments({ email: payload.email.toLowerCase() }), 0);
  assert.equal(await Organization.countDocuments({ name: payload.companyName }), 0);

  // Original ORG_REGISTERED is preserved append-only AND explained by linked ORG_REGISTRATION_ROLLED_BACK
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

  AuditLog.create = origAuditCreate;
  const retry = await request(app).post('/api/v1/auth/register').send(payload).expect(201);
  assert.equal(await Organization.countDocuments({ _id: retry.body.organization._id }), 1);
});

test('ambiguous AuditLog.create compensation failure logs error and never returns 201 (LocalModel)', async (t) => {
  const payload = registrationPayload();
  const origAuditCreate = AuditLog.create.bind(AuditLog);
  const errLogs = [];
  const origConsoleError = console.error;
  t.mock.method(console, 'error', (...args) => {
    errLogs.push(args.join(' '));
    origConsoleError(...args);
  });

  let persistedAudit = null;
  t.mock.method(AuditLog, 'create', async (doc, ...rest) => {
    if (doc.action === 'ORG_REGISTERED' && !persistedAudit) {
      persistedAudit = await origAuditCreate(doc, ...rest);
      throw new Error('Ambiguous AuditLog.create failure after persistence');
    }
    if (doc.action === 'ORG_REGISTRATION_ROLLED_BACK') {
      throw new Error('Synthetic compensation write failure');
    }
    return origAuditCreate(doc, ...rest);
  });

  await request(app).post('/api/v1/auth/register').send(payload).expect(500);
  assert.equal(await User.countDocuments({ email: payload.email.toLowerCase() }), 0);
  assert.equal(await Organization.countDocuments({ name: payload.companyName }), 0);
  assert.ok(errLogs.some((m) => m.includes('Registration audit compensation failed')));

  AuditLog.create = origAuditCreate;
  const retry = await request(app).post('/api/v1/auth/register').send(payload).expect(201);
  assert.equal(await Organization.countDocuments({ _id: retry.body.organization._id }), 1);
});
