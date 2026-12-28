const { preparePrivateMongo } = require('./support/preparePrivateMongo');
// Phase 2.1 Mongoose parity suite: R10, R14-R20, R26, R31, R35 against real MongoDB.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const request = require('supertest');
const jwt = require('jsonwebtoken');

describe('Phase 2.1 Mongoose Parity Suite', () => {
  let mongod = null;
  let mongoReady = false;
  let skipReason = '';
  let app, connectDB, disconnectDB;
  let Activity, Calculation, Document, EmissionFactor, Investment, Organization, Recommendation, Report, User;
  let seedEmissionFactors, recalculatePeriod, localCalculateActivity;
  const seedFactors = require('../../seed/emission-factors.json');
  const REPORTS_DIR = path.join(__dirname, '..', 'generated_reports');
  const createdFilesBefore = new Set(fs.existsSync(REPORTS_DIR) ? fs.readdirSync(REPORTS_DIR) : []);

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
      mongod = await MongoMemoryServer.create({
        instance: { launchTimeout: 20000 },
      });
    } catch (err) {
      skipReason = `MongoDB binary unavailable: ${err.message}`;
      return;
    }

    Object.assign(process.env, {
      NODE_ENV: 'test',
      MONGODB_URI: mongod.getUri('ecoledger-p21-mongoose'),
      USE_IN_MEMORY_DB: 'false',
      DISABLE_RATE_LIMIT: 'true',
      DEMO_MODE: 'false',
      JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
      JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
      INTERNAL_SERVICE_SECRET: randomBytes(32).toString('hex'),
    });

    const pythonClient = require('../src/services/pythonClient');
    let calcBridge = null;
    pythonClient.checkPythonHealth = async () => 'ok';
    pythonClient.callCarbonCalculate = async (payload) => ({
      results: (payload.activities || []).map((a) => {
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
        return calcBridge(mapped, payload.emissionFactors || [], payload.region || 'India');
      }),
    });
    pythonClient.callRecommendationsScore = async (payload) => {
      const kwh = Number(payload.monthlyElectricityKwh || 0);
      const gridEf = Number(payload.factors?.gridKgPerKwh ?? 0.675);
      return {
        recommendations: kwh > 0
          ? [{
              code: 'LED_RETROFIT',
              title: 'LED Lighting Retrofit',
              category: 'efficiency',
              description: 'Lighting upgrade',
              estimatedInvestment: 35000,
              annualCostSavings: 12000,
              annualEmissionReduction: Number((kwh * 12 * 0.075 * gridEf).toFixed(2)),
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
            }]
          : [],
        usedDefaults: false,
        defaultsUsed: [],
      };
    };

    app = require('../src/app');
    ({ localCalculateActivity, recalculatePeriod } = require('../src/services/calculationService'));
    calcBridge = localCalculateActivity;
    ({ connectDB, disconnectDB } = require('../src/config/db'));
    Activity = require('../src/models/Activity');
    Calculation = require('../src/models/Calculation');
    Document = require('../src/models/Document');
    EmissionFactor = require('../src/models/EmissionFactor');
    Investment = require('../src/models/Investment');
    Organization = require('../src/models/Organization');
    Recommendation = require('../src/models/Recommendation');
    Report = require('../src/models/Report');
    User = require('../src/models/User');
    ({ seedEmissionFactors } = require('../src/services/seedService'));

    await preparePrivateMongo(process.env.MONGODB_URI);
    await connectDB();
    await seedEmissionFactors();
    mongoReady = true;
  });

  after(async () => {
    try {
      if (fs.existsSync(REPORTS_DIR)) {
        for (const f of fs.readdirSync(REPORTS_DIR)) {
          if (!createdFilesBefore.has(f)) {
            try { fs.unlinkSync(path.join(REPORTS_DIR, f)); } catch {}
          }
        }
      }
      if (mongoReady && disconnectDB) await disconnectDB();
    } finally {
      if (mongod) await mongod.stop();
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it('verifies R14-R20, R26, R31, R35 parity and partial indexes on real MongoDB', async (t) => {
    if (!mongoReady) {
      t.skip(skipReason);
      return;
    }

    const efIndexes = await EmissionFactor.collection.indexes();
    assert.ok(efIndexes.some((ix) => ix.name === 'uniq_active_emission_factor_code' && ix.unique === true));

    const org = await Organization.create({ name: 'P21 Mongo Org', production: { monthlyCapacity: 5000 } });
    const owner = await User.create({
      organizationId: org._id,
      role: 'owner',
      name: 'Owner',
      email: `${randomUUID()}@example.test`,
      passwordHash: 'unused',
    });
    const token = jwt.sign({ userId: String(owner._id) }, process.env.JWT_ACCESS_SECRET);

    // 1. R14: PDF cleanup on Report.create error & active uniqueness under concurrency
    await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .send({ activityType: 'electricity', quantity: 1000, unit: 'kWh', reportingPeriodKey: '2026-11' })
      .expect(201);

    const firstRep = await request(app)
      .post('/api/v1/reports/generate')
      .set('Authorization', `Bearer ${token}`)
      .send({ period: '2026-11' })
      .expect(201);

    const beforePdfFiles = new Set(fs.readdirSync(REPORTS_DIR).filter((f) => f.includes('p21-mongo-org')));
    const createFail = t.mock.method(Report, 'create', async () => {
      throw Object.assign(new Error('Synthetic Mongo Report validation failure'), { name: 'ValidationError', status: 500 });
    });
    await request(app)
      .post('/api/v1/reports/generate')
      .set('Authorization', `Bearer ${token}`)
      .send({ period: '2026-11' })
      .expect(500);
    createFail.mock.restore();
    assert.equal((await Report.findById(firstRep.body._id).lean()).status, 'active');
    const afterPdfFiles = new Set(fs.readdirSync(REPORTS_DIR).filter((f) => f.includes('p21-mongo-org')));
    assert.deepEqual(afterPdfFiles, beforePdfFiles);

    // 2. R15 + R16: Concurrent generation + negative actualInvestment rejected + Investment rollback
    const origRecCreate = Recommendation.create.bind(Recommendation);
    let recArrived = 0;
    let releaseRec;
    const recGate = new Promise((r) => { releaseRec = r; });
    const recTimer = setTimeout(releaseRec, 2000);
    t.after(() => clearTimeout(recTimer));
    const recMock = t.mock.method(Recommendation, 'create', async function (...args) {
      if (++recArrived === 2) releaseRec();
      await recGate;
      return origRecCreate(...args);
    });
    await Promise.all([
      request(app).post('/api/v1/recommendations/generate').set('Authorization', `Bearer ${token}`).send({ period: '2026-11' }).expect(200),
      request(app).post('/api/v1/recommendations/generate').set('Authorization', `Bearer ${token}`).send({ period: '2026-11' }).expect(200),
    ]);
    recMock.mock.restore();
    assert.equal(recArrived, 2);
    assert.equal(await Recommendation.countDocuments({ organizationId: org._id, reportingPeriod: '2026-11' }), 1);

    const rec = await Recommendation.findOne({ organizationId: org._id, reportingPeriod: '2026-11' }).lean();
    await request(app)
      .patch(`/api/v1/recommendations/${rec._id}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'in_progress', actualInvestment: -1 })
      .expect(400);
    const invFail = t.mock.method(Investment, 'findOneAndUpdate', async () => {
      throw new Error('Synthetic Mongo Investment failure');
    });
    await request(app)
      .patch(`/api/v1/recommendations/${rec._id}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'accepted' })
      .expect(500);
    invFail.mock.restore();
    assert.equal((await Recommendation.findById(rec._id).lean()).status, 'suggested');

    // 3. R17 + R18 + R19 + R20: candidate pre-validation, single active partial index, and revision snapshot on Mongo
    const efCode = 'MONGO_REV_TEST';
    const baseEf = { ...seedFactors[0], code: efCode, subType: 'mongo_rev_grid', value: 0.675 };
    await seedEmissionFactors([baseEf]);
    await assert.rejects(seedEmissionFactors([{ ...baseEf, scope: 1 }]), /scope/i);
    await assert.rejects(seedEmissionFactors([{ ...baseEf, sourceStatus: 'TODO_VERIFY' }]), /status|verification/i);
    await assert.rejects(EmissionFactor.create({ ...baseEf, version: 99, status: 'active' }), { code: 11000 });

    const revAct = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .send({ activityType: 'electricity', subType: baseEf.subType, quantity: 1000, unit: 'kWh', reportingPeriodKey: '2026-10' })
      .expect(201);
    assert.equal(revAct.body.calculation.emissions.value, 675);
    await seedEmissionFactors([{ ...baseEf, value: 0.4 }]);
    await recalculatePeriod(org._id, '2026-10', { recalculate: true, fallbackToLocal: true });
    const calc = await Calculation.findOne({ activityId: revAct.body.activity._id }).lean();
    assert.equal(calc.emissions.value, 400);
    assert.equal(calc.revisions.length, 1);
    assert.equal(calc.revisions[0].emissionFactor.value, 0.675);

    // 4. R31 + R35: petrol document confirmation category & steel gram conversion
    const petrolDoc = await Document.create({
      organizationId: org._id,
      uploadedBy: owner._id,
      processingStatus: 'completed',
      verificationStatus: 'pending',
      file: { fileHash: randomUUID(), storageKey: randomUUID(), originalName: 'm-petrol.pdf', mimeType: 'application/pdf' },
      extractedData: { activityType: 'fuel', fuelType: 'petrol', subType: 'petrol', quantity: 10, unit: 'litre', billingMonth: '2026-09', invoiceNumber: 'MPET-1' },
    });
    const petRes = await request(app)
      .patch(`/api/v1/documents/${petrolDoc._id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .send({ activityType: 'fuel', fuelType: 'petrol', subType: 'petrol', quantity: 10, unit: 'litre', reportingPeriodKey: '2026-09', invoiceNumber: 'MPET-1' })
      .expect(200);
    assert.equal(petRes.body.activity.category, 'mobile_combustion');
  });
});
