const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');

Object.assign(process.env, {
  NODE_ENV: 'test', USE_IN_MEMORY_DB: 'true', DISABLE_DB_PERSIST: 'true',
  DEMO_MODE: 'false', DISABLE_RATE_LIMIT: 'true',
  JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
  JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
  INTERNAL_SERVICE_SECRET: randomBytes(32).toString('hex'),
});
delete process.env.MONGODB_URI;

const axios = require('axios');
const request = require('supertest');
const python = require('../src/services/pythonClient');
const app = require('../src/app');
const db = require('../src/config/db');

before(() => db.connectDB());
after(() => db.disconnectDB());

test('Python errors never log or propagate uncontrolled response or exception text', async t => {
  const marker = 'SYNTHETIC_PRIVATE_MARKER';
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
  t.mock.method(axios, 'create', () => ({
    post: async () => {
      const err = new Error(marker);
      err.code = marker;
      err.response = { status: 422, data: { detail: marker, error: marker } };
      throw err;
    },
  }));
  await assert.rejects(python.callCarbonCalculate({}), err => {
    assert.equal(err.status, 422);
    assert.equal(err.code, 'HTTP_422');
    assert.equal(err.message.includes(marker), false);
    return true;
  });
  assert.ok(logs.length);
  assert.equal(logs.join(' ').includes(marker), false);
});

test('Python network failures retain the unavailable contract without leaking text', async t => {
  const marker = 'SYNTHETIC_PRIVATE_MARKER';
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')));
  t.mock.method(axios, 'create', () => ({
    post: async () => { throw Object.assign(new Error(marker), { code: 'ECONNREFUSED' }); },
  }));
  await assert.rejects(python.callRecommendationsScore({}), err =>
    err instanceof python.PythonServiceUnavailableError && err.status === 503 &&
    !err.message.includes(marker));
  assert.equal(logs.join(' ').includes(marker), false);
});

test('readiness distinguishes Python degradation from backend/database unavailability', async t => {
  const health = t.mock.method(axios, 'get', async () => ({ status: 200, data: { status: 'ok' } }));
  let res = await request(app).get('/ready');
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'ready');
  assert.equal(res.body.ready, true);
  health.mock.mockImplementation(async () => { throw new Error('unreachable'); });
  res = await request(app).get('/ready');
  assert.equal(res.status, 200);
  assert.equal(res.body.status, 'degraded');
  assert.equal(res.body.db, 'ok');
  assert.equal(res.body.python, 'down');
  await db.disconnectDB();
  res = await request(app).get('/ready');
  assert.equal(res.status, 503);
  assert.equal(res.body.status, 'not_ready');
  assert.equal(res.body.ready, false);
  await db.connectDB();
  app.locals.isShuttingDown = true;
  try {
    res = await request(app).get('/ready');
    assert.equal(res.status, 503);
    assert.equal(res.body.backend, 'shutting_down');
  } finally {
    app.locals.isShuttingDown = false;
  }
});

test('Python liveness can pass while readiness is degraded, times out, and recovers', async t => {
  let mode = 'degraded';
  t.mock.method(axios, 'get', async (url, options) => {
    if (url.endsWith('/health')) return { status: 200, data: { status: 'ok' } };
    assert.ok(url.endsWith('/ready'));
    assert.equal(options.timeout, 2000);
    if (mode === 'timeout') throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' });
    return mode === 'degraded'
      ? { status: 503, data: { status: 'degraded' } }
      : { status: 200, data: { status: 'ok' } };
  });
  assert.equal(await python.checkPythonHealth(), 'ok');
  let response = await request(app).get('/ready');
  assert.equal(response.status, 200);
  assert.equal(response.body.status, 'degraded');
  assert.equal(response.body.python, 'degraded');
  mode = 'timeout';
  response = await request(app).get('/ready');
  assert.equal(response.body.status, 'degraded');
  assert.equal(response.body.python, 'down');
  mode = 'ready';
  response = await request(app).get('/ready');
  assert.equal(response.body.status, 'ready');
  assert.equal(response.body.python, 'ok');
});
