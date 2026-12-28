const { preparePrivateMongo } = require('./support/preparePrivateMongo');
// Focused PR01 Mongoose parity tests: HttpOnly refresh cookies, reload recovery, concurrent refresh, logout.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const request = require('supertest');

describe('PR01 Mongoose Refresh Cookie & Session Continuity Parity', () => {
  let mongod = null;
  let mongoReady = false;
  let skipReason = '';
  let app, connectDB, disconnectDB, User;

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
      MONGODB_URI: mongod.getUri('ecoledger-pr01-mongo'),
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
    User = require('../src/models/User');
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

  function extractCookie(res, name = 'ecoledger_refresh_token') {
    const headers = res.headers['set-cookie'] || [];
    const match = headers.find((h) => h.startsWith(`${name}=`));
    if (!match) return null;
    const pair = match.split(';')[0];
    return { raw: match, pair, value: decodeURIComponent(pair.slice(name.length + 1)) };
  }

  it('supports cookie-only refresh, concurrent refresh race safety, and logout revocation on MongoDB', async (t) => {
    if (!mongoReady) {
      t.skip(skipReason);
      return;
    }

    const email = `pr01-mongo-${randomUUID()}@example.test`;
    const reg = await request(app)
      .post('/api/v1/auth/register')
      .send({ name: 'Mongo Owner', email, password: 'StrongPassword!123', companyName: 'PR01 Mongo Works' })
      .expect(201);
    const c1 = extractCookie(reg);
    assert.ok(c1 && c1.value);

    // Concurrent refresh race with same cookie
    const origFindById = User.findById;
    let reads = 0;
    let release;
    const gate = new Promise((r) => { release = r; });
    const timer = setTimeout(release, 2000);
    t.after(() => clearTimeout(timer));
    t.mock.method(User, 'findById', function (...args) {
      const q = origFindById.apply(this, args);
      const exec = q.exec.bind(q);
      q.exec = async function (...params) {
        const res = await exec.apply(this, params);
        if (++reads === 2) release();
        await gate;
        return res;
      };
      return q;
    });

    const race = await Promise.all([
      request(app).post('/api/v1/auth/refresh').set('Cookie', c1.pair).send({}),
      request(app).post('/api/v1/auth/refresh').set('Cookie', c1.pair).send({}),
    ]);
    t.mock.reset();
    assert.deepEqual(race.map((r) => r.status).sort(), [200, 401]);

    const winner = race.find((r) => r.status === 200);
    const c2 = extractCookie(winner);
    assert.ok(c2 && c2.value !== c1.value);

    // Protected route works with rotated access token
    await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${winner.body.accessToken}`)
      .expect(200);

    // Logout revokes token & clears cookie
    const out = await request(app)
      .post('/api/v1/auth/logout')
      .set('Authorization', `Bearer ${winner.body.accessToken}`)
      .set('Cookie', c2.pair)
      .expect(200);
    assert.equal(extractCookie(out).value, '');

    await request(app)
      .post('/api/v1/auth/refresh')
      .set('Cookie', c2.pair)
      .send({})
      .expect(401);
  });
});
