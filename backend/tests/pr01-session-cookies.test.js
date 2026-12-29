// Focused PR01 tests: HttpOnly refresh cookie issuance, cookie-only refresh, concurrency, expiry, logout (LocalModel).
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');

Object.assign(process.env, {
  NODE_ENV: 'test',
  USE_IN_MEMORY_DB: 'true',
  DISABLE_DB_PERSIST: 'true',
  DISABLE_RATE_LIMIT: 'true',
  DEMO_MODE: 'true',
  JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
  JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
  INTERNAL_SERVICE_SECRET: randomBytes(32).toString('hex'),
});
delete process.env.MONGODB_URI;

const jwt = require('jsonwebtoken');
const request = require('supertest');
const pythonClient = require('../src/services/pythonClient');
pythonClient.checkPythonHealth = async () => 'ok';
pythonClient.callCarbonCalculate = async () => ({ results: [] });

const app = require('../src/app');
const User = require('../src/models/User');
before(async () => { await require('../src/services/seedService').seedDemoCompany({ skipCalculations: true }); });

function extractCookie(res, name = 'ecoledger_refresh_token') {
  const headers = res.headers['set-cookie'] || [];
  const match = headers.find((h) => h.startsWith(`${name}=`));
  if (!match) return null;
  const rawPair = match.split(';')[0];
  const value = decodeURIComponent(rawPair.slice(name.length + 1));
  return { raw: match, pair: rawPair, value };
}

function synchronizeFindById(t) {
  const original = User.findById;
  let reads = 0;
  let release;
  const gate = new Promise((r) => { release = r; });
  const timer = setTimeout(release, 2000);
  t.after(() => clearTimeout(timer));
  t.mock.method(User, 'findById', function (...args) {
    const query = original.apply(this, args);
    const origExec = query.exec.bind(query);
    query.exec = async function (...params) {
      const res = await origExec(...params);
      if (++reads === 2) release();
      await gate;
      return res;
    };
    return query;
  });
}

test('register, login, and demo emit HttpOnly SameSite=Lax path-scoped refresh cookie', async () => {
  const email = `pr01-${randomUUID()}@example.test`;
  const password = 'StrongPassword!123';
  const reg = await request(app)
    .post('/api/v1/auth/register')
    .send({ name: 'Cookie Owner', email, password, companyName: 'PR01 Cookie Works' })
    .expect(201);

  const regCookie = extractCookie(reg);
  assert.ok(regCookie && regCookie.value);
  assert.match(regCookie.raw, /HttpOnly/i);
  assert.match(regCookie.raw, /SameSite=Lax/i);
  assert.match(regCookie.raw, /Path=\/api\/v1\/auth/i);

  const login = await request(app)
    .post('/api/v1/auth/login')
    .send({ email, password })
    .expect(200);
  const loginCookie = extractCookie(login);
  assert.ok(loginCookie && loginCookie.value);
  assert.match(loginCookie.raw, /HttpOnly/i);
  assert.notEqual(loginCookie.value, regCookie.value);

  const demo = await request(app).post('/api/v1/auth/demo').expect(200);
  const demoCookie = extractCookie(demo);
  assert.ok(demoCookie && demoCookie.value);
  assert.match(demoCookie.raw, /HttpOnly/i);
});

