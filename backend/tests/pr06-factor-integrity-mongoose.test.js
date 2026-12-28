const { preparePrivateMongo } = require('./support/preparePrivateMongo');
const fs = require('node:fs');
const http = require('node:http');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

describe('PR06.1 Emission-Factor Parity & Historical Integrity (Mongoose)', () => {
  let mongod = null;
  let mongoReady = false;
  let skipReason = '';

  let app;
  let connectDB;
  let disconnectDB;
  let seedEmissionFactors;
  let localCalculateActivity;
  let Calculation;
  let EmissionFactor;
  let Organization;
  let Report;

  let pythonStub;
  const reportsToClean = [];

  const prevEnv = {
    NODE_ENV: process.env.NODE_ENV,
    MONGODB_URI: process.env.MONGODB_URI,
    USE_IN_MEMORY_DB: process.env.USE_IN_MEMORY_DB,
    DEMO_MODE: process.env.DEMO_MODE,
    DISABLE_RATE_LIMIT: process.env.DISABLE_RATE_LIMIT,
    PYTHON_SERVICE_URL: process.env.PYTHON_SERVICE_URL,
    INTERNAL_SERVICE_SECRET: process.env.INTERNAL_SERVICE_SECRET,
  };

  function startCarbonStub() {
    return http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf-8');
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url === '/internal/carbon/calculate') {
          const payload = JSON.parse(raw || '{}');
          const region = payload.region || 'India';
          const factors = (payload.emissionFactors || []).map((f) => ({
            ...f,
            _id: f.factorId,
            source: { name: f.sourceName, url: f.sourceUrl, reference: f.sourceReference },
          }));
          const results = (payload.activities || []).map((a) =>
            localCalculateActivity(
              {
                _id: a.activityId,
                activityType: a.activityType,
                category: a.category,
                subType: a.subType,
                fuelType: a.fuelType,
                materialType: a.materialType,
                quantity: a.quantity,
                unit: a.unit,
                reportingPeriodKey: a.reportingPeriod,
              },
              factors,
              region
            )
          );
          res.end(JSON.stringify({ results, summary: {} }));
          return;
        }
        res.end(JSON.stringify({ status: 'ok' }));
      });
    });
  }

  before(async () => {
    process.env.NODE_ENV = 'test';
    process.env.DEMO_MODE = 'false';
    process.env.DISABLE_RATE_LIMIT = 'true';
    process.env.USE_IN_MEMORY_DB = 'false';
    process.env.INTERNAL_SERVICE_SECRET = 'pr06-mongo-internal-secret-32ch!';
    pythonStub = startCarbonStub();
    await new Promise((resolve) => pythonStub.listen(0, '127.0.0.1', resolve));
    process.env.PYTHON_SERVICE_URL = `http://127.0.0.1:${pythonStub.address().port}`;

    let externalUri = process.env.TEST_MONGODB_URI ? process.env.TEST_MONGODB_URI.trim() : '';
    if (!externalUri) {
      try {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create({
          instance: { launchTimeout: 30000 },
        });
        externalUri = mongod.getUri();
      } catch (err) {
        skipReason = `MongoDB unavailable for PR06.1 test (${err?.message || 'failed to start mongodb-memory-server'})`;
        return;
      }
    }

    process.env.MONGODB_URI = externalUri;

    app = require('../src/app');
    ({ connectDB, disconnectDB } = require('../src/config/db'));
    ({ seedEmissionFactors } = require('../src/services/seedService'));
    ({ localCalculateActivity } = require('../src/services/calculationService'));
    Calculation = require('../src/models/Calculation');
    EmissionFactor = require('../src/models/EmissionFactor');
    Organization = require('../src/models/Organization');
    Report = require('../src/models/Report');

    await preparePrivateMongo(process.env.MONGODB_URI);
    await connectDB();
    await seedEmissionFactors();
    mongoReady = true;
  });

  after(async () => {
    for (const p of reportsToClean) {
      if (p && fs.existsSync(p)) fs.unlinkSync(p);
    }
    if (pythonStub) pythonStub.close();
    if (disconnectDB) await disconnectDB();
    if (mongod) await mongod.stop();

    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('normalizes unit aliases, enforces country-driven proxies, defaults unlinked status to TODO_VERIFY, and preserves sibling factor snapshots in Mongoose', async (t) => {
    if (!mongoReady) { t.skip(skipReason); return; }

    const reg = await request(app)
      .post('/api/v1/auth/register')
      .send({
        companyName: 'Mongo PR06 Works',
        name: 'Mongo Owner',
        email: 'mongo-pr06@pr06.test',
        password: 'StrongPassword!123',
      });
    assert.equal(reg.status, 201);
    const token = reg.body.accessToken;
    const orgId = reg.body.organization._id;

    // 1. Unit aliases accepted and normalized
    const elec = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .send({
        activityType: 'electricity',
        quantity: 1000,
        unit: 'kWh',
        reportingPeriodKey: '2026-04',
      });
    assert.equal(elec.status, 201);
    const elecActId = elec.body.activity._id;

    const diesel = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .send({
        activityType: 'fuel',
        subType: 'diesel',
        quantity: 100,
        unit: 'litres',
        reportingPeriodKey: '2026-04',
      });
    assert.equal(diesel.status, 201);
    assert.equal(diesel.body.activity.unit, 'litre');
    const dieselActId = diesel.body.activity._id;

    // 2. Summary exposes UK proxy on India org
    const sumRes = await request(app)
      .get('/api/v1/calculations/summary?period=2026-04')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(sumRes.status, 200);
    assert.equal(sumRes.body.hasGeographicProxies, true);
    assert.equal(sumRes.body.geographicProxyActivities[0].factorRegion, 'UK');

    // 3. Supersede grid factor then edit diesel only -> electricity snapshot must remain v1 (0.675)
    const currentGrid = await EmissionFactor.findOne({ code: 'IN_GRID_ELECTRICITY_2026', status: 'active' }).lean();
    await EmissionFactor.findByIdAndUpdate(currentGrid._id, { status: 'superseded' });
    const v2Grid = await EmissionFactor.create({
      code: 'IN_GRID_ELECTRICITY_2026',
      activityType: 'electricity',
      category: 'purchased_electricity',
      subType: 'grid',
      name: 'Updated Grid v2',
      region: 'India',
      value: 0.99,
      unit: 'kgCO2e/kWh',
      expectedActivityUnit: 'kWh',
      scope: 2,
      verificationStatus: 'verified',
      sourceStatus: 'verified',
      source: currentGrid.source,
      validFrom: currentGrid.validFrom,
      validTo: currentGrid.validTo,
      reportingYear: 2026,
      version: currentGrid.version + 1,
      status: 'active',
    });

    const putDiesel = await request(app)
      .put(`/api/v1/activities/${dieselActId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ quantity: 200 });
    assert.equal(putDiesel.status, 200);
    assert.equal(putDiesel.body.calculation.emissions.value, 532.31);

    const elecCalc = await Calculation.findOne({ organizationId: orgId, activityId: elecActId }).lean();
    assert.equal(elecCalc.emissionFactor.version, currentGrid.version);
    assert.equal(elecCalc.emissionFactor.value, 0.675);
    assert.equal(elecCalc.emissions.value, 675);
    assert.equal(putDiesel.body.summary.total, 1207.31);

    // 4. Unlinked calculation missing verificationStatus defaults to TODO_VERIFY in Passport preview
    await Calculation.findOneAndUpdate(
      { organizationId: orgId, activityId: elecActId },
      {
        $set: {
          'emissionFactor.factorId': null,
          'emissionFactor.code': 'MONGO_UNLINKED_GRID',
          'emissionFactor.verificationStatus': null,
          'emissionFactor.sourceStatus': null,
        },
      }
    );
    const prev = await request(app)
      .get('/api/v1/reports/preview?period=2026-04')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(prev.status, 200);
    assert.equal(prev.body.hasUnverifiedFactors, true);
    const elecRow = prev.body.activityRows.find((r) => r.factorCode === 'MONGO_UNLINKED_GRID');
    assert.equal(elecRow.verificationStatus, 'TODO_VERIFY');
    assert.equal(elecRow.unverifiedFactor, true);

    // 5. UK organization using UK diesel has no geographic proxy warning
    await Organization.findByIdAndUpdate(orgId, { $set: { 'address.country': 'UK' } });
    const ukPrev = await request(app)
      .get('/api/v1/reports/preview?period=2026-04')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(ukPrev.status, 200);
    assert.equal(ukPrev.body.ukSecondaryFactors.length, 0);

    // Clean up v2 factor
    await EmissionFactor.findByIdAndUpdate(v2Grid._id, { status: 'superseded' });
    await EmissionFactor.findByIdAndUpdate(currentGrid._id, { status: 'active' });
  });
});
