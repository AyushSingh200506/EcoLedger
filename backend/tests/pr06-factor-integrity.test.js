process.env.NODE_ENV = 'test';
process.env.USE_IN_MEMORY_DB = 'true';
process.env.DISABLE_DB_PERSIST = 'true';
process.env.DEMO_MODE = 'false';
process.env.DISABLE_RATE_LIMIT = 'true';
process.env.INTERNAL_SERVICE_SECRET = 'pr06-test-internal-secret-32chars!';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const zlib = require('node:zlib');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const app = require('../src/app');
const { clearLocalDb } = require('../src/config/localModel');
const { seedEmissionFactors } = require('../src/services/seedService');
const {
  convertActivityQuantity,
  localCalculateActivity,
  normalizeUnit,
} = require('../src/services/calculationService');
const Calculation = require('../src/models/Calculation');
const EmissionFactor = require('../src/models/EmissionFactor');
const Organization = require('../src/models/Organization');
const Report = require('../src/models/Report');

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
      for (const tok of inner) {
        if (tok.startsWith('<') && tok.endsWith('>')) {
          chunks.push(Buffer.from(tok.slice(1, -1).replace(/\s+/g, ''), 'hex').toString('latin1'));
        } else if (tok.startsWith('(') && tok.endsWith(')')) {
          chunks.push(tok.slice(1, -1).replace(/\\([()\\])/g, '$1'));
        }
      }
    }
    regex.lastIndex = streamStart + streamLen;
  }
  return chunks.join(' ').replace(/\s+/g, ' ').trim();
}

