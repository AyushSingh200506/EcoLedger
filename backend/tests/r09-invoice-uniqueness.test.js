// Focused R09 (H52) atomic normalized invoice uniqueness tests (LocalModel).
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
const pythonClient = require('../src/services/pythonClient');

pythonClient.checkPythonHealth = async () => 'ok';
pythonClient.callCarbonCalculate = async (payload) => ({
  results: (payload.activities || []).map((a) => ({
    activityId: a.activityId,
    status: 'calculated',
    scope: a.activityType === 'electricity' ? 2 : 1,
    activityQuantity: a.quantity,
    activityUnit: a.unit,
    normalizedQuantity: a.quantity,
    normalizedUnit: a.unit,
    emissionFactor: { code: 'TEST_EF', name: 'Test EF', value: 0.675, unit: 'kgCO2e/unit' },
    emissionsValue: Number((a.quantity * 0.675).toFixed(4)),
    emissionsUnit: 'kgCO2e',
    reportingPeriod: a.reportingPeriod,
  })),
});

const app = require('../src/app');
const Activity = require('../src/models/Activity');
const Document = require('../src/models/Document');
const Organization = require('../src/models/Organization');
const User = require('../src/models/User');
const { normalizeInvoiceNumber } = require('../src/utils/validation');
const {
  checkLegacyInvoiceDuplicates,
  prepareInvoiceUniquenessIndex,
} = require('../src/services/invoiceUniquenessService');

let orgA, orgB, ownerA, ownerB;

async function member(org, role = 'owner') {
  const user = await User.create({
    organizationId: org._id,
    role,
    name: role,
    email: randomUUID() + '@example.test',
    passwordHash: 'unused',
  });
  return { user, token: jwt.sign({ userId: String(user._id) }, process.env.JWT_ACCESS_SECRET) };
}

function synchronizeReads(t, Model, method) {
  const original = Model[method];
  let reads = 0;
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const timeout = setTimeout(release, 2000);
  t.after(() => clearTimeout(timeout));
  t.mock.method(Model, method, function (...args) {
    const query = original.apply(this, args);
    const origLean = query.lean.bind(query);
    query.lean = async function (...params) {
      const result = await origLean(...params);
      if (++reads === 2) release();
      await gate;
      return result;
    };
    return query;
  });
}

before(async () => {
  orgA = await Organization.create({ name: 'R09 Local Org A' });
  orgB = await Organization.create({ name: 'R09 Local Org B' });
  ownerA = await member(orgA, 'owner');
  ownerB = await member(orgB, 'owner');
});

test('normalizeInvoiceNumber trims, collapses whitespace, uppercases, and preserves punctuation', () => {
  assert.equal(normalizeInvoiceNumber('  inv - 2026 / a#1.2  '), 'INV - 2026 / A#1.2');
  assert.equal(normalizeInvoiceNumber('hpseb\t  ind\n2026-8841'), 'HPSEB IND 2026-8841');
  assert.equal(normalizeInvoiceNumber('   '), null);
  assert.equal(normalizeInvoiceNumber(null), null);
});