test('cookie-only refresh rotates token cleanly, clears stale cookie on invalid/expired/replay, and logout revokes both cookie and access token', async () => {
  const email = `pr01-rot-${randomUUID()}@example.test`;
  const password = 'StrongPassword!123';
  const reg = await request(app)
    .post('/api/v1/auth/register')
    .send({ name: 'Rot Owner', email, password, companyName: 'PR01 Rot Works' })
    .expect(201);

  const cookie1 = extractCookie(reg);

  // Cookie-only /auth/refresh succeeds with new accessToken and rotated Set-Cookie
  const ref = await request(app)
    .post('/api/v1/auth/refresh')
    .set('Cookie', cookie1.pair)
    .send({})
    .expect(200);
  assert.ok(ref.body.accessToken);
  const cookie2 = extractCookie(ref);
  assert.ok(cookie2 && cookie2.value);
  assert.notEqual(cookie2.value, cookie1.value);

  // Replaying cookie1 fails 401 and clears cookie
  const replay = await request(app)
    .post('/api/v1/auth/refresh')
    .set('Cookie', cookie1.pair)
    .send({})
    .expect(401);
  const clearedReplay = extractCookie(replay);
  assert.ok(clearedReplay);
  assert.equal(clearedReplay.value, '');

  // Passing an access token as refresh cookie is rejected 401 and cleared
  const wrongType = await request(app)
    .post('/api/v1/auth/refresh')
    .set('Cookie', `ecoledger_refresh_token=${ref.body.accessToken}`)
    .send({})
    .expect(401);
  assert.equal(extractCookie(wrongType).value, '');

  // Expired refresh cookie returns 401 and clears cookie
  const expiredRefresh = jwt.sign(
    { userId: reg.body.user.id, type: 'refresh', jti: 'expired' },
    process.env.JWT_REFRESH_SECRET,
    { expiresIn: '-10s' }
  );
  const expiredRes = await request(app)
    .post('/api/v1/auth/refresh')
    .set('Cookie', `ecoledger_refresh_token=${expiredRefresh}`)
    .send({})
    .expect(401);
  assert.equal(extractCookie(expiredRes).value, '');

  // Missing refresh cookie returns 400 and clears cookie
  const missingRes = await request(app)
    .post('/api/v1/auth/refresh')
    .send({})
    .expect(400);
  assert.equal(extractCookie(missingRes).value, '');

  // /auth/me works with new access token (simulating reload recovery)
  await request(app)
    .get('/api/v1/auth/me')
    .set('Authorization', `Bearer ${ref.body.accessToken}`)
    .expect(200);

  // Logout clears cookie, revokes DB refreshTokenHash, and bumps tokenVersion
  const out = await request(app)
    .post('/api/v1/auth/logout')
    .set('Authorization', `Bearer ${ref.body.accessToken}`)
    .set('Cookie', cookie2.pair)
    .expect(200);
  assert.equal(extractCookie(out).value, '');

  // Old access token & old cookie2 are both rejected after logout
  await request(app)
    .get('/api/v1/auth/me')
    .set('Authorization', `Bearer ${ref.body.accessToken}`)
    .expect(401);
  const postLogoutRefresh = await request(app)
    .post('/api/v1/auth/refresh')
    .set('Cookie', cookie2.pair)
    .send({})
    .expect(401);
  assert.equal(extractCookie(postLogoutRefresh).value, '');
});

test('concurrent cookie-only /auth/refresh requests produce one 200 and one 401 without double rotation (LocalModel)', async (t) => {
  const email = `pr01-race-${randomUUID()}@example.test`;
  const reg = await request(app)
    .post('/api/v1/auth/register')
    .send({ name: 'Race Owner', email, password: 'StrongPassword!123', companyName: 'PR01 Race Works' })
    .expect(201);
  const cookie = extractCookie(reg);

  synchronizeFindById(t);
  const fire = () => request(app).post('/api/v1/auth/refresh').set('Cookie', cookie.pair).send({});
  const responses = await Promise.all([fire(), fire()]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 401]);

  const winnerCookie = extractCookie(responses.find((r) => r.status === 200));
  assert.ok(winnerCookie && winnerCookie.value && winnerCookie.value !== cookie.value);
});

test('NODE_ENV=production sets Secure attribute on refresh cookie set and clear headers', async () => {
  const email = `pr01-prod-${randomUUID()}@example.test`;
  const password = 'StrongPassword!123';
  const reg = await request(app)
    .post('/api/v1/auth/register')
    .send({ name: 'Prod Owner', email, password, companyName: 'Prod Cookie Co' });
  assert.equal(reg.status, 201);

  const prevNodeEnv = process.env.NODE_ENV;
  process.env.NODE_ENV = 'production';
  try {
    const login = await request(app).post('/api/v1/auth/login').send({ email, password });
    assert.equal(login.status, 200);
    const loginCookie = extractCookie(login);
    assert.ok(loginCookie);
    assert.match(loginCookie.raw, /;\s*Secure(?:;|$)/i);
    assert.match(loginCookie.raw, /HttpOnly/i);
    assert.match(loginCookie.raw, /SameSite=None/i);

    const logout = await request(app)
      .post('/api/v1/auth/logout')
      .set('Authorization', `Bearer ${login.body.accessToken}`)
      .set('Cookie', loginCookie.pair)
      .send({});
    assert.equal(logout.status, 200);
    const cleared = extractCookie(logout);
    assert.ok(cleared);
    assert.match(cleared.raw, /;\s*Secure(?:;|$)/i);
  } finally {
    process.env.NODE_ENV = prevNodeEnv;
  }
});
