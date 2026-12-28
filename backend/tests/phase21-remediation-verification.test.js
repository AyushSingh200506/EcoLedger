// Phase 2.1 independent verification suite (LocalModel): R10, R14-R20, R22, R26, R29, R31, R35.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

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
const PDFDocument = require('pdfkit');
const pythonClient = require('../src/services/pythonClient');

let calculateLocalBridge = null;
pythonClient.checkPythonHealth = async () => 'ok';
pythonClient.callCarbonCalculate = async (payload) => {
  const results = (payload.activities || []).map((a) => {
    const mapped = {
      _id: a.activityId,
      activityType: a.activityType,
      subType: a.subType,
      fuelType: a.fuelType,
      materialType: a.materialType,
      quantity: a.quantity,
      unit: a.unit,
      reportingPeriodKey: a.reportingPeriod,
    };
    const r = calculateLocalBridge(mapped, payload.emissionFactors || [], payload.region || 'India');
    return {
      ...r,
      emissionFactor: r.emissionFactor
        ? { ...r.emissionFactor, factorId: r.emissionFactor.factorId || null }
        : undefined,
    };
  });
  return { results };
};
pythonClient.callRecommendationsScore = async (payload) => {
  const kwh = Number(payload.monthlyElectricityKwh || 0);
  const gridEf = Number(payload.factors?.gridKgPerKwh ?? 0.675);
  const recs = [];
  if (kwh > 0) {
    const co2 = Number((kwh * 12 * 0.075 * gridEf).toFixed(2));
    recs.push({
      code: 'LED_RETROFIT',
      title: 'LED Lighting Retrofit',
      category: 'efficiency',
      description: 'Lighting upgrade',
      estimatedInvestment: 35000,
      annualCostSavings: 12000,
      annualEmissionReduction: co2,
      paybackMonths: 35,
      roiPct: 34.3,
      feasibilityScore: 95,
      priorityScore: 80,
      group: 'electricity_load',
      reductionFraction: 0.075,
      excludes: [],
      ranges: { paybackMonths: { p10: 25, p50: 35, p90: 48 } },
      probabilityPaybackUnderCap: 0.9,
      assumptionsStatus: 'partly_unverified',
      assumptionDetails: [],
    });
  }
  return {
    recommendations: recs,
    usedDefaults: payload.factors?.gridKgPerKwh == null,
    defaultsUsed: payload.factors?.gridKgPerKwh == null ? ['gridKgPerKwh'] : [],
  };
};

const app = require('../src/app');
const Activity = require('../src/models/Activity');
const Calculation = require('../src/models/Calculation');
const Document = require('../src/models/Document');
const EmissionFactor = require('../src/models/EmissionFactor');
const Investment = require('../src/models/Investment');
const Organization = require('../src/models/Organization');
const Recommendation = require('../src/models/Recommendation');
const Report = require('../src/models/Report');
const User = require('../src/models/User');
const { seedEmissionFactors } = require('../src/services/seedService');
const { recalculatePeriod, getSummaryForPeriod, localCalculateActivity } = require('../src/services/calculationService');
calculateLocalBridge = localCalculateActivity;
const seedFactors = require('../../seed/emission-factors.json');

const REPORTS_DIR = path.join(__dirname, '..', 'generated_reports');

function trackReports(t) {
  const before = new Set(fs.existsSync(REPORTS_DIR) ? fs.readdirSync(REPORTS_DIR) : []);
  t.after(() => {
    if (!fs.existsSync(REPORTS_DIR)) return;
    for (const file of fs.readdirSync(REPORTS_DIR)) {
      if (!before.has(file)) {
        try {
          fs.unlinkSync(path.join(REPORTS_DIR, file));
        } catch {
          // ignore cleanup
        }
      }
    }
  });
}

async function createOrgAndOwner(name = 'P21 Local Org') {
  const org = await Organization.create({ name, production: { monthlyCapacity: 5000 } });
  const user = await User.create({
    organizationId: org._id,
    role: 'owner',
    name: 'Owner',
    email: `${randomUUID()}@example.test`,
    passwordHash: 'unused',
  });
  const token = jwt.sign({ userId: String(user._id) }, process.env.JWT_ACCESS_SECRET);
  return { org, user, token };
}

before(async () => {
  await seedEmissionFactors();
});

