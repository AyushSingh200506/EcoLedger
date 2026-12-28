const { preparePrivateMongo } = require('./support/preparePrivateMongo');
const crypto = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const backendDir = path.join(__dirname, '..');

describe('PR05.1 Security & Authorization Boundaries (Mongoose)', () => {
  let mongod = null;
  let mongoReady = false;
  let skipReason = '';

  let app;
  let connectDB;
  let disconnectDB;
  let seedEmissionFactors;
  let Activity;
  let Document;
  let PassportLink;
  let Recommendation;
  let Report;

  const reportsToClean = [];
  const uploadsToClean = [];

  const prevEnv = {
    NODE_ENV: process.env.NODE_ENV,
    MONGODB_URI: process.env.MONGODB_URI,
    USE_IN_MEMORY_DB: process.env.USE_IN_MEMORY_DB,
    DEMO_MODE: process.env.DEMO_MODE,
    DISABLE_RATE_LIMIT: process.env.DISABLE_RATE_LIMIT,
    PYTHON_SERVICE_URL: process.env.PYTHON_SERVICE_URL,
    INTERNAL_SERVICE_SECRET: process.env.INTERNAL_SERVICE_SECRET,
  };

  let pythonStubServer;

  function startCarbonStub() {
    const server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        if (req.url === '/internal/carbon/calculate') {
          const payload = JSON.parse(raw.toString('utf-8') || '{}');
          const factors = payload.emissionFactors || [];
          const results = (payload.activities || []).map((act) => {
            const sub = act.subType || act.fuelType || act.materialType || (act.activityType === 'electricity' ? 'grid' : null);
            const ef = factors.find((f) => f.activityType === act.activityType && f.subType === sub);
            if (!ef) {
              return { activityId: act.activityId, status: 'incomplete_missing_factor', emissionsKg: 0 };
            }
            const qty = Number(act.quantity);
            return {
              activityId: act.activityId,
              status: 'calculated',
              scope: ef.scope,
              activityQuantity: qty,
              activityUnit: act.unit,
              normalizedQuantity: qty,
              normalizedUnit: ef.expectedActivityUnit,
              reportingPeriod: act.reportingPeriod,
              emissionFactor: {
                factorId: ef.factorId,
                code: ef.code,
                name: ef.name,
                value: ef.value,
                unit: ef.unit,
                version: ef.version,
                reportingYear: ef.reportingYear,
                sourceName: ef.sourceName || null,
                sourceUrl: ef.sourceUrl || null,
                sourceReference: ef.sourceReference || null,
                sourceStatus: ef.sourceStatus || 'verified',
                dataQuality: ef.dataQuality || null,
              },
              emissionsValue: Number((qty * Number(ef.value)).toFixed(2)),
              emissionsUnit: 'kgCO2e',
              calculationMethod: 'activity_based',
              dataQuality: ef.dataQuality || 'activity_based',
            };
          });
          res.end(JSON.stringify({ results, summary: {} }));
          return;
        }
        res.end(JSON.stringify({ status: 'ok' }));
      });
    });
    return server;
  }

  let ownerAToken;
  let managerAToken;
  let viewerAToken;
  let orgAId;
  let ownerBToken;

  let activityAId;
  let documentAId;
  let recommendationAId;
  let reportAId;
  let activeShareRawToken;
  let activeShareHash;
  let activeShareId;
  let deleteByIdShareId;

  async function registerOrg(name, email) {
    const res = await request(app)
      .post('/api/v1/auth/register')
      .send({
        companyName: name,
        name: `${name} Owner`,
        email,
        password: 'StrongPassword!123',
      });
    assert.equal(res.status, 201, `register failed: ${JSON.stringify(res.body)}`);
    return res.body;
  }

  async function trackReportPdf(reportId) {
    const rec = await Report.findById(reportId).lean();
    if (rec?.filePath) reportsToClean.push(rec.filePath);
  }

  before(async () => {
    process.env.NODE_ENV = 'test';
    process.env.DEMO_MODE = 'false';
    process.env.DISABLE_RATE_LIMIT = 'true';
    process.env.USE_IN_MEMORY_DB = 'false';
    process.env.INTERNAL_SERVICE_SECRET = 'pr05-test-internal-secret-32chars!';
    pythonStubServer = startCarbonStub();
    await new Promise((resolve) => pythonStubServer.listen(0, '127.0.0.1', resolve));
    const addr = pythonStubServer.address();
    process.env.PYTHON_SERVICE_URL = `http://127.0.0.1:${addr.port}`;

    let externalUri = process.env.TEST_MONGODB_URI ? process.env.TEST_MONGODB_URI.trim() : '';
    if (!externalUri) {
      try {
        const { MongoMemoryServer } = require('mongodb-memory-server');
        mongod = await MongoMemoryServer.create({
          instance: { launchTimeout: 30000 },
        });
        externalUri = mongod.getUri();
      } catch (err) {
        skipReason = `MongoDB unavailable for integration test (${err?.message || 'failed to start mongodb-memory-server'})`;
        return;
      }
    }

    process.env.MONGODB_URI = externalUri;

    app = require('../src/app');
    ({ connectDB, disconnectDB } = require('../src/config/db'));
    ({ seedEmissionFactors } = require('../src/services/seedService'));
    Activity = require('../src/models/Activity');
    Document = require('../src/models/Document');
    PassportLink = require('../src/models/PassportLink');
    Recommendation = require('../src/models/Recommendation');
    Report = require('../src/models/Report');

    if (mongod) await preparePrivateMongo(process.env.MONGODB_URI);
    await connectDB();
    await seedEmissionFactors();
    mongoReady = true;

    const regA = await registerOrg('PR05 Mongo Alpha', 'mongo-alpha-owner@pr05.test');
    ownerAToken = regA.accessToken;
    orgAId = regA.organization._id;

    const mgrRes = await request(app)
      .post('/api/v1/organizations/me/members')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        name: 'Mongo Alpha Manager',
        email: 'mongo-alpha-manager@pr05.test',
        password: 'StrongPassword!123',
        role: 'manager',
      });
    assert.equal(mgrRes.status, 201);

    const mgrLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'mongo-alpha-manager@pr05.test', password: 'StrongPassword!123' });
    assert.equal(mgrLogin.status, 200);
    managerAToken = mgrLogin.body.accessToken;

    const viewerRes = await request(app)
      .post('/api/v1/organizations/me/members')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        name: 'Mongo Alpha Viewer',
        email: 'mongo-alpha-viewer@pr05.test',
        password: 'StrongPassword!123',
        role: 'viewer',
      });
    assert.equal(viewerRes.status, 201);

    const viewerLogin = await request(app)
      .post('/api/v1/auth/login')
      .send({ email: 'mongo-alpha-viewer@pr05.test', password: 'StrongPassword!123' });
    assert.equal(viewerLogin.status, 200);
    viewerAToken = viewerLogin.body.accessToken;

    const regB = await registerOrg('PR05 Mongo Beta', 'mongo-beta-owner@pr05.test');
    ownerBToken = regB.accessToken;

    const actRes = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        reportingPeriodKey: '2026-11',
        activityType: 'electricity',
        subType: 'grid',
        quantity: 1000,
        unit: 'kWh',
        costAmount: 8500,
      });
    assert.equal(actRes.status, 201, `activity create failed: ${JSON.stringify(actRes.body)}`);
    activityAId = actRes.body.activity._id;

    const docUpload = await request(app)
      .post('/api/v1/documents/upload')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .field('documentType', 'electricity_bill')
      .attach('file', Buffer.from('%PDF-1.4\nElectricity Bill 2026-11: 500 kWh\n%%EOF'), {
        filename: 'mongo-alpha-bill.pdf',
        contentType: 'application/pdf',
      });
    assert.equal(docUpload.status, 201, `doc upload failed: ${JSON.stringify(docUpload.body)}`);
    documentAId = docUpload.body._id;
    const storageKey = docUpload.body.file?.storageKey || docUpload.body.storageKey;
    if (storageKey) {
      uploadsToClean.push(path.join(backendDir, 'uploads', storageKey));
    }

    const recDoc = await Recommendation.create({
      organizationId: orgAId,
      reportingPeriod: '2026-11',
      code: 'LED_RETROFIT_TEST',
      title: 'LED lighting retrofit',
      description: 'Replace shop floor lighting with high-efficiency LEDs.',
      category: 'electricity',
      estimatedInvestment: 25000,
      annualCostSavings: 12000,
      annualEmissionReduction: 400,
      priorityScore: 75,
      status: 'suggested',
    });
    recommendationAId = String(recDoc._id);

    const repRes = await request(app)
      .post('/api/v1/reports/generate')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ period: '2026-11' });
    assert.equal(repRes.status, 201);
    reportAId = repRes.body._id;
    await trackReportPdf(reportAId);

    const shareRes = await request(app)
      .post(`/api/v1/reports/${reportAId}/share`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ expiresInDays: 7, buyerName: 'Mongo Buyer A' });
    assert.equal(shareRes.status, 201);
    activeShareRawToken = shareRes.body.token;
    activeShareHash = crypto.createHash('sha256').update(activeShareRawToken).digest('hex');

    const storedLink = await PassportLink.findOne({ token: activeShareHash }).lean();
    assert.ok(storedLink);
    activeShareId = String(storedLink._id);

    const secondShareRes = await request(app)
      .post(`/api/v1/reports/${reportAId}/share`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ expiresInDays: 7, buyerName: 'Mongo Buyer B' });
    assert.equal(secondShareRes.status, 201);
    const secondHash = crypto.createHash('sha256').update(secondShareRes.body.token).digest('hex');
    const secondLink = await PassportLink.findOne({ token: secondHash }).lean();
    deleteByIdShareId = String(secondLink._id);
  });

  after(async () => {
    for (const filePath of reportsToClean) {
      if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
    }
    for (const filePath of uploadsToClean) {
      if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
    }
    if (pythonStubServer) pythonStubServer.close();
    if (disconnectDB) await disconnectDB();
    if (mongod) await mongod.stop();

    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  it('rejects raw SHA-256 hash replay on public passport and share revocation while supporting raw token and 24-hex ObjectId', async (t) => {
    if (!mongoReady) { t.skip(skipReason); return; }

    const validRes = await request(app).get(`/api/v1/passport/${activeShareRawToken}`);
    assert.equal(validRes.status, 200);

    const hashReplayRes = await request(app).get(`/api/v1/passport/${activeShareHash}`);
    assert.equal(hashReplayRes.status, 404);

    const revokeHashRes = await request(app)
      .delete(`/api/v1/reports/${reportAId}/share/${activeShareHash}`)
      .set('Authorization', `Bearer ${ownerAToken}`);
    assert.equal(revokeHashRes.status, 404);

    const revokeByIdRes = await request(app)
      .delete(`/api/v1/reports/${reportAId}/share/${deleteByIdShareId}`)
      .set('Authorization', `Bearer ${ownerAToken}`);
    assert.equal(revokeByIdRes.status, 200);

    const revokeByTokenRes = await request(app)
      .delete(`/api/v1/reports/${reportAId}/share/${activeShareRawToken}`)
      .set('Authorization', `Bearer ${ownerAToken}`);
    assert.equal(revokeByTokenRes.status, 200);

    const revokedGetRes = await request(app).get(`/api/v1/passport/${activeShareRawToken}`);
    assert.equal(revokedGetRes.status, 410);

    const expiredRaw = 'pr05-expired-raw-token-mongo';
    await PassportLink.create({
      token: crypto.createHash('sha256').update(expiredRaw).digest('hex'),
      organizationId: orgAId,
      reportId: reportAId,
      reportingPeriod: '2026-11',
      expiresAt: new Date(Date.now() - 60_000),
    });
    const expiredRes = await request(app).get(`/api/v1/passport/${expiredRaw}`);
    assert.equal(expiredRes.status, 410);
  });

  it('blocks sharing superseded reports (409), omits filePath and tokenVersion, and strips unknown nested keys in Mongoose', async (t) => {
    if (!mongoReady) { t.skip(skipReason); return; }

    const freshShare = await request(app)
      .post(`/api/v1/reports/${reportAId}/share`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ expiresInDays: 7 });
    assert.equal(freshShare.status, 201);

    const regenRes = await request(app)
      .post('/api/v1/reports/generate')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ period: '2026-11' });
    assert.equal(regenRes.status, 201);
    assert.equal(regenRes.body.filePath, undefined);
    assert.equal(Object.hasOwn(regenRes.body, 'filePath'), false);
    const newerReportId = regenRes.body._id;
    await trackReportPdf(newerReportId);

    const supersededShareRes = await request(app)
      .post(`/api/v1/reports/${reportAId}/share`)
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({ expiresInDays: 7 });
    assert.equal(supersededShareRes.status, 409);

    const supersededPassportRes = await request(app).get(`/api/v1/passport/${freshShare.body.token}`);
    assert.equal(supersededPassportRes.status, 410);

    reportAId = newerReportId;

    const listRes = await request(app)
      .get('/api/v1/reports?includeSuperseded=true')
      .set('Authorization', `Bearer ${ownerAToken}`);
    assert.equal(listRes.status, 200);
    for (const item of listRes.body) {
      assert.equal(item.filePath, undefined);
    }

    const detailRes = await request(app)
      .get(`/api/v1/reports/${reportAId}`)
      .set('Authorization', `Bearer ${ownerAToken}`);
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.body.filePath, undefined);

    const dlRes = await request(app)
      .get(`/api/v1/reports/${reportAId}/download`)
      .set('Authorization', `Bearer ${ownerAToken}`);
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.body.subarray(0, 5).toString('latin1'), '%PDF-');

    const membersRes = await request(app)
      .get('/api/v1/organizations/me/members')
      .set('Authorization', `Bearer ${ownerAToken}`);
    assert.equal(membersRes.status, 200);
    for (const member of membersRes.body) {
      assert.equal(member.tokenVersion, undefined);
      assert.equal(Object.hasOwn(member, 'tokenVersion'), false);
      assert.equal(member.passwordHash, undefined);
      assert.equal(member.refreshTokenHash, undefined);
    }

    const putOrgRes = await request(app)
      .put('/api/v1/organizations/me')
      .set('Authorization', `Bearer ${ownerAToken}`)
      .send({
        address: { city: 'Nashik', state: 'Maharashtra', country: 'India', rogue: 'drop-me' },
        production: { productName: 'Valves', unit: 'pieces', monthlyCapacity: 3000, rogueProd: 999 },
      });
    assert.equal(putOrgRes.status, 200);
    assert.equal(putOrgRes.body.address.city, 'Nashik');
    assert.equal(putOrgRes.body.address.rogue, undefined);
    assert.equal(putOrgRes.body.production.productName, 'Valves');
    assert.equal(putOrgRes.body.production.rogueProd, undefined);
  });

  it('enforces RBAC and cross-tenant IDOR boundaries in Mongoose', async (t) => {
    if (!mongoReady) { t.skip(skipReason); return; }

    const viewerForbidden = [
      ['put', '/api/v1/organizations/me', { name: 'Blocked' }],
      ['post', '/api/v1/organizations/me/members', { name: 'X', email: 'x@pr05.test', password: 'StrongPassword!123', role: 'viewer' }],
      ['post', '/api/v1/activities', { reportingPeriodKey: '2026-11', activityType: 'electricity', subType: 'grid', quantity: 10, unit: 'kWh' }],
      ['put', `/api/v1/activities/${activityAId}`, { quantity: 10 }],
      ['delete', `/api/v1/activities/${activityAId}`],
      ['post', '/api/v1/documents/upload'],
      ['post', `/api/v1/documents/${documentAId}/process`],
      ['patch', `/api/v1/documents/${documentAId}/reject`, { reason: 'bad' }],
      ['patch', `/api/v1/documents/${documentAId}/confirm`, { category: 'electricity', activityType: 'electricity_grid', quantity: 10, unit: 'kWh' }],
      ['post', '/api/v1/calculations/run', { period: '2026-11' }],
      ['post', '/api/v1/recommendations/generate', { period: '2026-11' }],
      ['patch', `/api/v1/recommendations/${recommendationAId}/status`, { status: 'implemented' }],
      ['post', '/api/v1/reports/generate', { period: '2026-11' }],
      ['post', `/api/v1/reports/${reportAId}/share`, { expiresInDays: 7 }],
      ['get', `/api/v1/reports/${reportAId}/shares`],
      ['delete', `/api/v1/reports/${reportAId}/share/${activeShareId}`],
    ];
    for (const [method, url, body] of viewerForbidden) {
      let req = request(app)[method](url).set('Authorization', `Bearer ${viewerAToken}`);
      if (body) req = req.send(body);
      const res = await req;
      assert.equal(res.status, 403, `expected 403 for viewer on ${method.toUpperCase()} ${url}, got ${res.status}`);
    }

    const mgrAddMember = await request(app)
      .post('/api/v1/organizations/me/members')
      .set('Authorization', `Bearer ${managerAToken}`)
      .send({ name: 'Y', email: 'y@pr05.test', password: 'StrongPassword!123', role: 'viewer' });
    assert.equal(mgrAddMember.status, 403);

    const idorTargets = [
      ['get', `/api/v1/activities/${activityAId}`],
      ['put', `/api/v1/activities/${activityAId}`, { quantity: 99 }],
      ['delete', `/api/v1/activities/${activityAId}`],
      ['get', `/api/v1/documents/${documentAId}`],
      ['post', `/api/v1/documents/${documentAId}/process`],
      ['get', `/api/v1/documents/${documentAId}/status`],
      ['patch', `/api/v1/documents/${documentAId}/reject`, { reason: 'idor' }],
      ['patch', `/api/v1/documents/${documentAId}/confirm`, { category: 'electricity', activityType: 'electricity_grid', quantity: 10, unit: 'kWh' }],
      ['get', `/api/v1/recommendations/${recommendationAId}`],
      ['patch', `/api/v1/recommendations/${recommendationAId}/status`, { status: 'dismissed' }],
      ['get', `/api/v1/reports/${reportAId}`],
      ['get', `/api/v1/reports/${reportAId}/download`],
      ['post', `/api/v1/reports/${reportAId}/share`, { expiresInDays: 7 }],
      ['get', `/api/v1/reports/${reportAId}/shares`],
      ['delete', `/api/v1/reports/${reportAId}/share/${activeShareId}`],
    ];
    for (const [method, url, body] of idorTargets) {
      let req = request(app)[method](url).set('Authorization', `Bearer ${ownerBToken}`);
      if (body) req = req.send(body);
      const res = await req;
      assert.equal(res.status, 404, `expected 404 for cross-tenant ${method.toUpperCase()} ${url}, got ${res.status}`);
    }

    assert.ok(await Activity.findById(activityAId).lean());
    assert.ok(await Document.findById(documentAId).lean());
    assert.ok((await Recommendation.findById(recommendationAId).lean()).status === 'suggested');
  });
});
