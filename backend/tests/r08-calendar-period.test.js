// Focused R08 (H7, H8) coverage uses in-memory models and never persists test data.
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
const calculationService = require('../src/services/calculationService');

const realGetPeriodBoundsUtc = calculationService.getPeriodBoundsUtc;
const realLocalCalculateActivity = calculationService.localCalculateActivity;
calculationService.runCalculations = async () => ({ status: 'test' });

const app = require('../src/app');
const Activity = require('../src/models/Activity');
const Calculation = require('../src/models/Calculation');
const Document = require('../src/models/Document');
const Organization = require('../src/models/Organization');
const PassportLink = require('../src/models/PassportLink');
const Recommendation = require('../src/models/Recommendation');
const Report = require('../src/models/Report');
const User = require('../src/models/User');
const { parsePeriodParam, isValidCalendarPeriod } = require('../src/utils/validation');

let org, owner;

before(async () => {
  org = await Organization.create({ name: 'R08 Test Org' });
  const user = await User.create({
    organizationId: org._id,
    role: 'owner',
    name: 'Owner',
    email: randomUUID() + '@example.test',
    passwordHash: 'unused',
  });
  owner = jwt.sign({ userId: String(user._id) }, process.env.JWT_ACCESS_SECRET);
});

test('validation helpers standardize trimming, accept 01 and 12, and reject 00/13/whitespace-only/internal space', () => {
  for (const [raw, expected] of [
    ['2026-01', '2026-01'],
    ['2026-12', '2026-12'],
    [' 2026-01 ', '2026-01'],
    [' 2026-12 ', '2026-12'],
  ]) {
    assert.equal(isValidCalendarPeriod(raw), true);
    assert.equal(parsePeriodParam(raw), expected);
  }
  assert.equal(parsePeriodParam(''), null);
  assert.equal(parsePeriodParam(undefined), null);
  assert.equal(parsePeriodParam(null), null);

  for (const invalid of ['2026-00', '2026-13', '2026-99', '2026-1', '   ', '2026- 11']) {
    assert.equal(isValidCalendarPeriod(invalid), false);
    assert.throws(() => parsePeriodParam(invalid), {
      status: 400,
      message: 'period must be in YYYY-MM format (month 01-12)',
    });
  }
  assert.throws(() => parsePeriodParam({ $ne: '2026-11' }), { status: 400 });
});

