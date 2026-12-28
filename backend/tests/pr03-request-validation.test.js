// Focused PR03 tests: POST/PUT/PATCH malformed, missing, null, array, string, and wrong-type body validation (LocalModel).
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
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
pythonClient.callCarbonCalculate = async () => ({ results: [] });
pythonClient.callRecommendationsOptimize = async ({ budget }) => ({
  budget,
  selectedActions: [],
  totalInvestment: 0,
  remainingBudget: budget,
  totalAnnualEmissionReductionKg: 0,
  totalAnnualCostSavingsInr: 0,
});
pythonClient.callRecommendationsFrontier = async () => ({ points: [] });
pythonClient.callRecommendationsSimulate = async () => ({
  baselineTotalKg: 0,
  projectedTotalKg: 0,
  monthlyCostSavingsInr: 0,
});
pythonClient.callRecommendationsScore = async () => ({ recommendations: [] });

const app = require('../src/app');
const Activity = require('../src/models/Activity');
const Document = require('../src/models/Document');
const Recommendation = require('../src/models/Recommendation');
const Report = require('../src/models/Report');
before(async () => { await require('../src/services/seedService').seedDemoCompany({ skipCalculations: true }); });

async function registerOwner() {
  const email = `pr03-${randomUUID()}@example.test`;
  const password = 'StrongPassword!123';
  const res = await request(app)
    .post('/api/v1/auth/register')
    .send({ name: 'PR03 Owner', email, password, companyName: `PR03 Works ${randomUUID()}` })
    .expect(201);
  return {
    token: res.body.accessToken,
    refreshToken: res.body.refreshToken,
    orgId: res.body.organization._id,
    userId: res.body.user.id,
    email,
    password,
  };
}

function sendMalformedVariants(method, endpointPath, token = null) {
  const cases = [
    { label: 'array body', send: [1, 2, 3], type: 'application/json' },
    { label: 'raw string JSON', send: '"hello"', type: 'application/json' },
    { label: 'raw null JSON', send: 'null', type: 'application/json' },
    { label: 'raw number JSON', send: '123', type: 'application/json' },
    { label: 'broken JSON syntax', send: '{bad-json', type: 'application/json' },
    { label: 'plain text body', send: 'not json', type: 'text/plain' },
  ];
  return Promise.all(
    cases.map(async (c) => {
      const req = request(app)[method](endpointPath);
      if (token) req.set('Authorization', `Bearer ${token}`);
      req.set('Content-Type', c.type);
      const res = await req.send(c.send);
      assert.equal(
        res.status,
        400,
        `${method.toUpperCase()} ${endpointPath} (${c.label}) expected 400, got ${res.status}: ${JSON.stringify(res.body)}`
      );
      assert.equal(typeof res.body.error, 'string');
    })
  );
}

test('auth endpoints return 400 on missing, null, array, string, and object-injected payloads without 500s', async () => {
  await sendMalformedVariants('post', '/api/v1/auth/register');
  await sendMalformedVariants('post', '/api/v1/auth/login');
  await sendMalformedVariants('post', '/api/v1/auth/refresh');

  // Empty omitted body on /register and /login -> 400 (never 500)
  await request(app).post('/api/v1/auth/register').expect(400);
  await request(app).post('/api/v1/auth/login').expect(400);

  // Non-string fields that previously crashed normalize/bcrypt with 500
  await request(app)
    .post('/api/v1/auth/register')
    .send({ name: ['Bad'], email: { $ne: '' }, password: 'StrongPassword!123', companyName: 'Test Co' })
    .expect(400);

  await request(app)
    .post('/api/v1/auth/register')
    .send({
      name: 'Valid Name',
      email: `pr03-opt-${randomUUID()}@example.test`,
      password: 'StrongPassword!123',
      companyName: 'Valid Co',
      city: { $gt: '' },
    })
    .expect(400);

  await request(app)
    .post('/api/v1/auth/register')
    .send({
      name: 'Valid Name',
      email: `pr03-cap-${randomUUID()}@example.test`,
      password: 'StrongPassword!123',
      companyName: 'Valid Co',
      monthlyCapacity: true,
    })
    .expect(400);

  await request(app)
    .post('/api/v1/auth/login')
    .send({ email: 'a@b.com', password: { $ne: '' } })
    .expect(400);

  // Cookie-only refresh, demo, and logout with omitted body preserve existing valid behavior
  const session = await registerOwner();
  await request(app).post('/api/v1/auth/demo').expect(200);
  await request(app).post('/api/v1/auth/refresh').send({ refreshToken: { bad: 1 } }).expect(400);
  const rotated = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: session.refreshToken }).expect(200);
  await request(app).post('/api/v1/auth/logout').set('Authorization', `Bearer ${rotated.body.accessToken}`).expect(200);
});

