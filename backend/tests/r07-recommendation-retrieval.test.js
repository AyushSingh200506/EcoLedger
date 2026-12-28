// Focused R07 (H23) coverage uses in-memory models and never persists test data.
const { test, before } = require('node:test');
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
const jwt = require('jsonwebtoken');
const pythonClient = require('../src/services/pythonClient');

let scoreCalls = 0;
pythonClient.callRecommendationsScore = async () => {
  scoreCalls += 1;
  return {
    recommendations: [
      {
        code: 'LED_RETROFIT',
        title: 'LED Retrofit',
        category: 'energy_efficiency',
        description: 'Replace legacy lighting.',
        estimatedInvestment: 50000,
        annualCostSavings: 22000,
        annualEmissionReduction: 1200,
        paybackMonths: 27.3,
        priorityScore: 90,
      },
    ],
  };
};

const app = require('../src/app');
const Activity = require('../src/models/Activity');
const Calculation = require('../src/models/Calculation');
const Organization = require('../src/models/Organization');
const Recommendation = require('../src/models/Recommendation');
const User = require('../src/models/User');

let orgA, orgB, ownerA, viewerA, ownerB;

async function member(org, role) {
  const user = await User.create({
    organizationId: org._id,
    role,
    name: role,
    email: randomUUID() + '@example.test',
    passwordHash: 'unused',
  });
  return jwt.sign({ userId: String(user._id) }, process.env.JWT_ACCESS_SECRET);
}

async function seedCalculatedPeriod(orgId, period) {
  const act = await Activity.create({
    organizationId: orgId,
    activityType: 'electricity',
    category: 'purchased_electricity',
    subType: 'grid',
    quantity: 3000,
    unit: 'kWh',
    reportingPeriodKey: period,
    verificationStatus: 'verified',
  });
  await Calculation.create({
    organizationId: orgId,
    activityId: act._id,
    status: 'calculated',
    scope: 2,
    activityQuantity: 3000,
    activityUnit: 'kWh',
    normalizedQuantity: 3000,
    normalizedUnit: 'kWh',
    emissions: { value: 2025, unit: 'kgCO2e' },
    reportingPeriod: period,
  });
}

before(async () => {
  orgA = await Organization.create({ name: 'R07 Org A' });
  orgB = await Organization.create({ name: 'R07 Org B' });
  ownerA = await member(orgA, 'owner');
  viewerA = await member(orgA, 'viewer');
  ownerB = await member(orgB, 'owner');
});

test('viewer GET /recommendations?period=... does not mutate stored recommendation IDs, periods, statuses or savings', async () => {
  await seedCalculatedPeriod(orgA._id, '2026-11');
  const existing = await Recommendation.create({
    organizationId: orgA._id,
    code: 'LED_RETROFIT',
    title: 'Prior LED Plan',
    category: 'energy_efficiency',
    description: 'Upgrade shop floor lights.',
    estimatedInvestment: 35000,
    annualCostSavings: 10000,
    annualEmissionReduction: 300,
    paybackMonths: 42,
    priorityScore: 80,
    status: 'implemented',
    reportingPeriod: '2026-10',
  });

  const beforeScoreCalls = scoreCalls;
  const res = await request(app)
    .get('/api/v1/recommendations?period=2026-11')
    .set('Authorization', `Bearer ${viewerA}`)
    .expect(200);

  assert.deepEqual(res.body, []);
  assert.equal(scoreCalls, beforeScoreCalls);

  const rows = await Recommendation.find({ organizationId: orgA._id }).lean();
  assert.equal(rows.length, 1);
  assert.equal(String(rows[0]._id), String(existing._id));
  assert.equal(rows[0].reportingPeriod, '2026-10');
  assert.equal(rows[0].status, 'implemented');
  assert.equal(rows[0].annualCostSavings, 10000);
});

test('viewer GET /recommendations, /:id and /investments/all perform zero mutations', async () => {
  const freshOrg = await Organization.create({ name: 'R07 Empty Viewer Org' });
  const freshViewer = await member(freshOrg, 'viewer');
  await seedCalculatedPeriod(freshOrg._id, '2026-11');

  const beforeScoreCalls = scoreCalls;
  const res = await request(app)
    .get('/api/v1/recommendations')
    .set('Authorization', `Bearer ${freshViewer}`)
    .expect(200);

  assert.deepEqual(res.body, []);
  await request(app)
    .get('/api/v1/recommendations/investments/all')
    .set('Authorization', `Bearer ${freshViewer}`)
    .expect(200);
  assert.equal(scoreCalls, beforeScoreCalls);
  assert.equal(await Recommendation.countDocuments({ organizationId: freshOrg._id }), 0);

  const stored = await Recommendation.create({
    organizationId: freshOrg._id,
    code: 'VIEWER_READ',
    title: 'Viewer Visible Rec',
    category: 'energy_efficiency',
    description: 'Read only check',
    estimatedInvestment: 20000,
    annualCostSavings: 8000,
    annualEmissionReduction: 500,
    paybackMonths: 30,
    priorityScore: 75,
    status: 'accepted',
    reportingPeriod: '2026-10',
  });
  const detail = await request(app)
    .get(`/api/v1/recommendations/${stored._id}`)
    .set('Authorization', `Bearer ${freshViewer}`)
    .expect(200);
  assert.equal(String(detail.body._id), String(stored._id));
  assert.equal(scoreCalls, beforeScoreCalls);
});

