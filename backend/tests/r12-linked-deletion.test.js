// Focused R12 (H57) tests for blocking document-linked activity deletion (LocalModel).
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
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
const calculationService = require('../src/services/calculationService');
calculationService.runCalculations = async () => ({ status: 'test', total: 67.5 });

const app = require('../src/app');
const Activity = require('../src/models/Activity');
const Calculation = require('../src/models/Calculation');
const Document = require('../src/models/Document');
const Organization = require('../src/models/Organization');
const User = require('../src/models/User');

let orgA, orgB, ownerA, viewerA, ownerB;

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
  orgA = await Organization.create({ name: 'R12 Org A' });
  orgB = await Organization.create({ name: 'R12 Org B' });
  ownerA = await member(orgA, 'owner');
  viewerA = await member(orgA, 'viewer');
  ownerB = await member(orgB, 'owner');
});

async function createActivity(orgId, overrides = {}) {
  const act = await Activity.create({
    organizationId: orgId,
    activityType: 'electricity',
    category: 'purchased_electricity',
    subType: 'grid',
    quantity: 100,
    unit: 'kWh',
    reportingPeriodKey: '2026-11',
    sourceType: 'manual',
    documentId: null,
    ...overrides,
  });
  await Calculation.create({
    organizationId: orgId,
    activityId: act._id,
    status: 'calculated',
    scope: 2,
    activityQuantity: 100,
    activityUnit: 'kWh',
    emissions: { value: 67.5, unit: 'kgCO2e' },
    reportingPeriod: '2026-11',
  });
  return act;
}

async function createPendingDocument(orgId, userId, overrides = {}) {
  return Document.create({
    organizationId: orgId,
    uploadedBy: userId,
    processingStatus: 'completed',
    verificationStatus: 'pending',
    file: {
      fileHash: randomUUID(),
      storageKey: randomUUID(),
      originalName: 'evidence.pdf',
      mimeType: 'application/pdf',
    },
    extractedData: {
      activityType: 'electricity',
      subType: 'grid',
      quantity: 100,
      unit: 'kWh',
      billingMonth: '2026-11',
      invoiceNumber: 'INV-' + randomUUID().slice(0, 8),
      supplierName: 'Power Grid',
    },
    ...overrides,
  });
}

