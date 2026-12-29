const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { randomBytes } = require('node:crypto');
const path = require('node:path');

test('production permits the exact Vercel origin and credentialed preflights', () => {
  const script = `
    const assert = require('node:assert/strict');
    const request = require('supertest');
    const app = require('./src/app');
    (async () => {
      const origin = 'https://ecoledgerapp.vercel.app';
      const preflight = await request(app).options('/api/v1/auth/refresh')
        .set('Origin', origin).set('Access-Control-Request-Method', 'POST')
        .set('Access-Control-Request-Headers', 'content-type,authorization');
      assert.equal(preflight.status, 204);
      assert.equal(preflight.headers['access-control-allow-origin'], origin);
      assert.equal(preflight.headers['access-control-allow-credentials'], 'true');
      assert.match(preflight.headers['access-control-allow-methods'], /POST/);
      assert.match(preflight.headers['access-control-allow-headers'], /Authorization/i);
      const refresh = await request(app).post('/api/v1/auth/refresh').set('Origin', origin).send({});
      assert.equal(refresh.status, 400);
      const cookie = refresh.headers['set-cookie'][0];
      assert.match(cookie, /SameSite=None/i);
      assert.match(cookie, /Secure/i);
      assert.match(cookie, /HttpOnly/i);
      for (const bad of ['https://ecoledgerapp.vercel.app.evil.example', 'http://localhost:5173', 'null']) {
        const response = await request(app).get('/health').set('Origin', bad);
        assert.equal(response.headers['access-control-allow-origin'], undefined);
        const blocked = await request(app).post('/api/v1/auth/refresh')
          .set('Origin', bad).set('Cookie', 'ecoledger_refresh_token=fixture').send({});
        assert.equal(blocked.status, 403);
      }
    })().catch(error => { console.error(error); process.exitCode = 1; });
  `;
  const secret = () => randomBytes(32).toString('hex');
  const result = spawnSync(process.execPath, ['-e', script], {
    cwd: path.join(__dirname, '..'), encoding: 'utf8',
    env: { ...process.env, NODE_ENV: 'production', CLIENT_URL: '', USE_IN_MEMORY_DB: 'false',
      DISABLE_DB_PERSIST: 'false', MONGODB_URI: 'mongodb://127.0.0.1:27017/cors_test',
      JWT_ACCESS_SECRET: secret(), JWT_REFRESH_SECRET: secret(), INTERNAL_SERVICE_SECRET: secret() },
  });
  assert.equal(result.status, 0, result.stderr || 'Production CORS check failed');
});

test('development retains localhost origins and configured origins are exact', async () => {
  Object.assign(process.env, { NODE_ENV: 'test', USE_IN_MEMORY_DB: 'true',
    DISABLE_DB_PERSIST: 'true', CLIENT_URL: 'https://custom.example, *' });
  delete process.env.MONGODB_URI;
  const app = require('../src/app');
  const request = require('supertest');
  for (const origin of ['http://localhost:5173', 'http://127.0.0.1:5173', 'https://custom.example']) {
    const response = await request(app).get('/health').set('Origin', origin);
    assert.equal(response.headers['access-control-allow-origin'], origin);
    assert.equal(response.headers['access-control-allow-credentials'], 'true');
  }
  const denied = await request(app).get('/health').set('Origin', 'https://other.example');
  assert.equal(denied.headers['access-control-allow-origin'], undefined);
});
