const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('fs');
const http = require('node:http');
const path = require('node:path');
const zlib = require('node:zlib');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

function decodePdfStringToken(token) {
  if (token.startsWith('<') && token.endsWith('>')) {
    const hex = token.slice(1, -1).replace(/\s+/g, '');
    return Buffer.from(hex, 'hex').toString('latin1');
  }
  if (token.startsWith('(') && token.endsWith(')')) {
    return token.slice(1, -1).replace(/\\([()\\])/g, '$1');
  }
  return '';
}

function extractPdfText(filePath) {
  const buf = fs.readFileSync(filePath);
  const raw = buf.toString('latin1');
  const chunks = [];
  const regex = /<<[\s\S]*?\/Length\s+(\d+)[\s\S]*?>>\r?\nstream\r?\n/g;
  let match;
  while ((match = regex.exec(raw)) !== null) {
    const streamLen = Number(match[1]);
    const streamStart = match.index + match[0].length;
    const streamBuf = buf.subarray(streamStart, streamStart + streamLen);
    let decoded = '';
    try {
      decoded = zlib.inflateSync(streamBuf).toString('latin1');
    } catch {
      decoded = streamBuf.toString('latin1');
    }
    const tjMatches = decoded.match(/\[[^\]]*\]\s*TJ|\((?:\\.|[^\\()])*\)\s*Tj|<[0-9a-fA-F\s]+>\s*Tj/g) || [];
    for (const op of tjMatches) {
      const inner = op.match(/\((?:\\.|[^\\()])*\)|<[0-9a-fA-F\s]+>/g) || [];
      const lineText = inner.map(decodePdfStringToken).join('');
      if (lineText) chunks.push(lineText);
    }
    regex.lastIndex = streamStart + streamLen;
  }
  return chunks.join(' ').replace(/\s+/g, ' ').trim();
}

process.env.NODE_ENV = 'test';
process.env.USE_IN_MEMORY_DB = 'true';
process.env.DISABLE_DB_PERSIST = 'true';
process.env.DEMO_MODE = 'true';
process.env.DISABLE_RATE_LIMIT = 'true';

const DATA_DB_FILE = path.join(__dirname, '..', 'data', 'ecoledger-db.json');
const initialDbExists = fs.existsSync(DATA_DB_FILE);
const initialDbMtime = initialDbExists ? fs.statSync(DATA_DB_FILE).mtimeMs : null;

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/config/db');
const { seedDatabase, seedEmissionFactors, seedDemoCompany } = require('../src/services/seedService');
const {
  getLatestPeriod,
  getPeriodUnitsProduced,
  getSummaryForPeriod,
  recalculatePeriod,
  recalculatePendingCalculations,
} = require('../src/services/calculationService');
const { generateCarbonReportPdf } = require('../src/services/reportService');
const Activity = require('../src/models/Activity');
const Calculation = require('../src/models/Calculation');
const EmissionFactor = require('../src/models/EmissionFactor');
const Organization = require('../src/models/Organization');
const PassportLink = require('../src/models/PassportLink');
const Recommendation = require('../src/models/Recommendation');
const Report = require('../src/models/Report');
const User = require('../src/models/User');

async function getReportFilePath(reportId) {
  const rec = await Report.findById(reportId).lean();
  return rec?.filePath;
}