test('R10 LocalModel: failed Calculation write retains new activity for recovery and rolls back edits', async (t) => {
  const { org, token } = await createOrgAndOwner('R10 Local Org');
  const created = await request(app)
    .post('/api/v1/activities')
    .set('Authorization', `Bearer ${token}`)
    .send({ activityType: 'electricity', quantity: 3000, unit: 'kWh', reportingPeriodKey: '2026-11' })
    .expect(201);
  assert.equal(created.body.calculation.emissions.value, 2025);

  const stub = t.mock.method(Calculation, 'findOneAndUpdate', async () => {
    throw new Error('Injected calculation write failure');
  });

  // An ambiguous calculation write must not lose its owning activity.
  const failed = await request(app)
    .post('/api/v1/activities')
    .set('Authorization', `Bearer ${token}`)
    .send({ activityType: 'electricity', quantity: 100, unit: 'kWh', reportingPeriodKey: '2026-11' })
    .expect(503);
  assert.equal(failed.body.recoveryRequired, true);
  assert.ok(await Activity.findOne({ _id: failed.body.activityId, organizationId: org._id }).lean());
  assert.equal(await Activity.countDocuments({ organizationId: org._id }), 2);

  // PUT fails cleanly and preserves quantity=3000 & emissions=2025
  await request(app)
    .put(`/api/v1/activities/${created.body.activity._id}`)
    .set('Authorization', `Bearer ${token}`)
    .send({ quantity: 10 })
    .expect(500);
  stub.mock.restore();

  const savedAct = await Activity.findById(created.body.activity._id).lean();
  const savedCalc = await Calculation.findOne({ activityId: created.body.activity._id }).lean();
  assert.equal(savedAct.quantity, 3000);
  assert.equal(savedCalc.emissions.value, 2025);
});

test('R14 LocalModel: report replacement failure cleans up candidate PDF, restores previous active report, and enforces concurrent uniqueness', async (t) => {
  trackReports(t);
  const { org, token } = await createOrgAndOwner('R14 Local Org');
  await request(app)
    .post('/api/v1/activities')
    .set('Authorization', `Bearer ${token}`)
    .send({ activityType: 'electricity', quantity: 1000, unit: 'kWh', reportingPeriodKey: '2026-11' })
    .expect(201);

  const first = await request(app)
    .post('/api/v1/reports/generate')
    .set('Authorization', `Bearer ${token}`)
    .send({ period: '2026-11' })
    .expect(201);
  assert.equal(first.body.filePath, undefined);
  const firstReport = await Report.findById(first.body._id).lean();
  assert.ok(firstReport?.filePath && fs.existsSync(firstReport.filePath));
  const filesBeforeFail = fs.readdirSync(REPORTS_DIR).filter((f) => f.includes('r14-local-org'));

  // Failure at Report.create must remove candidate PDF and restore first report to active
  const createStub = t.mock.method(Report, 'create', async () => {
    throw Object.assign(new Error('Injected Report.create validation failure'), { name: 'ValidationError', status: 500 });
  });
  await request(app)
    .post('/api/v1/reports/generate')
    .set('Authorization', `Bearer ${token}`)
    .send({ period: '2026-11' })
    .expect(500);
  createStub.mock.restore();

  const restored = await Report.findById(first.body._id).lean();
  assert.equal(restored.status, 'active');
  assert.equal(await Report.countDocuments({ organizationId: org._id, reportingPeriod: '2026-11', status: 'active' }), 1);
  const filesAfterFail = fs.readdirSync(REPORTS_DIR).filter((f) => f.includes('r14-local-org'));
  assert.deepEqual(filesAfterFail, filesBeforeFail);

  // Concurrent Report.create barrier: two distinct arrivals -> one 201, one 409, one active report, no orphan file for loser
  const origCreate = Report.create.bind(Report);
  let arrived = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const timeout = setTimeout(release, 2000);
  t.after(() => clearTimeout(timeout));
  const raceStub = t.mock.method(Report, 'create', async function (...args) {
    if (++arrived === 2) release();
    await gate;
    return origCreate(...args);
  });

  const [rA, rB] = await Promise.all([
    request(app).post('/api/v1/reports/generate').set('Authorization', `Bearer ${token}`).send({ period: '2026-11' }),
    request(app).post('/api/v1/reports/generate').set('Authorization', `Bearer ${token}`).send({ period: '2026-11' }),
  ]);
  raceStub.mock.restore();
  assert.equal(arrived, 2);
  assert.deepEqual([rA.status, rB.status].sort(), [201, 409]);
  assert.equal(await Report.countDocuments({ organizationId: org._id, reportingPeriod: '2026-11', status: 'active' }), 1);
  const winner = [rA, rB].find((r) => r.status === 201).body;
  assert.equal(winner.filePath, undefined);
  const winnerRecord = await Report.findById(winner._id).lean();
  assert.ok(winnerRecord?.filePath && fs.existsSync(winnerRecord.filePath));
  const activeFiles = fs.readdirSync(REPORTS_DIR).filter((f) => f.includes('r14-local-org'));
  // Only first (superseded) and winner remain on disk; loser was cleaned up
  assert.equal(activeFiles.length, 2);
});

