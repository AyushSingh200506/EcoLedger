const { preparePrivateMongo } = require('./support/preparePrivateMongo');
// Focused R09 (H52) atomic normalized invoice uniqueness and legacy preflight tests on Mongoose.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const request = require('supertest');
const jwt = require('jsonwebtoken');

describe('R09 Mongoose Normalized Invoice Uniqueness & Legacy Preflight', () => {
  let mongod = null;
  let mongoReady = false;
  let skipReason = '';
  let app, connectDB, disconnectDB;
  let Activity, Document, Organization, User;
  let checkLegacyInvoiceDuplicates, prepareInvoiceUniquenessIndex, INVOICE_UNIQUE_INDEX_NAME;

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
    try {
      const { MongoMemoryServer } = require('mongodb-memory-server');
      mongod = await MongoMemoryServer.create({
        instance: { launchTimeout: 20000 },
      });
    } catch (err) {
      skipReason = `MongoDB binary unavailable for Mongoose R09 tests: ${err.message}`;
      return;
    }

    Object.assign(process.env, {
      NODE_ENV: 'test',
      MONGODB_URI: mongod.getUri('ecoledger-r09-test'),
      USE_IN_MEMORY_DB: 'false',
      DISABLE_RATE_LIMIT: 'true',
      DEMO_MODE: 'false',
      JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
      JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
      INTERNAL_SERVICE_SECRET: randomBytes(32).toString('hex'),
    });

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
        emissionsValue: Number((a.quantity * 0.675).toFixed(4)),
        emissionsUnit: 'kgCO2e',
        reportingPeriod: a.reportingPeriod,
      })),
    });

    app = require('../src/app');
    ({ connectDB, disconnectDB } = require('../src/config/db'));
    Activity = require('../src/models/Activity');
    Document = require('../src/models/Document');
    Organization = require('../src/models/Organization');
    User = require('../src/models/User');
    ({
      checkLegacyInvoiceDuplicates,
      prepareInvoiceUniquenessIndex,
      INVOICE_UNIQUE_INDEX_NAME,
    } = require('../src/services/invoiceUniquenessService'));

    await preparePrivateMongo(process.env.MONGODB_URI);
    await connectDB();
    mongoReady = true;
  });

  after(async () => {
    try {
      if (mongoReady && disconnectDB) await disconnectDB();
    } finally {
      if (mongod) await mongod.stop();
      for (const [k, v] of Object.entries(prevEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  function synchronizeFindOne(t, Model) {
    const original = Model.findOne;
    let reads = 0;
    let release;
    const gate = new Promise((resolve) => {
      release = resolve;
    });
    const timeout = setTimeout(release, 2000);
    t.after(() => clearTimeout(timeout));
    t.mock.method(Model, 'findOne', function (...args) {
      const query = original.apply(this, args);
      const exec = query.exec;
      query.exec = async function (...params) {
        const res = await exec.apply(this, params);
        if (++reads === 2) release();
        await gate;
        return res;
      };
      return query;
    });
  }

  it('enforces MongoDB partial unique index across concurrency, overrides, PUT updates, document confirms, and legacy preflight', async (t) => {
    if (!mongoReady) {
      t.skip(skipReason);
      return;
    }

    const indexes = await Activity.collection.indexes();
    assert.ok(indexes.some((ix) => ix.name === INVOICE_UNIQUE_INDEX_NAME && ix.unique === true));

    const org = await Organization.create({ name: 'R09 Mongo Org' });
    const owner = await User.create({
      organizationId: org._id,
      role: 'owner',
      name: 'Owner',
      email: randomUUID() + '@example.test',
      passwordHash: 'unused',
    });
    const token = jwt.sign({ userId: String(owner._id) }, process.env.JWT_ACCESS_SECRET);

    // 1. Concurrent manual POSTs racing past findOne are resolved atomically by Mongo partial unique index
    synchronizeFindOne(t, Activity);
    const submit = (inv) =>
      request(app)
        .post('/api/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .send({
          activityType: 'electricity',
          quantity: 100,
          unit: 'kWh',
          reportingPeriodKey: '2026-11',
          invoiceNumber: inv,
        });
    const race = await Promise.all([submit(' m-inv - 1 '), submit('M-INV   -   1')]);
    assert.deepEqual(race.map((r) => r.status).sort(), [201, 409]);
    assert.equal(
      await Activity.countDocuments({ organizationId: org._id, normalizedInvoiceNumber: 'M-INV - 1' }),
      1
    );
    t.mock.reset();

    // 2. Manual override with allowDuplicate: true coexists alongside unique non-override entry
    const overrideManual = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .send({
        activityType: 'electricity',
        quantity: 25,
        unit: 'kWh',
        reportingPeriodKey: '2026-11',
        invoiceNumber: 'm-inv - 1',
        allowDuplicate: true,
      })
      .expect(201);
    assert.equal(overrideManual.body.activity.allowDuplicate, true);

    // 3. Document confirmation collides with existing manual normalized invoice unless allowDuplicate: true
    const doc = await Document.create({
      organizationId: org._id,
      uploadedBy: owner._id,
      processingStatus: 'completed',
      verificationStatus: 'pending',
      file: { fileHash: randomUUID(), storageKey: randomUUID(), originalName: 'm.pdf', mimeType: 'application/pdf' },
      extractedData: {
        activityType: 'electricity',
        subType: 'grid',
        quantity: 50,
        unit: 'kWh',
        billingMonth: '2026-11',
        invoiceNumber: 'M-INV - 1',
        supplierName: 'Grid',
        amount: 400,
      },
    });
    await request(app)
      .patch(`/api/v1/documents/${doc._id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        activityType: 'electricity',
        subType: 'grid',
        quantity: 50,
        unit: 'kWh',
        reportingPeriodKey: '2026-11',
        invoiceNumber: 'M-INV - 1',
      })
      .expect(409);

    const docSaved = await Document.findById(doc._id).lean();
    assert.equal(docSaved.linkedActivityId, null);

    const docOverride = await request(app)
      .patch(`/api/v1/documents/${doc._id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        activityType: 'electricity',
        subType: 'grid',
        quantity: 50,
        unit: 'kWh',
        reportingPeriodKey: '2026-11',
        invoiceNumber: 'M-INV - 1',
        allowDuplicate: true,
      })
      .expect(200);
    assert.equal(docOverride.body.activity.allowDuplicate, true);

    // 4. PUT period/invoice update blocks collision with 409
    const octAct = (
      await request(app)
        .post('/api/v1/activities')
        .set('Authorization', `Bearer ${token}`)
        .send({
          activityType: 'electricity',
          quantity: 75,
          unit: 'kWh',
          reportingPeriodKey: '2026-10',
          invoiceNumber: 'm-inv - 1',
        })
        .expect(201)
    ).body.activity;

    await request(app)
      .put(`/api/v1/activities/${octAct._id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reportingPeriodKey: '2026-11' })
      .expect(409);

    // 5. Read-only legacy preflight fails safely on raw legacy duplicates without building unique index or setting allowDuplicate
    await Activity.collection.dropIndex(INVOICE_UNIQUE_INDEX_NAME);
    const legOrg = await Organization.create({ name: 'Legacy Mongo Preflight Org' });
    const legIns = await Activity.collection.insertMany([
      {
        organizationId: legOrg._id,
        activityType: 'electricity',
        category: 'purchased_electricity',
        quantity: 10,
        unit: 'kWh',
        reportingPeriodKey: '2025-10',
        invoiceNumber: '  old / 1 ',
        sourceType: 'manual',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
      {
        organizationId: legOrg._id,
        activityType: 'electricity',
        category: 'purchased_electricity',
        quantity: 20,
        unit: 'kWh',
        reportingPeriodKey: '2025-10',
        invoiceNumber: 'OLD  /  1',
        sourceType: 'manual',
        createdAt: new Date(),
        updatedAt: new Date(),
      },
    ]);

    const preflightFail = await checkLegacyInvoiceDuplicates();
    assert.equal(preflightFail.ok, false);
    assert.equal(preflightFail.conflictCount, 1);

    await assert.rejects(() => prepareInvoiceUniquenessIndex({ createIndex: true }), (err) => {
      assert.equal(err.code, 'LEGACY_DUPLICATE_INVOICES_FOUND');
      assert.equal(err.report.conflictCount, 1);
      return true;
    });

    const rawBefore = await Activity.collection.find({ organizationId: legOrg._id }).toArray();
    assert.equal(rawBefore.length, 2);
    assert.ok(rawBefore.every((r) => r.allowDuplicate !== true && !Object.hasOwn(r, 'normalizedInvoiceNumber')));
    const idxDuringBlock = await Activity.collection.indexes();
    assert.equal(idxDuringBlock.some((ix) => ix.name === INVOICE_UNIQUE_INDEX_NAME), false);

    // Resolve the duplicate, re-run preflight + index creation -> backfills safely with allowDuplicate: false and builds index
    await Activity.collection.deleteOne({ _id: legIns.insertedIds[1] });
    const readyRes = await prepareInvoiceUniquenessIndex({ createIndex: true });
    assert.equal(readyRes.ok, true);
    assert.equal(readyRes.indexCreated, true);
    const migratedLegacy = await Activity.collection.findOne({ _id: legIns.insertedIds[0] });
    assert.equal(migratedLegacy.normalizedInvoiceNumber, 'OLD / 1');
    assert.equal(migratedLegacy.allowDuplicate, false);
    const idxAfter = await Activity.collection.indexes();
    assert.ok(idxAfter.some((ix) => ix.name === INVOICE_UNIQUE_INDEX_NAME && ix.unique === true));
  });

  it('preserves normalized-only identities and flags invalid BSON values without writing', async t => {
    if (!mongoReady) { t.skip(skipReason); return; }
    const org = await Organization.create({ name: 'Legacy identity review' });
    const base = { organizationId: org._id, activityType: 'electricity',
      reportingPeriodKey: '2025-12', category: 'purchased_electricity', quantity: 1, unit: 'kWh' };
    const docs = [
      { ...base, normalizedInvoiceNumber: 'LEGACY-ONLY', allowDuplicate: false },
      { ...base, invoiceNumber: 42, normalizedInvoiceNumber: 'KEEP-NUMBER', allowDuplicate: false },
      { ...base, invoiceNumber: ['A'], allowDuplicate: false },
      { ...base, invoiceNumber: 'A', normalizedInvoiceNumber: 'B', allowDuplicate: false },
      { ...base, invoiceNumber: 'C', allowDuplicate: 'true' },
      { ...base, invoiceNumber: 'D', allowDuplicate: null },
    ];
    const inserted = await Activity.collection.insertMany(docs);
    const ids = Object.values(inserted.insertedIds);
    t.after(() => Activity.collection.deleteMany({ _id: { $in: ids } }));
    const preflight = await checkLegacyInvoiceDuplicates();
    const expected = ['invalid_source_type', 'invalid_source_type', 'conflicting_identity',
      'invalid_override_type', 'invalid_override_type'];
    for (let i = 1; i < ids.length; i++) {
      const review = preflight.reviews.find(r => r.activityId === String(ids[i]));
      assert.ok(review?.reasons.includes(expected[i - 1]));
    }
    await assert.rejects(prepareInvoiceUniquenessIndex({ createIndex: false }), {
      code: 'LEGACY_INVOICE_IDENTITY_REVIEW_REQUIRED',
    });
    for (let i = 0; i < ids.length; i++) {
      const stored = await Activity.collection.findOne({ _id: ids[i] });
      assert.equal(stored.normalizedInvoiceNumber, docs[i].normalizedInvoiceNumber);
      assert.equal(stored.allowDuplicate, docs[i].allowDuplicate);
    }
    await Activity.collection.deleteMany({ _id: { $in: ids.slice(1) } });
    await prepareInvoiceUniquenessIndex({ createIndex: false });
    assert.equal((await Activity.collection.findOne({ _id: ids[0] })).normalizedInvoiceNumber, 'LEGACY-ONLY');
  });

  it('reclassifies concurrent edits and guards BSON types during backfill', async t => {
    if (!mongoReady) { t.skip(skipReason); return; }
    const org = await Organization.create({ name: 'Concurrent identity edit' });
    const inserted = await Activity.collection.insertOne({
      organizationId: org._id, activityType: 'electricity', category: 'purchased_electricity',
      reportingPeriodKey: '2025-12', quantity: 1, unit: 'kWh',
      invoiceNumber: 'OLD-IDENTITY', allowDuplicate: false,
    });
    const id = inserted.insertedId;
    t.after(() => Activity.collection.deleteOne({ _id: id }));
    const update = Activity.collection.updateOne.bind(Activity.collection);
    let injected = false;
    const stub = t.mock.method(Activity.collection, 'updateOne', async (filter, patch, ...args) => {
      if (!injected && String(filter._id) === String(id)) {
        injected = true;
        await update({ _id: id }, { $set: { invoiceNumber: 'NEW-IDENTITY', normalizedInvoiceNumber: 'NEW-IDENTITY' } });
      }
      return update(filter, patch, ...args);
    });
    await prepareInvoiceUniquenessIndex({ createIndex: false });
    stub.mock.restore();
    assert.equal(injected, true);
    const saved = await Activity.collection.findOne({ _id: id });
    assert.equal(saved.invoiceNumber, 'NEW-IDENTITY');
    assert.equal(saved.normalizedInvoiceNumber, 'NEW-IDENTITY');
    await prepareInvoiceUniquenessIndex({ createIndex: false });
    assert.deepEqual(await Activity.collection.findOne({ _id: id }), saved);
  });

  it('preserves normalized-only legacy values when the override flag is missing', async t => {
    if (!mongoReady) { t.skip(skipReason); return; }
    const org = await Organization.create({ name: 'Normalized-only identity' });
    const { insertedId } = await Activity.collection.insertOne({
      organizationId: org._id, activityType: 'electricity', reportingPeriodKey: '2025-12',
      normalizedInvoiceNumber: 'LEGACY-NO-FLAG',
    });
    t.after(() => Activity.collection.deleteOne({ _id: insertedId }));
    await prepareInvoiceUniquenessIndex({ createIndex: false });
    const saved = await Activity.collection.findOne({ _id: insertedId });
    assert.equal(saved.normalizedInvoiceNumber, 'LEGACY-NO-FLAG');
    assert.equal(saved.allowDuplicate, false);
    assert.equal(Object.hasOwn(saved, 'invoiceNumber'), false);
  });

  it('rejects a concurrent BSON type change instead of applying a stale patch', async t => {
    if (!mongoReady) { t.skip(skipReason); return; }
    const org = await Organization.create({ name: 'Changed BSON identity' });
    const { insertedId } = await Activity.collection.insertOne({
      organizationId: org._id, activityType: 'electricity', reportingPeriodKey: '2025-12',
      invoiceNumber: '42', allowDuplicate: false,
    });
    t.after(() => Activity.collection.deleteOne({ _id: insertedId }));
    const update = Activity.collection.updateOne.bind(Activity.collection);
    let changed = false;
    const stub = t.mock.method(Activity.collection, 'updateOne', async (filter, patch, ...args) => {
      if (!changed && String(filter._id) === String(insertedId)) {
        changed = true;
        await update({ _id: insertedId }, { $set: { invoiceNumber: 42 } });
      }
      return update(filter, patch, ...args);
    });
    await assert.rejects(prepareInvoiceUniquenessIndex({ createIndex: false }), err =>
      err.code === 'LEGACY_INVOICE_IDENTITY_REVIEW_REQUIRED' &&
      err.reviews.some(r => r.activityId === String(insertedId) && r.reasons.includes('invalid_source_type')));
    stub.mock.restore();
    assert.equal(changed, true);
    const saved = await Activity.collection.findOne({ _id: insertedId });
    assert.equal(saved.invoiceNumber, 42);
    assert.equal(Object.hasOwn(saved, 'normalizedInvoiceNumber'), false);
  });

  it('resumes a partially completed MongoDB backfill idempotently', async t => {
    if (!mongoReady) { t.skip(skipReason); return; }
    const org = await Organization.create({ name: 'Interrupted identity backfill' });
    const inserted = await Activity.collection.insertMany(['RESUME-1', 'RESUME-2'].map(invoiceNumber => ({
      organizationId: org._id, activityType: 'electricity', reportingPeriodKey: '2025-12',
      invoiceNumber, allowDuplicate: false,
    })));
    const ids = Object.values(inserted.insertedIds);
    t.after(() => Activity.collection.deleteMany({ _id: { $in: ids } }));
    const update = Activity.collection.updateOne.bind(Activity.collection);
    const stub = t.mock.method(Activity.collection, 'updateOne', (filter, patch, ...args) => {
      if (String(filter._id) === String(ids[1])) throw new Error('interrupted');
      return update(filter, patch, ...args);
    });
    await assert.rejects(prepareInvoiceUniquenessIndex({ createIndex: false }), /interrupted/);
    stub.mock.restore();
    const completed = await Activity.collection.findOne({ _id: ids[0] });
    assert.equal(completed.normalizedInvoiceNumber, 'RESUME-1');
    await prepareInvoiceUniquenessIndex({ createIndex: false });
    assert.deepEqual(await Activity.collection.findOne({ _id: ids[0] }), completed);
    assert.equal((await Activity.collection.findOne({ _id: ids[1] })).normalizedInvoiceNumber, 'RESUME-2');
  });
});
