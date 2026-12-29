process.env.NODE_ENV = 'test';
process.env.USE_IN_MEMORY_DB = 'true';
process.env.DISABLE_DB_PERSIST = 'true';
process.env.DEMO_MODE = 'false';
process.env.DISABLE_RATE_LIMIT = 'true';

const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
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

function extractPdfText(pdfBuffer) {
  const raw = pdfBuffer.toString('latin1');
  const chunks = [];
  const regex = /<<[\s\S]*?\/Length\s+(\d+)[\s\S]*?>>\r?\nstream\r?\n/g;
  let match;
  while ((match = regex.exec(raw)) !== null) {
    const streamLen = Number(match[1]);
    const streamStart = match.index + match[0].length;
    const streamBuf = pdfBuffer.subarray(streamStart, streamStart + streamLen);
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
  return chunks.join(' ');
}

describe('Passport PDF persistence/recovery, Optimizer resilience, and Share-Link Expiry', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ecoledger-remed-'));
  const isolatedReports = path.join(tempRoot, 'reports');
  const isolatedUploads = path.join(tempRoot, 'uploads');
  fs.mkdirSync(isolatedReports, { recursive: true });
  fs.mkdirSync(isolatedUploads, { recursive: true });

  const prevReportDir = process.env.REPORT_DIR;
  const prevUploadDir = process.env.UPLOAD_DIR;
  const prevPyUrl = process.env.PYTHON_SERVICE_URL;

  let app;
  let connectDB;
  let disconnectDB;
  let seedEmissionFactors;
  let Report;
  let Recommendation;
  let Organization;

  before(async () => {
    process.env.REPORT_DIR = isolatedReports;
    process.env.UPLOAD_DIR = isolatedUploads;

    app = require('../src/app');
    ({ connectDB, disconnectDB } = require('../src/config/db'));
    ({ seedEmissionFactors } = require('../src/services/seedService'));
    Report = require('../src/models/Report');
    Recommendation = require('../src/models/Recommendation');
    Organization = require('../src/models/Organization');

    await connectDB();
    await seedEmissionFactors();
  });

  after(async () => {
    if (prevReportDir === undefined) delete process.env.REPORT_DIR;
    else process.env.REPORT_DIR = prevReportDir;
    if (prevUploadDir === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = prevUploadDir;
    if (prevPyUrl === undefined) delete process.env.PYTHON_SERVICE_URL;
    else process.env.PYTHON_SERVICE_URL = prevPyUrl;

    await disconnectDB();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  async function registerAndSeedPeriod(email, companyName, period = '2026-05') {
    const reg = await request(app)
      .post('/api/v1/auth/register')
      .send({
        name: 'Audit Owner',
        email,
        password: 'StrongPassword!2026',
        companyName,
      })
      .expect(201);
    const token = reg.body.accessToken;
    const orgId = reg.body.organization._id;

    await Organization.findByIdAndUpdate(orgId, {
      $set: {
        monthlyProduction: [{ period, unitsProduced: 5000 }],
      },
    });

    await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .send({
        activityType: 'electricity',
        subType: 'grid',
        quantity: 5000,
        unit: 'kWh',
        reportingPeriodKey: period,
      })
      .expect(201);

    const { recalculatePeriod } = require('../src/services/calculationService');
    await recalculatePeriod(orgId, period, { recalculate: true, fallbackToLocal: true });

    return { token, orgId, userId: reg.body.user.id };
  }

  it('persists Passport PDF, links exact reportId, recovers across missing disk/stale Windows paths, and handles truly missing PDFs', async () => {
    const { token, orgId } = await registerAndSeedPeriod('gh-pdf@example.com', 'GH Manufacturing Pvt. Ltd.', '2026-05');
    const other = await registerAndSeedPeriod('other-pdf@example.com', 'Other Steel Works', '2026-05');

    const genRes = await request(app)
      .post('/api/v1/reports/generate')
      .set('Authorization', `Bearer ${token}`)
      .send({ period: '2026-05' })
      .expect(201);
    assert.equal(genRes.body.pdfData, undefined, 'pdfData must not leak in public JSON');
    assert.equal(genRes.body.filePath, undefined, 'filePath must not leak in public JSON');

    const reportId = genRes.body._id;
    const dbRecord = await Report.findById(reportId).lean();
    assert.ok(dbRecord.pdfData, 'Report must persist pdfData in DB');
    assert.ok(fs.existsSync(dbRecord.filePath), 'Report PDF must exist on disk');

    // 1. Direct disk download matches reportId
    const dl1 = await request(app)
      .get(`/api/v1/reports/${reportId}/download`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    assert.equal(dl1.headers['content-type'], 'application/pdf');
    assert.equal(dl1.body.subarray(0, 5).toString('latin1'), '%PDF-');
    assert.ok(extractPdfText(dl1.body).includes(reportId));

    // 2. Tenant isolation: another org gets 404 on download
    await request(app)
      .get(`/api/v1/reports/${reportId}/download`)
      .set('Authorization', `Bearer ${other.token}`)
      .expect(404);

    // 3. Stale cross-OS path + deleted disk file recovers from persisted pdfData
    fs.unlinkSync(dbRecord.filePath);
    await Report.findByIdAndUpdate(reportId, {
      $set: { filePath: `D:\\missing-host\\reports\\passport-${reportId}.pdf` },
    });
    const dlFromPdfData = await request(app)
      .get(`/api/v1/reports/${reportId}/download`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    assert.equal(dlFromPdfData.body.subarray(0, 5).toString('latin1'), '%PDF-');
    assert.ok(extractPdfText(dlFromPdfData.body).includes(reportId));

    // 4. Legacy DB record (missing pdfData AND missing disk file, intact passportData) recovers deterministically
    const restoredPath = path.join(isolatedReports, `passport-${reportId}.pdf`);
    if (fs.existsSync(restoredPath)) fs.unlinkSync(restoredPath);
    await Report.findByIdAndUpdate(reportId, { $set: { pdfData: null } });
    const dlFromPassportData = await request(app)
      .get(`/api/v1/reports/${reportId}/download`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    assert.equal(dlFromPassportData.body.subarray(0, 5).toString('latin1'), '%PDF-');
    assert.ok(extractPdfText(dlFromPassportData.body).includes(reportId));

    // 5. Truly missing PDF (no disk file, no pdfData, no passportData) fails explicitly with 404
    if (fs.existsSync(restoredPath)) fs.unlinkSync(restoredPath);
    await Report.findByIdAndUpdate(reportId, { $set: { pdfData: null, passportData: null } });
    const missingRes = await request(app)
      .get(`/api/v1/reports/${reportId}/download`)
      .set('Authorization', `Bearer ${token}`)
      .expect(404);
    assert.equal(missingRes.body.error, 'Report PDF file not found on disk');

    // 6. Storage write failure prevents publishing an active dangling Report
    const blockerFile = path.join(tempRoot, 'not-a-directory');
    fs.writeFileSync(blockerFile, 'blocked');
    process.env.REPORT_DIR = path.join(blockerFile, 'nested');
    const storageFail = await request(app)
      .post('/api/v1/reports/generate')
      .set('Authorization', `Bearer ${token}`)
      .send({ period: '2026-05' });
    assert.equal(storageFail.status, 500);
    process.env.REPORT_DIR = isolatedReports;

    const latestAfterFail = await Report.findOne({ organizationId: orgId, _id: reportId }).lean();
    assert.equal(latestAfterFail.status, 'active');
  });

  it('keeps share-link expiry authoritative across POST /share, GET /shares, and GET /passport/:token', async () => {
    const { token } = await registerAndSeedPeriod('gh-share@example.com', 'GH Share Mfg', '2026-05');
    const genRes = await request(app)
      .post('/api/v1/reports/generate')
      .set('Authorization', `Bearer ${token}`)
      .send({ period: '2026-05' })
      .expect(201);

    const reportId = genRes.body._id;
    const shareRes = await request(app)
      .post(`/api/v1/reports/${reportId}/share`)
      .set('Authorization', `Bearer ${token}`)
      .send({})
      .expect(201);

    assert.equal(shareRes.body.validDays, 30);
    assert.ok(shareRes.body.id);
    assert.ok(shareRes.body.createdAt);
    assert.ok(shareRes.body.expiresAt);

    const diffDays = (new Date(shareRes.body.expiresAt) - new Date(shareRes.body.createdAt)) / (24 * 60 * 60 * 1000);
    assert.ok(Math.abs(diffDays - 30) < 0.001, `Expected 30-day TTL, got ${diffDays}`);

    const listRes = await request(app)
      .get(`/api/v1/reports/${reportId}/shares`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    assert.equal(listRes.body.length, 1);
    assert.equal(listRes.body[0].expiresAt, shareRes.body.expiresAt);

    const publicRes = await request(app)
      .get(`/api/v1/passport/${shareRes.body.token}`)
      .expect(200);
    assert.equal(publicRes.body.expiresAt, shareRes.body.expiresAt);
    assert.equal(publicRes.body.readOnly, true);

    // Revoking immediately invalidates buyer token access
    await request(app)
      .delete(`/api/v1/reports/${reportId}/share/${shareRes.body.token}`)
      .set('Authorization', `Bearer ${token}`)
      .expect(200);
    await request(app)
      .get(`/api/v1/passport/${shareRes.body.token}`)
      .expect(410);
  });

  it('validates optimizer inputs, normalizes optional rec fields, and surfaces Python 503 honestly', async () => {
    const { token, orgId } = await registerAndSeedPeriod('gh-opt@example.com', 'GH Opt Mfg', '2026-05');

    await Recommendation.create({
      organizationId: orgId,
      code: 'LEGACY_REC',
      title: 'Legacy Motor Tuning',
      category: 'energy_efficiency',
      description: 'Tune motors',
      estimatedInvestment: 20000,
      annualCostSavings: 50000,
      annualEmissionReduction: 3000,
      paybackMonths: 4.8,
      priorityScore: 70,
      status: 'suggested',
      reportingPeriod: '2026-05',
      reductionFraction: 1.5, // Out-of-bounds legacy fraction should normalize safely to null
      triples: { capex: { low: 50000, likely: 20000, high: 10000 } }, // Malformed inverted triple should normalize safely to null
    });

    const seenOptimizeBodies = [];
    let pyStatus = 200;
    const pyStub = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        if (pyStatus !== 200) {
          res.writeHead(pyStatus, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ detail: 'Service warming up' }));
          return;
        }
        const parsed = JSON.parse(raw || '{}');
        if (req.url === '/internal/recommendations/optimize') {
          seenOptimizeBodies.push(parsed);
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            budget: parsed.budget,
            mode: parsed.mode,
            totalInvestment: 20000,
            remainingBudget: parsed.budget - 20000,
            totalAnnualEmissionReductionKg: 3000,
            totalAnnualCostSavingsInr: 50000,
            portfolioPaybackMonths: 4.8,
            npv: 180000,
            costPerTonneCo2: 952.38,
            selectedIds: parsed.actions.map((a) => a.id),
            selectedActions: parsed.actions.map((a) => ({
              id: a.id,
              title: a.title,
              estimatedInvestment: a.estimatedInvestment,
              annualEmissionReduction: a.annualEmissionReduction,
              annualCostSavings: a.annualCostSavings,
              marginalCo2Kg: a.annualEmissionReduction,
              marginalSavingsInr: a.annualCostSavings,
              marginalNpvInr: 180000,
              group: a.group,
            })),
            exact: true,
            assumptions: {
              mode: parsed.mode,
              maxPaybackMonths: parsed.maxPaybackMonths,
              discountRate: parsed.discountRate,
              horizonYears: parsed.horizonYears,
              annuityFactor: 4.8684,
              isDefaultAssumptions: true,
            },
            uncertainty: {
              ranges: {
                capex: { p10: 20000, p50: 20000, p90: 20000 },
                annualSaving: { p10: 50000, p50: 50000, p90: 50000 },
                annualCo2: { p10: 3000, p50: 3000, p90: 3000 },
                paybackMonths: { p10: 4.8, p50: 4.8, p90: 4.8 },
              },
              probabilityPaybackUnderCap: 1.0,
              paybackCapMonths: parsed.maxPaybackMonths,
              draws: 2000,
              disclosure: 'ranges reflect assumption uncertainty, not measured outcomes',
            },
            uncertaintyNote: 'ranges reflect assumption uncertainty, not measured outcomes',
          }));
          return;
        }
        res.writeHead(404).end();
      });
    });

    await new Promise((resolve) => pyStub.listen(0, '127.0.0.1', resolve));
    process.env.PYTHON_SERVICE_URL = `http://127.0.0.1:${pyStub.address().port}`;

    try {
      // 1. Valid optimization succeeds and strips invalid optional triples/fraction instead of failing 422
      const okOpt = await request(app)
        .post('/api/v1/recommendations/optimize')
        .set('Authorization', `Bearer ${token}`)
        .send({ period: '2026-05', budget: 100000, mode: 'max_co2', maxPaybackMonths: 48 })
        .expect(200);
      assert.equal(okOpt.body.totalAnnualEmissionReductionKg, 3000);
      assert.equal(seenOptimizeBodies[0].actions[0].reductionFraction, null);
      assert.equal(seenOptimizeBodies[0].actions[0].capexTriple, null);

      // 2. Invalid budget and payback constraints reject with 400
      for (const badBody of [
        { period: '2026-05', budget: -100, mode: 'max_co2' },
        { period: '2026-05', budget: null, mode: 'max_co2' },
        { period: '2026-05', budget: 100000, mode: 'invalid_mode' },
        { period: '2026-05', budget: 100000, mode: 'max_co2', maxPaybackMonths: 0 },
        { period: '2026-05', budget: 100000, mode: 'max_co2', maxPaybackMonths: -12 },
      ]) {
        await request(app)
          .post('/api/v1/recommendations/optimize')
          .set('Authorization', `Bearer ${token}`)
          .send(badBody)
          .expect(400);
      }

      // 3. Upstream HTTP 503 preserves 503 UNAVAILABLE_MESSAGE instead of turning into 502 Internal server error
      pyStatus = 503;
      const pyDownRes = await request(app)
        .post('/api/v1/recommendations/optimize')
        .set('Authorization', `Bearer ${token}`)
        .send({ period: '2026-05', budget: 100000, mode: 'max_co2', maxPaybackMonths: 48 })
        .expect(503);
      assert.equal(
        pyDownRes.body.error,
        'Calculation service unavailable. Start the Python service on port 8000.'
      );
    } finally {
      await new Promise((resolve) => pyStub.close(resolve));
    }
  });

  it('prevents upstream Python 403/401 internal-auth failures from leaking as client 403/401 while preserving auth, RBAC, and tenant isolation across simulate/optimize/frontier', async () => {
    const { token: orgAToken, orgId: orgAId } = await registerAndSeedPeriod('auth-a@example.com', 'Tenant Alpha', '2026-05');
    const { token: orgBToken, orgId: orgBId } = await registerAndSeedPeriod('auth-b@example.com', 'Tenant Beta', '2026-05');

    const User = require('../src/models/User');
    const jwt = require('jsonwebtoken');
    const { getJwtSecret } = require('../src/middleware/auth');
    const viewerUser = await User.create({
      name: 'Alpha Viewer',
      email: 'viewer-a@example.com',
      passwordHash: 'unused-hash-in-test',
      role: 'viewer',
      organizationId: orgAId,
      isVerified: true,
    });
    const viewerToken = jwt.sign({ userId: String(viewerUser._id), tokenVersion: 0 }, getJwtSecret(), { expiresIn: '5m' });

    const recA = await Recommendation.create({
      organizationId: orgAId,
      code: 'LED_RETROFIT',
      title: 'Alpha LED Action',
      category: 'energy_efficiency',
      description: 'Alpha desc',
      estimatedInvestment: 30000,
      annualCostSavings: 40000,
      annualEmissionReduction: 2000,
      paybackMonths: 9,
      priorityScore: 75,
      status: 'suggested',
      reportingPeriod: '2026-05',
    });
    const recB = await Recommendation.create({
      organizationId: orgBId,
      code: 'ROOFTOP_SOLAR',
      title: 'Beta Secret Solar Action',
      category: 'renewable_energy',
      description: 'Beta desc',
      estimatedInvestment: 150000,
      annualCostSavings: 90000,
      annualEmissionReduction: 12000,
      paybackMonths: 20,
      priorityScore: 80,
      status: 'suggested',
      reportingPeriod: '2026-05',
    });

    const expectedSecret = 'shared-test-internal-secret-at-least-32-chars';
    const prevSecret = process.env.INTERNAL_SERVICE_SECRET;
    process.env.INTERNAL_SERVICE_SECRET = expectedSecret;
    let pythonSecretOnPy = expectedSecret;
    const seenPayloads = [];

    const pyStub = http.createServer((req, res) => {
      if (req.url === '/health' || req.url === '/ready') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ status: 'ok' }));
        return;
      }
      const hdr = req.headers['x-internal-secret'];
      if (hdr !== pythonSecretOnPy) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ detail: 'Forbidden: invalid internal service secret' }));
        return;
      }
      let raw = '';
      req.on('data', (c) => { raw += c; });
      req.on('end', () => {
        const body = JSON.parse(raw || '{}');
        seenPayloads.push({ url: req.url, body });
        if (req.url === '/internal/recommendations/simulate') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            baselineTotalKg: body.baselineScope2Kg || 3375,
            projectedTotalKg: 2700,
            reductionPct: 20,
            annualEmissionReductionKg: 8100,
            monthlyCostSavingsInr: 7000,
            annualCostSavingsInr: 84000,
            baselineIntensity: 0.68,
            projectedIntensity: 0.54,
            usedDefaults: false,
            defaultsUsed: [],
          }));
          return;
        }
        if (req.url === '/internal/recommendations/optimize') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            budget: body.budget,
            mode: body.mode,
            totalInvestment: 30000,
            remainingBudget: Math.max(0, body.budget - 30000),
            totalAnnualEmissionReductionKg: 2000,
            totalAnnualCostSavingsInr: 40000,
            portfolioPaybackMonths: 9,
            npv: 164700,
            costPerTonneCo2: 2142,
            selectedIds: body.actions.map((a) => a.id),
            selectedActions: body.actions.map((a) => ({
              id: a.id,
              title: a.title,
              estimatedInvestment: a.estimatedInvestment,
              annualEmissionReduction: a.annualEmissionReduction,
              annualCostSavings: a.annualCostSavings,
              marginalCo2Kg: a.annualEmissionReduction,
              marginalSavingsInr: a.annualCostSavings,
              marginalNpvInr: 164700,
              group: a.group,
            })),
            exact: true,
            assumptions: { mode: body.mode, maxPaybackMonths: body.maxPaybackMonths, discountRate: 0.1, horizonYears: 7, annuityFactor: 4.8684, isDefaultAssumptions: true },
            uncertainty: {
              ranges: {
                capex: { p10: 30000, p50: 30000, p90: 30000 },
                annualSaving: { p10: 40000, p50: 40000, p90: 40000 },
                annualCo2: { p10: 2000, p50: 2000, p90: 2000 },
                paybackMonths: { p10: 9, p50: 9, p90: 9 },
              },
              probabilityPaybackUnderCap: 1.0,
              paybackCapMonths: body.maxPaybackMonths,
              draws: 2000,
              disclosure: 'ranges reflect assumption uncertainty, not measured outcomes',
            },
            uncertaintyNote: 'ranges reflect assumption uncertainty, not measured outcomes',
          }));
          return;
        }
        if (req.url === '/internal/recommendations/frontier') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ points: [{ capex: 0, co2Kg: 0 }, { capex: 30000, co2Kg: 2000 }] }));
          return;
        }
        res.writeHead(404).end();
      });
    });

    await new Promise((resolve) => pyStub.listen(0, '127.0.0.1', resolve));
    // Trailing slash on PYTHON_SERVICE_URL must also work seamlessly
    process.env.PYTHON_SERVICE_URL = `http://127.0.0.1:${pyStub.address().port}/`;

    const origErr = console.error;
    const errorLogs = [];
    console.error = (...args) => errorLogs.push(args.join(' '));

    try {
      // 1. Unauthenticated requests rejected with 401
      for (const ep of [
        ['/api/v1/recommendations/simulate', { period: '2026-05', electricityReductionPct: 10 }],
        ['/api/v1/recommendations/optimize', { period: '2026-05', budget: 50000, mode: 'max_co2' }],
        ['/api/v1/recommendations/frontier', { period: '2026-05' }],
      ]) {
        await request(app).post(ep[0]).send(ep[1]).expect(401);
      }

      // 2. Authorized owner and viewer succeed on simulate/optimize/frontier with strict tenant isolation
      for (const actorToken of [orgAToken, viewerToken]) {
        const simOk = await request(app)
          .post('/api/v1/recommendations/simulate')
          .set('Authorization', `Bearer ${actorToken}`)
          .send({ period: '2026-05', electricityReductionPct: 20 })
          .expect(200);
        assert.equal(simOk.body.projectedTotalKg, 2700);

        const optOk = await request(app)
          .post('/api/v1/recommendations/optimize')
          .set('Authorization', `Bearer ${actorToken}`)
          .send({ period: '2026-05', budget: 50000, mode: 'max_co2', maxPaybackMonths: 48 })
          .expect(200);
        assert.deepEqual(optOk.body.selectedIds, [String(recA._id)]);
        assert.ok(!optOk.body.selectedIds.includes(String(recB._id)));

        const frOk = await request(app)
          .post('/api/v1/recommendations/frontier')
          .set('Authorization', `Bearer ${actorToken}`)
          .send({ period: '2026-05', maxPaybackMonths: 48 })
          .expect(200);
        assert.equal(frOk.body.points.length, 2);
      }

      // Confirm Org A payloads never contained Org B recommendations
      const optBodiesForA = seenPayloads.filter((p) => p.url !== '/internal/recommendations/simulate');
      for (const entry of optBodiesForA) {
        const sentIds = (entry.body.actions || []).map((a) => a.id);
        assert.ok(!sentIds.includes(String(recB._id)), 'Cross-tenant recommendation leaked to optimizer');
      }

      // 3. RBAC 403 preserved for viewer on mutating endpoints
      await request(app)
        .post('/api/v1/recommendations/generate')
        .set('Authorization', `Bearer ${viewerToken}`)
        .send({ period: '2026-05' })
        .expect(403);
      await request(app)
        .patch(`/api/v1/recommendations/${recA._id}/status`)
        .set('Authorization', `Bearer ${viewerToken}`)
        .send({ status: 'accepted' })
        .expect(403);

      // 4. Org B remains isolated and cannot access Org A recommendation
      await request(app)
        .get(`/api/v1/recommendations/${recA._id}`)
        .set('Authorization', `Bearer ${orgBToken}`)
        .expect(404);

      // 5. Upstream Python 403 (mismatched INTERNAL_SERVICE_SECRET) returns 503 with safe diagnostic log, NEVER 403 Forbidden
      pythonSecretOnPy = 'different-secret-on-python-service-32chars';
      for (const [ep, payload] of [
        ['/api/v1/recommendations/simulate', { period: '2026-05', electricityReductionPct: 20 }],
        ['/api/v1/recommendations/optimize', { period: '2026-05', budget: 50000, mode: 'max_co2', maxPaybackMonths: 48 }],
        ['/api/v1/recommendations/frontier', { period: '2026-05', maxPaybackMonths: 48 }],
      ]) {
        const res = await request(app)
          .post(ep)
          .set('Authorization', `Bearer ${orgAToken}`)
          .send(payload)
          .expect(503);
        assert.equal(res.body.error, 'Calculation service unavailable. Start the Python service on port 8000.');
      }
      assert.ok(errorLogs.some((line) => line.includes('upstream internal authentication failed (HTTP_403')));
      assert.ok(errorLogs.every((line) => !line.includes(expectedSecret) && !line.includes(pythonSecretOnPy)));
    } finally {
      console.error = origErr;
      if (prevSecret === undefined) delete process.env.INTERNAL_SERVICE_SECRET;
      else process.env.INTERNAL_SERVICE_SECRET = prevSecret;
      await new Promise((resolve) => pyStub.close(resolve));
    }
  });
});