test('R15 & R16 LocalModel: concurrent recommendation generation preserves previous periods and prevents partial investment writes', async (t) => {
  const { org, token } = await createOrgAndOwner('R15-R16 Local Org');
  await request(app)
    .post('/api/v1/activities')
    .set('Authorization', `Bearer ${token}`)
    .send({ activityType: 'electricity', quantity: 2000, unit: 'kWh', reportingPeriodKey: '2026-11' })
    .expect(201);

  const octRec = await Recommendation.create({
    organizationId: org._id,
    reportingPeriod: '2026-10',
    code: 'LED_RETROFIT',
    title: 'Oct LED',
    category: 'efficiency',
    description: 'Upgrade',
    estimatedInvestment: 35000,
    annualCostSavings: 12000,
    annualEmissionReduction: 500,
    paybackMonths: 35,
    priorityScore: 80,
    status: 'implemented',
  });

  // Synchronize concurrent first-time generation directly at Recommendation.create
  const origRecCreate = Recommendation.create.bind(Recommendation);
  let recArrivals = 0;
  let releaseRec;
  const recGate = new Promise((resolve) => {
    releaseRec = resolve;
  });
  const timer = setTimeout(releaseRec, 2000);
  t.after(() => clearTimeout(timer));
  const recStub = t.mock.method(Recommendation, 'create', async function (...args) {
    if (++recArrivals === 2) releaseRec();
    await recGate;
    return origRecCreate(...args);
  });

  const [gen1, gen2] = await Promise.all([
    request(app).post('/api/v1/recommendations/generate').set('Authorization', `Bearer ${token}`).send({ period: '2026-11' }),
    request(app).post('/api/v1/recommendations/generate').set('Authorization', `Bearer ${token}`).send({ period: '2026-11' }),
  ]);
  recStub.mock.restore();
  assert.equal(recArrivals, 2);
  assert.deepEqual([gen1.status, gen2.status], [200, 200]);
  assert.equal(await Recommendation.countDocuments({ organizationId: org._id, reportingPeriod: '2026-11' }), 1);

  // October record remains completely intact
  const savedOct = await Recommendation.findById(octRec._id).lean();
  assert.equal(savedOct.status, 'implemented');
  assert.equal(savedOct.annualCostSavings, 12000);

  const novRec = await Recommendation.findOne({ organizationId: org._id, reportingPeriod: '2026-11' }).lean();

  // Negative actualInvestment rejected with 400
  await request(app)
    .patch(`/api/v1/recommendations/${novRec._id}/status`)
    .set('Authorization', `Bearer ${token}`)
    .send({ status: 'in_progress', actualInvestment: -50 })
    .expect(400);

  // Accepted sets actualInvestment=0 (does not book estimatedInvestment), implemented preserves 31000 + notes
  const acc = await request(app)
    .patch(`/api/v1/recommendations/${novRec._id}/status`)
    .set('Authorization', `Bearer ${token}`)
    .send({ status: 'accepted' })
    .expect(200);
  assert.equal(acc.body.investment.actualInvestment, 0);

  await request(app)
    .patch(`/api/v1/recommendations/${novRec._id}/status`)
    .set('Authorization', `Bearer ${token}`)
    .send({ status: 'in_progress', actualInvestment: 31000, notes: 'Invoice confirmed' })
    .expect(200);
  const impl = await request(app)
    .patch(`/api/v1/recommendations/${novRec._id}/status`)
    .set('Authorization', `Bearer ${token}`)
    .send({ status: 'implemented' })
    .expect(200);
  assert.equal(impl.body.investment.actualInvestment, 31000);
  assert.equal(impl.body.investment.notes, 'Invoice confirmed');

  // Investment failure rolls back Recommendation.status
  const invStub = t.mock.method(Investment, 'findOneAndUpdate', async () => {
    throw new Error('Injected investment DB failure');
  });
  await request(app)
    .patch(`/api/v1/recommendations/${novRec._id}/status`)
    .set('Authorization', `Bearer ${token}`)
    .send({ status: 'dismissed' })
    .expect(500);
  invStub.mock.restore();
  assert.equal((await Recommendation.findById(novRec._id).lean()).status, 'implemented');

  // Clean dismissal cancels investment
  await request(app)
    .patch(`/api/v1/recommendations/${novRec._id}/status`)
    .set('Authorization', `Bearer ${token}`)
    .send({ status: 'dismissed' })
    .expect(200);
  assert.equal((await Investment.findOne({ recommendationId: novRec._id }).lean()).status, 'cancelled');
});

