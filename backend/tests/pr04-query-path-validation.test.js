// Focused PR04 tests: GET/DELETE query parameter, :id path parameter, and :token validation (LocalModel).
const { test } = require('node:test');
const assert = require('node:assert/strict');
const os = require('node:os');
const path = require('node:path');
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

const request = require('supertest');
const pythonClient = require('../src/services/pythonClient');
pythonClient.checkPythonHealth = async () => 'ok';
pythonClient.callCarbonCalculate = async ({ activities = [] }) => ({
  results: activities.map((a) => ({
    activityId: a.activityId,
    status: 'calculated',
    scope: a.activityType === 'electricity' ? 2 : 1,
    activityQuantity: a.quantity,
    activityUnit: a.unit,
    normalizedQuantity: a.quantity,
    normalizedUnit: a.unit,
    emissionsValue: Number(a.quantity) * 0.675,
    emissionsUnit: 'kgCO2e',
    reportingPeriod: a.reportingPeriod,
  })),
});

const app = require('../src/app');
const Report = require('../src/models/Report');

const NONEXISTENT_OID = '507f1f77bcf86cd799439011';
const BAD_IDS = ['not-a-valid-objectid', '1234', '507f1f77bcf86cd79943901z', '507f1f77bcf86cd799439011aa'];

async function registerOwner() {
  const res = await request(app)
    .post('/api/v1/auth/register')
    .send({
      name: 'PR04 Owner',
      email: `pr04-${randomUUID()}@example.test`,
      password: 'StrongPassword!123',
      companyName: `PR04 Works ${randomUUID()}`,
    })
    .expect(201);
  return {
    token: res.body.accessToken,
    orgId: res.body.organization._id,
    userId: res.body.user.id,
  };
}

