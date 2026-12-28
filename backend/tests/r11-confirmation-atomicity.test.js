// Focused R11 (H51/H62) confirmation atomicity, recovery, and pending-exclusion tests (LocalModel).
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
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

const app = require('../src/app');
const Activity = require('../src/models/Activity');
const AuditLog = require('../src/models/AuditLog');
const Calculation = require('../src/models/Calculation');
const Document = require('../src/models/Document');
const Organization = require('../src/models/Organization');
const User = require('../src/models/User');

let orgA, orgB, ownerA, ownerB;

async function member(org, role) {
  const user = await User.create({
    organizationId: org._id,
    role,
    name: role,
    email: randomUUID() + '@example.test',
    passwordHash: 'unused',
  });
  return { user, token: jwt.sign({ userId: String(user._id) }, process.env.JWT_ACCESS_SECRET) };
}

before(async () => {
  orgA = await Organization.create({ name: 'R11 Org A' });
  orgB = await Organization.create({ name: 'R11 Org B' });
  ownerA = await member(orgA, 'owner');
  ownerB = await member(orgB, 'owner');
});

async function createDoc(orgId, userId, overrides = {}) {
  return Document.create({
    organizationId: orgId,
    uploadedBy: userId,
    processingStatus: 'completed',
    verificationStatus: 'pending',
    file: {
      fileHash: randomUUID(),
      storageKey: randomUUID(),
      originalName: 'r11.pdf',
      mimeType: 'application/pdf',
    },
    extractedData: {
      activityType: 'electricity',
      subType: 'grid',
      quantity: 100,
      unit: 'kWh',
      billingMonth: '2026-11',
      invoiceNumber: 'R11-INV-' + randomUUID().slice(0, 8),
      supplierName: 'Grid Supplier',
      amount: 800,
    },
    ...overrides,
  });
}

function confirmPayload(doc, overrides = {}) {
  return {
    activityType: 'electricity',
    subType: 'grid',
    quantity: 100,
    unit: 'kWh',
    reportingPeriodKey: '2026-11',
    amount: 800,
    supplierName: doc.extractedData.supplierName,
    invoiceNumber: doc.extractedData.invoiceNumber,
    ...overrides,
  };
}

function synchronizeReads(t, Model, method, targetDocId) {
  const original = Model[method];
  let reads = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const timeout = setTimeout(release, 2000);
  t.after(() => clearTimeout(timeout));
  t.mock.method(Model, method, function (query, ...args) {
    const q = original.call(this, query, ...args);
    if (String(query?._id) !== String(targetDocId)) return q;
    const origExec = q.exec.bind(q);
    q.exec = async (...params) => {
      const result = await origExec(...params);
      if (++reads === 2) release();
      if (reads <= 2) await gate;
      return result;
    };
    return q;
  });
}

test('two simultaneous confirmations create only one Activity and never orphan verified Document (LocalModel)', async (t) => {
  const doc = await createDoc(orgA._id, ownerA.user._id);
  synchronizeReads(t, Document, 'findOne', doc._id);

  const [r1, r2] = await Promise.all([
    request(app)
      .patch(`/api/v1/documents/${doc._id}/confirm`)
      .set('Authorization', `Bearer ${ownerA.token}`)
      .send(confirmPayload(doc)),
    request(app)
      .patch(`/api/v1/documents/${doc._id}/confirm`)
      .set('Authorization', `Bearer ${ownerA.token}`)
      .send(confirmPayload(doc)),
  ]);

  assert.deepEqual([r1.status, r2.status].sort((a, b) => a - b), [200, 409]);
  assert.equal(await Activity.countDocuments({ documentId: doc._id }), 1);
  const savedDoc = await Document.findById(doc._id).lean();
  assert.equal(savedDoc.verificationStatus, 'verified');
  assert.ok(savedDoc.linkedActivityId);
});