test('R17, R18, R19, R20 LocalModel: factor candidate pre-validation, single active partial index, and calculation revision snapshots', async (t) => {
  const { org, token } = await createOrgAndOwner('R17-R20 Local Org');
  const code = 'LOCAL_REV_TEST';
  const base = { ...seedFactors[0], code, subType: 'local_rev_grid', value: 0.675 };
  await seedEmissionFactors([base]);

  // Candidate validation failure (invalid scope / conflicting status) rejects BEFORE touching active factor
  const activeBefore = await EmissionFactor.findOne({ code, status: 'active' }).lean();
  await assert.rejects(seedEmissionFactors([{ ...base, scope: 1 }]), /scope/i);
  await assert.rejects(seedEmissionFactors([{ ...base, sourceStatus: 'TODO_VERIFY' }]), /status|verification/i);
  assert.equal((await EmissionFactor.findOne({ code, status: 'active' }).lean())._id, activeBefore._id);

  // Storage failure during replacement rolls active factor back
  const efCreateStub = t.mock.method(EmissionFactor, 'create', async () => {
    throw new Error('Injected EF create error');
  });
  await assert.rejects(seedEmissionFactors([{ ...base, value: 0.5 }]), /Injected EF/);
  efCreateStub.mock.restore();
  assert.equal(await EmissionFactor.countDocuments({ code, status: 'active' }), 1);

  // Partial unique active index prevents inserting second active factor directly
  await assert.rejects(
    EmissionFactor.create({ ...base, version: 99, status: 'active' }),
    { code: 11000 }
  );

  // Calculation history retains original 0.675 snapshot after revision to 0.4
  const actRes = await request(app)
    .post('/api/v1/activities')
    .set('Authorization', `Bearer ${token}`)
    .send({ activityType: 'electricity', subType: base.subType, quantity: 1000, unit: 'kWh', reportingPeriodKey: '2026-11' })
    .expect(201);
  assert.equal(actRes.body.calculation.emissions.value, 675);

  await seedEmissionFactors([{ ...base, value: 0.4 }]);
  await recalculatePeriod(org._id, '2026-11', { recalculate: true, fallbackToLocal: true });

  const calc = await Calculation.findOne({ activityId: actRes.body.activity._id }).lean();
  assert.equal(calc.emissions.value, 400);
  assert.equal(calc.revisions.length, 1);
  assert.equal(calc.revisions[0].emissionFactor.value, 0.675);
  const summary = await getSummaryForPeriod(org._id, '2026-11');
  assert.equal(summary.total, 400);
});