test('malformed :id returns 400 before DB queries while valid nonexistent :id and cross-tenant :id return 404', async () => {
  const ownerA = await registerOwner();
  const ownerB = await registerOwner();

  const act = await request(app)
    .post('/api/v1/activities')
    .set('Authorization', `Bearer ${ownerA.token}`)
    .send({ activityType: 'electricity', unit: 'kWh', quantity: 50, reportingPeriodKey: '2026-10' })
    .expect(201);
  const realActId = act.body.activity._id;

  const reportA = await Report.create({
    organizationId: ownerA.orgId,
    reportingPeriod: '2026-10',
    filePath: path.join(os.tmpdir(), `pr04-missing-${randomUUID()}.pdf`),
    status: 'active',
  });

  // Malformed :id across GET, DELETE, PUT, PATCH, POST routes -> consistent 400
  for (const badId of BAD_IDS) {
    for (const [method, url, payload] of [
      ['get', `/api/v1/activities/${badId}`, null],
      ['put', `/api/v1/activities/${badId}`, { quantity: 10 }],
      ['delete', `/api/v1/activities/${badId}`, null],
      ['get', `/api/v1/documents/${badId}`, null],
      ['get', `/api/v1/documents/${badId}/status`, null],
      ['post', `/api/v1/documents/${badId}/process`, null],
      ['patch', `/api/v1/documents/${badId}/reject`, {}],
      ['patch', `/api/v1/documents/${badId}/confirm`, { quantity: 10 }],
      ['get', `/api/v1/recommendations/${badId}`, null],
      ['patch', `/api/v1/recommendations/${badId}/status`, { status: 'accepted' }],
      ['get', `/api/v1/reports/${badId}`, null],
      ['get', `/api/v1/reports/${badId}/download`, null],
      ['post', `/api/v1/reports/${badId}/share`, null],
      ['get', `/api/v1/reports/${badId}/shares`, null],
      ['delete', `/api/v1/reports/${badId}/share/validtoken1234`, null],
    ]) {
      const req = request(app)[method](url).set('Authorization', `Bearer ${ownerA.token}`);
      if (payload !== null) req.send(payload);
      const res = await req;
      assert.equal(res.status, 400, `${method.toUpperCase()} ${url} expected 400, got ${res.status}`);
      assert.match(res.body.error, /ObjectId/i);
    }
  }

  // Valid nonexistent 24-hex ObjectId -> 404
  for (const [method, url] of [
    ['get', `/api/v1/activities/${NONEXISTENT_OID}`],
    ['delete', `/api/v1/activities/${NONEXISTENT_OID}`],
    ['get', `/api/v1/documents/${NONEXISTENT_OID}`],
    ['get', `/api/v1/documents/${NONEXISTENT_OID}/status`],
    ['get', `/api/v1/recommendations/${NONEXISTENT_OID}`],
    ['get', `/api/v1/reports/${NONEXISTENT_OID}`],
    ['get', `/api/v1/reports/${NONEXISTENT_OID}/download`],
    ['get', `/api/v1/reports/${NONEXISTENT_OID}/shares`],
    ['delete', `/api/v1/reports/${NONEXISTENT_OID}/share/validtoken1234`],
  ]) {
    await request(app)[method](url).set('Authorization', `Bearer ${ownerA.token}`).expect(404);
  }

  // Cross-tenant isolation with valid IDs -> 404
  await request(app).get(`/api/v1/activities/${realActId}`).set('Authorization', `Bearer ${ownerB.token}`).expect(404);
  await request(app).delete(`/api/v1/activities/${realActId}`).set('Authorization', `Bearer ${ownerB.token}`).expect(404);
  await request(app).get(`/api/v1/reports/${reportA._id}`).set('Authorization', `Bearer ${ownerB.token}`).expect(404);
  await request(app).get(`/api/v1/reports/${reportA._id}/shares`).set('Authorization', `Bearer ${ownerB.token}`).expect(404);

  // Share :token validation on GET /passport/:token and DELETE /reports/:id/share/:token
  for (const badToken of ['abc', 'bad%20token', 'bad!token', 'x'.repeat(129)]) {
    await request(app).get(`/api/v1/passport/${badToken}`).expect(400);
    await request(app)
      .delete(`/api/v1/reports/${reportA._id}/share/${badToken}`)
      .set('Authorization', `Bearer ${ownerA.token}`)
      .expect(400);
  }
  await request(app).get('/api/v1/passport/valid-nonexistent-token-1234').expect(404);
  await request(app)
    .delete(`/api/v1/reports/${reportA._id}/share/valid-nonexistent-token-1234`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .expect(404);
});

test('GET endpoints reject malformed, array, enum-mismatch, and operator-injected query parameters with 400 while preserving valid reads', async () => {
  const owner = await registerOwner();
  await request(app)
    .post('/api/v1/activities')
    .set('Authorization', `Bearer ${owner.token}`)
    .send({ activityType: 'electricity', unit: 'kWh', quantity: 100, reportingPeriodKey: '2026-01' })
    .expect(201);

  const badQueries = [
    '/api/v1/activities?period=2026-00',
    '/api/v1/activities?period=2026-13',
    '/api/v1/activities?period=2026-01&period=2026-02',
    '/api/v1/activities?period[$ne]=2026-01',
    '/api/v1/activities?activityType=nuclear',
    '/api/v1/activities?activityType[$ne]=electricity',
    '/api/v1/activities?activityType=electricity&activityType=fuel',
    '/api/v1/activities?scope=9',
    '/api/v1/activities?scope[$gt]=0',
    '/api/v1/calculations/summary?period=bad',
    '/api/v1/calculations/summary?period[$ne]=2026-01',
    '/api/v1/calculations/summary?year=26',
    '/api/v1/calculations/summary?year=abcd',
    '/api/v1/calculations/summary?year=2025&year=2026',
    '/api/v1/calculations/summary?year[$ne]=2026',
    '/api/v1/calculations/breakdown?year=bad',
    '/api/v1/calculations/intensity?year[$gt]=2020',
    '/api/v1/recommendations?period[$ne]=2026-01',
    '/api/v1/reports/preview?period=2026-99',
    '/api/v1/reports?includeSuperseded=maybe',
    '/api/v1/reports?includeSuperseded=1',
    '/api/v1/reports?includeSuperseded=true&includeSuperseded=false',
    '/api/v1/reports?includeSuperseded[$ne]=true',
  ];

  for (const url of badQueries) {
    const res = await request(app).get(url).set('Authorization', `Bearer ${owner.token}`);
    assert.equal(res.status, 400, `GET ${url} expected 400, got ${res.status}: ${JSON.stringify(res.body)}`);
    assert.equal(typeof res.body.error, 'string');
  }

  // Valid query combinations continue working cleanly
  const validAct = await request(app)
    .get('/api/v1/activities?period=2026-01&activityType=electricity&scope=2')
    .set('Authorization', `Bearer ${owner.token}`)
    .expect(200);
  assert.equal(validAct.body.length, 1);

  const validSummary = await request(app)
    .get('/api/v1/calculations/summary?year=2026')
    .set('Authorization', `Bearer ${owner.token}`)
    .expect(200);
  assert.equal(typeof validSummary.body.total, 'number');

  await request(app).get('/api/v1/reports?includeSuperseded=true').set('Authorization', `Bearer ${owner.token}`).expect(200);
  await request(app).get('/api/v1/reports?includeSuperseded=false').set('Authorization', `Bearer ${owner.token}`).expect(200);
  await request(app).get('/api/v1/reports?includeSuperseded=').set('Authorization', `Bearer ${owner.token}`).expect(200);
});