test('enforces normalized uniqueness scoped by org, period, activityType and exempts allowDuplicate: true', async () => {
  const r1 = await request(app)
    .post('/api/v1/activities')
    .set('Authorization', `Bearer ${ownerA.token}`)
    .send({
      activityType: 'electricity',
      quantity: 100,
      unit: 'kWh',
      reportingPeriodKey: '2026-11',
      invoiceNumber: '  inv-01 / alpha  ',
    })
    .expect(201);
  assert.equal(r1.body.activity.normalizedInvoiceNumber, 'INV-01 / ALPHA');
  assert.equal(r1.body.activity.allowDuplicate, false);

  // Equivalent normalized invoice in same org/period/type is rejected (409)
  await request(app)
    .post('/api/v1/activities')
    .set('Authorization', `Bearer ${ownerA.token}`)
    .send({
      activityType: 'electricity',
      quantity: 100,
      unit: 'kWh',
      reportingPeriodKey: '2026-11',
      invoiceNumber: 'INV-01  /   ALPHA',
    })
    .expect(409);

  // Different period allowed
  await request(app)
    .post('/api/v1/activities')
    .set('Authorization', `Bearer ${ownerA.token}`)
    .send({
      activityType: 'electricity',
      quantity: 100,
      unit: 'kWh',
      reportingPeriodKey: '2026-10',
      invoiceNumber: 'INV-01 / ALPHA',
    })
    .expect(201);

  // Different activityType allowed
  await request(app)
    .post('/api/v1/activities')
    .set('Authorization', `Bearer ${ownerA.token}`)
    .send({
      activityType: 'fuel',
      fuelType: 'diesel',
      quantity: 10,
      unit: 'litre',
      reportingPeriodKey: '2026-11',
      invoiceNumber: 'INV-01 / ALPHA',
    })
    .expect(201);

  // Different org allowed
  await request(app)
    .post('/api/v1/activities')
    .set('Authorization', `Bearer ${ownerB.token}`)
    .send({
      activityType: 'electricity',
      quantity: 100,
      unit: 'kWh',
      reportingPeriodKey: '2026-11',
      invoiceNumber: 'INV-01 / ALPHA',
    })
    .expect(201);

  // Explicit allowDuplicate: true allows intentional duplicate
  const rDup = await request(app)
    .post('/api/v1/activities')
    .set('Authorization', `Bearer ${ownerA.token}`)
    .send({
      activityType: 'electricity',
      quantity: 50,
      unit: 'kWh',
      reportingPeriodKey: '2026-11',
      invoiceNumber: 'INV-01 / ALPHA',
      allowDuplicate: true,
    })
    .expect(201);
  assert.equal(rDup.body.activity.allowDuplicate, true);
});