describe('EcoLedger Backend API Integration Tests', () => {
  let prevPyUrl;

  before(async () => {
    prevPyUrl = process.env.PYTHON_SERVICE_URL;
    const probe = http.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const deadPort = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));
    process.env.PYTHON_SERVICE_URL = `http://127.0.0.1:${deadPort}`;

    await connectDB();
    await seedEmissionFactors();
    await seedDemoCompany();
  });

  after(async () => {
    if (prevPyUrl === undefined) delete process.env.PYTHON_SERVICE_URL;
    else process.env.PYTHON_SERVICE_URL = prevPyUrl;
    await disconnectDB();
  });

  it('registers two companies and strictly isolates their data', async () => {
    const regA = await request(app).post('/api/v1/auth/register').send({
      name: 'Alice',
      email: 'alice@companya.com',
      password: 'Password123!',
      companyName: 'Company A Metals',
    });
    assert.equal(regA.status, 201);
    const tokenA = regA.body.accessToken;

    const regB = await request(app).post('/api/v1/auth/register').send({
      name: 'Bob',
      email: 'bob@companyb.com',
      password: 'Password123!',
      companyName: 'Company B Plastics',
    });
    assert.equal(regB.status, 201);
    const tokenB = regB.body.accessToken;

    // Company A tries to submit negative quantity -> rejected
    const badAct = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        activityType: 'electricity',
        quantity: -50,
        unit: 'kWh',
        reportingPeriodKey: '2026-11',
      });
    assert.equal(badAct.status, 400);

    // Company B checks activities -> empty
    const listB = await request(app)
      .get('/api/v1/activities')
      .set('Authorization', `Bearer ${tokenB}`);
    assert.equal(listB.status, 200);
    assert.equal(listB.body.length, 0);
  });

  it('loads reference emission factors', async () => {
    const factors = await EmissionFactor.find({ status: 'active' }).lean();
    assert.ok(factors.length >= 10);
  });

  it('Problem A: seeds November with 1785 kg only, completes to 8602.31 kg, and uses dynamic latest period', async () => {
    const demo = await request(app).post('/api/v1/auth/demo');
    assert.equal(demo.status, 200);
    assert.ok(demo.body.accessToken);
    const token = demo.body.accessToken;
    const orgId = demo.body.organization._id;

    // Latest period helper resolves 2026-11
    const latest = await getLatestPeriod(orgId);
    assert.equal(latest, '2026-11');

    // November before uploads has ONLY plastic (1550) + packaging (235) = 1785 kg
    const novSum = await request(app)
      .get('/api/v1/calculations/summary?period=2026-11')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(novSum.status, 200);
    assert.equal(novSum.body.total, 1785);
    assert.equal(novSum.body.scope1, 0);
    assert.equal(novSum.body.scope2, 0);
    assert.equal(novSum.body.scope3, 1785);

    // October is complete across all 3 scopes
    const octSum = await request(app)
      .get('/api/v1/calculations/summary?period=2026-10')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(octSum.status, 200);
    assert.ok(octSum.body.scope1 > 0 && octSum.body.scope2 > 0 && octSum.body.scope3 > 0);

    // Report generation without explicit period uses getLatestPeriod -> 2026-11
    const rep = await request(app)
      .post('/api/v1/reports/generate')
      .set('Authorization', `Bearer ${token}`)
      .send({});
    assert.equal(rep.status, 201);
    assert.equal(rep.body.reportingPeriod, '2026-11');
    assert.equal(rep.body.filePath, undefined);
    const repFilePath = await getReportFilePath(rep.body._id);
    assert.ok(fs.existsSync(repFilePath));
    fs.unlinkSync(repFilePath);

    // GET /recommendations is read-only when empty; POST /recommendations/generate persists for latest period
    const pyStub = http.createServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        if (req.url === '/internal/recommendations/score') {
          const parsed = JSON.parse(body || '{}');
          assert.equal(parsed.totalMonthlyEmissionsKg, 1785);
          assert.equal(parsed.factors?.gridKgPerKwh, 0.675);
          assert.equal(parsed.factors?.dieselKgPerLitre, 2.66155);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            recommendations: [
              {
                code: 'PREVENTIVE_MAINTENANCE',
                title: 'Compressed air leak audit',
                category: 'energy_efficiency',
                problemIdentified: 'Test',
                description: 'Test',
                estimatedInvestment: 20000,
                annualCostSavings: 15000,
                annualEmissionReduction: 1200,
                paybackMonths: 16,
                roiPct: 75,
                financialScore: 80,
                carbonScore: 60,
                feasibilityScore: 90,
                priorityScore: 74,
              },
            ],
            usedDefaults: false,
            defaultsUsed: [],
          }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise((resolve) => pyStub.listen(0, '127.0.0.1', resolve));
    const prevPyUrl = process.env.PYTHON_SERVICE_URL;
    process.env.PYTHON_SERVICE_URL = `http://127.0.0.1:${pyStub.address().port}`;
    try {
      const emptyRecRes = await request(app)
        .get('/api/v1/recommendations')
        .set('Authorization', `Bearer ${token}`);
      assert.equal(emptyRecRes.status, 200);
      assert.deepEqual(emptyRecRes.body, []);

      const genRes = await request(app)
        .post('/api/v1/recommendations/generate')
        .set('Authorization', `Bearer ${token}`)
        .send({});
      assert.equal(genRes.status, 200);
      assert.equal(genRes.body.length, 1);
      assert.equal(genRes.body[0].reportingPeriod, '2026-11');

      const recRes = await request(app)
        .get('/api/v1/recommendations')
        .set('Authorization', `Bearer ${token}`);
      assert.equal(recRes.status, 200);
      assert.equal(recRes.body.length, 1);
      assert.equal(recRes.body[0].reportingPeriod, '2026-11');
    } finally {
      if (prevPyUrl === undefined) delete process.env.PYTHON_SERVICE_URL;
      else process.env.PYTHON_SERVICE_URL = prevPyUrl;
      await new Promise((resolve) => pyStub.close(resolve));
    }

    // Verify completed November total (1785 + 5200*0.675 + 200*2.66155 + 1500*1.85 = 8602.31) in isolated org
    const regComp = await request(app).post('/api/v1/auth/register').send({
      name: 'Nov Check',
      email: 'novcheck@example.com',
      password: 'Password123!',
      companyName: 'Nov Check Co',
    });
    const compOrgId = regComp.body.organization._id;
    const compUserId = regComp.body.user.id;
    const factors = await EmissionFactor.find({ status: 'active' }).lean();
    const bySub = new Map(factors.map((f) => [`${f.activityType}:${f.subType}`, f]));
    const novCompleteActs = [
      { activityType: 'purchased_material', category: 'purchased_goods', subType: 'plastic', materialType: 'plastic', quantity: 500, unit: 'kg' },
      { activityType: 'purchased_material', category: 'purchased_goods', subType: 'packaging', materialType: 'packaging', quantity: 250, unit: 'kg' },
      { activityType: 'electricity', category: 'purchased_electricity', subType: 'grid', quantity: 5200, unit: 'kWh' },
      { activityType: 'fuel', category: 'stationary_combustion', subType: 'diesel', fuelType: 'diesel', quantity: 200, unit: 'litre' },
      { activityType: 'purchased_material', category: 'purchased_goods', subType: 'steel', materialType: 'steel', quantity: 1500, unit: 'kg' },
    ];
    const inserted = await Activity.insertMany(
      novCompleteActs.map((a) => ({
        ...a,
        organizationId: compOrgId,
        reportingPeriodKey: '2026-11',
        createdBy: compUserId,
      }))
    );
    await Calculation.insertMany(
      inserted.map((a) => {
        const ef = bySub.get(`${a.activityType}:${a.subType}`);
        return {
          organizationId: compOrgId,
          activityId: a._id,
          status: 'calculated',
          scope: ef.scope,
          activityQuantity: a.quantity,
          activityUnit: a.unit,
          normalizedQuantity: a.quantity,
          normalizedUnit: ef.expectedActivityUnit,
          emissionFactor: { factorId: ef._id, code: ef.code, name: ef.name, value: ef.value, unit: ef.unit, version: ef.version, reportingYear: ef.reportingYear },
          emissions: { value: Number((a.quantity * ef.value).toFixed(2)), unit: 'kgCO2e' },
          reportingPeriod: '2026-11',
        };
      })
    );
    const fullNovSummary = await getSummaryForPeriod(compOrgId, '2026-11');
    assert.equal(fullNovSummary.total, 8602.31);

    // Check GET /activities enriches sourceName/sourceStatus and PDF disclosures include TODO_VERIFY notice
    const demoActs = await request(app)
      .get('/api/v1/activities?period=2026-11')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(demoActs.status, 200);
    assert.ok(demoActs.body.length === 2);
    assert.equal(demoActs.body[0].calculation.emissionFactor.sourceStatus, 'TODO_VERIFY');
    assert.ok(demoActs.body[0].calculation.emissionFactor.sourceName);

    const demoRep = await generateCarbonReportPdf({ organizationId: orgId, userId: demo.body.user.id, period: '2026-11' });
    assert.ok(fs.existsSync(demoRep.filePath));
    fs.unlinkSync(demoRep.filePath);
    assert.ok(demoRep.disclosures.some((d) => d.includes('Unverified factor - source pending')));
  });

  it('Factor Versioning: seedEmissionFactors supersedes changed factors and preserves old versions', async () => {
    const baseFactor = {
      code: 'TEST_VERSIONED_FACTOR',
      activityType: 'electricity',
      category: 'purchased_electricity',
      subType: 'test_grid',
      name: 'Test Grid Factor',
      region: 'India',
      value: 0.70,
      unit: 'kgCO2e/kWh',
      expectedActivityUnit: 'kWh',
      scope: 2,
      dataQuality: 'activity_based',
      sourceStatus: 'verified',
      source: { name: 'Test Source v1', url: 'https://example.com/v1' },
      validFrom: '2026-01-01T00:00:00.000Z',
      validTo: '2026-12-31T23:59:59.000Z',
      reportingYear: 2026,
      version: 1,
      status: 'active',
    };

    await seedEmissionFactors([baseFactor]);
    let versions = await EmissionFactor.find({ code: 'TEST_VERSIONED_FACTOR' }).sort({ version: 1 }).lean();
    assert.equal(versions.length, 1);
    assert.equal(versions[0].version, 1);
    assert.equal(versions[0].status, 'active');

    // Re-seeding identical factor should be a no-op
    await seedEmissionFactors([baseFactor]);
    versions = await EmissionFactor.find({ code: 'TEST_VERSIONED_FACTOR' }).sort({ version: 1 }).lean();
    assert.equal(versions.length, 1);

    // Updating value or source supersedes v1 (keeping value 0.70 intact) and inserts v2 as active
    await seedEmissionFactors([
      {
        ...baseFactor,
        value: 0.65,
        source: { name: 'Test Source v2', url: 'https://example.com/v2' },
      },
    ]);
    versions = await EmissionFactor.find({ code: 'TEST_VERSIONED_FACTOR' }).sort({ version: 1 }).lean();
    assert.equal(versions.length, 2);
    assert.equal(versions[0].version, 1);
    assert.equal(versions[0].status, 'superseded');
    assert.equal(versions[0].value, 0.70);
    assert.equal(versions[1].version, 2);
    assert.equal(versions[1].status, 'active');
    assert.equal(versions[1].value, 0.65);

    // Re-seeding twice after v2 with only metadata tweaks (version/name/reportingYear) must leave v2 unchanged
    const updatedSeedItem = {
      ...baseFactor,
      value: 0.65,
      source: { name: 'Test Source v2', url: 'https://example.com/v2' },
      name: 'Renamed Label Only',
      reportingYear: 2027,
      version: 1,
    };
    await seedEmissionFactors([updatedSeedItem]);
    await seedEmissionFactors([updatedSeedItem]);
    versions = await EmissionFactor.find({ code: 'TEST_VERSIONED_FACTOR' }).sort({ version: 1 }).lean();
    assert.equal(versions.length, 2);
    assert.equal(versions[1].version, 2);
    assert.equal(versions[1].status, 'active');

    // Also verify restarting/re-seeding the full default seed file twice leaves all 11 factor versions unchanged
    const beforeVersions = Object.fromEntries(
      (await EmissionFactor.find({ status: 'active' }).lean()).map((f) => [f.code, f.version])
    );
    await seedEmissionFactors();
    await seedEmissionFactors();
    const afterVersions = Object.fromEntries(
      (await EmissionFactor.find({ status: 'active' }).lean()).map((f) => [f.code, f.version])
    );
    assert.deepEqual(afterVersions, beforeVersions);

    // Clean up test factor so active factor list stays clean
    await EmissionFactor.deleteMany({ code: 'TEST_VERSIONED_FACTOR' });
  });

  it('Problem B: rejects incompatible units at POST/PUT and surfaces excluded records in summary and PDF disclosures', async () => {
    const reg = await request(app).post('/api/v1/auth/register').send({
      name: 'Unit Tester',
      email: 'units@example.com',
      password: 'Password123!',
      companyName: 'Unit Check Manufacturing',
    });
    assert.equal(reg.status, 201);
    const token = reg.body.accessToken;
    const orgId = reg.body.organization._id;
    const userId = reg.body.user.id;

    // POST diesel with kWh -> 400
    const badPostFuel = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .send({
        activityType: 'fuel',
        fuelType: 'diesel',
        quantity: 100,
        unit: 'kWh',
        reportingPeriodKey: '2026-11',
      });
    assert.equal(badPostFuel.status, 400);
    assert.match(badPostFuel.body.error, /Incompatible unit/i);

    // POST electricity with litre -> 400
    const badPostElec = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .send({
        activityType: 'electricity',
        quantity: 100,
        unit: 'litre',
        reportingPeriodKey: '2026-11',
      });
    assert.equal(badPostElec.status, 400);

    // POST purchased_material with kWh -> 400
    const badPostMat = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .send({
        activityType: 'purchased_material',
        materialType: 'steel',
        quantity: 50,
        unit: 'kWh',
        reportingPeriodKey: '2026-11',
      });
    assert.equal(badPostMat.status, 400);

    // Create valid fuel activity directly, then test PUT with incompatible unit -> 400
    const validFuel = await Activity.create({
      organizationId: orgId,
      activityType: 'fuel',
      category: 'stationary_combustion',
      fuelType: 'diesel',
      subType: 'diesel',
      quantity: 100,
      unit: 'litre',
      reportingPeriodKey: '2026-11',
      createdBy: userId,
    });
    const badPut = await request(app)
      .put(`/api/v1/activities/${validFuel._id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ unit: 'kWh' });
    assert.equal(badPut.status, 400);
    assert.match(badPut.body.error, /Incompatible unit/i);

    // Create rejected and incomplete Calculation records and verify summary + PDF disclosures
    const missingFactorAct = await Activity.create({
      organizationId: orgId,
      activityType: 'purchased_material',
      category: 'purchased_goods',
      materialType: 'titanium',
      subType: 'titanium',
      quantity: 40,
      unit: 'kg',
      reportingPeriodKey: '2026-11',
      createdBy: userId,
    });

    await Calculation.insertMany([
      {
        organizationId: orgId,
        activityId: validFuel._id,
        status: 'rejected_invalid_input',
        errorMessage: "Incompatible unit 'kWh' for activity type 'fuel'.",
        activityQuantity: 100,
        activityUnit: 'kWh',
        emissions: { value: 0, unit: 'kgCO2e' },
        reportingPeriod: '2026-11',
      },
      {
        organizationId: orgId,
        activityId: missingFactorAct._id,
        status: 'incomplete_missing_factor',
        errorMessage: 'No matching emission factor found for purchased_material (titanium).',
        activityQuantity: 40,
        activityUnit: 'kg',
        emissions: { value: 0, unit: 'kgCO2e' },
        reportingPeriod: '2026-11',
      },
    ]);

    const summary = await getSummaryForPeriod(orgId, '2026-11');
    assert.equal(summary.rejectedCount, 1);
    assert.equal(summary.incompleteCount, 1);
    assert.equal(summary.excludedRecords.length, 2);
    assert.deepEqual(
      summary.excludedRecords.map((r) => ({ label: r.label, status: r.status })).sort((a, b) => a.label.localeCompare(b.label)),
      [
        { label: 'Diesel', status: 'rejected_invalid_input' },
        { label: 'Titanium', status: 'incomplete_missing_factor' },
      ]
    );

    const report = await generateCarbonReportPdf({ organizationId: orgId, userId, period: '2026-11' });
    assert.ok(fs.existsSync(report.filePath));
    fs.unlinkSync(report.filePath);
    assert.ok(report.disclosures.some((d) => d.includes('Excluded Records: 1 rejected')));
    assert.ok(report.disclosures.some((d) => d.includes('Diesel (rejected_invalid_input)')));
    assert.ok(report.disclosures.some((d) => d.includes('Titanium (incomplete_missing_factor)')));
  });

  it('Problem C & D: sums production across distinct periods when period is undefined and surfaces productionSource', async () => {
    // Check demo company multi-period summary (period === undefined)
    const demo = await request(app).post('/api/v1/auth/demo');
    const demoOrgId = demo.body.organization._id;
    const demoOrg = await Organization.findById(demoOrgId).lean();

    assert.equal(typeof getPeriodUnitsProduced(demoOrg, '2026-11'), 'number');

    const allSummary = await getSummaryForPeriod(demoOrgId, undefined);
    // Demo org has calculated records in 2026-09 (4600), 2026-10 (4850), 2026-11 (5000) -> sum = 14450
    assert.equal(allSummary.unitsProduced, 14450);
    assert.equal(allSummary.productionSource, 'reported');
    assert.equal(allSummary.carbonIntensity, Number((allSummary.total / 14450).toFixed(4)));

    // Check trends include productionSource
    const trendsRes = await request(app)
      .get('/api/v1/calculations/trends')
      .set('Authorization', `Bearer ${demo.body.accessToken}`);
    assert.equal(trendsRes.status, 200);
    assert.ok(trendsRes.body.length >= 3);
    for (const row of trendsRes.body) {
      assert.equal(row.productionSource, 'reported');
    }

    // New company with capacity fallback vs missing capacity
    const regCap = await request(app).post('/api/v1/auth/register').send({
      name: 'Capacity User',
      email: 'capacity@example.com',
      password: 'Password123!',
      companyName: 'Capacity Co',
      monthlyCapacity: 2500,
    });
    const capOrgId = regCap.body.organization._id;
    const capUserId = regCap.body.user.id;
    const act1 = await Activity.create({
      organizationId: capOrgId,
      activityType: 'electricity',
      category: 'purchased_electricity',
      subType: 'grid',
      quantity: 1000,
      unit: 'kWh',
      reportingPeriodKey: '2026-09',
      createdBy: capUserId,
    });
    const act2 = await Activity.create({
      organizationId: capOrgId,
      activityType: 'electricity',
      category: 'purchased_electricity',
      subType: 'grid',
      quantity: 1000,
      unit: 'kWh',
      reportingPeriodKey: '2026-10',
      createdBy: capUserId,
    });
    await Calculation.insertMany([
      {
        organizationId: capOrgId,
        activityId: act1._id,
        status: 'calculated',
        scope: 2,
        activityQuantity: 1000,
        activityUnit: 'kWh',
        emissions: { value: 716, unit: 'kgCO2e' },
        reportingPeriod: '2026-09',
      },
      {
        organizationId: capOrgId,
        activityId: act2._id,
        status: 'calculated',
        scope: 2,
        activityQuantity: 1000,
        activityUnit: 'kWh',
        emissions: { value: 716, unit: 'kgCO2e' },
        reportingPeriod: '2026-10',
      },
    ]);

    const capSum = await getSummaryForPeriod(capOrgId, '2026-09');
    assert.equal(capSum.productionSource, 'capacity_assumed');
    assert.equal(capSum.unitsProduced, 2500);
    assert.equal(capSum.carbonIntensity, Number((716 / 2500).toFixed(4)));

    const capAllSum = await getSummaryForPeriod(capOrgId, undefined);
    assert.equal(capAllSum.productionSource, 'capacity_assumed');
    assert.equal(capAllSum.unitsProduced, 5000);
    assert.equal(capAllSum.carbonIntensity, Number((1432 / 5000).toFixed(4)));

    const capReport = await generateCarbonReportPdf({ organizationId: capOrgId, userId: capUserId, period: '2026-09' });
    assert.ok(fs.existsSync(capReport.filePath));
    fs.unlinkSync(capReport.filePath);
    assert.ok(capReport.disclosures.some((d) => d.includes('based on rated capacity (assumed)')));

    // When monthlyCapacity is 0 and one period lacks reported production -> carbonIntensity is null
    await Organization.findByIdAndUpdate(capOrgId, {
      'production.monthlyCapacity': 0,
      monthlyProduction: [{ period: '2026-09', unitsProduced: 2000 }],
    });
    const missingProdAll = await getSummaryForPeriod(capOrgId, undefined);
    assert.equal(missingProdAll.carbonIntensity, null);
    assert.equal(missingProdAll.productionSource, 'none');
  });

  it('Portfolio Optimizer API: excludes implemented/in_progress/dismissed/older period and validates params', async () => {
    const reg = await request(app).post('/api/v1/auth/register').send({
      name: 'Opt User',
      email: 'optuser@example.com',
      password: 'Password123!',
      companyName: 'Opt Co',
    });
    assert.equal(reg.status, 201);
    const token = reg.body.accessToken;
    const orgId = reg.body.organization._id;

    const baseRec = {
      organizationId: orgId,
      category: 'energy_efficiency',
      description: 'Test',
      estimatedInvestment: 40000,
      annualCostSavings: 30000,
      annualEmissionReduction: 1200,
      paybackMonths: 16,
      priorityScore: 80,
      assumptionsStatus: 'unverified',
      ranges: {
        capex: { p10: 32000, p50: 40000, p90: 48000 },
        annualSaving: { p10: 22000, p50: 30000, p90: 38000 },
        annualCo2: { p10: 900, p50: 1200, p90: 1500 },
        paybackMonths: { p10: 11, p50: 16, p90: 24 },
      },
      triples: {
        capex: { low: 30000, likely: 40000, high: 50000 },
        annualSaving: { low: 20000, likely: 30000, high: 40000 },
        annualCo2: { low: 800, likely: 1200, high: 1600 },
      },
    };

    const insertedRecs = await Recommendation.insertMany([
      { ...baseRec, code: 'OLD_PERIOD', title: 'Old Period', status: 'suggested', reportingPeriod: '2026-10' },
      { ...baseRec, code: 'REC_SUG', title: 'Suggested Latest', status: 'suggested', reportingPeriod: '2026-11' },
      { ...baseRec, code: 'REC_ACC', title: 'Accepted Latest', status: 'accepted', reportingPeriod: '2026-11' },
      { ...baseRec, code: 'REC_INP', title: 'In Progress Latest', status: 'in_progress', reportingPeriod: '2026-11' },
      { ...baseRec, code: 'REC_IMP', title: 'Implemented Latest', status: 'implemented', reportingPeriod: '2026-11' },
      { ...baseRec, code: 'REC_DIS', title: 'Dismissed Latest', status: 'dismissed', reportingPeriod: '2026-11' },
    ]);

    // Validation checks -> 400
    const badMode = await request(app)
      .post('/api/v1/recommendations/optimize')
      .set('Authorization', `Bearer ${token}`)
      .send({ budget: 50000, mode: 'invalid_mode' });
    assert.equal(badMode.status, 400);

    const badPayback = await request(app)
      .post('/api/v1/recommendations/frontier')
      .set('Authorization', `Bearer ${token}`)
      .send({ maxPaybackMonths: -5 });
    assert.equal(badPayback.status, 400);

    const capturedPayloads = [];
    const pyStub = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        capturedPayloads.push({ url: req.url, parsed });
        if (req.url === '/internal/recommendations/optimize') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            budget: parsed.budget,
            mode: parsed.mode,
            totalInvestment: 40000,
            remainingBudget: parsed.budget - 40000,
            totalAnnualEmissionReductionKg: 1200,
            totalAnnualCostSavingsInr: 30000,
            portfolioPaybackMonths: 16,
            npv: 106052,
            costPerTonneCo2: 4761.9,
            selectedIds: [parsed.actions[0]?.id].filter(Boolean),
            selectedActions: [],
            exact: true,
            assumptions: {
              mode: parsed.mode,
              maxPaybackMonths: parsed.maxPaybackMonths,
              discountRate: parsed.discountRate,
              horizonYears: parsed.horizonYears,
              annuityFactor: 4.8684,
              isDefaultAssumptions: false,
            },
          }));
          return;
        }
        if (req.url === '/internal/recommendations/frontier') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            points: [{ capex: 0, co2Kg: 0, annualSavings: 0, paybackMonths: 0, selectedIds: [] }],
            maxCapex: 80000,
            exact: true,
            assumptions: {
              mode: 'max_co2',
              maxPaybackMonths: parsed.maxPaybackMonths,
              discountRate: parsed.discountRate,
              horizonYears: parsed.horizonYears,
              annuityFactor: 4.8684,
              isDefaultAssumptions: true,
            },
          }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise((resolve) => pyStub.listen(0, '127.0.0.1', resolve));
    const prevPyUrl = process.env.PYTHON_SERVICE_URL;
    process.env.PYTHON_SERVICE_URL = `http://127.0.0.1:${pyStub.address().port}`;
    try {
      const optRes = await request(app)
        .post('/api/v1/recommendations/optimize')
        .set('Authorization', `Bearer ${token}`)
        .send({ budget: 100000, mode: 'max_npv', maxPaybackMonths: 36, discountRate: 0.12, horizonYears: 5 });
      assert.equal(optRes.status, 200);
      assert.equal(optRes.body.mode, 'max_npv');

      const frRes = await request(app)
        .post('/api/v1/recommendations/frontier')
        .set('Authorization', `Bearer ${token}`)
        .send({});
      assert.equal(frRes.status, 200);
      assert.ok(Array.isArray(frRes.body.points));

      const expectedIds = new Set(
        insertedRecs
          .filter((r) => ['REC_SUG', 'REC_ACC'].includes(r.code))
          .map((r) => String(r._id))
      );
      assert.equal(capturedPayloads.length, 2);
      for (const call of capturedPayloads) {
        const sentIds = new Set(call.parsed.actions.map((a) => a.id));
        assert.deepEqual(sentIds, expectedIds);
      }
      assert.equal(capturedPayloads[0].parsed.mode, 'max_npv');
      assert.equal(capturedPayloads[0].parsed.maxPaybackMonths, 36);
      assert.equal(capturedPayloads[0].parsed.discountRate, 0.12);
      assert.equal(capturedPayloads[0].parsed.horizonYears, 5);
    } finally {
      if (prevPyUrl === undefined) delete process.env.PYTHON_SERVICE_URL;
      else process.env.PYTHON_SERVICE_URL = prevPyUrl;
      await new Promise((resolve) => pyStub.close(resolve));
    }
  });

  it('What-if Simulator API: forwards monthlySteelKg from verified activities', async () => {
    const demo = await request(app).post('/api/v1/auth/demo');
    assert.equal(demo.status, 200);
    const token = demo.body.accessToken;

    let capturedSim = null;
    const pyStub = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        if (req.url === '/internal/recommendations/simulate') {
          capturedSim = JSON.parse(body || '{}');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            baselineTotalKg: 1000,
            projectedScope1Kg: 0,
            projectedScope2Kg: 0,
            projectedScope3Kg: 1000,
            projectedTotalKg: 1000,
            monthlyEmissionReductionKg: 0,
            annualEmissionReductionKg: 0,
            reductionPct: 0,
            monthlyCostSavingsInr: 0,
            annualCostSavingsInr: 0,
          }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise((resolve) => pyStub.listen(0, '127.0.0.1', resolve));
    const prevPyUrl = process.env.PYTHON_SERVICE_URL;
    process.env.PYTHON_SERVICE_URL = `http://127.0.0.1:${pyStub.address().port}`;
    try {
      const simRes = await request(app)
        .post('/api/v1/recommendations/simulate')
        .set('Authorization', `Bearer ${token}`)
        .send({ period: '2026-10', materialSubstitutionPct: 50 });
      assert.equal(simRes.status, 200);
      // October demo has 1,950 kg steel
      assert.equal(capturedSim.monthlySteelKg, 1950);
    } finally {
      if (prevPyUrl === undefined) delete process.env.PYTHON_SERVICE_URL;
      else process.env.PYTHON_SERVICE_URL = prevPyUrl;
      await new Promise((resolve) => pyStub.close(resolve));
    }
  });

  it('Supplier Carbon Passport PDF: contains required sections, source names, excluded records, footer, isolation, and share tokens', async () => {
    const demo = await request(app).post('/api/v1/auth/demo');
    assert.equal(demo.status, 200);
    const demoToken = demo.body.accessToken;

    // Seed a recommendation for 2026-10 with ranges so roadmap appears in October passport
    await Recommendation.create({
      organizationId: demo.body.organization._id,
      code: 'LED_RETROFIT',
      title: 'Replace factory lighting with LEDs',
      category: 'energy_efficiency',
      description: 'Test',
      estimatedInvestment: 40000,
      annualCostSavings: 36000,
      annualEmissionReduction: 2950,
      paybackMonths: 13.3,
      priorityScore: 85,
      status: 'suggested',
      reportingPeriod: '2026-10',
      assumptionsStatus: 'unverified',
      ranges: {
        capex: { p10: 32000, p50: 40000, p90: 48000 },
        annualSaving: { p10: 26000, p50: 36000, p90: 46000 },
        annualCo2: { p10: 2100, p50: 2950, p90: 3800 },
        paybackMonths: { p10: 9.5, p50: 13.3, p90: 18.2 },
      },
    });

    const repRes = await request(app)
      .post('/api/v1/reports/generate')
      .set('Authorization', `Bearer ${demoToken}`)
      .send({ period: '2026-10' });
    assert.equal(repRes.status, 201);
    assert.equal(repRes.body.filePath, undefined);
    const repFilePath = await getReportFilePath(repRes.body._id);
    const pdfText = extractPdfText(repFilePath);
    fs.unlinkSync(repFilePath);

    assert.match(pdfText, /Supplier Carbon Passport/);
    assert.match(pdfText, /Self-reported estimate\. Not third-party verified\./);
    assert.match(pdfText, /kg CO2e per piece \(actual production\)/);
    assert.match(pdfText, /E = AD x EF/);
    assert.match(pdfText, /CEA CO2 Baseline Database v22\.0/);
    assert.match(pdfText, /UK Government GHG Conversion Factors 2026/);
    assert.match(pdfText, /DEFRA \/ EcoInvent Industry Average/);
    assert.match(pdfText, /Roadmap figures are estimates with ranges; they are not commitments\./);
    assert.match(pdfText, /Page 1 of/);
    assert.ok(pdfText.includes(repRes.body._id));

    // Default period (omitted) resolves via getLatestPeriod -> 2026-11 with TODO_VERIFY footnote & Unverified factor flag
    const defRepRes = await request(app)
      .post('/api/v1/reports/generate')
      .set('Authorization', `Bearer ${demoToken}`)
      .send({});
    assert.equal(defRepRes.status, 201);
    assert.equal(defRepRes.body.reportingPeriod, '2026-11');
    assert.equal(defRepRes.body.status, 'active');
    assert.ok(defRepRes.body.generatedAt);
    assert.ok(!Number.isNaN(new Date(defRepRes.body.generatedAt).getTime()));
    assert.equal(defRepRes.body.filePath, undefined);
    const defFilePath = await getReportFilePath(defRepRes.body._id);
    const defPdfText = extractPdfText(defFilePath);
    fs.unlinkSync(defFilePath);
    assert.match(defPdfText, /Supplier Carbon Passport/);
    assert.match(defPdfText, /1,785 kg CO2e/);
    assert.match(defPdfText, /Unverified factor - source pending/);
    assert.ok(!defPdfText.includes('TODO_VERIFY'));
    assert.match(defPdfText, /\* Indicates Unverified factor - source pending/);
    assert.match(defPdfText, /Excluded records are never counted as zero\./);

    // Regenerating the same period supersedes the old passport and keeps only 1 active passport per period
    const regenRes = await request(app)
      .post('/api/v1/reports/generate')
      .set('Authorization', `Bearer ${demoToken}`)
      .send({ period: '2026-11' });
    assert.equal(regenRes.status, 201);
    assert.equal(regenRes.body.filePath, undefined);
    fs.unlinkSync(await getReportFilePath(regenRes.body._id));
    assert.notEqual(regenRes.body._id, defRepRes.body._id);

    const listRes = await request(app)
      .get('/api/v1/reports')
      .set('Authorization', `Bearer ${demoToken}`);
    assert.equal(listRes.status, 200);
    const novReports = listRes.body.filter((r) => r.reportingPeriod === '2026-11');
    assert.equal(novReports.length, 1);
    assert.equal(novReports[0]._id, regenRes.body._id);
    assert.ok(!Number.isNaN(new Date(novReports[0].generatedAt).getTime()));

    const allListRes = await request(app)
      .get('/api/v1/reports?includeSuperseded=true')
      .set('Authorization', `Bearer ${demoToken}`);
    assert.equal(allListRes.status, 200);
    const allNov = allListRes.body.filter((r) => r.reportingPeriod === '2026-11');
    assert.ok(allNov.length >= 2);
    assert.equal(allNov.filter((r) => r.status === 'active').length, 1);
    assert.ok(allNov.some((r) => r._id === defRepRes.body._id && r.status === 'superseded'));

    // Preview endpoint matches period
    const prevRes = await request(app)
      .get('/api/v1/reports/preview?period=2026-10')
      .set('Authorization', `Bearer ${demoToken}`);
    assert.equal(prevRes.status, 200);
    assert.equal(prevRes.body.reportingPeriod, '2026-10');
    assert.equal(prevRes.body.summary.singularUnit, 'piece');

    // Cross-organization isolation -> 404
    const regOther = await request(app).post('/api/v1/auth/register').send({
      name: 'Other Org',
      email: 'otherorg@example.com',
      password: 'Password123!',
      companyName: 'Other Org Ltd',
    });
    const otherToken = regOther.body.accessToken;
    const otherGet = await request(app)
      .get(`/api/v1/reports/${repRes.body._id}`)
      .set('Authorization', `Bearer ${otherToken}`);
    assert.equal(otherGet.status, 404);
    const otherDl = await request(app)
      .get(`/api/v1/reports/${repRes.body._id}/download`)
      .set('Authorization', `Bearer ${otherToken}`);
    assert.equal(otherDl.status, 404);

    // Rejected record appears in PDF excluded-records section
    const otherOrgId = regOther.body.organization._id;
    const otherUserId = regOther.body.user.id;
    const badAct = await Activity.create({
      organizationId: otherOrgId,
      activityType: 'fuel',
      category: 'stationary_combustion',
      fuelType: 'diesel',
      subType: 'diesel',
      quantity: 50,
      unit: 'litre',
      reportingPeriodKey: '2026-11',
      createdBy: otherUserId,
    });
    await Calculation.create({
      organizationId: otherOrgId,
      activityId: badAct._id,
      status: 'rejected_invalid_input',
      errorMessage: "Incompatible unit 'kWh' for fuel.",
      activityQuantity: 50,
      activityUnit: 'kWh',
      emissions: { value: 0, unit: 'kgCO2e' },
      reportingPeriod: '2026-11',
    });
    const rejRep = await generateCarbonReportPdf({
      organizationId: otherOrgId,
      userId: otherUserId,
      period: '2026-11',
    });
    const rejPdfText = extractPdfText(rejRep.filePath);
    fs.unlinkSync(rejRep.filePath);
    assert.match(rejPdfText, /Excluded Records: Rejected = 1/);
    assert.match(rejPdfText, /Incompatible unit/);

    // Token-protected /passport/:token share link: read-only, single period, revocable & expirable
    const shareRes = await request(app)
      .post(`/api/v1/reports/${repRes.body._id}/share`)
      .set('Authorization', `Bearer ${demoToken}`);
    assert.equal(shareRes.status, 201);
    const shareToken = shareRes.body.token;
    assert.equal(shareToken.length, 48);

    const passRes = await request(app).get(`/api/v1/passport/${shareToken}`);
    assert.equal(passRes.status, 200);
    assert.equal(passRes.body.reportingPeriod, '2026-10');
    assert.equal(passRes.body.readOnly, true);
    assert.equal(passRes.body.notice, 'Self-reported estimate. Not third-party verified.');
    assert.equal(passRes.body.email, undefined);

    // Revoking invalidates the token
    const revRes = await request(app)
      .delete(`/api/v1/reports/${repRes.body._id}/share/${shareToken}`)
      .set('Authorization', `Bearer ${demoToken}`);
    assert.equal(revRes.status, 200);
    const afterRev = await request(app).get(`/api/v1/passport/${shareToken}`);
    assert.equal(afterRev.status, 410);

    // Expired link returns 410
    const rawExpiredToken = 'expiredtoken1234567890abcdef';
    await PassportLink.create({
      token: crypto.createHash('sha256').update(rawExpiredToken).digest('hex'),
      organizationId: demo.body.organization._id,
      reportId: repRes.body._id,
      reportingPeriod: '2026-10',
      expiresAt: new Date(Date.now() - 60_000),
    });
    const expRes = await request(app).get(`/api/v1/passport/${rawExpiredToken}`);
    assert.equal(expRes.status, 410);
  });

  it('Security Hardening: secrets startup, DEMO_MODE gate, weak passwords, query injection, refresh rotation, upload rules, and rate limit', async () => {
    const backendDir = path.join(__dirname, '..');

    // 1. Production startup refuses to start when secrets are missing or shorter than 32 chars
    assert.throws(() => {
      execFileSync(process.execPath, ['-e', "require('./src/config/secrets')"], {
        cwd: backendDir,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          JWT_ACCESS_SECRET: '',
          JWT_REFRESH_SECRET: 'b'.repeat(32),
          INTERNAL_SERVICE_SECRET: 'c'.repeat(32),
        },
        stdio: 'pipe',
      });
    });
    assert.throws(() => {
      execFileSync(process.execPath, ['-e', "require('./src/config/secrets')"], {
        cwd: backendDir,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          JWT_ACCESS_SECRET: 'too-short',
          JWT_REFRESH_SECRET: 'b'.repeat(32),
          INTERNAL_SERVICE_SECRET: 'c'.repeat(32),
        },
        stdio: 'pipe',
      });
    });

    // 1b. Production with DEMO_MODE=true logs a loud warning (and still requires valid secrets)
    const prodWarnOut = execFileSync(
      process.execPath,
      ['-e', "require('./src/config/secrets').validateSecrets()"],
      {
        cwd: backendDir,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          DEMO_MODE: 'true',
          JWT_ACCESS_SECRET: 'a'.repeat(32),
          JWT_REFRESH_SECRET: 'b'.repeat(32),
          INTERNAL_SERVICE_SECRET: 'c'.repeat(32),
        },
        encoding: 'utf-8',
      }
    );
    assert.equal(typeof prodWarnOut, 'string');
    const prodWarnCheck = execFileSync(
      process.execPath,
      ['-e', "const orig=console.warn; let w=''; console.warn=(m)=>{w+=m}; require('./src/config/secrets').validateSecrets(); process.stdout.write(w);"],
      {
        cwd: backendDir,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          DEMO_MODE: 'true',
          JWT_ACCESS_SECRET: 'a'.repeat(32),
          JWT_REFRESH_SECRET: 'b'.repeat(32),
          INTERNAL_SERVICE_SECRET: 'c'.repeat(32),
        },
        encoding: 'utf-8',
      }
    );
    assert.match(prodWarnCheck, /SECURITY WARNING/i);

    // 1c. Development secrets persist once in dev-secrets file and are reused across restarts
    const tempDevSecrets = path.join(backendDir, '.tmp-dev-secrets-test.json');
    try {
      if (fs.existsSync(tempDevSecrets)) fs.unlinkSync(tempDevSecrets);
      const devEnv = {
        ...process.env,
        NODE_ENV: 'development',
        DEV_SECRETS_FILE: tempDevSecrets,
        JWT_ACCESS_SECRET: '',
        JWT_REFRESH_SECRET: '',
        INTERNAL_SERVICE_SECRET: '',
      };
      const script =
        "const s = require('./src/config/secrets'); s.validateSecrets(); console.log(JSON.stringify([s.getJwtAccessSecret(), s.getJwtRefreshSecret(), s.getInternalServiceSecret()]));";
      const firstRun = JSON.parse(
        execFileSync(process.execPath, ['-e', script], { cwd: backendDir, env: devEnv, encoding: 'utf-8' }).trim()
      );
      const secondRun = JSON.parse(
        execFileSync(process.execPath, ['-e', script], { cwd: backendDir, env: devEnv, encoding: 'utf-8' }).trim()
      );
      assert.deepEqual(secondRun, firstRun);
      assert.ok(fs.existsSync(tempDevSecrets));

      // 1d. A dev-secrets file starting with a UTF-8 BOM (\uFEFF) still loads cleanly
      const bomSecretsPayload = {
        JWT_ACCESS_SECRET: 'bom-test-access-secret-at-least-32-chars!!',
        JWT_REFRESH_SECRET: 'bom-test-refresh-secret-at-least-32-chars!',
        INTERNAL_SERVICE_SECRET: 'bom-test-internal-secret-at-least-32-chars',
      };
      fs.writeFileSync(tempDevSecrets, `\uFEFF${JSON.stringify(bomSecretsPayload, null, 2)}`, 'utf-8');
      const bomRun = JSON.parse(
        execFileSync(process.execPath, ['-e', script], { cwd: backendDir, env: devEnv, encoding: 'utf-8' }).trim()
      );
      assert.deepEqual(bomRun, [
        bomSecretsPayload.JWT_ACCESS_SECRET,
        bomSecretsPayload.JWT_REFRESH_SECRET,
        bomSecretsPayload.INTERNAL_SERVICE_SECRET,
      ]);

      const nodemonCfg = JSON.parse(fs.readFileSync(path.join(backendDir, 'nodemon.json'), 'utf-8'));
      assert.deepEqual(nodemonCfg.watch, ['src']);
      assert.ok(nodemonCfg.ignore.some((p) => p.includes('data')));
      assert.ok(nodemonCfg.ignore.some((p) => p.includes('uploads')));
      assert.ok(nodemonCfg.ignore.some((p) => p.includes('generated_reports')));
    } finally {
      if (fs.existsSync(tempDevSecrets)) fs.unlinkSync(tempDevSecrets);
    }

    // 2. Demo access requires explicit opt-in:
    //    - NODE_ENV=development with NO DEMO_MODE -> OFF (404)
    //    - NODE_ENV=development with DEMO_MODE=false -> OFF (404 + login blocked)
    //    - NODE_ENV=production with NO DEMO_MODE -> OFF (404 + login blocked)
    const prevNodeEnv = process.env.NODE_ENV;
    const prevDemo = process.env.DEMO_MODE;
    const prevJwtA = process.env.JWT_ACCESS_SECRET;
    const prevJwtR = process.env.JWT_REFRESH_SECRET;
    const prevInt = process.env.INTERNAL_SERVICE_SECRET;
    try {
      process.env.NODE_ENV = 'development';
      delete process.env.DEMO_MODE;

      const demoDevDefault = await request(app).post('/api/v1/auth/demo');
      assert.equal(demoDevDefault.status, 404);
      process.env.DEMO_MODE = 'true';
      const demoDevEnabled = await request(app).post('/api/v1/auth/demo');
      assert.equal(demoDevEnabled.status, 200);
      assert.ok(demoDevEnabled.body.accessToken);
      assert.ok(demoDevEnabled.body.refreshToken);

      const demoSum = await request(app)
        .get('/api/v1/calculations/summary?period=2026-11')
        .set('Authorization', `Bearer ${demoDevEnabled.body.accessToken}`);
      assert.equal(demoSum.status, 200);
      assert.equal(demoSum.body.total, 1785);

      process.env.DEMO_MODE = 'false';
      const demoDevOff = await request(app).post('/api/v1/auth/demo');
      assert.equal(demoDevOff.status, 404);
      const demoLoginOff = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'owner@abcmanufacturing.com', password: 'Demo@1234' });
      assert.equal(demoLoginOff.status, 401);

      process.env.NODE_ENV = 'production';
      delete process.env.DEMO_MODE;
      process.env.JWT_ACCESS_SECRET = 'a'.repeat(32);
      process.env.JWT_REFRESH_SECRET = 'b'.repeat(32);
      process.env.INTERNAL_SERVICE_SECRET = 'c'.repeat(32);

      const demoProdDefault = await request(app).post('/api/v1/auth/demo');
      assert.equal(demoProdDefault.status, 404);
      const demoProdLogin = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: 'owner@abcmanufacturing.com', password: 'Demo@1234' });
      assert.equal(demoProdLogin.status, 401);
    } finally {
      process.env.NODE_ENV = prevNodeEnv;
      if (prevDemo === undefined) delete process.env.DEMO_MODE;
      else process.env.DEMO_MODE = prevDemo;
      if (prevJwtA === undefined) delete process.env.JWT_ACCESS_SECRET;
      else process.env.JWT_ACCESS_SECRET = prevJwtA;
      if (prevJwtR === undefined) delete process.env.JWT_REFRESH_SECRET;
      else process.env.JWT_REFRESH_SECRET = prevJwtR;
      if (prevInt === undefined) delete process.env.INTERNAL_SERVICE_SECRET;
      else process.env.INTERNAL_SERVICE_SECRET = prevInt;
    }

    // 3. Password policy rejects short, email-identical, and common passwords
    for (const badPassword of ['short123', 'sec@company.com', 'password123']) {
      const weakRes = await request(app).post('/api/v1/auth/register').send({
        name: 'Sec Tester',
        email: 'sec@company.com',
        password: badPassword,
        companyName: 'Sec Corp',
      });
      assert.equal(weakRes.status, 400);
    }

    // Register valid account and test refresh token SHA-256 + rotation
    const regRes = await request(app).post('/api/v1/auth/register').send({
      name: 'Sec Tester',
      email: 'sec@company.com',
      password: 'StrongPassword#2026',
      companyName: 'Sec Corp',
    });
    assert.equal(regRes.status, 201);
    const accessToken = regRes.body.accessToken;
    const firstRefresh = regRes.body.refreshToken;
    const dbUser = await User.findById(regRes.body.user.id).lean();
    assert.match(dbUser.refreshTokenHash, /^[a-f0-9]{64}$/);

    const rotRes = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: firstRefresh });
    assert.equal(rotRes.status, 200);
    assert.notEqual(rotRes.body.refreshToken, firstRefresh);

    const replayRes = await request(app).post('/api/v1/auth/refresh').send({ refreshToken: firstRefresh });
    assert.equal(replayRes.status, 401);

    // 4. Query injection like period[$ne]=zzz returns 400 across routes
    for (const endpoint of [
      '/api/v1/activities?period[$ne]=zzz',
      '/api/v1/calculations/summary?period[$ne]=zzz',
      '/api/v1/reports/preview?period[$ne]=zzz',
    ]) {
      const injRes = await request(app).get(endpoint).set('Authorization', `Bearer ${accessToken}`);
      assert.equal(injRes.status, 400, `Expected 400 for ${endpoint}`);
    }

    // 5. Upload allowlist rejects MIME/extension mismatch and stores valid CSV under random name
    const badUpload = await request(app)
      .post('/api/v1/documents/upload')
      .set('Authorization', `Bearer ${accessToken}`)
      .attach('file', Buffer.from('plain text'), { filename: 'evil.png', contentType: 'text/plain' });
    assert.equal(badUpload.status, 400);

    const goodUpload = await request(app)
      .post('/api/v1/documents/upload')
      .set('Authorization', `Bearer ${accessToken}`)
      .attach('file', Buffer.from('period,kwh\n2026-11,500\n'), {
        filename: 'My Secret Invoice Name.csv',
        contentType: 'text/csv',
      });
    assert.equal(goodUpload.status, 201);
    const storageKey = goodUpload.body.file.storageKey;
    assert.match(storageKey, /^[a-f0-9]{32}\.csv$/);
    const uploadedPath = path.join(backendDir, 'uploads', storageKey);
    if (fs.existsSync(uploadedPath)) fs.unlinkSync(uploadedPath);

    // 6. Rate limiter returns 429 on 11th attempt when DISABLE_RATE_LIMIT is off
    const prevSkip = process.env.DISABLE_RATE_LIMIT;
    try {
      process.env.DISABLE_RATE_LIMIT = 'false';
      const rlEmail = 'ratelimit-test@company.com';
      for (let i = 0; i < 10; i += 1) {
        const res = await request(app)
          .post('/api/v1/auth/login')
          .send({ email: rlEmail, password: 'WrongPassword123!' });
        assert.equal(res.status, 401);
      }
      const blocked = await request(app)
        .post('/api/v1/auth/login')
        .send({ email: rlEmail, password: 'WrongPassword123!' });
      assert.equal(blocked.status, 429);
    } finally {
      process.env.DISABLE_RATE_LIMIT = prevSkip;
    }

    // 7. Tests must leave backend/data/ecoledger-db.json untouched
    const afterDbExists = fs.existsSync(DATA_DB_FILE);
    assert.equal(afterDbExists, initialDbExists);
    if (initialDbExists) {
      assert.equal(fs.statSync(DATA_DB_FILE).mtimeMs, initialDbMtime);
    }
  });

  it('Python Client Resilience: returns 503 without leaking X-Internal-Secret in logs and exposes /api/v1/health', async () => {
    // Obtain an unused local port by binding and immediately closing
    const probe = http.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const deadPort = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));

    const demo = await request(app).post('/api/v1/auth/demo');
    assert.equal(demo.status, 200);
    const token = demo.body.accessToken;

    const prevUrl = process.env.PYTHON_SERVICE_URL;
    const prevSecret = process.env.INTERNAL_SERVICE_SECRET;
    const prevTimeout = process.env.PYTHON_SERVICE_TIMEOUT_MS;
    const testSecret = 'super-secret-python-bridge-token-123456';

    const capturedLogs = [];
    const origErr = console.error;
    const origWarn = console.warn;
    console.error = (...args) => capturedLogs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));
    console.warn = (...args) => capturedLogs.push(args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '));

    try {
      process.env.PYTHON_SERVICE_URL = `http://127.0.0.1:${deadPort}`;
      process.env.INTERNAL_SERVICE_SECRET = testSecret;

      // Health reports python: down when unreachable
      const healthDown = await request(app).get('/api/v1/health');
      assert.equal(healthDown.status, 200);
      assert.deepEqual(healthDown.body, { backend: 'ok', python: 'down' });

      // Route calling Python returns 503 with clear message (ECONNREFUSED)
      const simRes = await request(app)
        .post('/api/v1/recommendations/simulate')
        .set('Authorization', `Bearer ${token}`)
        .send({ period: '2026-10', electricityReductionPct: 10 });
      assert.equal(simRes.status, 503);
      assert.deepEqual(simRes.body, {
        error: 'Calculation service unavailable. Start the Python service on port 8000.',
      });

      // Explicit calculations/run returns 503 when Python is down
      const calcRunRes = await request(app)
        .post('/api/v1/calculations/run')
        .set('Authorization', `Bearer ${token}`)
        .send({ period: '2026-10', recalculate: true });
      assert.equal(calcRunRes.status, 503);
      assert.deepEqual(calcRunRes.body, {
        error: 'Calculation service unavailable. Start the Python service on port 8000.',
      });

      // Timeout case also returns 503 and logs no secret
      const slowServer = http.createServer((req, res) => {
        if (req.url === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ status: 'ok' }));
          return;
        }
        // Intentionally hang past timeout
      });
      await new Promise((resolve) => slowServer.listen(0, '127.0.0.1', resolve));
      try {
        process.env.PYTHON_SERVICE_URL = `http://127.0.0.1:${slowServer.address().port}`;
        process.env.PYTHON_SERVICE_TIMEOUT_MS = '100';

        // Health returns ok when Python /health responds 200
        const healthUp = await request(app).get('/api/v1/health');
        assert.equal(healthUp.status, 200);
        assert.deepEqual(healthUp.body, { backend: 'ok', python: 'ok' });

        const timeoutRes = await request(app)
          .post('/api/v1/recommendations/simulate')
          .set('Authorization', `Bearer ${token}`)
          .send({ period: '2026-10', electricityReductionPct: 10 });
        assert.equal(timeoutRes.status, 503);
        assert.deepEqual(timeoutRes.body, {
          error: 'Calculation service unavailable. Start the Python service on port 8000.',
        });
      } finally {
        slowServer.closeAllConnections?.();
        await new Promise((resolve) => slowServer.close(resolve));
      }

      // Verify zero log lines contain the secret or X-Internal-Secret header
      assert.ok(capturedLogs.length > 0);
      for (const line of capturedLogs) {
        assert.ok(!line.includes(testSecret), 'Log line leaked INTERNAL_SERVICE_SECRET');
        assert.ok(!/x-internal-secret/i.test(line), 'Log line leaked X-Internal-Secret header');
      }
    } finally {
      console.error = origErr;
      console.warn = origWarn;
      if (prevUrl === undefined) delete process.env.PYTHON_SERVICE_URL;
      else process.env.PYTHON_SERVICE_URL = prevUrl;
      if (prevSecret === undefined) delete process.env.INTERNAL_SERVICE_SECRET;
      else process.env.INTERNAL_SERVICE_SECRET = prevSecret;
      if (prevTimeout === undefined) delete process.env.PYTHON_SERVICE_TIMEOUT_MS;
      else process.env.PYTHON_SERVICE_TIMEOUT_MS = prevTimeout;
    }
  });

  it('Resilience: demo seed with Python down gives 1785 kg, activity pending_calculation retries on recovery, and recalculatePeriod is idempotent', async () => {
    const probe = http.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const deadPort = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));

    const prevUrl = process.env.PYTHON_SERVICE_URL;
    try {
      process.env.PYTHON_SERVICE_URL = `http://127.0.0.1:${deadPort}`;

      // 1. Delete demo user/activities/calculations to force fresh demo seeding while Python is DOWN
      const oldDemo = await User.findOne({ email: 'owner@abcmanufacturing.com' }).lean();
      if (oldDemo) {
        await Calculation.deleteMany({ organizationId: oldDemo.organizationId });
        await Activity.deleteMany({ organizationId: oldDemo.organizationId });
        await Organization.findOneAndDelete({ _id: oldDemo.organizationId });
        await User.findOneAndDelete({ _id: oldDemo._id });
      }

      const seededOwner = await seedDemoCompany();
      const novDownSummary = await getSummaryForPeriod(seededOwner.organizationId, '2026-11');
      assert.equal(novDownSummary.total, 1785);
      assert.equal(novDownSummary.scope3, 1785);

      // 2. Register fresh org and create activity while Python is DOWN -> 201 pending_calculation
      const reg = await request(app).post('/api/v1/auth/register').send({
        name: 'Outage Tester',
        email: 'outage@example.com',
        password: 'Password123!',
        companyName: 'Outage Co',
      });
      assert.equal(reg.status, 201);
      const token = reg.body.accessToken;
      const orgId = reg.body.organization._id;

      const createDown = await request(app)
        .post('/api/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .send({
          activityType: 'electricity',
          quantity: 1000,
          unit: 'kWh',
          reportingPeriodKey: '2026-11',
        });
      assert.equal(createDown.status, 201);
      assert.equal(createDown.body.calculation.status, 'pending_calculation');
      assert.equal(createDown.body.summary.pendingCount, 1);

      // Also insert an orphaned Activity with NO Calculation document
      const orphanAct = await Activity.create({
        organizationId: orgId,
        activityType: 'fuel',
        category: 'stationary_combustion',
        subType: 'diesel',
        fuelType: 'diesel',
        quantity: 100,
        unit: 'litre',
        reportingPeriodKey: '2026-11',
        verificationStatus: 'verified',
        createdBy: reg.body.user.id,
      });

      // 3. Bring Python stub UP -> GET /api/v1/health triggers pending + orphan recalculation
      const pyStub = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          if (req.url === '/health') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ status: 'ok' }));
            return;
          }
          if (req.url === '/internal/carbon/calculate') {
            const payload = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
            const results = (payload.activities || []).map((a) => {
              const factor = (payload.emissionFactors || []).find(
                (f) => f.activityType === a.activityType && f.subType === (a.subType || 'grid')
              );
              const val = factor ? Number((Number(a.quantity) * Number(factor.value)).toFixed(2)) : 0;
              return {
                activityId: a.activityId,
                status: 'calculated',
                scope: factor.scope,
                activityQuantity: a.quantity,
                activityUnit: a.unit,
                normalizedQuantity: a.quantity,
                normalizedUnit: factor.expectedActivityUnit,
                emissionFactor: { factorId: factor.factorId, code: factor.code, value: factor.value, unit: factor.unit, version: factor.version, sourceName: factor.sourceName },
                emissionsValue: val,
                emissionsUnit: 'kgCO2e',
                reportingPeriod: a.reportingPeriod,
              };
            });
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ results, summary: {} }));
            return;
          }
          res.writeHead(404);
          res.end();
        });
      });
      await new Promise((resolve) => pyStub.listen(0, '127.0.0.1', resolve));
      try {
        process.env.PYTHON_SERVICE_URL = `http://127.0.0.1:${pyStub.address().port}`;

        const healthRes = await request(app).get('/api/v1/health');
        assert.equal(healthRes.status, 200);
        assert.equal(healthRes.body.python, 'ok');

        // Summary reads do not run recovery. An explicit calculation settles pending work.
        const beforeRecovery = await request(app)
          .get('/api/v1/calculations/summary?period=2026-11')
          .set('Authorization', `Bearer ${token}`);
        assert.ok(beforeRecovery.body.pendingCount > 0);
        await recalculatePeriod(orgId, '2026-11');
        const sumUp = await request(app)
          .get('/api/v1/calculations/summary?period=2026-11')
          .set('Authorization', `Bearer ${token}`);
        assert.equal(sumUp.status, 200);
        assert.equal(sumUp.body.pendingCount, 0);
        // 1000 * 0.675 (675) + 100 * 2.66155 (266.16) = 941.16
        assert.equal(sumUp.body.total, 941.16);

        // 4. Running recalculatePeriod twice is strictly idempotent (no duplicate Calculations)
        await recalculatePeriod(orgId, '2026-11', { recalculate: true });
        await recalculatePeriod(orgId, '2026-11', { recalculate: true });
        const calcsAfter = await Calculation.find({ organizationId: orgId, reportingPeriod: '2026-11' }).lean();
        assert.equal(calcsAfter.length, 2);
        assert.ok(calcsAfter.some((c) => String(c.activityId) === String(orphanAct._id)));

        // Demo org recalculated with Python UP produces identical 1,785 kg total
        await recalculatePeriod(seededOwner.organizationId, '2026-11', { recalculate: true });
        const novUpSummary = await getSummaryForPeriod(seededOwner.organizationId, '2026-11');
        assert.equal(novUpSummary.total, 1785);
      } finally {
        await new Promise((resolve) => pyStub.close(resolve));
      }
    } finally {
      if (prevUrl === undefined) delete process.env.PYTHON_SERVICE_URL;
      else process.env.PYTHON_SERVICE_URL = prevUrl;
    }
  });

  it('Stale session returns 401 after DB reset, dashboard/activities flag TODO_VERIFY, and start-dev/nodemon checks pass', async () => {
    // 1. Register & log in, then delete user & organization (simulating DB reset) -> 401
    const reg = await request(app).post('/api/v1/auth/register').send({
      name: 'Stale User',
      email: 'stale@example.com',
      password: 'Password123!',
      companyName: 'Stale Corp',
    });
    assert.equal(reg.status, 201);
    const staleToken = reg.body.accessToken;
    const staleRefresh = reg.body.refreshToken;
    const staleOrgId = reg.body.organization._id;
    const staleUserId = reg.body.user.id;

    // Delete only the organization first -> must return 401 instead of 200 with 0 kg
    await Organization.findOneAndDelete({ _id: staleOrgId });
    const missingOrgSum = await request(app)
      .get('/api/v1/calculations/summary?period=2026-11')
      .set('Authorization', `Bearer ${staleToken}`);
    assert.equal(missingOrgSum.status, 401);

    const missingOrgRefresh = await request(app)
      .post('/api/v1/auth/refresh')
      .send({ refreshToken: staleRefresh });
    assert.equal(missingOrgRefresh.status, 401);

    // Also delete user -> must return 401
    await User.findOneAndDelete({ _id: staleUserId });
    const missingUserMe = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${staleToken}`);
    assert.equal(missingUserMe.status, 401);

    // 2. Dashboard summary & activities flag TODO_VERIFY factors as unverified
    const demo = await request(app).post('/api/v1/auth/demo');
    assert.equal(demo.status, 200);
    const demoSum = await request(app)
      .get('/api/v1/calculations/summary?period=2026-11')
      .set('Authorization', `Bearer ${demo.body.accessToken}`);
    assert.equal(demoSum.status, 200);
    assert.equal(demoSum.body.hasUnverifiedFactors, true);
    assert.ok(demoSum.body.unverifiedFactorCodes.includes('MAT_PLASTIC_AVG_2026'));
    assert.ok(demoSum.body.hotspots.every((h) => h.unverified === true && h.verificationStatus === 'TODO_VERIFY'));

    const demoActs = await request(app)
      .get('/api/v1/activities?period=2026-11')
      .set('Authorization', `Bearer ${demo.body.accessToken}`);
    assert.equal(demoActs.status, 200);
    assert.ok(demoActs.body.every((a) => a.calculation.emissionFactor.verificationStatus === 'TODO_VERIFY'));
    assert.ok(demoActs.body.every((a) => a.calculation.emissionFactor.unverified === true));

    // 3. start-dev.ps1 & backend/nodemon.json clean-checkout checks
    const repoRoot = path.join(__dirname, '..', '..');
    const startDev = fs.readFileSync(path.join(repoRoot, 'start-dev.ps1'), 'utf-8');
    assert.match(startDev, /py -3 -m venv/);
    assert.match(startDev, /requirements\.txt/);
    assert.match(startDev, /5000, 8000, 5173/);
    assert.match(startDev, /\$env:INTERNAL_SERVICE_SECRET/);

    const nodemonCfg = JSON.parse(
      fs.readFileSync(path.join(__dirname, '..', 'nodemon.json'), 'utf-8')
    );
    assert.deepEqual(nodemonCfg.watch, ['src']);
  });

  it('Factor Audit & Transparency: verified vs TODO_VERIFY flags, unit conversions, mixed scopes, and FACTOR_AUDIT.md', async () => {
    const repoRoot = path.join(__dirname, '..', '..');
    const seedFactors = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'seed', 'emission-factors.json'), 'utf-8')
    );
    assert.equal(seedFactors.length, 11);

    const verifiedCodes = ['IN_GRID_ELECTRICITY_2026', 'IN_DIESEL_COMBUSTION_2026', 'IN_PETROL_COMBUSTION_2026'];
    for (const f of seedFactors) {
      if (verifiedCodes.includes(f.code)) {
        assert.equal(f.sourceStatus, 'verified');
        assert.equal(f.verificationStatus, 'verified');
      } else {
        assert.equal(f.sourceStatus, 'TODO_VERIFY');
        assert.equal(f.verificationStatus, 'TODO_VERIFY');
      }
    }

    const auditMd = fs.readFileSync(path.join(repoRoot, 'docs', 'FACTOR_AUDIT.md'), 'utf-8');
    const auditRows = auditMd
      .split(/\r?\n/)
      .filter((line) => line.startsWith('| `'));
    assert.equal(auditRows.length, 11);
    for (const f of seedFactors) {
      assert.ok(auditMd.includes(`\`${f.code}\``), `Missing ${f.code} in FACTOR_AUDIT.md`);
    }
    const verifiedAuditRows = auditRows.filter((line) => line.includes('| `VERIFIED` |'));
    const todoAuditRows = auditRows.filter((line) => line.includes('| `TODO_VERIFY` |'));
    assert.equal(verifiedAuditRows.length, 3);
    assert.equal(todoAuditRows.length, 8);

    const reg = await request(app).post('/api/v1/auth/register').send({
      name: 'Audit Tester',
      email: 'audit-tester@example.com',
      password: 'Password123!',
      companyName: 'Audit Precision Works',
    });
    assert.equal(reg.status, 201);
    const token = reg.body.accessToken;
    const orgId = reg.body.organization._id;
    const userId = reg.body.user.id;

    // 1 MWh electricity (verified, 0.675 * 1000 = 675 kg Scope 2)
    const elecRes = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .send({
        activityType: 'electricity',
        quantity: 1,
        unit: 'MWh',
        reportingPeriodKey: '2026-08',
      });
    assert.equal(elecRes.status, 201);

    // 0.2 kL diesel (verified, 200 L * 2.66155 = 532.31 kg Scope 1)
    const dieselRes = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .send({
        activityType: 'fuel',
        subType: 'diesel',
        quantity: 0.2,
        unit: 'kL',
        reportingPeriodKey: '2026-08',
      });
    assert.equal(dieselRes.status, 201);

    // 1 tonne plastic (TODO_VERIFY, 1000 kg * 3.10 = 3100 kg Scope 3)
    const plasticRes = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .send({
        activityType: 'purchased_material',
        subType: 'plastic',
        quantity: 1,
        unit: 'tonne',
        reportingPeriodKey: '2026-08',
      });
    assert.equal(plasticRes.status, 201);

    // Missing factor for unknown material must NOT silently return zero; must become incomplete_missing_factor
    const missingAct = await Activity.create({
      organizationId: orgId,
      activityType: 'purchased_material',
      category: 'purchased_goods',
      materialType: 'titanium',
      subType: 'titanium',
      quantity: 100,
      unit: 'kg',
      reportingPeriodKey: '2026-08',
      verificationStatus: 'verified',
      createdBy: userId,
    });
    await recalculatePeriod(orgId, '2026-08', { recalculate: true, fallbackToLocal: true });

    const actsList = await request(app)
      .get('/api/v1/activities?period=2026-08')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(actsList.status, 200);
    const elecAct = actsList.body.find((a) => a.activityType === 'electricity');
    const dieselAct = actsList.body.find((a) => a.subType === 'diesel');
    const plasticAct = actsList.body.find((a) => a.subType === 'plastic');
    assert.equal(elecAct.calculation.emissions.value, 675);
    assert.equal(elecAct.calculation.scope, 2);
    assert.equal(elecAct.calculation.emissionFactor.verificationStatus, 'verified');
    assert.equal(elecAct.calculation.emissionFactor.unverified, false);
    assert.equal(dieselAct.calculation.emissions.value, 532.31);
    assert.equal(dieselAct.calculation.scope, 1);
    assert.equal(dieselAct.calculation.emissionFactor.verificationStatus, 'verified');
    assert.equal(dieselAct.calculation.emissionFactor.unverified, false);
    assert.equal(plasticAct.calculation.emissions.value, 3100);
    assert.equal(plasticAct.calculation.scope, 3);
    assert.equal(plasticAct.calculation.emissionFactor.verificationStatus, 'TODO_VERIFY');
    assert.equal(plasticAct.calculation.emissionFactor.unverified, true);

    const missingCalc = await Calculation.findOne({ activityId: missingAct._id }).lean();
    assert.equal(missingCalc.status, 'incomplete_missing_factor');

    // Dashboard summary flags unverified factors and reports exact Scope 1/2/3 totals
    const sumRes = await request(app)
      .get('/api/v1/calculations/summary?period=2026-08')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(sumRes.status, 200);
    assert.equal(sumRes.body.scope1, 532.31);
    assert.equal(sumRes.body.scope2, 675);
    assert.equal(sumRes.body.scope3, 3100);
    assert.equal(sumRes.body.total, 4307.31);
    assert.equal(sumRes.body.incompleteCount, 1);
    assert.equal(sumRes.body.hasUnverifiedFactors, true);
    assert.deepEqual(sumRes.body.unverifiedFactorCodes, ['MAT_PLASTIC_AVG_2026']);

    const plasticHotspot = sumRes.body.hotspots.find((h) => h.activityType === 'purchased_material');
    const elecHotspot = sumRes.body.hotspots.find((h) => h.activityType === 'electricity');
    assert.equal(plasticHotspot.unverified, true);
    assert.equal(elecHotspot.unverified, false);

    // Preview, PDF, and public Passport reflect verified vs TODO_VERIFY flags
    const previewRes = await request(app)
      .get('/api/v1/reports/preview?period=2026-08')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(previewRes.status, 200);
    assert.equal(previewRes.body.hasUnverifiedFactors, true);
    const prevPlastic = previewRes.body.factorSnapshots.find((s) => s.code === 'MAT_PLASTIC_AVG_2026');
    const prevGrid = previewRes.body.factorSnapshots.find((s) => s.code === 'IN_GRID_ELECTRICITY_2026');
    assert.equal(prevPlastic.verificationStatus, 'TODO_VERIFY');
    assert.equal(prevPlastic.unverified, true);
    assert.equal(prevGrid.verificationStatus, 'verified');
    assert.equal(prevGrid.unverified, false);

    const genRes = await request(app)
      .post('/api/v1/reports/generate')
      .set('Authorization', `Bearer ${token}`)
      .send({ period: '2026-08' });
    assert.equal(genRes.status, 201);
    assert.equal(genRes.body.filePath, undefined);
    const genFilePath1 = await getReportFilePath(genRes.body._id);
    const pdfText = extractPdfText(genFilePath1);
    fs.unlinkSync(genFilePath1);
    assert.match(pdfText, /CEA CO2 Baseline Database v22\.0/);
    assert.match(pdfText, /UK Government GHG Conversion Factors 2026/);
    assert.match(pdfText, /Unverified factor - source pending/);
    assert.ok(!pdfText.includes('TODO_VERIFY'));

    const shareRes = await request(app)
      .post(`/api/v1/reports/${genRes.body._id}/share`)
      .set('Authorization', `Bearer ${token}`);
    assert.equal(shareRes.status, 201);
    const passRes = await request(app).get(`/api/v1/passport/${shareRes.body.token}`);
    assert.equal(passRes.status, 200);
    assert.equal(passRes.body.hasUnverifiedFactors, true);
    assert.equal(passRes.body.factorSnapshots.find((s) => s.code === 'IN_DIESEL_COMBUSTION_2026').unverified, false);
    assert.equal(passRes.body.factorSnapshots.find((s) => s.code === 'MAT_PLASTIC_AVG_2026').unverified, true);
  });

  it('Implementation Consistency: FACTOR_AUDIT matches seed/emission-factors.json, UK secondary labels, and consistent per-activity unverified flagging', async () => {
    const repoRoot = path.join(__dirname, '..', '..');
    const seedFactors = JSON.parse(
      fs.readFileSync(path.join(repoRoot, 'seed', 'emission-factors.json'), 'utf-8')
    );
    const auditMd = fs.readFileSync(path.join(repoRoot, 'docs', 'FACTOR_AUDIT.md'), 'utf-8');
    const auditRows = auditMd.split(/\r?\n/).filter((line) => line.startsWith('| `'));
    assert.equal(seedFactors.length, 11);
    assert.equal(auditRows.length, 11);

    // 1. Compare every factor in FACTOR_AUDIT.md against seed/emission-factors.json (value, unit, scope, year, source, status)
    for (const f of seedFactors) {
      const row = auditRows.find((line) => line.startsWith(`| \`${f.code}\` |`));
      assert.ok(row, `Expected audit table row for ${f.code}`);
      const cols = row.split('|').slice(1, -1).map((c) => c.trim());
      assert.equal(cols.length, 11, `Expected 11 columns for ${f.code}`);
      const valStr = cols[2].replace(/`/g, '');
      const unitStr = cols[3].replace(/`/g, '');
      const scopeNum = Number(cols[4]);
      const yearStr = cols[8];
      const statusStr = cols[10].replace(/`/g, '');

      assert.equal(Number(valStr), Number(f.value), `Value mismatch for ${f.code}`);
      assert.equal(unitStr, f.unit, `Unit mismatch for ${f.code}`);
      assert.equal(scopeNum, f.scope, `Scope mismatch for ${f.code}`);
      assert.ok(yearStr.includes(String(f.reportingYear)), `Year mismatch for ${f.code}`);

      if (f.sourceStatus === 'verified') {
        assert.equal(f.verificationStatus, 'verified');
        assert.equal(statusStr, 'VERIFIED');
      } else {
        assert.equal(f.sourceStatus, 'TODO_VERIFY');
        assert.equal(f.verificationStatus, 'TODO_VERIFY');
        assert.equal(statusStr, 'TODO_VERIFY');
      }
    }

    // 2. Diesel & petrol from UK DESNZ must be clearly labelled as UK secondary factors, not India-specific
    for (const ukCode of ['IN_DIESEL_COMBUSTION_2026', 'IN_PETROL_COMBUSTION_2026']) {
      const seedUk = seedFactors.find((f) => f.code === ukCode);
      assert.equal(seedUk.region, 'UK');
      assert.match(seedUk.name, /UK Secondary Factor/i);
      assert.match(seedUk.source.name, /UK secondary factor/i);
      const auditUk = auditRows.find((line) => line.startsWith(`| \`${ukCode}\` |`));
      assert.match(auditUk, /UK secondary factor/i);
      assert.match(auditUk, /not India-specific/i);
    }

    // 3. seedEmissionFactors versions factor if region/name updates cleanly
    await seedEmissionFactors([
      {
        code: 'TEST_REGION_FACTOR',
        activityType: 'fuel',
        category: 'stationary_combustion',
        subType: 'test_oil',
        name: 'Test Oil',
        region: 'India',
        value: 2.5,
        unit: 'kgCO2e/litre',
        expectedActivityUnit: 'litre',
        scope: 1,
        source: { name: 'Test Ref' },
        sourceStatus: 'TODO_VERIFY',
        verificationStatus: 'TODO_VERIFY',
        reportingYear: 2026,
        version: 1,
      },
    ]);
    await seedEmissionFactors([
      {
        code: 'TEST_REGION_FACTOR',
        activityType: 'fuel',
        category: 'stationary_combustion',
        subType: 'test_oil',
        name: 'Test Oil (UK Secondary)',
        region: 'UK',
        value: 2.5,
        unit: 'kgCO2e/litre',
        expectedActivityUnit: 'litre',
        scope: 1,
        source: { name: 'Test Ref' },
        sourceStatus: 'TODO_VERIFY',
        verificationStatus: 'TODO_VERIFY',
        reportingYear: 2026,
        version: 1,
      },
    ]);
    const regVersions = await EmissionFactor.find({ code: 'TEST_REGION_FACTOR' }).sort({ version: 1 }).lean();
    assert.equal(regVersions.length, 2);
    assert.equal(regVersions[0].status, 'superseded');
    assert.equal(regVersions[1].status, 'active');
    assert.equal(regVersions[1].region, 'UK');

    // 4. End-to-end consistency across Dashboard summary/breakdown, single activity, Passport preview/link, and PDF
    const reg = await request(app).post('/api/v1/auth/register').send({
      name: 'Consistency Checker',
      email: 'consistency@example.com',
      password: 'Password123!',
      companyName: 'Consistency Works Pvt Ltd',
    });
    assert.equal(reg.status, 201);
    const token = reg.body.accessToken;
    const orgId = reg.body.organization._id;

    const actPayloads = [
      { activityType: 'electricity', quantity: 1000, unit: 'kWh', reportingPeriodKey: '2026-07' }, // verified India grid
      { activityType: 'fuel', subType: 'diesel', quantity: 100, unit: 'litre', reportingPeriodKey: '2026-07' }, // verified UK secondary
      { activityType: 'fuel', subType: 'petrol', quantity: 50, unit: 'litre', reportingPeriodKey: '2026-07' }, // verified UK secondary
      { activityType: 'fuel', subType: 'lpg', quantity: 20, unit: 'kg', reportingPeriodKey: '2026-07' }, // TODO_VERIFY
      { activityType: 'purchased_material', subType: 'plastic', quantity: 100, unit: 'kg', reportingPeriodKey: '2026-07' }, // TODO_VERIFY
    ];
    const createdIds = {};
    for (const p of actPayloads) {
      const res = await request(app).post('/api/v1/activities').set('Authorization', `Bearer ${token}`).send(p);
      assert.equal(res.status, 201);
      createdIds[p.subType || 'grid'] = res.body.activity._id;
    }
    await recalculatePeriod(orgId, '2026-07', { recalculate: true, fallbackToLocal: true });

    // Single activity endpoint preserves region + unverified flag consistently
    const dieselOne = await request(app)
      .get(`/api/v1/activities/${createdIds.diesel}`)
      .set('Authorization', `Bearer ${token}`);
    assert.equal(dieselOne.status, 200);
    assert.equal(dieselOne.body.calculation.emissionFactor.region, 'UK');
    assert.equal(dieselOne.body.calculation.emissionFactor.unverified, false);

    const lpgOne = await request(app)
      .get(`/api/v1/activities/${createdIds.lpg}`)
      .set('Authorization', `Bearer ${token}`);
    assert.equal(lpgOne.status, 200);
    assert.equal(lpgOne.body.calculation.dataQuality, 'estimated');
    assert.equal(lpgOne.body.calculation.emissionFactor.verificationStatus, 'TODO_VERIFY');
    assert.equal(lpgOne.body.calculation.emissionFactor.unverified, true);
    assert.equal(dieselOne.body.calculation.dataQuality, 'activity_based');

    // Dashboard summary & breakdown list EVERY activity using an unverified factor
    const sumRes = await request(app)
      .get('/api/v1/calculations/summary?period=2026-07')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(sumRes.status, 200);
    assert.equal(sumRes.body.hasUnverifiedFactors, true);
    assert.equal(sumRes.body.unverifiedCount, 2);
    assert.deepEqual(sumRes.body.unverifiedFactorCodes.sort(), ['IN_LPG_COMBUSTION_2026', 'MAT_PLASTIC_AVG_2026']);
    assert.equal(sumRes.body.unverifiedActivities.length, 2);
    assert.ok(sumRes.body.unverifiedActivities.some((a) => a.activityId === createdIds.lpg && a.verificationStatus === 'TODO_VERIFY' && a.sourceName && a.sourceUrl));
    assert.ok(sumRes.body.unverifiedActivities.some((a) => a.activityId === createdIds.plastic && a.verificationStatus === 'TODO_VERIFY' && a.sourceName && a.sourceUrl));
    assert.ok(sumRes.body.hotspots.every((h) => h.sourceName && h.sourceUrl && h.region && h.factorCode));

    const bdRes = await request(app)
      .get('/api/v1/calculations/breakdown?period=2026-07')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(bdRes.status, 200);
    assert.equal(bdRes.body.unverifiedCount, 2);
    assert.equal(bdRes.body.unverifiedActivities.length, 2);

    // Supplier Carbon Passport preview + public share + generated PDF flag unverified activities & show UK secondary source
    const prevRes = await request(app)
      .get('/api/v1/reports/preview?period=2026-07')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(prevRes.status, 200);
    assert.equal(prevRes.body.hasUnverifiedFactors, true);
    assert.equal(prevRes.body.activityRows.filter((r) => r.unverifiedFactor).length, 2);
    assert.equal(prevRes.body.factorSnapshots.find((s) => s.code === 'IN_DIESEL_COMBUSTION_2026').region, 'UK');
    assert.ok(prevRes.body.factorSnapshots.find((s) => s.code === 'IN_DIESEL_COMBUSTION_2026').sourceUrl);
    assert.equal(prevRes.body.factorSnapshots.find((s) => s.code === 'IN_PETROL_COMBUSTION_2026').region, 'UK');

    const pdfRes = await request(app)
      .post('/api/v1/reports/generate')
      .set('Authorization', `Bearer ${token}`)
      .send({ period: '2026-07' });
    assert.equal(pdfRes.status, 201);
    assert.equal(pdfRes.body.filePath, undefined);
    const pdfFilePath = await getReportFilePath(pdfRes.body._id);
    const pdfText = extractPdfText(pdfFilePath);
    fs.unlinkSync(pdfFilePath);
    assert.match(pdfText, /UK secondary factor/);
    assert.match(pdfText, /IN_LPG_COMBUSTION_2026/);
    assert.match(pdfText, /MAT_PLASTIC_AVG_2026/);
    assert.match(pdfText, /Unverified factor - source pending/);

    const shareRes = await request(app)
      .post(`/api/v1/reports/${pdfRes.body._id}/share`)
      .set('Authorization', `Bearer ${token}`);
    assert.equal(shareRes.status, 201);
    const passRes = await request(app).get(`/api/v1/passport/${shareRes.body.token}`);
    assert.equal(passRes.status, 200);
    assert.equal(passRes.body.hasUnverifiedFactors, true);
    assert.equal(passRes.body.activityRows.filter((r) => r.unverifiedFactor).length, 2);
    assert.equal(passRes.body.factorSnapshots.find((s) => s.code === 'IN_DIESEL_COMBUSTION_2026').region, 'UK');
  });

  it('Passport PDF layout, dates, and buyer wording: <= 3 pages for 5 records + 5 roadmap items, April dates, and confirmed-by-user wording', async () => {
    const Document = require('../src/models/Document');

    const reg = await request(app).post('/api/v1/auth/register').send({
      name: 'Passport Layout Tester',
      email: 'layout-tester@example.com',
      password: 'Password123!',
      companyName: 'Layout Precision Ltd',
    });
    assert.equal(reg.status, 201);
    const token = reg.body.accessToken;
    const orgId = reg.body.organization._id;
    const userId = reg.body.user.id;

    // Upload & confirm 1 electricity invoice with explicit April 2026 invoice date, plus 4 manual April records (5 total)
    const docRec = await Document.create({
      organizationId: orgId,
      documentType: 'electricity_bill',
      file: {
        originalName: 'april-power-bill.pdf',
        storageKey: 'april-power-bill.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 1200,
        fileHash: 'hash-april-1',
      },
      processingStatus: 'completed',
      verificationStatus: 'pending',
      extractedData: {
        documentType: 'electricity_bill',
        activityType: 'electricity',
        subType: 'grid',
        quantity: 2000,
        unit: 'kWh',
        date: '2026-04-14',
        billingMonth: '2026-04',
        supplierName: 'HPSEB',
        invoiceNumber: 'APR-2026-01',
      },
      uploadedBy: userId,
    });

    const confDoc = await request(app)
      .patch(`/api/v1/documents/${docRec._id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        activityType: 'electricity',
        subType: 'grid',
        quantity: 2000,
        unit: 'kWh',
        reportingPeriodKey: '2026-04',
        supplierName: 'HPSEB',
        invoiceNumber: 'APR-2026-01',
      });
    assert.equal(confDoc.status, 200);

    const manualPayloads = [
      { activityType: 'fuel', subType: 'diesel', quantity: 150, unit: 'litre', reportingPeriodKey: '2026-04' },
      { activityType: 'fuel', subType: 'lpg', quantity: 40, unit: 'kg', reportingPeriodKey: '2026-04' },
      { activityType: 'purchased_material', subType: 'steel', quantity: 500, unit: 'kg', reportingPeriodKey: '2026-04' },
      { activityType: 'purchased_material', subType: 'plastic', quantity: 200, unit: 'kg', reportingPeriodKey: '2026-04' },
    ];
    for (const p of manualPayloads) {
      const r = await request(app).post('/api/v1/activities').set('Authorization', `Bearer ${token}`).send(p);
      assert.equal(r.status, 201);
    }
    await recalculatePeriod(orgId, '2026-04', { recalculate: true, fallbackToLocal: true });

    // 5 roadmap items
    for (let i = 1; i <= 5; i++) {
      await Recommendation.create({
        organizationId: orgId,
        code: `ACTION_${i}`,
        title: `Efficiency Measure ${i} for Manufacturing Plant`,
        category: 'energy_efficiency',
        estimatedInvestment: 20000 * i,
        annualCostSavings: 12000 * i,
        annualEmissionReduction: 800 * i,
        paybackMonths: 20,
        priorityScore: 90 - i,
        status: i === 1 ? 'implemented' : 'suggested',
        reportingPeriod: '2026-04',
        assumptionsStatus: 'unverified',
        ranges: {
          capex: { p10: 18000 * i, p50: 20000 * i, p90: 24000 * i },
          annualSaving: { p10: 9000 * i, p50: 12000 * i, p90: 15000 * i },
          annualCo2: { p10: 600 * i, p50: 800 * i, p90: 1000 * i },
          paybackMonths: { p10: 14, p50: 20, p90: 28 },
        },
      });
    }

    const genRes = await request(app)
      .post('/api/v1/reports/generate')
      .set('Authorization', `Bearer ${token}`)
      .send({ period: '2026-04' });
    assert.equal(genRes.status, 201);
    assert.equal(genRes.body.filePath, undefined);
    const genFilePath1 = await getReportFilePath(genRes.body._id);
    const pdfText = extractPdfText(genFilePath1);
    fs.unlinkSync(genFilePath1);

    // 1. Page count <= 3 (fixes narrow-column overflow bug)
    const pageMatch = pdfText.match(/Page 1 of (\d+)/);
    assert.ok(pageMatch, `Expected footer page count in: ${pdfText.slice(-300)}`);
    const pageCount = Number(pageMatch[1]);
    assert.ok(pageCount <= 3, `Expected <= 3 pages for 5 records + 5 roadmap items, got ${pageCount}`);

    // 2. Period column shows billing month ('Apr 2026'), parsed invoice date note, and never 'invoice date not found' or YYYY-MM-01 fallback
    const compact = pdfText.replace(/\s+/g, ' ');
    assert.ok(compact.includes('Period Activity Quantity Factor Ref Factor status CO2e (kg)'));
    assert.ok(compact.includes('Apr 2026'));
    assert.ok(compact.includes('invoice date 14 Apr 2026'));
    assert.ok(!compact.includes('2026-04-01'));
    assert.ok(!/invoice date not found/i.test(compact));

    // 3. Buyer-facing wording & no literal TODO_VERIFY
    assert.ok(compact.includes('covers only records confirmed by the user'));
    assert.ok(compact.includes('APR-2026-01 · HPSEB · april-power-bill.pdf · confirmed by user'));
    assert.ok(!compact.includes('[verified]'));
    assert.ok(compact.includes('Unverified factor - source pending'));
    assert.ok(!compact.includes('TODO_VERIFY'));

    // 4. Dynamic source refs [A], [B], [C]..., data quality card without abbreviations, two-decimal scope %, and trimmed Method & disclosures
    assert.ok(compact.includes('Read this first'));
    assert.ok(compact.includes('Where the emissions come from'));
    assert.ok(compact.includes('Emission factor sources'));
    assert.equal((compact.match(/Ref Factor Value Source Status/g) || []).length, 1);
    assert.ok(compact.includes('[A]') && compact.includes('[B]') && compact.includes('[C]'));
    assert.ok(compact.includes('DESNZ 2026'));
    assert.ok(compact.includes('Diesel uses a UK (DESNZ 2026) secondary factor'));
    assert.ok(!compact.includes('use(s)'));
    assert.ok(compact.includes('Carbon intensity uses rated capacity (1,000 pieces) because actual monthly production was not reported.'));
    assert.ok(!compact.includes('pending verification (Unverified factor - source pending)'));
    assert.ok(compact.includes('1 invoice'));
    assert.ok(compact.includes('4 manual'));
    assert.ok(compact.includes('3 unverified'));
    assert.ok(!/\binv\b|\bman\b/.test(compact));
    assert.match(compact, /\d+\.\d{2}%/);
    assert.ok(compact.includes('IN_GRID_ELECTRICITY_2026 v1'));
    assert.ok(!compact.includes('Factor Snapshot:'));
    assert.ok(!compact.includes('Roadmap Assumptions Status:'));

    // Conditional caveats: a period with only grid electricity must NOT show UK diesel or unverified factor caveats
    const cleanElecOnly = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .send({ activityType: 'electricity', quantity: 1000, unit: 'kWh', reportingPeriodKey: '2026-03' });
    assert.equal(cleanElecOnly.status, 201);
    await recalculatePeriod(orgId, '2026-03', { recalculate: true, fallbackToLocal: true });
    const marGen = await request(app)
      .post('/api/v1/reports/generate')
      .set('Authorization', `Bearer ${token}`)
      .send({ period: '2026-03' });
    assert.equal(marGen.status, 201);
    assert.equal(marGen.body.filePath, undefined);
    const marFilePath = await getReportFilePath(marGen.body._id);
    const marPdfText = extractPdfText(marFilePath);
    fs.unlinkSync(marFilePath);
    assert.ok(marPdfText.includes('[A]'));
    assert.ok(!marPdfText.includes('[B]'));
    assert.ok(!marPdfText.includes('DESNZ 2026'));
    assert.ok(!marPdfText.includes('pending verification'));

    // Grouped identical sources (virgin steel + recycled steel share one [C] ref) & multi-page ledger header repeat
    const longActs = [
      { activityType: 'purchased_material', subType: 'steel', quantity: 100, unit: 'kg', reportingPeriodKey: '2026-02' },
      { activityType: 'purchased_material', subType: 'recycled_steel', quantity: 100, unit: 'kg', reportingPeriodKey: '2026-02' },
    ];
    for (let k = 0; k < 24; k++) {
      longActs.push({ activityType: 'electricity', quantity: 10 + k, unit: 'kWh', reportingPeriodKey: '2026-02' });
    }
    for (const a of longActs) {
      const r = await request(app).post('/api/v1/activities').set('Authorization', `Bearer ${token}`).send(a);
      assert.equal(r.status, 201);
    }
    await recalculatePeriod(orgId, '2026-02', { recalculate: true, fallbackToLocal: true });
    const febGen = await request(app)
      .post('/api/v1/reports/generate')
      .set('Authorization', `Bearer ${token}`)
      .send({ period: '2026-02' });
    assert.equal(febGen.status, 201);
    assert.equal(febGen.body.filePath, undefined);
    const febFilePath = await getReportFilePath(febGen.body._id);
    const febPdfText = extractPdfText(febFilePath);
    fs.unlinkSync(febFilePath);
    // Repeated ledger header on page break
    assert.ok((febPdfText.match(/Factor status/g) || []).length >= 2);
    // Virgin steel and Recycled steel share [A], Grid electricity gets [B], no [C]
    assert.ok(febPdfText.includes('[A]') && febPdfText.includes('[B]') && !febPdfText.includes('[C]'));

    // Internal field values stay intact on API JSON & share endpoint
    const shareRes = await request(app)
      .post(`/api/v1/reports/${genRes.body._id}/share`)
      .set('Authorization', `Bearer ${token}`);
    assert.equal(shareRes.status, 201);
    const passRes = await request(app).get(`/api/v1/passport/${shareRes.body.token}`);
    assert.equal(passRes.status, 200);
    assert.ok(
      passRes.body.activityRows.some(
        (r) =>
          r.periodLabel === 'Apr 2026' &&
          r.date === 'Apr 2026' &&
          r.dateNote === 'invoice date 14 Apr 2026' &&
          r.dateMismatch === false
      )
    );
    assert.ok(
      passRes.body.activityRows.some(
        (r) =>
          r.periodLabel === 'Apr 2026' &&
          r.date === 'Apr 2026' &&
          r.dateNote === null &&
          r.dateMismatch === false
      )
    );
    assert.ok(passRes.body.factorSnapshots.some((s) => s.verificationStatus === 'TODO_VERIFY'));
    assert.ok(passRes.body.disclosures.every((d) => !d.includes('TODO_VERIFY')));

    // Cross-month invoice date note: March invoice booked to April shows 'invoice dated Mar 2026, booked to Apr 2026'
    const crossDoc = await Document.create({
      organizationId: orgId,
      uploadedBy: userId,
      documentType: 'fuel_invoice',
      file: { originalName: 'mar-diesel-cross.pdf', storageKey: 'mar-diesel-cross.pdf', mimeType: 'application/pdf', sizeBytes: 120, fileHash: 'hash-cross-apr' },
      extractedData: { date: '2026-03-29', billingMonth: '2026-03', supplierName: 'HPCL', invoiceNumber: 'MAR-CROSS-1' },
      processingStatus: 'completed',
      verificationStatus: 'verified',
    });
    await Activity.create({
      organizationId: orgId,
      activityType: 'fuel',
      category: 'stationary_combustion',
      subType: 'diesel',
      fuelType: 'diesel',
      quantity: 50,
      unit: 'litre',
      reportingPeriodKey: '2026-04',
      sourceType: 'document',
      documentId: crossDoc._id,
      verificationStatus: 'verified',
      createdBy: userId,
    });
    await recalculatePeriod(orgId, '2026-04', { recalculate: true, fallbackToLocal: true });
    const crossGen = await request(app)
      .post('/api/v1/reports/generate')
      .set('Authorization', `Bearer ${token}`)
      .send({ period: '2026-04' });
    assert.equal(crossGen.status, 201);
    assert.equal(crossGen.body.filePath, undefined);
    const crossFilePath = await getReportFilePath(crossGen.body._id);
    const crossPdfText = extractPdfText(crossFilePath).replace(/\s+/g, ' ');
    fs.unlinkSync(crossFilePath);
    assert.ok(crossPdfText.includes('invoice dated Mar 2026, booked to Apr 2026'));
    const crossPass = await request(app).get(`/api/v1/passport/${(await request(app).post(`/api/v1/reports/${crossGen.body._id}/share`).set('Authorization', `Bearer ${token}`)).body.token}`);
    assert.equal(crossPass.status, 200);
    assert.ok(
      crossPass.body.activityRows.some(
        (r) =>
          r.periodLabel === 'Apr 2026' &&
          r.dateNote === 'invoice dated Mar 2026, booked to Apr 2026' &&
          r.dateMismatch === true
      )
    );
  });

  it('Period defaults and empty-period scoping: auth returns latestPeriod and empty period returns [] recommendations', async () => {
    const demo = await request(app).post('/api/v1/auth/demo');
    assert.equal(demo.status, 200);
    assert.equal(demo.body.latestPeriod, '2026-11');

    const meRes = await request(app)
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${demo.body.accessToken}`);
    assert.equal(meRes.status, 200);
    assert.equal(meRes.body.latestPeriod, '2026-11');

    // Empty period must NOT leak recommendations from 2026-11
    const emptyRecs = await request(app)
      .get('/api/v1/recommendations?period=2025-01')
      .set('Authorization', `Bearer ${demo.body.accessToken}`);
    assert.equal(emptyRecs.status, 200);
    assert.deepEqual(emptyRecs.body, []);

    // New organization with no calculated activity returns latestPeriod: null
    const reg = await request(app).post('/api/v1/auth/register').send({
      name: 'Period Default User',
      email: 'period-default@example.com',
      password: 'Password123!',
      companyName: 'Fresh Works Ltd',
    });
    assert.equal(reg.status, 201);
    assert.equal(reg.body.latestPeriod, null);
  });

  it('Startup seed idempotency: running seedDatabase twice leaves every factor version unchanged', async () => {
    const beforeFactors = await EmissionFactor.find({}).lean();
    const beforeActiveVersions = Object.fromEntries(
      beforeFactors.filter((f) => f.status === 'active').map((f) => [f.code, f.version])
    );

    await seedDatabase();
    await seedDatabase();

    const afterFactors = await EmissionFactor.find({}).lean();
    const afterActiveVersions = Object.fromEntries(
      afterFactors.filter((f) => f.status === 'active').map((f) => [f.code, f.version])
    );
    assert.deepEqual(afterActiveVersions, beforeActiveVersions);
    assert.equal(afterFactors.length, beforeFactors.length);
  });
});
