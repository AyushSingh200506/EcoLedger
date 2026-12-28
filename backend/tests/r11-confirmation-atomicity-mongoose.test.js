const { preparePrivateMongo } = require('./support/preparePrivateMongo');
// Focused R11 (H51/H62) confirmation atomicity, recovery, and pending-exclusion tests on Mongoose.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { randomBytes, randomUUID } = require('node:crypto');
const request = require('supertest');
const jwt = require('jsonwebtoken');

describe('R11 Mongoose Confirmation Atomicity & Recovery Parity', () => {
  let mongod = null;
  let mongoReady = false;
  let skipReason = '';
  let app;
  let connectDB;
  let disconnectDB;
  let Activity;
  let AuditLog;
  let Calculation;
  let Document;
  let Organization;
  let User;
  let orgA, orgB, ownerA, ownerB;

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
    Object.assign(process.env, {
      NODE_ENV: 'test',
      USE_IN_MEMORY_DB: 'false',
      DISABLE_RATE_LIMIT: 'true',
      DEMO_MODE: 'false',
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
    const pythonClient = require('../src/services/pythonClient');
    pythonClient.checkPythonHealth = async () => 'ok';
    pythonClient.callCarbonCalculate = async (payload) => ({
      results: (payload.activities || []).map((a) => ({
        activityId: a.activityId,
        status: 'calculated',
        scope: 2,
        activityQuantity: a.quantity,
        activityUnit: a.unit,
        normalizedQuantity: a.quantity,
        normalizedUnit: a.unit,
        emissionFactor: { code: 'IN_GRID_ELECTRICITY_2026', name: 'Indian Grid', value: 0.675, unit: 'kgCO2e/kWh' },
        emissionsValue: Number((a.quantity * 0.675).toFixed(2)),
        emissionsUnit: 'kgCO2e',
        reportingPeriod: a.reportingPeriod,
      })),
    });

    app = require('../src/app');
    ({ connectDB, disconnectDB } = require('../src/config/db'));
    Activity = require('../src/models/Activity');
    AuditLog = require('../src/models/AuditLog');
    Calculation = require('../src/models/Calculation');
    Document = require('../src/models/Document');
    Organization = require('../src/models/Organization');
    User = require('../src/models/User');
    await preparePrivateMongo(process.env.MONGODB_URI);
    await connectDB();
    mongoReady = true;

    orgA = await Organization.create({ name: 'Mongo R11 Org A' });
    orgB = await Organization.create({ name: 'Mongo R11 Org B' });
    const uA = await User.create({
      organizationId: orgA._id,
      role: 'owner',
      name: 'Owner A',
      email: randomUUID() + '@example.test',
      passwordHash: 'unused',
    });
    const uB = await User.create({
      organizationId: orgB._id,
      role: 'owner',
      name: 'Owner B',
      email: randomUUID() + '@example.test',
      passwordHash: 'unused',
    });
    ownerA = { user: uA, token: jwt.sign({ userId: String(uA._id) }, process.env.JWT_ACCESS_SECRET) };
    ownerB = { user: uB, token: jwt.sign({ userId: String(uB._id) }, process.env.JWT_ACCESS_SECRET) };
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

  async function seedDoc(orgId, userId, overrides = {}) {
    return Document.create({
      organizationId: orgId,
      uploadedBy: userId,
      processingStatus: 'completed',
      verificationStatus: 'pending',
      file: {
        fileHash: randomUUID(),
        storageKey: randomUUID(),
        originalName: 'mongo-r11.pdf',
        mimeType: 'application/pdf',
      },
      extractedData: {
        activityType: 'electricity',
        subType: 'grid',
        quantity: 100,
        unit: 'kWh',
        billingMonth: '2026-11',
        invoiceNumber: 'M-R11-' + randomUUID().slice(0, 8),
        supplierName: 'Mongo Grid',
        amount: 800,
      },
      ...overrides,
    });
  }

  function payloadFor(doc) {
    return {
      activityType: 'electricity',
      subType: 'grid',
      quantity: 100,
      unit: 'kWh',
      reportingPeriodKey: '2026-11',
      amount: 800,
      supplierName: doc.extractedData.supplierName,
      invoiceNumber: doc.extractedData.invoiceNumber,
    };
  }

  it('prevents duplicate Activities on concurrent confirm and recovers cleanly across all persistence boundaries on Mongoose', async (t) => {
    if (!mongoReady) {
      t.skip(skipReason);
      return;
    }

    // 1. Concurrent confirmations -> 200 + 409, single Activity
    const doc = await seedDoc(orgA._id, ownerA.user._id);
    const origFindOne = Document.findOne.bind(Document);
    let reads = 0;
    let release;
    const gate = new Promise((r) => {
      release = r;
    });
    const timeout = setTimeout(release, 2000);
    t.after(() => clearTimeout(timeout));
    t.mock.method(Document, 'findOne', function (query, ...rest) {
      const q = origFindOne(query, ...rest);
      if (String(query?._id) !== String(doc._id)) return q;
      const origExec = q.exec.bind(q);
      q.exec = async (...params) => {
        const res = await origExec(...params);
        if (++reads === 2) release();
        if (reads <= 2) await gate;
        return res;
      };
      return q;
    });

    const [c1, c2] = await Promise.all([
      request(app).patch(`/api/v1/documents/${doc._id}/confirm`).set('Authorization', `Bearer ${ownerA.token}`).send(payloadFor(doc)),
      request(app).patch(`/api/v1/documents/${doc._id}/confirm`).set('Authorization', `Bearer ${ownerA.token}`).send(payloadFor(doc)),
    ]);
    assert.deepEqual([c1.status, c2.status].sort((a, b) => a - b), [200, 409]);
    assert.equal(await Activity.countDocuments({ documentId: doc._id }), 1);
    Document.findOne = origFindOne;

    // 2. Promotion failures keep pending Activity hidden & excluded from GET/calculations until retry
    const freshOrg = await Organization.create({ name: 'Mongo R11 Recovery Org' });
    const freshUser = await User.create({
      organizationId: freshOrg._id,
      role: 'owner',
      name: 'Fresh Owner',
      email: randomUUID() + '@example.test',
      passwordHash: 'unused',
    });
    const freshToken = jwt.sign({ userId: String(freshUser._id) }, process.env.JWT_ACCESS_SECRET);
    const doc2 = await seedDoc(freshOrg._id, freshUser._id);

    const origActUpdate = Activity.findOneAndUpdate.bind(Activity);
    t.mock.method(Activity, 'findOneAndUpdate', async (query, update, opts) => {
      if (query?.verificationStatus === 'pending' && update?.$set?.verificationStatus === 'verified' && String(query?.documentId) === String(doc2._id)) {
        throw new Error('Synthetic Mongo Activity promotion failure');
      }
      return origActUpdate(query, update, opts);
    });

    await request(app)
      .patch(`/api/v1/documents/${doc2._id}/confirm`)
      .set('Authorization', `Bearer ${freshToken}`)
      .send(payloadFor(doc2))
      .expect(500);

    const pendingAct = await Activity.findOne({ organizationId: freshOrg._id, documentId: doc2._id }).lean();
    assert.ok(pendingAct);
    assert.equal(pendingAct.verificationStatus, 'pending');

    // Half-promoted state: list, detail, and status APIs must NOT present confirmation as complete
    const [hpList, hpDetail, hpStatus] = await Promise.all([
      request(app).get('/api/v1/documents').set('Authorization', `Bearer ${freshToken}`).expect(200),
      request(app).get(`/api/v1/documents/${doc2._id}`).set('Authorization', `Bearer ${freshToken}`).expect(200),
      request(app).get(`/api/v1/documents/${doc2._id}/status`).set('Authorization', `Bearer ${freshToken}`).expect(200),
    ]);
    const hpListEntry = hpList.body.find((d) => String(d._id) === String(doc2._id));
    for (const view of [hpListEntry, hpDetail.body, hpStatus.body]) {
      assert.equal(view.verificationStatus, 'pending');
      assert.equal(view.linkedActivityId, null);
      assert.equal(view.confirmationIncomplete, true);
      assert.equal(view.confirmationStatus, 'incomplete');
      assert.equal(view.pendingConfirmation?.quantity, 100);
    }

    const actsList = await request(app).get('/api/v1/activities').set('Authorization', `Bearer ${freshToken}`).expect(200);
    assert.deepEqual(actsList.body, []);
    await request(app).get(`/api/v1/activities/${pendingAct._id}`).set('Authorization', `Bearer ${freshToken}`).expect(404);
    await request(app).put(`/api/v1/activities/${pendingAct._id}`).set('Authorization', `Bearer ${freshToken}`).send({ quantity: 200 }).expect(409);
    await request(app).delete(`/api/v1/activities/${pendingAct._id}`).set('Authorization', `Bearer ${freshToken}`).expect(409);

    const sumPending = await request(app)
      .get('/api/v1/calculations/summary?period=2026-11')
      .set('Authorization', `Bearer ${freshToken}`)
      .expect(200);
    assert.equal(sumPending.body.total, 0);
    assert.equal(await Calculation.countDocuments({ activityId: pendingAct._id }), 0);

    Activity.findOneAndUpdate = origActUpdate;
    const recovered = await request(app)
      .patch(`/api/v1/documents/${doc2._id}/confirm`)
      .set('Authorization', `Bearer ${freshToken}`)
      .send(hpDetail.body.pendingConfirmation)
      .expect(200);

    assert.equal(String(recovered.body.activity._id), String(pendingAct._id));
    assert.equal(recovered.body.activity.verificationStatus, 'verified');
    assert.equal(recovered.body.document.verificationStatus, 'verified');
    assert.equal(String(recovered.body.document.linkedActivityId), String(pendingAct._id));
    assert.equal(await Activity.countDocuments({ organizationId: freshOrg._id, documentId: doc2._id }), 1);

    const hpAfterStatus = await request(app)
      .get(`/api/v1/documents/${doc2._id}/status`)
      .set('Authorization', `Bearer ${freshToken}`)
      .expect(200);
    assert.equal(hpAfterStatus.body.verificationStatus, 'verified');
    assert.equal(String(hpAfterStatus.body.linkedActivityId), String(pendingAct._id));

    const sumAfter = await request(app)
      .get('/api/v1/calculations/summary?period=2026-11')
      .set('Authorization', `Bearer ${freshToken}`)
      .expect(200);
    assert.equal(sumAfter.body.total, 67.5);

    // 3. Document verification failure & AuditLog failures + ambiguous Activity.create recover without duplicate Activities
    const docVerifyFail = await seedDoc(freshOrg._id, freshUser._id);
    const origDocUpdate = Document.findOneAndUpdate.bind(Document);
    t.mock.method(Document, 'findOneAndUpdate', async (query, update, opts) => {
      if (update?.$set?.verificationStatus === 'verified' && String(query?._id) === String(docVerifyFail._id)) {
        throw new Error('Synthetic Mongo Document verify failure');
      }
      return origDocUpdate(query, update, opts);
    });
    await request(app)
      .patch(`/api/v1/documents/${docVerifyFail._id}/confirm`)
      .set('Authorization', `Bearer ${freshToken}`)
      .send(payloadFor(docVerifyFail))
      .expect(500);
    assert.equal(await Activity.countDocuments({ documentId: docVerifyFail._id, verificationStatus: 'pending' }), 1);
    Document.findOneAndUpdate = origDocUpdate;
    const recoveredDoc = await request(app)
      .patch(`/api/v1/documents/${docVerifyFail._id}/confirm`)
      .set('Authorization', `Bearer ${freshToken}`)
      .send(payloadFor(docVerifyFail))
      .expect(200);
    assert.equal(recoveredDoc.body.document.verificationStatus, 'verified');
    assert.equal(recoveredDoc.body.activity.verificationStatus, 'verified');
    assert.equal(await Activity.countDocuments({ documentId: docVerifyFail._id }), 1);

    const docAuditFail = await seedDoc(freshOrg._id, freshUser._id);
    const origAuditCreate = AuditLog.create.bind(AuditLog);
    t.mock.method(AuditLog, 'create', async (entry, ...rest) => {
      if (entry.action === 'DOCUMENT_CONFIRMED_TO_ACTIVITY' && String(entry.details?.documentId) === String(docAuditFail._id)) {
        throw new Error('Synthetic Mongo confirmation audit failure');
      }
      return origAuditCreate(entry, ...rest);
    });
    await request(app)
      .patch(`/api/v1/documents/${docAuditFail._id}/confirm`)
      .set('Authorization', `Bearer ${freshToken}`)
      .send(payloadFor(docAuditFail))
      .expect(500);
    AuditLog.create = origAuditCreate;
    await request(app)
      .patch(`/api/v1/documents/${docAuditFail._id}/confirm`)
      .set('Authorization', `Bearer ${freshToken}`)
      .send(payloadFor(docAuditFail))
      .expect(200);
    assert.equal(await Activity.countDocuments({ documentId: docAuditFail._id }), 1);

    const docAmbAct = await seedDoc(freshOrg._id, freshUser._id);
    const origActCreate = Activity.create.bind(Activity);
    t.mock.method(Activity, 'create', async (docInput, ...rest) => {
      await origActCreate(docInput, ...rest);
      throw new Error('Ambiguous Mongo Activity.create ack loss');
    });
    const ambRes = await request(app)
      .patch(`/api/v1/documents/${docAmbAct._id}/confirm`)
      .set('Authorization', `Bearer ${freshToken}`)
      .send(payloadFor(docAmbAct))
      .expect(200);
    assert.equal(ambRes.body.activity.verificationStatus, 'verified');
    assert.equal(await Activity.countDocuments({ documentId: docAmbAct._id }), 1);
    Activity.create = origActCreate;

    // 4. Tenant isolation
    const docOther = await seedDoc(orgA._id, ownerA.user._id);
    await request(app)
      .patch(`/api/v1/documents/${docOther._id}/confirm`)
      .set('Authorization', `Bearer ${ownerB.token}`)
      .send(payloadFor(docOther))
      .expect(404);
    assert.equal(await Activity.countDocuments({ documentId: docOther._id }), 0);

    // 5. Legacy Activities persisted in MongoDB without verificationStatus are included in calculations & recommendations without read-time rewrite
    const { getLatestPeriod, recalculatePeriod } = require('../src/services/calculationService');
    const pythonClient = require('../src/services/pythonClient');
    const legacyOrg = await Organization.create({ name: 'Mongo R11 Legacy Org' });
    const legacyUser = await User.create({
      organizationId: legacyOrg._id,
      role: 'owner',
      name: 'Legacy Owner',
      email: randomUUID() + '@example.test',
      passwordHash: 'unused',
    });
    const legacyToken = jwt.sign({ userId: String(legacyUser._id) }, process.env.JWT_ACCESS_SECRET);

    const { insertedId: legacyId } = await Activity.collection.insertOne({
      organizationId: legacyOrg._id,
      activityType: 'electricity',
      category: 'purchased_electricity',
      subType: 'grid',
      quantity: 100,
      unit: 'kWh',
      reportingPeriodKey: '2026-10',
      cost: { amount: 800, currency: 'INR' },
      sourceType: 'manual',
      createdBy: legacyUser._id,
      createdAt: new Date(),
      updatedAt: new Date(),
    });
    await Activity.create({
      organizationId: legacyOrg._id,
      activityType: 'electricity',
      category: 'purchased_electricity',
      subType: 'grid',
      quantity: 500,
      unit: 'kWh',
      reportingPeriodKey: '2026-10',
      sourceType: 'manual',
      verificationStatus: 'pending',
      createdBy: legacyUser._id,
    });
    await Activity.create({
      organizationId: legacyOrg._id,
      activityType: 'electricity',
      category: 'purchased_electricity',
      subType: 'grid',
      quantity: 999,
      unit: 'kWh',
      reportingPeriodKey: '2026-11',
      sourceType: 'manual',
      verificationStatus: 'pending',
      createdBy: legacyUser._id,
    });

    assert.equal(await getLatestPeriod(legacyOrg._id), '2026-10');
    await recalculatePeriod(legacyOrg._id, '2026-10', { recalculate: true });
    const legSum = await request(app)
      .get('/api/v1/calculations/summary?period=2026-10')
      .set('Authorization', `Bearer ${legacyToken}`)
      .expect(200);
    assert.equal(legSum.body.total, 67.5);
    assert.equal(await Calculation.countDocuments({ organizationId: legacyOrg._id }), 1);

    let capturedMetrics = null;
    const prevPyUrl = process.env.PYTHON_SERVICE_URL;
    const stubServer = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        if (req.url === '/internal/recommendations/score') {
          capturedMetrics = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ recommendations: [] }));
          return;
        }
        res.writeHead(404).end();
      });
    });
    await new Promise((resolve) => stubServer.listen(0, '127.0.0.1', resolve));
    process.env.PYTHON_SERVICE_URL = `http://127.0.0.1:${stubServer.address().port}`;
    t.after(() => {
      if (prevPyUrl === undefined) delete process.env.PYTHON_SERVICE_URL;
      else process.env.PYTHON_SERVICE_URL = prevPyUrl;
      stubServer.close();
    });
    await request(app)
      .post('/api/v1/recommendations/generate')
      .set('Authorization', `Bearer ${legacyToken}`)
      .send({})
      .expect(200);
    assert.equal(capturedMetrics?.monthlyElectricityKwh, 100);
    assert.equal(capturedMetrics?.totalMonthlyEmissionsKg, 67.5);

    const rawAfter = await Activity.collection.findOne({ _id: legacyId });
    assert.equal(Object.hasOwn(rawAfter, 'verificationStatus'), false);
  });
});