test('Document.linkedActivityId alone blocks activity deletion with 409', async () => {
  const act = await createActivity(orgA._id, { sourceType: 'manual', documentId: null });
  const doc = await createPendingDocument(orgA._id, ownerA.user._id, { linkedActivityId: act._id });

  const res = await request(app)
    .delete(`/api/v1/activities/${act._id}`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .expect(409);

  assert.match(res.body.error, /linked to a document/i);
  assert.equal(await Activity.countDocuments({ _id: act._id }), 1);
  assert.equal(await Calculation.countDocuments({ activityId: act._id }), 1);
  assert.equal(String((await Document.findById(doc._id)).linkedActivityId), String(act._id));
});

test('Activity.documentId alone blocks activity deletion with 409', async () => {
  const doc = await createPendingDocument(orgA._id, ownerA.user._id, { linkedActivityId: null });
  const act = await createActivity(orgA._id, { sourceType: 'manual', documentId: doc._id });

  const res = await request(app)
    .delete(`/api/v1/activities/${act._id}`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .expect(409);

  assert.match(res.body.error, /linked to a document/i);
  assert.equal(await Activity.countDocuments({ _id: act._id }), 1);
  assert.equal(await Calculation.countDocuments({ activityId: act._id }), 1);
});

test("Activity.sourceType === 'document' alone blocks activity deletion with 409", async () => {
  const act = await createActivity(orgA._id, { sourceType: 'document', documentId: null });

  const res = await request(app)
    .delete(`/api/v1/activities/${act._id}`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .expect(409);

  assert.match(res.body.error, /linked to a document/i);
  assert.equal(await Activity.countDocuments({ _id: act._id }), 1);
  assert.equal(await Calculation.countDocuments({ activityId: act._id }), 1);
});

test('unlinked manual Activity remains deletable (200) and deletes its Calculation', async () => {
  const act = await createActivity(orgA._id, { sourceType: 'manual', documentId: null });

  await request(app)
    .delete(`/api/v1/activities/${act._id}`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .expect(200);

  assert.equal(await Activity.countDocuments({ _id: act._id }), 0);
  assert.equal(await Calculation.countDocuments({ activityId: act._id }), 0);
});

test('atomic delete filter blocks deletion with 409 if activity becomes document-linked after pre-check', async (t) => {
  const act = await createActivity(orgA._id, { sourceType: 'manual', documentId: null });
  const doc = await createPendingDocument(orgA._id, ownerA.user._id, { linkedActivityId: null });

  const origDocFindOne = Document.findOne.bind(Document);
  let mutated = false;
  t.mock.method(Document, 'findOne', function (query, ...rest) {
    const q = origDocFindOne(query, ...rest);
    if (!mutated && String(query?.linkedActivityId) === String(act._id)) {
      mutated = true;
      const origExec = q.exec.bind(q);
      q.exec = async (...args) => {
        const res = await origExec(...args);
        await Activity.findByIdAndUpdate(act._id, { sourceType: 'document', documentId: doc._id });
        return res;
      };
    }
    return q;
  });

  const delRes = await request(app)
    .delete(`/api/v1/activities/${act._id}`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .expect(409);

  assert.match(delRes.body.error, /linked to a document/i);
  assert.equal(await Activity.countDocuments({ _id: act._id }), 1);
});

test('in-flight document confirmation cannot race with deletion and preserves R05 recovery (LocalModel)', async (t) => {
  const doc = await createPendingDocument(orgA._id, ownerA.user._id);

  // Pause confirm right after Activity.create while document verification is in flight
  const origDocFindOneAndUpdate = Document.findOneAndUpdate.bind(Document);
  let releaseVerify;
  let verifyStarted;
  const verifyStartedPromise = new Promise((resolve) => {
    verifyStarted = resolve;
  });
  const verifyGate = new Promise((resolve) => {
    releaseVerify = resolve;
  });
  const timeout = setTimeout(releaseVerify, 3000);
  t.after(() => clearTimeout(timeout));

  t.mock.method(Document, 'findOneAndUpdate', async function (query, update, opts) {
    const isVerifyPromotion = query?.verificationStatus === 'pending' && update?.$set?.verificationStatus === 'verified';
    if (isVerifyPromotion && String(query?._id) === String(doc._id)) {
      verifyStarted();
      await verifyGate;
    }
    return origDocFindOneAndUpdate(query, update, opts);
  });

  const confirmPromise = request(app)
    .patch(`/api/v1/documents/${doc._id}/confirm`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .send({
      activityType: 'electricity',
      subType: 'grid',
      quantity: 100,
      unit: 'kWh',
      reportingPeriodKey: '2026-11',
    })
    .then((res) => res);

  await Promise.race([
    verifyStartedPromise,
    confirmPromise.then((earlyRes) => {
      throw new Error(`confirm resolved early with status ${earlyRes.status}: ${JSON.stringify(earlyRes.body)}`);
    }),
  ]);
  const reservedDoc = await Document.findById(doc._id).lean();
  assert.ok(reservedDoc.linkedActivityId);
  assert.equal(reservedDoc.verificationStatus, 'pending');

  const delRes = await request(app)
    .delete(`/api/v1/activities/${reservedDoc.linkedActivityId}`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .expect(409);
  assert.match(delRes.body.error, /linked to a document/i);

  releaseVerify();
  const confirmRes = await confirmPromise;
  assert.equal(confirmRes.status, 200);
  assert.equal(confirmRes.body.document.verificationStatus, 'verified');
  assert.equal(String(confirmRes.body.document.linkedActivityId), String(reservedDoc.linkedActivityId));
  assert.equal(confirmRes.body.activity.verificationStatus, 'verified');
  assert.equal(await Activity.countDocuments({ _id: reservedDoc.linkedActivityId }), 1);
});

test('R05 interrupted confirm reservation remains protected from deletion so retry recovers 200', async (t) => {
  const doc = await createPendingDocument(orgA._id, ownerA.user._id);
  const origDocFindOneAndUpdate = Document.findOneAndUpdate.bind(Document);

  t.mock.method(Document, 'findOneAndUpdate', async function (query, update, opts) {
    if (update?.$set?.verificationStatus === 'verified' && String(query?._id) === String(doc._id)) {
      throw new Error('Synthetic verification interruption');
    }
    return origDocFindOneAndUpdate(query, update, opts);
  });

  await request(app)
    .patch(`/api/v1/documents/${doc._id}/confirm`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .send({
      activityType: 'electricity',
      subType: 'grid',
      quantity: 100,
      unit: 'kWh',
      reportingPeriodKey: '2026-11',
    })
    .expect(500);

  const reservedDoc = await Document.findById(doc._id).lean();
  await request(app)
    .delete(`/api/v1/activities/${reservedDoc.linkedActivityId}`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .expect(409);

  Document.findOneAndUpdate = origDocFindOneAndUpdate;
  const recovery = await request(app)
    .patch(`/api/v1/documents/${doc._id}/confirm`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .send({
      activityType: 'electricity',
      subType: 'grid',
      quantity: 100,
      unit: 'kWh',
      reportingPeriodKey: '2026-11',
    })
    .expect(200);
  assert.equal(recovery.body.document.verificationStatus, 'verified');
  assert.equal(recovery.body.activity.verificationStatus, 'verified');
});

test('linked deletion enforces role and cross-organization tenant isolation', async () => {
  const docA = await createPendingDocument(orgA._id, ownerA.user._id);
  const linkedA = await createActivity(orgA._id, { sourceType: 'document', documentId: docA._id });
  const manualA = await createActivity(orgA._id, { sourceType: 'manual', documentId: null });

  await request(app)
    .delete(`/api/v1/activities/${linkedA._id}`)
    .set('Authorization', `Bearer ${viewerA.token}`)
    .expect(403);

  await request(app)
    .delete(`/api/v1/activities/${linkedA._id}`)
    .set('Authorization', `Bearer ${ownerB.token}`)
    .expect(404);

  await request(app)
    .delete(`/api/v1/activities/${manualA._id}`)
    .set('Authorization', `Bearer ${ownerB.token}`)
    .expect(404);

  assert.equal(await Activity.countDocuments({ _id: linkedA._id }), 1);
  assert.equal(await Activity.countDocuments({ _id: manualA._id }), 1);
});
