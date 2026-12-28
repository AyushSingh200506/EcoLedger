const { preparePrivateMongo } = require('./support/preparePrivateMongo');
// Focused R12 (H57) document-linked activity deletion tests on Mongoose.
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const request = require('supertest');
const jwt = require('jsonwebtoken');

describe('R12 Mongoose Document-Linked Activity Deletion Protection', () => {
  let mongod = null;
  let mongoReady = false;
  let skipReason = '';
  let app;
  let connectDB;
  let disconnectDB;
  let Activity;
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
    const calculationService = require('../src/services/calculationService');
    calculationService.runCalculations = async () => ({ status: 'test', total: 67.5 });
    app = require('../src/app');
    ({ connectDB, disconnectDB } = require('../src/config/db'));
    Activity = require('../src/models/Activity');
    Calculation = require('../src/models/Calculation');
    Document = require('../src/models/Document');
    Organization = require('../src/models/Organization');
    User = require('../src/models/User');
    await preparePrivateMongo(process.env.MONGODB_URI);
    await connectDB();
    mongoReady = true;

    orgA = await Organization.create({ name: 'Mongo R12 Org A' });
    orgB = await Organization.create({ name: 'Mongo R12 Org B' });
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

  async function seedAct(orgId, overrides = {}) {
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

  async function seedDoc(orgId, userId, overrides = {}) {
    return Document.create({
      organizationId: orgId,
      uploadedBy: userId,
      processingStatus: 'completed',
      verificationStatus: 'pending',
      file: {
        fileHash: randomUUID(),
        storageKey: randomUUID(),
        originalName: 'mongo.pdf',
        mimeType: 'application/pdf',
      },
      extractedData: {
        activityType: 'electricity',
        subType: 'grid',
        quantity: 100,
        unit: 'kWh',
        billingMonth: '2026-11',
        invoiceNumber: 'M-INV-' + randomUUID().slice(0, 8),
        supplierName: 'Grid Corp',
      },
      ...overrides,
    });
  }

  it('blocks deletion for linkedActivityId, documentId, and sourceType=document independently, and allows unlinked deletion', async (t) => {
    if (!mongoReady) {
      t.skip(skipReason);
      return;
    }

    const byLinked = await seedAct(orgA._id, { sourceType: 'manual', documentId: null });
    await seedDoc(orgA._id, ownerA.user._id, { linkedActivityId: byLinked._id });
    await request(app).delete(`/api/v1/activities/${byLinked._id}`).set('Authorization', `Bearer ${ownerA.token}`).expect(409);

    const doc2 = await seedDoc(orgA._id, ownerA.user._id, { linkedActivityId: null });
    const byDocId = await seedAct(orgA._id, { sourceType: 'manual', documentId: doc2._id });
    await request(app).delete(`/api/v1/activities/${byDocId._id}`).set('Authorization', `Bearer ${ownerA.token}`).expect(409);

    const bySource = await seedAct(orgA._id, { sourceType: 'document', documentId: null });
    await request(app).delete(`/api/v1/activities/${bySource._id}`).set('Authorization', `Bearer ${ownerA.token}`).expect(409);

    const unlinked = await seedAct(orgA._id, { sourceType: 'manual', documentId: null });
    await request(app).delete(`/api/v1/activities/${unlinked._id}`).set('Authorization', `Bearer ${ownerB.token}`).expect(404);
    await request(app).delete(`/api/v1/activities/${unlinked._id}`).set('Authorization', `Bearer ${ownerA.token}`).expect(200);
    assert.equal(await Activity.countDocuments({ _id: unlinked._id }), 0);
    assert.equal(await Calculation.countDocuments({ activityId: unlinked._id }), 0);
  });

  it('prevents in-flight document confirmation race and concurrent source update on Mongoose', async (t) => {
    if (!mongoReady) {
      t.skip(skipReason);
      return;
    }

    const doc = await seedDoc(orgA._id, ownerA.user._id);
    const origDocFindOneAndUpdate = Document.findOneAndUpdate.bind(Document);
    let releaseVerify;
    let verifyStarted;
    const verifyStartedPromise = new Promise((r) => {
      verifyStarted = r;
    });
    const verifyGate = new Promise((r) => {
      releaseVerify = r;
    });
    const timeout = setTimeout(releaseVerify, 3000);
    t.after(() => clearTimeout(timeout));

    t.mock.method(Document, 'findOneAndUpdate', async function (query, update, opts) {
      if (query?.verificationStatus === 'pending' && update?.$set?.verificationStatus === 'verified' && String(query?._id) === String(doc._id)) {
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
    await request(app)
      .delete(`/api/v1/activities/${reservedDoc.linkedActivityId}`)
      .set('Authorization', `Bearer ${ownerA.token}`)
      .expect(409);

    releaseVerify();
    const res = await confirmPromise;
    assert.equal(res.status, 200);
    assert.equal(res.body.document.verificationStatus, 'verified');
    assert.equal(await Activity.countDocuments({ _id: reservedDoc.linkedActivityId }), 1);

    // Concurrent source update after Document.findOne pre-check
    Document.findOneAndUpdate = origDocFindOneAndUpdate;
    const actRace = await seedAct(orgA._id, { sourceType: 'manual', documentId: null });
    const docRace = await seedDoc(orgA._id, ownerA.user._id, { linkedActivityId: null });
    const origDocFindOne = Document.findOne.bind(Document);
    let flipped = false;
    t.mock.method(Document, 'findOne', function (query, ...rest) {
      const q = origDocFindOne(query, ...rest);
      if (!flipped && String(query?.linkedActivityId) === String(actRace._id)) {
        flipped = true;
        const origExec = q.exec.bind(q);
        q.exec = async (...args) => {
          const out = await origExec(...args);
          await Activity.findByIdAndUpdate(actRace._id, { sourceType: 'document', documentId: docRace._id });
          return out;
        };
      }
      return q;
    });
    await request(app)
      .delete(`/api/v1/activities/${actRace._id}`)
      .set('Authorization', `Bearer ${ownerA.token}`)
      .expect(409);
    assert.equal(await Activity.countDocuments({ _id: actRace._id }), 1);
  });
});