test('organization, activities, calculations, documents, recommendations, and reports reject malformed/wrong-type bodies with 400', async () => {
  const { token, orgId, userId } = await registerOwner();

  const activity = await Activity.create({
    organizationId: orgId,
    activityType: 'electricity',
    category: 'purchased_electricity',
    subType: 'grid',
    quantity: 100,
    unit: 'kWh',
    reportingPeriodKey: '2026-10',
    verificationStatus: 'verified',
    createdBy: userId,
  });

  const doc = await Document.create({
    organizationId: orgId,
    processingStatus: 'completed',
    verificationStatus: 'pending',
    file: { fileHash: randomUUID(), storageKey: randomUUID(), originalName: 'inv.pdf', mimeType: 'application/pdf' },
    extractedData: { activityType: 'electricity', unit: 'kWh', billingMonth: '2026-10', amount: 500 },
  });

  const rec = await Recommendation.create({
    organizationId: orgId,
    reportingPeriod: '2026-10',
    code: 'LED_RETROFIT',
    title: 'LED Lighting',
    description: 'LED upgrade',
    category: 'energy_efficiency',
    scope: 2,
    estimatedInvestment: 10000,
    annualCostSavings: 5000,
    annualEmissionReduction: 1200,
    priorityScore: 80,
    status: 'suggested',
  });

  const report = await Report.create({
    organizationId: orgId,
    reportingPeriod: '2026-10',
    filePath: path.join(os.tmpdir(), `pr03-missing-${randomUUID()}.pdf`),
    status: 'active',
  });

  // Malformed JSON / non-object bodies across all remaining POST/PUT/PATCH routes
  for (const [method, endpoint] of [
    ['put', '/api/v1/organizations/me'],
    ['post', '/api/v1/organizations/me/members'],
    ['post', '/api/v1/activities'],
    ['put', `/api/v1/activities/${activity._id}`],
    ['post', '/api/v1/calculations/run'],
    ['post', `/api/v1/documents/${doc._id}/process`],
    ['patch', `/api/v1/documents/${doc._id}/reject`],
    ['patch', `/api/v1/documents/${doc._id}/confirm`],
    ['post', '/api/v1/recommendations/generate'],
    ['post', '/api/v1/recommendations/optimize'],
    ['post', '/api/v1/recommendations/frontier'],
    ['post', '/api/v1/recommendations/simulate'],
    ['patch', `/api/v1/recommendations/${rec._id}/status`],
    ['post', '/api/v1/reports/generate'],
    ['post', `/api/v1/reports/${report._id}/share`],
  ]) {
    await sendMalformedVariants(method, endpoint, token);
  }

  // Omitted body on endpoints requiring payload -> 400 (never 500)
  await request(app).put('/api/v1/organizations/me').set('Authorization', `Bearer ${token}`).expect(400);
  await request(app).post('/api/v1/organizations/me/members').set('Authorization', `Bearer ${token}`).expect(400);
  await request(app).post('/api/v1/activities').set('Authorization', `Bearer ${token}`).expect(400);
  await request(app).put(`/api/v1/activities/${activity._id}`).set('Authorization', `Bearer ${token}`).expect(400);
  await request(app).patch(`/api/v1/documents/${doc._id}/confirm`).set('Authorization', `Bearer ${token}`).expect(400);
  await request(app).post('/api/v1/recommendations/optimize').set('Authorization', `Bearer ${token}`).expect(400);
  await request(app).patch(`/api/v1/recommendations/${rec._id}/status`).set('Authorization', `Bearer ${token}`).expect(400);

  // Field-level non-object / operator-object / boolean / array / NaN checks (must return 400, never 500)
  await request(app)
    .put('/api/v1/organizations/me')
    .set('Authorization', `Bearer ${token}`)
    .send({ address: 'not-an-object' })
    .expect(400);
  await request(app)
    .put('/api/v1/organizations/me')
    .set('Authorization', `Bearer ${token}`)
    .send({ production: ['array'] })
    .expect(400);
  await request(app)
    .put('/api/v1/organizations/me')
    .set('Authorization', `Bearer ${token}`)
    .send({ periodProduction: { period: '2026-10', unitsProduced: null } })
    .expect(400);
  await request(app)
    .put('/api/v1/organizations/me')
    .set('Authorization', `Bearer ${token}`)
    .send({ companySize: { $ne: '' } })
    .expect(400);

  await request(app)
    .post('/api/v1/organizations/me/members')
    .set('Authorization', `Bearer ${token}`)
    .send({ name: 'M', email: { $ne: '' }, password: 'StrongPassword!123', role: 'viewer' })
    .expect(400);

  await request(app)
    .post('/api/v1/activities')
    .set('Authorization', `Bearer ${token}`)
    .send({ activityType: { $ne: '' }, unit: 'kWh', quantity: 10, reportingPeriodKey: '2026-10' })
    .expect(400);
  await request(app)
    .post('/api/v1/activities')
    .set('Authorization', `Bearer ${token}`)
    .send({ activityType: 'electricity', unit: 'kWh', quantity: true, reportingPeriodKey: '2026-10' })
    .expect(400);
  await request(app)
    .post('/api/v1/activities')
    .set('Authorization', `Bearer ${token}`)
    .send({ activityType: 'electricity', unit: 'kWh', quantity: [50], reportingPeriodKey: '2026-10' })
    .expect(400);

  await request(app)
    .put(`/api/v1/activities/${activity._id}`)
    .set('Authorization', `Bearer ${token}`)
    .send({ quantity: null })
    .expect(400);
  await request(app)
    .put(`/api/v1/activities/${activity._id}`)
    .set('Authorization', `Bearer ${token}`)
    .send({ supplierName: { $ne: '' } })
    .expect(400);
  await request(app)
    .put(`/api/v1/activities/${activity._id}`)
    .set('Authorization', `Bearer ${token}`)
    .send({ unit: '' })
    .expect(400);

  await request(app)
    .post('/api/v1/calculations/run')
    .set('Authorization', `Bearer ${token}`)
    .send({ recalculate: 'yes' })
    .expect(400);

  await request(app)
    .patch(`/api/v1/documents/${doc._id}/reject`)
    .set('Authorization', `Bearer ${token}`)
    .send({ reason: 12345 })
    .expect(400);

  await request(app)
    .patch(`/api/v1/documents/${doc._id}/confirm`)
    .set('Authorization', `Bearer ${token}`)
    .send({ activityType: 'electricity', quantity: [10], unit: 'kWh', reportingPeriodKey: '2026-10' })
    .expect(400);
  await request(app)
    .patch(`/api/v1/documents/${doc._id}/confirm`)
    .set('Authorization', `Bearer ${token}`)
    .send({ activityType: 'electricity', quantity: 10, supplierName: { $ne: '' }, unit: 'kWh', reportingPeriodKey: '2026-10' })
    .expect(400);

  await request(app)
    .post('/api/v1/recommendations/optimize')
    .set('Authorization', `Bearer ${token}`)
    .send({ budget: null })
    .expect(400);
  await request(app)
    .post('/api/v1/recommendations/optimize')
    .set('Authorization', `Bearer ${token}`)
    .send({ budget: true })
    .expect(400);
  await request(app)
    .post('/api/v1/recommendations/optimize')
    .set('Authorization', `Bearer ${token}`)
    .send({ budget: 1000, mode: { $ne: '' } })
    .expect(400);

  await request(app)
    .post('/api/v1/recommendations/simulate')
    .set('Authorization', `Bearer ${token}`)
    .send({ electricityReductionPct: 'not-a-number' })
    .expect(400);
  await request(app)
    .post('/api/v1/recommendations/simulate')
    .set('Authorization', `Bearer ${token}`)
    .send({ solarGenerationKwh: -5 })
    .expect(400);

  await request(app)
    .patch(`/api/v1/recommendations/${rec._id}/status`)
    .set('Authorization', `Bearer ${token}`)
    .send({ status: 'accepted', notes: { bad: 1 } })
    .expect(400);

  // Endpoints where empty/omitted bodies are allowed keep working cleanly
  await request(app).post('/api/v1/calculations/run').set('Authorization', `Bearer ${token}`).expect(200);
  await request(app).post('/api/v1/recommendations/generate').set('Authorization', `Bearer ${token}`).expect(200);
  await request(app).post('/api/v1/recommendations/frontier').set('Authorization', `Bearer ${token}`).expect(200);
  await request(app).post('/api/v1/recommendations/simulate').set('Authorization', `Bearer ${token}`).expect(200);
  await request(app).post(`/api/v1/reports/${report._id}/share`).set('Authorization', `Bearer ${token}`).expect(201);
});

test('multipart upload with duplicated array documentType returns 400 and cleans up uploaded temp file', async () => {
  const { token } = await registerOwner();
  const uploadsDir = path.join(__dirname, '..', 'uploads');
  const beforeFiles = new Set(fs.existsSync(uploadsDir) ? fs.readdirSync(uploadsDir) : []);

  await request(app)
    .post('/api/v1/documents/upload')
    .set('Authorization', `Bearer ${token}`)
    .field('documentType', 'electricity_bill')
    .field('documentType', 'fuel_invoice')
    .attach('file', Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF'), {
      filename: 'test.pdf',
      contentType: 'application/pdf',
    })
    .expect(400);

  const afterFiles = fs.existsSync(uploadsDir) ? fs.readdirSync(uploadsDir) : [];
  assert.deepEqual(afterFiles.filter((f) => !beforeFiles.has(f)), []);
});
