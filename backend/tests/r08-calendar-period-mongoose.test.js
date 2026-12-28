const { preparePrivateMongo } = require('./support/preparePrivateMongo');
// Focused Mongoose schema parity tests for R08 canonical calendar period & whitespace policy.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const mongoose = require('mongoose');

describe('R08 Mongoose Schema Calendar Period & Whitespace Parity', () => {
  let mongod = null;
  let mongoReady = false;
  let skipReason = '';
  let connectDB;
  let disconnectDB;
  let Activity;
  let Calculation;
  let Organization;
  let PassportLink;
  let Recommendation;
  let Report;

  const prevEnv = {
    NODE_ENV: process.env.NODE_ENV,
    MONGODB_URI: process.env.MONGODB_URI,
    USE_IN_MEMORY_DB: process.env.USE_IN_MEMORY_DB,
    JWT_ACCESS_SECRET: process.env.JWT_ACCESS_SECRET,
    JWT_REFRESH_SECRET: process.env.JWT_REFRESH_SECRET,
    INTERNAL_SERVICE_SECRET: process.env.INTERNAL_SERVICE_SECRET,
  };

  before(async () => {
    Object.assign(process.env, {
      NODE_ENV: 'test',
      USE_IN_MEMORY_DB: 'false',
      JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
      JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
      INTERNAL_SERVICE_SECRET: randomBytes(32).toString('hex'),
    });

    let externalUri = process.env.TEST_MONGODB_URI ? process.env.TEST_MONGODB_URI.trim() : '';
    if (!externalUri) {
      try {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create({ instance: { launchTimeout: 30000 } });
        externalUri = mongod.getUri();
      } catch (err) {
        skipReason = `MongoDB unavailable (${err?.message || 'mongodb-memory-server failed to start'})`;
        return;
      }
    }

    process.env.MONGODB_URI = externalUri;
    ({ connectDB, disconnectDB } = require('../src/config/db'));
    Activity = require('../src/models/Activity');
    Calculation = require('../src/models/Calculation');
    Organization = require('../src/models/Organization');
    PassportLink = require('../src/models/PassportLink');
    Recommendation = require('../src/models/Recommendation');
    Report = require('../src/models/Report');
    await preparePrivateMongo(process.env.MONGODB_URI);
    await connectDB();
    mongoReady = true;
  });

  after(async () => {
    if (mongoReady && disconnectDB) {
      await disconnectDB();
    }
    if (mongod) {
      await mongod.stop();
    }
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('Mongoose models trim surrounding whitespace, accept 01/12 and null Recommendation, and reject invalid months/whitespace', async (t) => {
    if (!mongoReady) {
      t.skip(skipReason);
      return;
    }

    const org = await Organization.create({
      name: 'R08 Mongoose Org',
      monthlyProduction: [{ period: ' 2026-01 ', unitsProduced: 500 }],
    });
    assert.equal(org.monthlyProduction[0].period, '2026-01');

    const act = await Activity.create({
      organizationId: org._id,
      activityType: 'electricity',
      quantity: 100,
      unit: 'kWh',
      reportingPeriodKey: ' 2026-12 ',
    });
    assert.equal(act.reportingPeriodKey, '2026-12');

    const calc = await Calculation.create({
      organizationId: org._id,
      activityId: act._id,
      activityQuantity: 100,
      activityUnit: 'kWh',
      reportingPeriod: ' 2026-01 ',
    });
    assert.equal(calc.reportingPeriod, '2026-01');

    const rep = await Report.create({
      organizationId: org._id,
      reportingPeriod: ' 2026-12 ',
      title: 'Dec Passport',
      totalEmissions: 67.5,
      filePath: 'dec.pdf',
      fileUrl: '/dec.pdf',
    });
    assert.equal(rep.reportingPeriod, '2026-12');

    const link = await PassportLink.create({
      token: randomUUID(),
      organizationId: org._id,
      reportId: rep._id,
      reportingPeriod: ' 2026-12 ',
      expiresAt: new Date(Date.now() + 86400000),
    });
    assert.equal(link.reportingPeriod, '2026-12');

    const recNull = await Recommendation.create({
      organizationId: org._id,
      code: 'M_NULL',
      title: 'Null Period',
      category: 'energy_efficiency',
      description: 'Optional null period',
      estimatedInvestment: 1000,
      annualCostSavings: 500,
      annualEmissionReduction: 100,
      paybackMonths: 24,
      priorityScore: 50,
      reportingPeriod: null,
    });
    assert.equal(recNull.reportingPeriod, null);

    const recTrim = await Recommendation.create({
      organizationId: org._id,
      code: 'M_TRIM',
      title: 'Trimmed Period',
      category: 'energy_efficiency',
      description: 'Trimmed string period',
      estimatedInvestment: 1000,
      annualCostSavings: 500,
      annualEmissionReduction: 100,
      paybackMonths: 24,
      priorityScore: 50,
      reportingPeriod: ' 2026-01 ',
    });
    assert.equal(recTrim.reportingPeriod, '2026-01');

    for (const invalid of ['2026-00', '2026-13', '   ', '2026- 11']) {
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
          activityId: new mongoose.Types.ObjectId(),
          activityQuantity: 10,
          activityUnit: 'kWh',
          reportingPeriod: invalid,
        })
      );
      await assert.rejects(
        Report.create({
          organizationId: org._id,
          reportingPeriod: invalid,
          title: 'Invalid',
          totalEmissions: 0,
          filePath: 'x.pdf',
          fileUrl: '/x.pdf',
        })
      );
      await assert.rejects(
        PassportLink.create({
          token: randomUUID(),
          organizationId: org._id,
          reportId: new mongoose.Types.ObjectId(),
          reportingPeriod: invalid,
          expiresAt: new Date(Date.now() + 86400000),
        })
      );
      await assert.rejects(
        Recommendation.create({
          organizationId: org._id,
          code: 'M_BAD',
          title: 'Bad Period',
          category: 'energy_efficiency',
          description: 'Invalid',
          estimatedInvestment: 1000,
          annualCostSavings: 500,
          annualEmissionReduction: 100,
          paybackMonths: 24,
          priorityScore: 50,
          reportingPeriod: invalid,
        })
      );
      await assert.rejects(
        Organization.create({
          name: 'Bad Mongo Org',
          monthlyProduction: [{ period: invalid, unitsProduced: 100 }],
        })
      );
    }
  });
});