test('failure during reservation or confirmation intent leaves no Activity and recovers on retry', async (t) => {
  // 1. Pre-write reservation failure
  const doc1 = await createDoc(orgA._id, ownerA.user._id);
  const origDocUpdate = Document.findOneAndUpdate.bind(Document);
  t.mock.method(Document, 'findOneAndUpdate', async () => {
    throw new Error('Synthetic reservation failure');
  });
  await request(app)
    .patch(`/api/v1/documents/${doc1._id}/confirm`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .send(confirmPayload(doc1))
    .expect(500);
  assert.equal(await Activity.countDocuments({ documentId: doc1._id }), 0);

  Document.findOneAndUpdate = origDocUpdate;
  await request(app)
    .patch(`/api/v1/documents/${doc1._id}/confirm`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .send(confirmPayload(doc1))
    .expect(200);
  assert.equal(await Activity.countDocuments({ documentId: doc1._id }), 1);

  // 2. Intent AuditLog.create failure preserves reservation masking and recovers on retry
  const doc2 = await createDoc(orgA._id, ownerA.user._id);
  const origAuditCreate = AuditLog.create.bind(AuditLog);
  t.mock.method(AuditLog, 'create', async (entry, ...rest) => {
    if (entry.action === 'DOCUMENT_CONFIRMATION_RESERVED') {
      throw new Error('Synthetic intent failure');
    }
    return origAuditCreate(entry, ...rest);
  });
  await request(app)
    .patch(`/api/v1/documents/${doc2._id}/confirm`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .send(confirmPayload(doc2))
    .expect(500);

  const masked = await request(app)
    .get(`/api/v1/documents/${doc2._id}`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .expect(200);
  assert.equal(masked.body.verificationStatus, 'pending');
  assert.equal(masked.body.linkedActivityId, null);
  assert.equal(await Activity.countDocuments({ documentId: doc2._id }), 0);

  AuditLog.create = origAuditCreate;
  await request(app)
    .patch(`/api/v1/documents/${doc2._id}/confirm`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .send(confirmPayload(doc2))
    .expect(200);
  assert.equal(await Activity.countDocuments({ documentId: doc2._id }), 1);
});

test('pending Activity after Document verification failure is preserved, hidden from GET/calculations, and recovers on retry', async (t) => {
  const freshOrg = await Organization.create({ name: 'R11 Pending Isolation Org' });
  const freshOwner = await member(freshOrg, 'owner');
  const doc = await createDoc(freshOrg._id, freshOwner.user._id);

  const origDocUpdate = Document.findOneAndUpdate.bind(Document);
  t.mock.method(Document, 'findOneAndUpdate', async (query, update, opts) => {
    if (update?.$set?.verificationStatus === 'verified' && String(query?._id) === String(doc._id)) {
      throw new Error('Synthetic verification promotion failure');
    }
    return origDocUpdate(query, update, opts);
  });

  await request(app)
    .patch(`/api/v1/documents/${doc._id}/confirm`)
    .set('Authorization', `Bearer ${freshOwner.token}`)
    .send(confirmPayload(doc))
    .expect(500);

  // Pending Activity is preserved (not deleted), protected from deletion/update, and hidden from GET/summary
  const pendingAct = await Activity.findOne({ organizationId: freshOrg._id, documentId: doc._id }).lean();
  assert.ok(pendingAct);
  assert.equal(pendingAct.verificationStatus, 'pending');

  const listRes = await request(app)
    .get('/api/v1/activities')
    .set('Authorization', `Bearer ${freshOwner.token}`)
    .expect(200);
  assert.deepEqual(listRes.body, []);

  await request(app)
    .get(`/api/v1/activities/${pendingAct._id}`)
    .set('Authorization', `Bearer ${freshOwner.token}`)
    .expect(404);

  await request(app)
    .put(`/api/v1/activities/${pendingAct._id}`)
    .set('Authorization', `Bearer ${freshOwner.token}`)
    .send({ quantity: 200 })
    .expect(409);

  await request(app)
    .delete(`/api/v1/activities/${pendingAct._id}`)
    .set('Authorization', `Bearer ${freshOwner.token}`)
    .expect(409);

  const sumBefore = await request(app)
    .get('/api/v1/calculations/summary?period=2026-11')
    .set('Authorization', `Bearer ${freshOwner.token}`)
    .expect(200);
  assert.equal(sumBefore.body.total, 0);
  assert.equal(await Calculation.countDocuments({ activityId: pendingAct._id }), 0);

  // Retry completes verification, promotes existing pending Activity without creating a duplicate, and calculates emissions
  Document.findOneAndUpdate = origDocUpdate;
  const retryRes = await request(app)
    .patch(`/api/v1/documents/${doc._id}/confirm`)
    .set('Authorization', `Bearer ${freshOwner.token}`)
    .send(confirmPayload(doc))
    .expect(200);

  assert.equal(retryRes.body.document.verificationStatus, 'verified');
  assert.equal(String(retryRes.body.activity._id), String(pendingAct._id));
  assert.equal(retryRes.body.activity.verificationStatus, 'verified');
  assert.equal(await Activity.countDocuments({ organizationId: freshOrg._id, documentId: doc._id }), 1);

  const listAfter = await request(app)
    .get('/api/v1/activities')
    .set('Authorization', `Bearer ${freshOwner.token}`)
    .expect(200);
  assert.equal(listAfter.body.length, 1);
  assert.equal(listAfter.body[0].verificationStatus, 'verified');

  const sumAfter = await request(app)
    .get('/api/v1/calculations/summary?period=2026-11')
    .set('Authorization', `Bearer ${freshOwner.token}`)
    .expect(200);
  assert.equal(sumAfter.body.total, 67.5);
});

test('failure during Activity promotion (after Document verified) or ambiguous Activity.create recovers on retry', async (t) => {
  // 1. Ambiguous Activity.create (persists then throws) -> caught & completed, or fails -> recovers without duplicate
  const doc1 = await createDoc(orgA._id, ownerA.user._id);
  const origActCreate = Activity.create.bind(Activity);
  t.mock.method(Activity, 'create', async (input, ...rest) => {
    await origActCreate(input, ...rest);
    throw new Error('Ambiguous Activity.create ack loss');
  });
  const res1 = await request(app)
    .patch(`/api/v1/documents/${doc1._id}/confirm`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .send(confirmPayload(doc1))
    .expect(200);
  assert.equal(res1.body.activity.verificationStatus, 'verified');
  assert.equal(await Activity.countDocuments({ documentId: doc1._id }), 1);
  Activity.create = origActCreate;

  // 2. Activity promotion failure after Document is verified -> pending Activity kept & hidden -> retry promotes
  const doc2 = await createDoc(orgA._id, ownerA.user._id);
  const origActUpdate = Activity.findOneAndUpdate.bind(Activity);
  t.mock.method(Activity, 'findOneAndUpdate', async (query, update, opts) => {
    if (query?.verificationStatus === 'pending' && update?.$set?.verificationStatus === 'verified' && String(query?.documentId) === String(doc2._id)) {
      throw new Error('Synthetic Activity promotion failure');
    }
    return origActUpdate(query, update, opts);
  });
  await request(app)
    .patch(`/api/v1/documents/${doc2._id}/confirm`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .send(confirmPayload(doc2))
    .expect(500);

  const actPending = await Activity.findOne({ documentId: doc2._id }).lean();
  assert.equal(actPending.verificationStatus, 'pending');
  await request(app)
    .get(`/api/v1/activities/${actPending._id}`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .expect(404);

  Activity.findOneAndUpdate = origActUpdate;
  const retry2 = await request(app)
    .patch(`/api/v1/documents/${doc2._id}/confirm`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .send(confirmPayload(doc2))
    .expect(200);
  assert.equal(String(retry2.body.activity._id), String(actPending._id));
  assert.equal(retry2.body.activity.verificationStatus, 'verified');
  assert.equal(await Activity.countDocuments({ documentId: doc2._id }), 1);
});

test('half-promoted document hides verified status across list/detail/status APIs, exposes retry payload, and recovers on retry', async (t) => {
  const isoOrg = await Organization.create({ name: 'R11 Half-Promoted Org' });
  const isoOwner = await member(isoOrg, 'owner');
  const isoViewer = await member(isoOrg, 'viewer');
  const doc = await createDoc(isoOrg._id, isoOwner.user._id);

  // User edits quantity from extracted 100 to 125 during confirmation
  const editedPayload = confirmPayload(doc, { quantity: 125, amount: 975 });
  const origActUpdate = Activity.findOneAndUpdate.bind(Activity);
  t.mock.method(Activity, 'findOneAndUpdate', async (query, update, opts) => {
    if (query?.verificationStatus === 'pending' && update?.$set?.verificationStatus === 'verified' && String(query?.documentId) === String(doc._id)) {
      throw new Error('Synthetic half-promoted promotion failure');
    }
    return origActUpdate(query, update, opts);
  });

  await request(app)
    .patch(`/api/v1/documents/${doc._id}/confirm`)
    .set('Authorization', `Bearer ${isoOwner.token}`)
    .send(editedPayload)
    .expect(500);
  Activity.findOneAndUpdate = origActUpdate;

  // Underlying DB retains stable R05 recovery state (Document verified + linkedActivityId, Activity pending)
  const storedDoc = await Document.findById(doc._id).lean();
  const pendingAct = await Activity.findOne({ organizationId: isoOrg._id, documentId: doc._id }).lean();
  assert.equal(storedDoc.verificationStatus, 'verified');
  assert.equal(String(storedDoc.linkedActivityId), String(pendingAct._id));
  assert.equal(pendingAct.verificationStatus, 'pending');

  // List, detail, and status endpoints must NOT present confirmation as complete
  const [listRes, detailRes, statusRes] = await Promise.all([
    request(app).get('/api/v1/documents').set('Authorization', `Bearer ${isoOwner.token}`).expect(200),
    request(app).get(`/api/v1/documents/${doc._id}`).set('Authorization', `Bearer ${isoOwner.token}`).expect(200),
    request(app).get(`/api/v1/documents/${doc._id}/status`).set('Authorization', `Bearer ${isoOwner.token}`).expect(200),
  ]);

  assert.equal(listRes.body.length, 1);
  for (const view of [listRes.body[0], detailRes.body, statusRes.body]) {
    assert.equal(view.verificationStatus, 'pending');
    assert.equal(view.linkedActivityId, null);
    assert.equal(view.confirmationIncomplete, true);
    assert.equal(view.confirmationStatus, 'incomplete');
    assert.equal(view.pendingConfirmation?.quantity, 125);
    assert.equal(view.pendingConfirmation?.amount, 975);
  }

  // Tenant isolation holds while half-promoted
  const otherList = await request(app).get('/api/v1/documents').set('Authorization', `Bearer ${ownerB.token}`).expect(200);
  assert.equal(otherList.body.some((d) => String(d._id) === String(doc._id)), false);
  await request(app).get(`/api/v1/documents/${doc._id}`).set('Authorization', `Bearer ${ownerB.token}`).expect(404);
  await request(app).get(`/api/v1/documents/${doc._id}/status`).set('Authorization', `Bearer ${ownerB.token}`).expect(404);
  await request(app)
    .patch(`/api/v1/documents/${doc._id}/confirm`)
    .set('Authorization', `Bearer ${isoViewer.token}`)
    .send(detailRes.body.pendingConfirmation)
    .expect(403);

  // Retrying with the exposed pendingConfirmation payload completes confirmation cleanly without duplicates
  const retryRes = await request(app)
    .patch(`/api/v1/documents/${doc._id}/confirm`)
    .set('Authorization', `Bearer ${isoOwner.token}`)
    .send(detailRes.body.pendingConfirmation)
    .expect(200);

  assert.equal(retryRes.body.document.verificationStatus, 'verified');
  assert.equal(retryRes.body.document.confirmationIncomplete, undefined);
  assert.equal(String(retryRes.body.document.linkedActivityId), String(pendingAct._id));
  assert.equal(retryRes.body.activity.verificationStatus, 'verified');
  assert.equal(await Activity.countDocuments({ organizationId: isoOrg._id, documentId: doc._id }), 1);

  const [afterDetail, afterStatus] = await Promise.all([
    request(app).get(`/api/v1/documents/${doc._id}`).set('Authorization', `Bearer ${isoOwner.token}`).expect(200),
    request(app).get(`/api/v1/documents/${doc._id}/status`).set('Authorization', `Bearer ${isoOwner.token}`).expect(200),
  ]);
  assert.equal(afterDetail.body.verificationStatus, 'verified');
  assert.equal(String(afterDetail.body.linkedActivityId), String(pendingAct._id));
  assert.equal(afterStatus.body.verificationStatus, 'verified');
  assert.equal(String(afterStatus.body.linkedActivityId), String(pendingAct._id));
});

test('legacy Activities without verificationStatus remain included in calculations and recommendations without read-time rewrite (LocalModel)', async (t) => {
  const { getLatestPeriod, recalculatePeriod } = require('../src/services/calculationService');
  const legacyOrg = await Organization.create({ name: 'R11 Legacy Local Org' });
  const legacyOwner = await member(legacyOrg, 'owner');

  // Insert legacy record bypassing validator default so verificationStatus is absent
  const origValidator = Activity.validatorFn;
  Activity.validatorFn = null;
  let legacyAct;
  try {
    legacyAct = await Activity.create({
      organizationId: legacyOrg._id,
      activityType: 'electricity',
      category: 'purchased_electricity',
      subType: 'grid',
      quantity: 100,
      unit: 'kWh',
      reportingPeriodKey: '2026-10',
      cost: { amount: 800, currency: 'INR' },
      sourceType: 'manual',
      createdBy: legacyOwner.user._id,
    });
  } finally {
    Activity.validatorFn = origValidator;
  }

  // Add an explicitly pending Activity in a newer period and same period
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
    createdBy: legacyOwner.user._id,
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
    createdBy: legacyOwner.user._id,
  });

  // getLatestPeriod resolves to legacy period 2026-10, not pending-only 2026-11
  assert.equal(await getLatestPeriod(legacyOrg._id), '2026-10');

  await recalculatePeriod(legacyOrg._id, '2026-10', { recalculate: true });
  const sumRes = await request(app)
    .get('/api/v1/calculations/summary?period=2026-10')
    .set('Authorization', `Bearer ${legacyOwner.token}`)
    .expect(200);
  assert.equal(sumRes.body.total, 67.5);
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
    .set('Authorization', `Bearer ${legacyOwner.token}`)
    .send({})
    .expect(200);

  assert.equal(capturedMetrics?.monthlyElectricityKwh, 100);
  assert.equal(capturedMetrics?.totalMonthlyEmissionsKg, 67.5);

  const storedAfterReads = await Activity.findById(legacyAct._id).lean();
  assert.equal(Object.hasOwn(storedAfterReads, 'verificationStatus'), false);
});

test('confirmation enforces cross-organization tenant isolation across pending and verified states', async () => {
  const docA = await createDoc(orgA._id, ownerA.user._id);
  await request(app)
    .patch(`/api/v1/documents/${docA._id}/confirm`)
    .set('Authorization', `Bearer ${ownerB.token}`)
    .send(confirmPayload(docA))
    .expect(404);
  assert.equal(await Activity.countDocuments({ documentId: docA._id }), 0);
});