test('R26, R31, R35 LocalModel: historical recommendation factor fallback, petrol confirmation classification, and mass-unit confirm workflow', async () => {
  const { org, user, token } = await createOrgAndOwner('R26-R31-R35 Local Org');

  // R26: Historical period 2024-04 with active 2022 (0.42) and 2025 (0.85) factors must pick earlier 2022 factor in BOTH ledger & recommendations
  await seedEmissionFactors([
    { ...seedFactors[0], code: 'HIST_2022', subType: 'hist_grid', value: 0.42, reportingYear: 2022, validFrom: '2022-01-01T00:00:00.000Z', validTo: '2022-12-31T23:59:59.000Z' },
    { ...seedFactors[0], code: 'HIST_2025', subType: 'hist_grid', value: 0.85, reportingYear: 2025, validFrom: '2025-01-01T00:00:00.000Z', validTo: '2025-12-31T23:59:59.000Z' },
  ]);
  const histAct = await request(app)
    .post('/api/v1/activities')
    .set('Authorization', `Bearer ${token}`)
    .send({ activityType: 'electricity', subType: 'hist_grid', quantity: 1000, unit: 'kWh', reportingPeriodKey: '2024-04' })
    .expect(201);
  assert.equal(histAct.body.calculation.emissionFactor.value, 0.42);
  const histRecs = await request(app)
    .post('/api/v1/recommendations/generate')
    .set('Authorization', `Bearer ${token}`)
    .send({ period: '2024-04' })
    .expect(200);
  // Expect 1000 * 12 * 0.075 * 0.42 = 378
  assert.equal(histRecs.body[0].annualEmissionReduction, 378);

  // R31: Document confirmation for petrol without explicit extracted category defaults to mobile_combustion; explicit stationary_combustion preserved
  const petrolDoc = await Document.create({
    organizationId: org._id,
    uploadedBy: user._id,
    processingStatus: 'completed',
    verificationStatus: 'pending',
    file: { fileHash: randomUUID(), storageKey: randomUUID(), originalName: 'petrol.pdf', mimeType: 'application/pdf' },
    extractedData: { activityType: 'fuel', fuelType: 'petrol', subType: 'petrol', quantity: 20, unit: 'litre', billingMonth: '2026-11', invoiceNumber: 'PET-1' },
  });
  const petrolConf = await request(app)
    .patch(`/api/v1/documents/${petrolDoc._id}/confirm`)
    .set('Authorization', `Bearer ${token}`)
    .send({ activityType: 'fuel', fuelType: 'petrol', subType: 'petrol', quantity: 20, unit: 'litre', reportingPeriodKey: '2026-11', invoiceNumber: 'PET-1' })
    .expect(200);
  assert.equal(petrolConf.body.activity.category, 'mobile_combustion');

  const stationaryPetrol = await request(app)
    .post('/api/v1/activities')
    .set('Authorization', `Bearer ${token}`)
    .send({ activityType: 'fuel', fuelType: 'petrol', category: 'stationary_combustion', quantity: 10, unit: 'litre', reportingPeriodKey: '2026-11', invoiceNumber: 'PET-STAT-1' })
    .expect(201);
  assert.equal(stationaryPetrol.body.activity.category, 'stationary_combustion');

  // R35: Full mass-unit confirmation workflow (500 g steel & 2 tonne LPG) reaches normalized calculation & summary
  const steelDoc = await Document.create({
    organizationId: org._id,
    uploadedBy: user._id,
    processingStatus: 'completed',
    verificationStatus: 'pending',
    file: { fileHash: randomUUID(), storageKey: randomUUID(), originalName: 'steel-grams.pdf', mimeType: 'application/pdf' },
    extractedData: { activityType: 'purchased_material', materialType: 'steel', subType: 'steel', quantity: 500, unit: 'g', billingMonth: '2026-08', invoiceNumber: 'R35-STEEL-1' },
  });
  const steelConf = await request(app)
    .patch(`/api/v1/documents/${steelDoc._id}/confirm`)
    .set('Authorization', `Bearer ${token}`)
    .send({ activityType: 'purchased_material', materialType: 'steel', subType: 'steel', quantity: 500, unit: 'g', reportingPeriodKey: '2026-08', invoiceNumber: 'R35-STEEL-1' })
    .expect(200);
  assert.equal(steelConf.body.activity.unit, 'g');
  // 0.5 kg * 1.85 kgCO2e/kg = 0.925 kg -> summary 0.93 kg
  const steelCalc = await Calculation.findOne({ activityId: steelConf.body.activity._id }).lean();
  assert.equal(steelCalc.normalizedQuantity, 0.5);
  assert.equal(steelCalc.normalizedUnit, 'kg');
  assert.equal(steelCalc.emissions.value, 0.925);

  const lpgAct = await request(app)
    .post('/api/v1/activities')
    .set('Authorization', `Bearer ${token}`)
    .send({ activityType: 'fuel', fuelType: 'lpg', quantity: 2, unit: 'tonne', reportingPeriodKey: '2026-08', invoiceNumber: 'R35-LPG-1' })
    .expect(201);
  assert.equal(lpgAct.body.calculation.normalizedQuantity, 2000);
  assert.equal(lpgAct.body.calculation.emissions.value, 5960);

  // Also check R22: enrichCalculationFactor in GET /activities/:id never promotes missing status to verified
  const noStatusAct = await Activity.create({
    organizationId: org._id,
    activityType: 'electricity',
    quantity: 10,
    unit: 'kWh',
    reportingPeriodKey: '2026-05',
    createdBy: user._id,
  });
  await Calculation.create({
    organizationId: org._id,
    activityId: noStatusAct._id,
    status: 'calculated',
    scope: 2,
    activityQuantity: 10,
    activityUnit: 'kWh',
    emissions: { value: 6.75, unit: 'kgCO2e' },
    emissionFactor: { code: 'UNKNOWN_FACTOR', value: 0.675, unit: 'kgCO2e/kWh' },
    dataQuality: 'estimated',
    reportingPeriod: '2026-05',
  });
  const gotNoStatus = await request(app)
    .get(`/api/v1/activities/${noStatusAct._id}`)
    .set('Authorization', `Bearer ${token}`)
    .expect(200);
  assert.equal(gotNoStatus.body.calculation.emissionFactor.verificationStatus, 'TODO_VERIFY');
  assert.equal(gotNoStatus.body.calculation.emissionFactor.unverified, true);
});