for (const invalid of ['2026-00', '2026-13', '   ', '2026- 11']) {
  test(`API endpoints return descriptive 400 for invalid calendar period ${JSON.stringify(invalid)}`, async () => {
    const q = encodeURIComponent(invalid);

    const actRes = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${owner}`)
      .send({ activityType: 'electricity', quantity: 100, unit: 'kWh', reportingPeriodKey: invalid })
      .expect(400);
    assert.equal(actRes.body.error, 'reportingPeriodKey must be in YYYY-MM format (month 01-12)');

    const actListRes = await request(app)
      .get(`/api/v1/activities?period=${q}`)
      .set('Authorization', `Bearer ${owner}`)
      .expect(400);
    assert.equal(actListRes.body.error, 'period must be in YYYY-MM format (month 01-12)');

    const orgRes = await request(app)
      .put('/api/v1/organizations/me')
      .set('Authorization', `Bearer ${owner}`)
      .send({ periodProduction: { period: invalid, unitsProduced: 500 } })
      .expect(400);
    assert.equal(orgRes.body.error, 'periodProduction.period must be in YYYY-MM format (month 01-12)');

    for (const pathUrl of [
      `/api/v1/calculations/summary?period=${q}`,
      `/api/v1/calculations/breakdown?period=${q}`,
      `/api/v1/calculations/intensity?period=${q}`,
      `/api/v1/reports/preview?period=${q}`,
      `/api/v1/recommendations?period=${q}`,
    ]) {
      const r = await request(app)
        .get(pathUrl)
        .set('Authorization', `Bearer ${owner}`)
        .expect(400);
      assert.equal(r.body.error, 'period must be in YYYY-MM format (month 01-12)');
    }

    for (const postUrl of [
      '/api/v1/reports/generate',
      '/api/v1/recommendations/generate',
      '/api/v1/recommendations/optimize',
      '/api/v1/recommendations/frontier',
      '/api/v1/recommendations/simulate',
    ]) {
      const payload = postUrl.endsWith('/optimize') ? { budget: 50000, period: invalid } : { period: invalid };
      const r = await request(app)
        .post(postUrl)
        .set('Authorization', `Bearer ${owner}`)
        .send(payload)
        .expect(400);
      assert.equal(r.body.error, 'period must be in YYYY-MM format (month 01-12)');
    }

    const doc = await Document.create({
      organizationId: org._id,
      processingStatus: 'completed',
      file: { fileHash: randomUUID(), storageKey: randomUUID(), originalName: 'inv.pdf', mimeType: 'application/pdf' },
    });
    const docRes = await request(app)
      .patch(`/api/v1/documents/${doc._id}/confirm`)
      .set('Authorization', `Bearer ${owner}`)
      .send({ activityType: 'electricity', quantity: 100, unit: 'kWh', reportingPeriodKey: invalid })
      .expect(400);
    assert.equal(docRes.body.error, 'reportingPeriodKey must be in YYYY-MM format (month 01-12)');
  });
}

for (const [input, expected] of [
  ['2026-01', '2026-01'],
  ['2026-12', '2026-12'],
  [' 2026-01 ', '2026-01'],
  [' 2026-12 ', '2026-12'],
]) {
  test(`API accepts and trims canonical boundary calendar month ${JSON.stringify(input)}`, async () => {
    const createRes = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${owner}`)
      .send({ activityType: 'electricity', quantity: 100, unit: 'kWh', reportingPeriodKey: input })
      .expect(201);
    assert.equal(createRes.body.activity.reportingPeriodKey, expected);

    await request(app)
      .put(`/api/v1/activities/${createRes.body.activity._id}`)
      .set('Authorization', `Bearer ${owner}`)
      .send({ reportingPeriodKey: input })
      .expect(200);

    const orgRes = await request(app)
      .put('/api/v1/organizations/me')
      .set('Authorization', `Bearer ${owner}`)
      .send({ periodProduction: { period: input, unitsProduced: 1000 } })
      .expect(200);
    assert.ok(orgRes.body.monthlyProduction.some((p) => p.period === expected));
  });
}

test('PUT /activities/:id returns descriptive 400 for invalid calendar month 2026-13', async () => {
  const act = await Activity.create({
    organizationId: org._id,
    activityType: 'electricity',
    quantity: 50,
    unit: 'kWh',
    reportingPeriodKey: '2026-01',
  });
  const res = await request(app)
    .put(`/api/v1/activities/${act._id}`)
    .set('Authorization', `Bearer ${owner}`)
    .send({ reportingPeriodKey: '2026-13' })
    .expect(400);
  assert.equal(res.body.error, 'reportingPeriodKey must be in YYYY-MM format (month 01-12)');
});

test('LocalModel preserves optional null Recommendation.reportingPeriod and trims surrounding whitespace', async () => {
  const nullRec = await Recommendation.create({
    organizationId: org._id,
    code: 'NULL_PERIOD',
    title: 'Optional Null Period',
    category: 'energy_efficiency',
    description: 'Allowed null reportingPeriod',
    estimatedInvestment: 100,
    annualCostSavings: 50,
    annualEmissionReduction: 10,
    paybackMonths: 24,
    priorityScore: 10,
    reportingPeriod: null,
  });
  assert.equal(nullRec.reportingPeriod, null);

  const trimmedRec = await Recommendation.create({
    organizationId: org._id,
    code: 'TRIM_PERIOD',
    title: 'Trimmed Period',
    category: 'energy_efficiency',
    description: 'Trimmed reportingPeriod',
    estimatedInvestment: 100,
    annualCostSavings: 50,
    annualEmissionReduction: 10,
    paybackMonths: 24,
    priorityScore: 10,
    reportingPeriod: ' 2026-12 ',
  });
  assert.equal(trimmedRec.reportingPeriod, '2026-12');

  const trimmedAct = await Activity.create({
    organizationId: org._id,
    activityType: 'electricity',
    quantity: 10,
    unit: 'kWh',
    reportingPeriodKey: ' 2026-01 ',
  });
  assert.equal(trimmedAct.reportingPeriodKey, '2026-01');
});