test('owner and manager unscoped GET /recommendations is strictly read-only when empty and non-empty', async () => {
  const freshOrg = await Organization.create({ name: 'R07 Unscoped Writer Org' });
  const freshOwner = await member(freshOrg, 'owner');
  const freshManager = await member(freshOrg, 'manager');
  await seedCalculatedPeriod(freshOrg._id, '2026-11');

  const beforeScoreCalls = scoreCalls;

  const emptyOwner = await request(app)
    .get('/api/v1/recommendations')
    .set('Authorization', `Bearer ${freshOwner}`)
    .expect(200);
  assert.deepEqual(emptyOwner.body, []);

  const emptyManager = await request(app)
    .get('/api/v1/recommendations')
    .set('Authorization', `Bearer ${freshManager}`)
    .expect(200);
  assert.deepEqual(emptyManager.body, []);

  assert.equal(scoreCalls, beforeScoreCalls);
  assert.equal(await Recommendation.countDocuments({ organizationId: freshOrg._id }), 0);

  const existing = await Recommendation.create({
    organizationId: freshOrg._id,
    code: 'EXISTING_ONLY',
    title: 'Existing Measure',
    category: 'energy_efficiency',
    description: 'Must stay untouched across writer GETs',
    estimatedInvestment: 18000,
    annualCostSavings: 7000,
    annualEmissionReduction: 350,
    paybackMonths: 31,
    priorityScore: 82,
    status: 'dismissed',
    reportingPeriod: '2026-10',
  });

  const nonEmptyOwner = await request(app)
    .get('/api/v1/recommendations')
    .set('Authorization', `Bearer ${freshOwner}`)
    .expect(200);
  assert.equal(nonEmptyOwner.body.length, 1);
  assert.equal(String(nonEmptyOwner.body[0]._id), String(existing._id));

  const nonEmptyManager = await request(app)
    .get('/api/v1/recommendations')
    .set('Authorization', `Bearer ${freshManager}`)
    .expect(200);
  assert.equal(nonEmptyManager.body.length, 1);
  assert.equal(String(nonEmptyManager.body[0]._id), String(existing._id));

  assert.equal(scoreCalls, beforeScoreCalls);
  const rows = await Recommendation.find({ organizationId: freshOrg._id }).lean();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].status, 'dismissed');
  assert.equal(rows[0].reportingPeriod, '2026-10');
  assert.equal(rows[0].annualCostSavings, 7000);
});

test('owner GET /recommendations?period=... is read-only and does not regenerate across periods; POST /generate requires writer', async () => {
  const freshOrg = await Organization.create({ name: 'R07 Scoped Read Org' });
  const freshOwner = await member(freshOrg, 'owner');
  const freshViewer = await member(freshOrg, 'viewer');
  await seedCalculatedPeriod(freshOrg._id, '2026-11');
  const octRec = await Recommendation.create({
    organizationId: freshOrg._id,
    code: 'OLD_CODE',
    title: 'October Rec',
    category: 'energy_efficiency',
    description: 'October action',
    estimatedInvestment: 15000,
    annualCostSavings: 6000,
    annualEmissionReduction: 200,
    paybackMonths: 30,
    priorityScore: 70,
    status: 'suggested',
    reportingPeriod: '2026-10',
  });

  const beforeScoreCalls = scoreCalls;
  const getNov = await request(app)
    .get('/api/v1/recommendations?period=2026-11')
    .set('Authorization', `Bearer ${freshOwner}`)
    .expect(200);

  assert.deepEqual(getNov.body, []);
  assert.equal(scoreCalls, beforeScoreCalls);

  const stillOct = await Recommendation.find({ organizationId: freshOrg._id }).lean();
  assert.deepEqual(stillOct.map((r) => String(r._id)), [String(octRec._id)]);

  await request(app)
    .post('/api/v1/recommendations/generate')
    .set('Authorization', `Bearer ${freshViewer}`)
    .send({ period: '2026-11' })
    .expect(403);

  const genRes = await request(app)
    .post('/api/v1/recommendations/generate')
    .set('Authorization', `Bearer ${freshOwner}`)
    .send({ period: '2026-11' })
    .expect(200);

  assert.equal(genRes.body.length, 1);
  assert.equal(genRes.body[0].reportingPeriod, '2026-11');
});

test('recommendation GET routes remain tenant-isolated across organizations', async () => {
  const recA = await Recommendation.create({
    organizationId: orgA._id,
    code: 'TENANT_ONLY',
    title: 'Org A Recommendation',
    category: 'energy_efficiency',
    description: 'Private to Org A',
    estimatedInvestment: 20000,
    annualCostSavings: 8000,
    annualEmissionReduction: 400,
    paybackMonths: 30,
    priorityScore: 75,
    status: 'suggested',
    reportingPeriod: '2026-11',
  });

  const listB = await request(app)
    .get('/api/v1/recommendations?period=2026-11')
    .set('Authorization', `Bearer ${ownerB}`)
    .expect(200);
  assert.deepEqual(listB.body, []);

  await request(app)
    .get(`/api/v1/recommendations/${recA._id}`)
    .set('Authorization', `Bearer ${ownerB}`)
    .expect(404);
});