describe('PR06.1 Emission-Factor Accuracy, Parity & Historical Integrity (LocalModel)', () => {
  const reportsToClean = [];
  let pythonStub;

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

  async function registerCompany(name, email, country = 'India') {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({
        companyName: name,
        name: `${name} Owner`,
        email,
        password: 'StrongPassword!123',
      });
    assert.equal(res.status, 201);
    if (country !== 'India') {
      await Organization.findByIdAndUpdate(res.body.organization._id, {
        $set: { 'address.country': country },
      });
    }
    return res.body;
  }

  async function trackPdf(reportId) {
    const rec = await Report.findById(reportId).lean();
    if (rec?.filePath) reportsToClean.push(rec.filePath);
    return rec?.filePath;
  }

  before(async () => {
    pythonStub = startCarbonStub();
    await new Promise((resolve) => pythonStub.listen(0, '127.0.0.1', resolve));
    process.env.PYTHON_SERVICE_URL = `http://127.0.0.1:${pythonStub.address().port}`;
    clearLocalDb();
    await seedEmissionFactors();
  });

  after(() => {
    for (const p of reportsToClean) {
      if (p && fs.existsSync(p)) fs.unlinkSync(p);
    }
    if (pythonStub) pythonStub.close();
    clearLocalDb();
  });

  it('keeps factor provenance accurate and keeps unverified factors TODO_VERIFY', async () => {
    const seedFactors = JSON.parse(
      fs.readFileSync(path.join(__dirname, '..', '..', 'seed', 'emission-factors.json'), 'utf-8')
    );
    const byCode = new Map(seedFactors.map((f) => [f.code, f]));

    const alum = byCode.get('MAT_ALUMINUM_2026');
    assert.equal(alum.verificationStatus, 'TODO_VERIFY');
    assert.match(alum.name, /Blended Mix/i);
    assert.match(alum.source.reference, /14\.3-14\.8/);

    const steel = byCode.get('MAT_STEEL_VIRGIN_2026');
    assert.equal(steel.verificationStatus, 'TODO_VERIFY');
    assert.match(steel.name, /All-Route/i);
    assert.match(steel.source.reference, /2\.32-2\.34/);

    const plastic = byCode.get('MAT_PLASTIC_AVG_2026');
    assert.equal(plastic.verificationStatus, 'TODO_VERIFY');
    assert.match(plastic.source.url, /gov\.uk\/government\/publications\/greenhouse-gas-reporting-conversion-factors-2026/);

    const packaging = byCode.get('MAT_PACKAGING_2026');
    assert.equal(packaging.verificationStatus, 'TODO_VERIFY');
    assert.match(packaging.source.url, /gov\.uk\/government\/publications\/greenhouse-gas-reporting-conversion-factors-2026/);

    const petrol = byCode.get('IN_PETROL_COMBUSTION_2026');
    assert.equal(petrol.verificationStatus, 'verified');
    assert.match(petrol.source.reference, /E20/);
  });

  it('normalizes unit aliases in Node identically to Python and preserves incompatible unit rejection', async () => {
    assert.equal(normalizeUnit('litres'), 'litre');
    assert.equal(normalizeUnit('L'), 'litre');
    assert.equal(normalizeUnit('tonnes'), 'tonne');
    assert.equal(normalizeUnit('mt'), 'tonne');
    assert.equal(normalizeUnit('scm'), 'm3');

    assert.equal(convertActivityQuantity(2, 'litres', 'litre'), 2);
    assert.equal(convertActivityQuantity(1.5, 'tonnes', 'kg'), 1500);
    assert.equal(convertActivityQuantity(3, 'mt', 'kg'), 3000);
    assert.equal(convertActivityQuantity(25, 'scm', 'm3'), 25);
    assert.equal(convertActivityQuantity(1, 'litres', 'kWh'), null);

    const reg = await registerCompany('Alias Co', 'alias@pr06.test');
    const token = reg.accessToken;

    const dieselRes = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .send({
        activityType: 'fuel',
        subType: 'diesel',
        quantity: 10,
        unit: 'litres',
        reportingPeriodKey: '2026-10',
      });
    assert.equal(dieselRes.status, 201);
    assert.equal(dieselRes.body.activity.unit, 'litre');

    const gasRes = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .send({
        activityType: 'fuel',
        subType: 'natural_gas',
        quantity: 50,
        unit: 'scm',
        reportingPeriodKey: '2026-10',
      });
    assert.equal(gasRes.status, 201);
    assert.equal(gasRes.body.activity.unit, 'm3');

    const badRes = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .send({
        activityType: 'electricity',
        quantity: 100,
        unit: 'litres',
        reportingPeriodKey: '2026-10',
      });
    assert.equal(badRes.status, 400);
  });

  it('matches Python region scoring, deterministic ambiguity resolution, and country-driven proxy warnings', async () => {
    const gridFactors = [
      {
        _id: 'f_in',
        code: 'IN_GRID',
        activityType: 'electricity',
        subType: 'grid',
        name: 'India Grid',
        region: 'India',
        value: 0.675,
        unit: 'kgCO2e/kWh',
        expectedActivityUnit: 'kWh',
        scope: 2,
        reportingYear: 2026,
        version: 1,
        verificationStatus: 'verified',
        sourceStatus: 'verified',
      },
      {
        _id: 'f_gl',
        code: 'GL_GRID',
        activityType: 'electricity',
        subType: 'grid',
        name: 'Global Grid',
        region: 'Global',
        value: 0.50,
        unit: 'kgCO2e/kWh',
        expectedActivityUnit: 'kWh',
        scope: 2,
        reportingYear: 2026,
        version: 1,
        verificationStatus: 'verified',
        sourceStatus: 'verified',
      },
    ];

    const ukRes = localCalculateActivity(
      { _id: 'a_uk', activityType: 'electricity', subType: 'grid', quantity: 100, unit: 'kWh', reportingPeriodKey: '2026-11' },
      gridFactors,
      'UK'
    );
    assert.equal(ukRes.emissionFactor.code, 'GL_GRID');
    assert.equal(ukRes.emissionsValue, 50);

    const inLowRes = localCalculateActivity(
      { _id: 'a_in', activityType: 'electricity', subType: 'grid', quantity: 100, unit: 'kWh', reportingPeriodKey: '2026-11' },
      gridFactors,
      'india'
    );
    assert.equal(inLowRes.emissionFactor.code, 'IN_GRID');
    assert.equal(inLowRes.warning, null);

    // Ambiguous factor tie breaks deterministically and records warning
    const tied = [
      { ...gridFactors[0], _id: 'f_1', code: 'GRID_ALPHA', value: 0.70 },
      { ...gridFactors[0], _id: 'f_2', code: 'GRID_BETA', value: 0.675 },
    ];
    const amb1 = localCalculateActivity(
      { _id: 'a_m1', activityType: 'electricity', subType: 'grid', quantity: 100, unit: 'kWh', reportingPeriodKey: '2026-11' },
      tied,
      'India'
    );
    const amb2 = localCalculateActivity(
      { _id: 'a_m2', activityType: 'electricity', subType: 'grid', quantity: 100, unit: 'kWh', reportingPeriodKey: '2026-11' },
      [...tied].reverse(),
      'India'
    );
    assert.equal(amb1.emissionFactor.code, 'GRID_BETA');
    assert.equal(amb2.emissionFactor.code, 'GRID_BETA');
    assert.equal(amb1.emissionFactor.ambiguousSelection, true);
    assert.deepEqual(amb1.emissionFactor.ambiguousCodes, ['GRID_ALPHA', 'GRID_BETA']);
    assert.match(amb1.warning, /ambiguous multiple active factors matched/);

    // Country-driven proxy check: UK company using UK diesel should NOT get India-specific secondary warning
    const ukOrg = await registerCompany('London Works Ltd', 'uk-works@pr06.test', 'UK');
    const ukFuelAct = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${ukOrg.accessToken}`)
      .send({
        activityType: 'fuel',
        subType: 'diesel',
        quantity: 100,
        unit: 'litre',
        reportingPeriodKey: '2026-06',
      });
    assert.equal(ukFuelAct.status, 201);
    const ukCalc = await Calculation.findOne({ organizationId: ukOrg.organization._id }).lean();
    assert.equal(ukCalc.emissionFactor.geographicProxy, false);
    assert.equal(ukCalc.warning, null);

    const ukSum = await request(app)
      .get('/api/v1/calculations/summary?period=2026-06')
      .set('Authorization', `Bearer ${ukOrg.accessToken}`);
    assert.equal(ukSum.status, 200);
    assert.equal(ukSum.body.hasGeographicProxies, false);

    const ukPrev = await request(app)
      .get('/api/v1/reports/preview?period=2026-06')
      .set('Authorization', `Bearer ${ukOrg.accessToken}`);
    assert.equal(ukPrev.status, 200);
    assert.equal(ukPrev.body.ukSecondaryFactors.length, 0);
    assert.equal(ukPrev.body.hasGeographicProxies, false);
    assert.ok(!ukPrev.body.disclosures.some((d) => d.includes('India-specific')));

    const ukGen = await request(app)
      .post('/api/v1/reports/generate')
      .set('Authorization', `Bearer ${ukOrg.accessToken}`)
      .send({ period: '2026-06' });
    assert.equal(ukGen.status, 201);
    const ukPdfText = extractPdfText(await trackPdf(ukGen.body._id));
    assert.ok(!ukPdfText.includes('not an India-specific one'));

    // Non-UK foreign proxy (US fuel used by India org) produces geographic proxy warning in Dashboard + Passport + PDF
    await EmissionFactor.create({
      code: 'US_BIODIESEL_TEST',
      activityType: 'fuel',
      category: 'stationary_combustion',
      subType: 'test_fuel_us',
      name: 'US Test Fuel',
      region: 'US',
      value: 2.5,
      unit: 'kgCO2e/litre',
      expectedActivityUnit: 'litre',
      scope: 1,
      verificationStatus: 'verified',
      sourceStatus: 'verified',
      source: { name: 'EPA US Reference' },
      reportingYear: 2026,
      version: 1,
      status: 'active',
    });

    const inOrg = await registerCompany('Pune Proxy Co', 'in-proxy@pr06.test', 'India');
    const usAct = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${inOrg.accessToken}`)
      .send({
        activityType: 'fuel',
        subType: 'test_fuel_us',
        quantity: 40,
        unit: 'litre',
        reportingPeriodKey: '2026-06',
      });
    assert.equal(usAct.status, 201);
    const inSum = await request(app)
      .get('/api/v1/calculations/summary?period=2026-06')
      .set('Authorization', `Bearer ${inOrg.accessToken}`);
    assert.equal(inSum.status, 200);
    assert.equal(inSum.body.hasGeographicProxies, true);
    assert.equal(inSum.body.geographicProxyActivities[0].factorRegion, 'US');

    const inPrev = await request(app)
      .get('/api/v1/reports/preview?period=2026-06')
      .set('Authorization', `Bearer ${inOrg.accessToken}`);
    assert.equal(inPrev.status, 200);
    assert.equal(inPrev.body.hasGeographicProxies, true);
    assert.equal(inPrev.body.geographicProxyFactors[0].factorRegion, 'US');
    assert.ok(inPrev.body.disclosures.some((d) => d.includes('Geographic Proxy Warning')));

    const inGen = await request(app)
      .post('/api/v1/reports/generate')
      .set('Authorization', `Bearer ${inOrg.accessToken}`)
      .send({ period: '2026-06' });
    assert.equal(inGen.status, 201);
    const inPdfCompact = extractPdfText(await trackPdf(inGen.body._id)).replace(/\s+/g, '');
    assert.match(inPdfCompact, /GeographicProxyWarning/);
    assert.match(inPdfCompact, /Checked\(US\)/);
  });

  it('defaults missing verificationStatus on legacy Calculation snapshots to TODO_VERIFY in reportService', async () => {
    const reg = await registerCompany('Legacy Snapshot Co', 'legacy@pr06.test', 'India');
    const actRes = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${reg.accessToken}`)
      .send({
        activityType: 'electricity',
        quantity: 100,
        unit: 'kWh',
        reportingPeriodKey: '2026-05',
      });
    assert.equal(actRes.status, 201);

    await Calculation.findOneAndUpdate(
      { organizationId: reg.organization._id, activityId: actRes.body.activity._id },
      {
        $set: {
          'emissionFactor.factorId': null,
          'emissionFactor.code': 'UNLINKED_LEGACY_GRID',
          'emissionFactor.verificationStatus': null,
          'emissionFactor.sourceStatus': null,
        },
      }
    );

    const prev = await request(app)
      .get('/api/v1/reports/preview?period=2026-05')
      .set('Authorization', `Bearer ${reg.accessToken}`);
    assert.equal(prev.status, 200);
    assert.equal(prev.body.hasUnverifiedFactors, true);
    assert.equal(prev.body.activityRows[0].verificationStatus, 'TODO_VERIFY');
    assert.equal(prev.body.activityRows[0].unverifiedFactor, true);

    const gen = await request(app)
      .post('/api/v1/reports/generate')
      .set('Authorization', `Bearer ${reg.accessToken}`)
      .send({ period: '2026-05' });
    assert.equal(gen.status, 201);
    const pdfCompact = extractPdfText(await trackPdf(gen.body._id)).replace(/\s+/g, '');
    assert.match(pdfCompact, /Unverified/);
  });

  it('preserves historical factor snapshots of sibling activities when editing one activity', async () => {
    const reg = await registerCompany('Snapshot Guard Co', 'snapshot-guard@pr06.test', 'India');
    const token = reg.accessToken;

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
        unit: 'litre',
        reportingPeriodKey: '2026-04',
      });
    assert.equal(diesel.status, 201);
    const dieselActId = diesel.body.activity._id;

    // Supersede IN_GRID_ELECTRICITY_2026 with a new active factor version
    const currentGrid = await EmissionFactor.findOne({ code: 'IN_GRID_ELECTRICITY_2026', status: 'active' }).lean();
    await EmissionFactor.findByIdAndUpdate(currentGrid._id, { status: 'superseded' });
    const v2Grid = await EmissionFactor.create({
      code: 'IN_GRID_ELECTRICITY_2026',
      activityType: 'electricity',
      category: 'purchased_electricity',
      subType: 'grid',
      name: 'Updated Grid',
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

    // Edit ONLY the diesel activity -> must NOT overwrite electricity's historical v1 (0.675) snapshot
    const putDiesel = await request(app)
      .put(`/api/v1/activities/${dieselActId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ quantity: 200 });
    assert.equal(putDiesel.status, 200);
    assert.equal(putDiesel.body.calculation.emissions.value, 532.31);

    const elecCalcAfter = await Calculation.findOne({
      organizationId: reg.organization._id,
      activityId: elecActId,
    }).lean();
    assert.equal(elecCalcAfter.emissionFactor.version, currentGrid.version);
    assert.equal(elecCalcAfter.emissionFactor.value, 0.675);
    assert.equal(elecCalcAfter.emissions.value, 675);
    assert.equal(putDiesel.body.summary.total, 1207.31);

    // Restore v1 grid factor so later tests in shared process aren't affected
    await EmissionFactor.findByIdAndUpdate(v2Grid._id, { status: 'superseded' });
    await EmissionFactor.findByIdAndUpdate(currentGrid._id, { status: 'active' });
  });
});