test('concurrent manual Activity submissions with normalized duplicate invoice produce one 201 and one 409', async (t) => {
  synchronizeReads(t, Activity, 'findOne');
  const post = (inv) =>
    request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${ownerA.token}`)
      .send({
        activityType: 'electricity',
        quantity: 200,
        unit: 'kWh',
        reportingPeriodKey: '2026-09',
        invoiceNumber: inv,
      });

  const responses = await Promise.all([post('  race-inv / 1 '), post('RACE-INV  /  1')]);
  assert.deepEqual(responses.map((r) => r.status).sort(), [201, 409]);
  assert.equal(
    await Activity.countDocuments({
      organizationId: orgA._id,
      reportingPeriodKey: '2026-09',
      normalizedInvoiceNumber: 'RACE-INV / 1',
    }),
    1
  );
});

test('enforces normalized uniqueness on concurrent document confirmation and allows explicit override afterwards', async (t) => {
  const mkDoc = (inv) =>
    Document.create({
      organizationId: orgA._id,
      uploadedBy: ownerA.user._id,
      processingStatus: 'completed',
      verificationStatus: 'pending',
      file: { fileHash: randomUUID(), storageKey: randomUUID(), originalName: 'd.pdf', mimeType: 'application/pdf' },
      extractedData: {
        activityType: 'electricity',
        subType: 'grid',
        quantity: 300,
        unit: 'kWh',
        billingMonth: '2026-08',
        invoiceNumber: inv,
        supplierName: 'Grid',
        amount: 2400,
      },
    });

  const [doc1, doc2] = await Promise.all([mkDoc(' doc - 77 '), mkDoc('DOC   -   77')]);
  synchronizeReads(t, Activity, 'findOne');

  const confirmReq = (doc, inv) =>
    request(app)
      .patch(`/api/v1/documents/${doc._id}/confirm`)
      .set('Authorization', `Bearer ${ownerA.token}`)
      .send({
        activityType: 'electricity',
        subType: 'grid',
        quantity: 300,
        unit: 'kWh',
        reportingPeriodKey: '2026-08',
        invoiceNumber: inv,
      });

  const results = await Promise.all([confirmReq(doc1, ' doc - 77 '), confirmReq(doc2, 'DOC   -   77')]);
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 409]);
  assert.equal(
    await Activity.countDocuments({
      organizationId: orgA._id,
      reportingPeriodKey: '2026-08',
      normalizedInvoiceNumber: 'DOC - 77',
    }),
    1
  );

  // Losing doc remains pending & unlinked so owner can retry with allowDuplicate: true
  const winnerDocId = results.find((r) => r.status === 200).body.document._id;
  const loserDocId = String(winnerDocId) === String(doc1._id) ? doc2._id : doc1._id;
  const loserDoc = await Document.findById(loserDocId).lean();
  assert.equal(loserDoc.verificationStatus, 'pending');
  assert.equal(loserDoc.linkedActivityId, null);

  const overrideRes = await request(app)
    .patch(`/api/v1/documents/${loserDocId}/confirm`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .send({
      activityType: 'electricity',
      subType: 'grid',
      quantity: 300,
      unit: 'kWh',
      reportingPeriodKey: '2026-08',
      invoiceNumber: 'DOC - 77',
      allowDuplicate: true,
    })
    .expect(200);
  assert.equal(overrideRes.body.activity.allowDuplicate, true);
});

test('PUT /activities/:id enforces uniqueness when updating reportingPeriodKey or invoiceNumber', async () => {
  const actA = (
    await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${ownerA.token}`)
      .send({
        activityType: 'electricity',
        quantity: 100,
        unit: 'kWh',
        reportingPeriodKey: '2026-06',
        invoiceNumber: 'UPD-100',
      })
      .expect(201)
  ).body.activity;

  const actB = (
    await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${ownerA.token}`)
      .send({
        activityType: 'electricity',
        quantity: 200,
        unit: 'kWh',
        reportingPeriodKey: '2026-07',
        invoiceNumber: '  upd-100  ',
      })
      .expect(201)
  ).body.activity;

  // Moving actB into 2026-06 collides on normalized UPD-100 -> 409
  await request(app)
    .put(`/api/v1/activities/${actB._id}`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .send({ reportingPeriodKey: '2026-06' })
    .expect(409);

  // Changing actB invoiceNumber in 2026-06 alongside reportingPeriodKey avoids collision -> 200
  const moved = await request(app)
    .put(`/api/v1/activities/${actB._id}`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .send({ reportingPeriodKey: '2026-06', invoiceNumber: '  upd-101 ' })
    .expect(200);
  assert.equal(moved.body.activity.reportingPeriodKey, '2026-06');
  assert.equal(moved.body.activity.normalizedInvoiceNumber, 'UPD-101');

  // Updating actB's invoiceNumber to match actA's normalized value -> 409
  await request(app)
    .put(`/api/v1/activities/${actB._id}`)
    .set('Authorization', `Bearer ${ownerA.token}`)
    .send({ invoiceNumber: '  upd-100 ' })
    .expect(409);

  // ActB keeps UPD-101 cleanly
  assert.equal((await Activity.findById(actB._id)).normalizedInvoiceNumber, 'UPD-101');
  assert.equal((await Activity.findById(actA._id)).normalizedInvoiceNumber, 'UPD-100');
});

test('read-only legacy duplicate preflight detects raw normalized duplicates and refuses silent allowDuplicate override (LocalModel)', async (t) => {
  const isoOrg = await Organization.create({ name: 'R09 Legacy Preflight Local' });
  const isoOwner = await member(isoOrg, 'owner');

  const origValidator = Activity.validatorFn;
  const origUniqueIndexes = Activity.uniqueIndexes;
  t.after(() => {
    Activity.validatorFn = origValidator;
    Activity.uniqueIndexes = origUniqueIndexes;
  });

  // Simulate two unmigrated legacy records written prior to R09
  Activity.validatorFn = null;
  Activity.uniqueIndexes = [];
  const leg1 = await Activity.create({
    organizationId: isoOrg._id,
    activityType: 'electricity',
    category: 'purchased_electricity',
    quantity: 10,
    unit: 'kWh',
    reportingPeriodKey: '2025-11',
    invoiceNumber: ' legacy  - 99 ',
    createdBy: isoOwner.user._id,
  });
  const leg2 = await Activity.create({
    organizationId: isoOrg._id,
    activityType: 'electricity',
    category: 'purchased_electricity',
    quantity: 20,
    unit: 'kWh',
    reportingPeriodKey: '2025-11',
    invoiceNumber: 'LEGACY - 99',
    createdBy: isoOwner.user._id,
  });
  Activity.validatorFn = origValidator;
  Activity.uniqueIndexes = origUniqueIndexes;

  const preflight = await checkLegacyInvoiceDuplicates();
  assert.equal(preflight.ok, false);
  const conflict = preflight.conflicts.find(
    (c) => c.organizationId === String(isoOrg._id) && c.normalizedInvoiceNumber === 'LEGACY - 99'
  );
  assert.ok(conflict);
  assert.equal(conflict.count, 2);
  assert.deepEqual(new Set(conflict.activityIds), new Set([String(leg1._id), String(leg2._id)]));

  await assert.rejects(() => prepareInvoiceUniquenessIndex({ createIndex: false }), (err) => {
    assert.equal(err.code, 'LEGACY_DUPLICATE_INVOICES_FOUND');
    assert.equal(err.report.ok, false);
    return true;
  });

  // Read-only preflight must never mark legacy records allowDuplicate: true or alter them
  const after1 = await Activity.findById(leg1._id).lean();
  const after2 = await Activity.findById(leg2._id).lean();
  assert.notEqual(after1.allowDuplicate, true);
  assert.notEqual(after2.allowDuplicate, true);
  assert.equal(Object.hasOwn(after1, 'normalizedInvoiceNumber'), false);

  // Clean up the conflict so subsequent preflight succeeds cleanly
  await Activity.deleteOne({ _id: leg2._id });
  const cleanRes = await prepareInvoiceUniquenessIndex({ createIndex: false });
  assert.equal(cleanRes.ok, true);
  const migrated = await Activity.findById(leg1._id).lean();
  assert.equal(migrated.normalizedInvoiceNumber, 'LEGACY - 99');
  assert.equal(migrated.allowDuplicate, false);
});

async function insertLegacyIdentity(t, fields) {
  const validator = Activity.validatorFn;
  const indexes = Activity.uniqueIndexes;
  let pending;
  try {
    Activity.validatorFn = null;
    Activity.uniqueIndexes = [];
    pending = Activity.create({
      organizationId: orgA._id, activityType: 'electricity', category: 'purchased_electricity',
      quantity: 1, unit: 'kWh', reportingPeriodKey: '2025-12', ...fields,
    });
  } finally {
    Activity.validatorFn = validator;
    Activity.uniqueIndexes = indexes;
  }
  const row = await pending;
  t.after(() => Activity.deleteOne({ _id: row._id }));
  return row;
}

test('legacy normalized-only identity is preserved and local unsafe rewrites require review', async t => {
  const row = await insertLegacyIdentity(t, { normalizedInvoiceNumber: 'LEGACY-ONLY', allowDuplicate: false });
  await prepareInvoiceUniquenessIndex({ createIndex: false });
  assert.equal((await Activity.findById(row._id).lean()).normalizedInvoiceNumber, 'LEGACY-ONLY');
  const missingFlag = await insertLegacyIdentity(t, { normalizedInvoiceNumber: 'LEGACY-NO-FLAG' });
  await assert.rejects(prepareInvoiceUniquenessIndex({ createIndex: false }), err =>
    err.code === 'LEGACY_INVOICE_IDENTITY_REVIEW_REQUIRED' &&
    err.reviews.some(r => r.activityId === String(missingFlag._id)));
  assert.equal((await Activity.findById(missingFlag._id).lean()).normalizedInvoiceNumber, 'LEGACY-NO-FLAG');
});

test('invalid and conflicting legacy identities are flagged without rewriting overrides', async t => {
  const cases = [
    [{ invoiceNumber: 42, normalizedInvoiceNumber: 'KEEP', allowDuplicate: false }, 'invalid_source_type'],
    [{ invoiceNumber: ['A'], allowDuplicate: false }, 'invalid_source_type'],
    [{ invoiceNumber: 'A', normalizedInvoiceNumber: 'B', allowDuplicate: false }, 'conflicting_identity'],
    [{ invoiceNumber: 'C', allowDuplicate: 'true' }, 'invalid_override_type'],
    [{ invoiceNumber: 'D', allowDuplicate: null }, 'invalid_override_type'],
    [{ invoiceNumber: 'E', normalizedInvoiceNumber: 7, allowDuplicate: false }, 'invalid_normalized_type'],
  ];
  const rows = [];
  for (const [fields] of cases) rows.push(await insertLegacyIdentity(t, fields));
  const preflight = await checkLegacyInvoiceDuplicates();
  for (let i = 0; i < rows.length; i++) {
    const review = preflight.reviews.find(r => r.activityId === String(rows[i]._id));
    assert.ok(review?.reasons.includes(cases[i][1]));
    const saved = await Activity.findById(rows[i]._id).lean();
    assert.deepEqual(saved.allowDuplicate, cases[i][0].allowDuplicate);
  }
  await assert.rejects(prepareInvoiceUniquenessIndex({ createIndex: false }), {
    code: 'LEGACY_INVOICE_IDENTITY_REVIEW_REQUIRED',
  });
});

test('legacy backfill reclassifies a concurrent edit and is idempotent on retry', async t => {
  const row = await insertLegacyIdentity(t, { invoiceNumber: 'OLD-IDENTITY', allowDuplicate: false });
  const update = Activity.findOneAndUpdate.bind(Activity);
  let injected = false;
  const stub = t.mock.method(Activity, 'findOneAndUpdate', async (filter, patch, options) => {
    if (!injected && String(filter._id) === String(row._id)) {
      injected = true;
      await update({ _id: row._id }, { $set: { invoiceNumber: 'NEW-IDENTITY' } });
    }
    return update(filter, patch, options);
  });
  await prepareInvoiceUniquenessIndex({ createIndex: false });
  stub.mock.restore();
  assert.equal(injected, true);
  const saved = await Activity.findById(row._id).lean();
  assert.equal(saved.invoiceNumber, 'NEW-IDENTITY');
  assert.equal(saved.normalizedInvoiceNumber, 'NEW-IDENTITY');
  await prepareInvoiceUniquenessIndex({ createIndex: false });
  assert.deepEqual(await Activity.findById(row._id).lean(), saved);
});

test('interrupted local backfill resumes without rewriting completed records', async t => {
  const first = await insertLegacyIdentity(t, { invoiceNumber: 'RESUME-1', allowDuplicate: false });
  const second = await insertLegacyIdentity(t, { invoiceNumber: 'RESUME-2', allowDuplicate: false });
  const update = Activity.findOneAndUpdate.bind(Activity);
  const stub = t.mock.method(Activity, 'findOneAndUpdate', (filter, ...args) => {
    if (String(filter._id) === String(second._id)) throw new Error('interrupted');
    return update(filter, ...args);
  });
  await assert.rejects(prepareInvoiceUniquenessIndex({ createIndex: false }), /interrupted/);
  stub.mock.restore();
  const completed = await Activity.findById(first._id).lean();
  assert.equal(completed.normalizedInvoiceNumber, 'RESUME-1');
  await prepareInvoiceUniquenessIndex({ createIndex: false });
  assert.deepEqual(await Activity.findById(first._id).lean(), completed);
  assert.equal((await Activity.findById(second._id).lean()).normalizedInvoiceNumber, 'RESUME-2');
});

test('local backfill reclassifies a concurrent invalid override instead of coercing it', async t => {
  const row = await insertLegacyIdentity(t, { invoiceNumber: 'TYPE-RACE' });
  const update = Activity.findOneAndUpdate.bind(Activity);
  let changed = false;
  const stub = t.mock.method(Activity, 'findOneAndUpdate', async (filter, patch, options) => {
    if (!changed && String(filter._id) === String(row._id)) {
      changed = true;
      const validator = Activity.validatorFn;
      let write;
      try {
        Activity.validatorFn = null;
        write = update({ _id: row._id }, { $set: { allowDuplicate: 'false' } });
      } finally {
        Activity.validatorFn = validator;
      }
      await write;
    }
    return update(filter, patch, options);
  });
  await assert.rejects(prepareInvoiceUniquenessIndex({ createIndex: false }), err =>
    err.code === 'LEGACY_INVOICE_IDENTITY_REVIEW_REQUIRED' &&
    err.reviews.some(r => r.activityId === String(row._id) && r.reasons.includes('invalid_override_type')));
  stub.mock.restore();
  assert.equal(changed, true);
  const saved = await Activity.findById(row._id).lean();
  assert.equal(saved.allowDuplicate, 'false');
  assert.equal(saved.normalizedInvoiceNumber, undefined);
});