for (const invalid of ['2026-00', '2026-13', '   ', '2026- 11']) {
  test(`LocalModel layer rejects invalid calendar month ${JSON.stringify(invalid)}`, async () => {
    await assert.rejects(
      Activity.create({
        organizationId: org._id,
        activityType: 'electricity',
        quantity: 10,
        unit: 'kWh',
        reportingPeriodKey: invalid,
      })
    );

    await assert.rejects(
      Calculation.create({
        organizationId: org._id,
        activityId: randomUUID(),
        activityQuantity: 10,
        activityUnit: 'kWh',
        reportingPeriod: invalid,
      })
    );

    await assert.rejects(
      Report.create({
        organizationId: org._id,
        reportingPeriod: invalid,
        title: 'Bad Period Report',
        totalEmissions: 0,
        filePath: 'bad.pdf',
        fileUrl: '/bad.pdf',
      })
    );

    await assert.rejects(
      PassportLink.create({
        token: randomUUID(),
        organizationId: org._id,
        reportId: randomUUID(),
        reportingPeriod: invalid,
        expiresAt: new Date(Date.now() + 86400000),
      })
    );

    await assert.rejects(
      Recommendation.create({
        organizationId: org._id,
        code: 'BAD_PERIOD',
        title: 'Bad',
        category: 'energy_efficiency',
        description: 'Invalid period',
        estimatedInvestment: 100,
        annualCostSavings: 50,
        annualEmissionReduction: 10,
        paybackMonths: 24,
        priorityScore: 10,
        reportingPeriod: invalid,
      })
    );

    await assert.rejects(
      Organization.create({
        name: 'Bad MonthlyProd Org',
        monthlyProduction: [{ period: invalid, unitsProduced: 100 }],
      })
    );
  });
}

test('Node calculationService bounds and local calculation reject invalid calendar months without rollover', () => {
  assert.deepEqual(realGetPeriodBoundsUtc('2026-13'), { start: null, end: null, year: null });
  assert.deepEqual(realGetPeriodBoundsUtc('2026-00'), { start: null, end: null, year: null });

  const janBounds = realGetPeriodBoundsUtc(' 2026-01 ');
  const decBounds = realGetPeriodBoundsUtc('2026-12');
  assert.equal(janBounds.year, 2026);
  assert.equal(decBounds.start.toISOString(), '2026-12-01T00:00:00.000Z');
  assert.equal(decBounds.end.toISOString(), '2026-12-31T23:59:59.000Z');

  const factor = {
    _id: 'f1',
    code: 'IN_GRID',
    activityType: 'electricity',
    subType: 'grid',
    name: 'Grid',
    region: 'India',
    value: 0.675,
    unit: 'kgCO2e/kWh',
    expectedActivityUnit: 'kWh',
    scope: 2,
    reportingYear: 2026,
    version: 1,
  };
  for (const invalid of ['2026-00', '2026-13', '   ']) {
    const res = realLocalCalculateActivity(
      { _id: 'a1', activityType: 'electricity', quantity: 100, unit: 'kWh', reportingPeriodKey: invalid },
      [factor]
    );
    assert.equal(res.status, 'rejected_invalid_input');
    assert.equal(res.emissionsValue, 0);
  }
});
