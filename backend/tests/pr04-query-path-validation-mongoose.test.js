const { preparePrivateMongo } = require('./support/preparePrivateMongo');
// Focused PR04 Mongoose parity tests: malformed :id returns 400 before CastError, valid nonexistent :id returns 404, bad query params return 400.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const request = require('supertest');

describe('PR04 Mongoose Query & Path Parameter Validation Parity', () => {
  let mongod = null;
  let mongoReady = false;
  let skipReason = '';
  let app, connectDB, disconnectDB;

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
      MONGODB_URI: mongod.getUri('ecoledger-pr04-mongo'),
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

  it('returns 400 for malformed :id/query/token and 404 for nonexistent valid ObjectId on MongoDB', async (t) => {
    if (!mongoReady) {
      t.skip(skipReason);
      return;
    }

    const reg = await request(app)
      .post('/api/v1/auth/register')
      .send({
        name: 'Mongo PR04',
        email: `pr04-m-${randomUUID()}@example.test`,
        password: 'StrongPassword!123',
        companyName: `Mongo PR04 Co ${randomUUID()}`,
      })
      .expect(201);
    const token = reg.body.accessToken;
    const nonexistent = '507f1f77bcf86cd799439011';

    await request(app).get('/api/v1/activities/not-a-valid-objectid').set('Authorization', `Bearer ${token}`).expect(400);
    await request(app).delete('/api/v1/activities/not-a-valid-objectid').set('Authorization', `Bearer ${token}`).expect(400);
    await request(app).get('/api/v1/documents/short').set('Authorization', `Bearer ${token}`).expect(400);
    await request(app).get('/api/v1/recommendations/short').set('Authorization', `Bearer ${token}`).expect(400);
    await request(app).get('/api/v1/reports/short').set('Authorization', `Bearer ${token}`).expect(400);
    await request(app).delete('/api/v1/reports/short/share/validtoken1234').set('Authorization', `Bearer ${token}`).expect(400);

    await request(app).get(`/api/v1/activities/${nonexistent}`).set('Authorization', `Bearer ${token}`).expect(404);
    await request(app).delete(`/api/v1/activities/${nonexistent}`).set('Authorization', `Bearer ${token}`).expect(404);
    await request(app).get(`/api/v1/documents/${nonexistent}`).set('Authorization', `Bearer ${token}`).expect(404);
    await request(app).get(`/api/v1/recommendations/${nonexistent}`).set('Authorization', `Bearer ${token}`).expect(404);
    await request(app).get(`/api/v1/reports/${nonexistent}`).set('Authorization', `Bearer ${token}`).expect(404);

    await request(app).get('/api/v1/reports?includeSuperseded=invalid').set('Authorization', `Bearer ${token}`).expect(400);
    await request(app).get('/api/v1/calculations/summary?year[$ne]=2026').set('Authorization', `Bearer ${token}`).expect(400);
    await request(app).get('/api/v1/activities?scope[$gt]=0').set('Authorization', `Bearer ${token}`).expect(400);
    await request(app).get('/api/v1/passport/bad').expect(400);

    const created = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .send({ activityType: 'electricity', unit: 'kWh', quantity: 80, reportingPeriodKey: '2026-10' })
      .expect(201);

    await request(app)
      .get(`/api/v1/activities/${created.body.activity._id}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    await request(app)
      .get('/api/v1/reports?includeSuperseded=true')
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
  });
});
