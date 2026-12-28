const { preparePrivateMongo } = require('./support/preparePrivateMongo');
// Focused PR03 Mongoose parity tests: malformed, non-object, and operator-injected fields never trigger 500 CastErrors.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const request = require('supertest');

describe('PR03 Mongoose Request-Body Validation Parity', () => {
  let mongod = null;
  let mongoReady = false;
  let skipReason = '';
  let app, connectDB, disconnectDB, Activity;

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

  before(async () => {
    try {
      const { MongoMemoryServer } = require('mongodb-memory-server');
      mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 20000 } });
    } catch (err) {
      skipReason = `MongoDB binary unavailable: ${err.message}`;
      return;
    }

    Object.assign(process.env, {
      NODE_ENV: 'test',
      MONGODB_URI: mongod.getUri('ecoledger-pr03-mongo'),
      USE_IN_MEMORY_DB: 'false',
      DISABLE_RATE_LIMIT: 'true',
      DEMO_MODE: 'false',
      JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
      JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
      INTERNAL_SERVICE_SECRET: randomBytes(32).toString('hex'),
    });

    const pythonClient = require('../src/services/pythonClient');
    pythonClient.checkPythonHealth = async () => 'ok';
    pythonClient.callCarbonCalculate = async () => ({ results: [] });

    app = require('../src/app');
    ({ connectDB, disconnectDB } = require('../src/config/db'));
    Activity = require('../src/models/Activity');
    await preparePrivateMongo(process.env.MONGODB_URI);
    await connectDB();
    mongoReady = true;
  });

  after(async () => {
    try {
      if (mongoReady && disconnectDB) await disconnectDB();
    } finally {
      if (mongod) await mongod.stop();
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('rejects missing, array, string, and operator-object fields with 400 on Mongoose without 500 CastError leaks', async (t) => {
    if (!mongoReady) {
      t.skip(skipReason);
      return;
    }

    await request(app).post('/api/v1/auth/register').send([1, 2]).expect(400);
    await request(app).post('/api/v1/auth/login').send([1, 2]).expect(400);

    const reg = await request(app)
      .post('/api/v1/auth/register')
      .send({
        name: 'Mongo Validator',
        email: `pr03-m-${randomUUID()}@example.test`,
        password: 'StrongPassword!123',
        companyName: `Mongo Valid Co ${randomUUID()}`,
      })
      .expect(201);
    const token = reg.body.accessToken;

    await request(app)
      .put('/api/v1/organizations/me')
      .set('Authorization', `Bearer ${token}`)
      .send({ address: 'bad', companySize: { $ne: '' } })
      .expect(400);

    await request(app)
      .post('/api/v1/organizations/me/members')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'M', email: { $ne: '' }, password: 'StrongPassword!123', role: 'viewer' })
      .expect(400);

    await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .send({
        activityType: 'electricity',
        unit: 'kWh',
        quantity: 100,
        reportingPeriodKey: '2026-10',
        supplierName: { $ne: '' },
      })
      .expect(400);

    const created = await Activity.create({
      organizationId: reg.body.organization._id,
      activityType: 'electricity',
      category: 'purchased_electricity',
      subType: 'grid',
      quantity: 50,
      unit: 'kWh',
      reportingPeriodKey: '2026-10',
      verificationStatus: 'verified',
      createdBy: reg.body.user.id,
    });

    await request(app)
      .put(`/api/v1/activities/${created._id}`)
      .set('Authorization', `Bearer ${token}`)
      .set('Content-Type', 'application/json')
      .send('[123]')
      .expect(400);

    await request(app)
      .put(`/api/v1/activities/${created._id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ invoiceNumber: { $gt: '' } })
      .expect(400);

    // Valid activity creation still succeeds identically on Mongoose
    const ok = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .send({
        activityType: 'electricity',
        unit: 'kWh',
        quantity: 120,
        reportingPeriodKey: '2026-10',
        supplierName: 'State Grid',
      })
      .expect(201);
    assert.equal(ok.body.activity.quantity, 120);
  });
});
