const { preparePrivateMongo } = require('./support/preparePrivateMongo');
const { execFileSync } = require('node:child_process');
const fs = require('fs');
const path = require('path');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const backendDir = path.join(__dirname, '..');

describe('EcoLedger MongoDB (Mongoose) Integration Tests', () => {
  let mongod = null;
  let mongoReady = false;
  let skipReason = '';

  let app;
  let connectDB;
  let disconnectDB;
  let seedDatabase;
  let seedEmissionFactors;
  let Activity;
  let Calculation;
  let Document;
  let EmissionFactor;
  let Organization;
  let PassportLink;
  let Report;
  let User;

  const uploadsToClean = [];
  const reportsToClean = [];

  const prevEnv = {
    NODE_ENV: process.env.NODE_ENV,
    MONGODB_URI: process.env.MONGODB_URI,
    USE_IN_MEMORY_DB: process.env.USE_IN_MEMORY_DB,
    DEMO_MODE: process.env.DEMO_MODE,
    DISABLE_RATE_LIMIT: process.env.DISABLE_RATE_LIMIT,
    PYTHON_SERVICE_URL: process.env.PYTHON_SERVICE_URL,
  };

  before(async () => {
    process.env.NODE_ENV = 'test';
    process.env.DEMO_MODE = 'true';
    process.env.DISABLE_RATE_LIMIT = 'true';
    process.env.USE_IN_MEMORY_DB = 'false';
    process.env.PYTHON_SERVICE_URL = 'http://127.0.0.1:59997';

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

    // Require backend modules AFTER setting MONGODB_URI so createModel binds Mongoose models
    app = require('../src/app');
    ({ connectDB, disconnectDB } = require('../src/config/db'));
    ({ seedDatabase, seedEmissionFactors } = require('../src/services/seedService'));
    Activity = require('../src/models/Activity');
    Calculation = require('../src/models/Calculation');
    Document = require('../src/models/Document');
    EmissionFactor = require('../src/models/EmissionFactor');
    Organization = require('../src/models/Organization');
    PassportLink = require('../src/models/PassportLink');
    Report = require('../src/models/Report');
    User = require('../src/models/User');

    if (mongod) await preparePrivateMongo(process.env.MONGODB_URI);
    await connectDB();
    mongoReady = true;
  });

  after(async () => {
    for (const key of uploadsToClean) {
      const p = path.join(backendDir, 'uploads', key);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
    for (const fp of reportsToClean) {
      if (fp && fs.existsSync(fp)) fs.unlinkSync(fp);
    }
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

  it('connectDB fails cleanly without printing URI/password and server refuses to start on bad MONGODB_URI', () => {
    const badUri = 'mongodb://alice:TopSecretMongoPass99@127.0.0.1:1/ecoledger';
    let caught = null;
    try {
      execFileSync(
        process.execPath,
        [
          '-e',
          "const { connectDB } = require('./src/config/db'); connectDB().catch((e) => { console.error(e.message); process.exit(1); });",
        ],
        {
          cwd: backendDir,
          env: {
            ...process.env,
            NODE_ENV: 'development',
            USE_IN_MEMORY_DB: 'false',
            MONGODB_URI: badUri,
            MONGODB_CONNECT_TIMEOUT_MS: '400',
          },
          encoding: 'utf-8',
        }
      );
    } catch (err) {
      caught = err;
    }
    assert.ok(caught, 'Expected bad MONGODB_URI connection to fail');
    const combined = `${caught.stdout || ''}\n${caught.stderr || ''}`;
    assert.match(combined, /Failed to connect to MongoDB/i);
    assert.ok(!combined.includes('TopSecretMongoPass99'), 'Password must never appear in logs');
    assert.ok(!combined.includes(badUri), 'Full URI must never appear in logs');

    // server.js must exit non-zero instead of silently falling back to JSON store
    let serverErr = null;
    try {
      execFileSync(process.execPath, ['src/server.js'], {
        cwd: backendDir,
        env: {
          ...process.env,
          NODE_ENV: 'development',
          USE_IN_MEMORY_DB: 'false',
          MONGODB_URI: badUri,
          MONGODB_CONNECT_TIMEOUT_MS: '400',
        },
        encoding: 'utf-8',
      });
    } catch (err) {
      serverErr = err;
    }
    assert.ok(serverErr && serverErr.status !== 0);
    const serverOut = `${serverErr.stdout || ''}\n${serverErr.stderr || ''}`;
    assert.ok(!serverOut.includes('Using local persisted JSON'));
    assert.ok(!serverOut.includes('TopSecretMongoPass99'));
  });

  it('seeding is idempotent on MongoDB and creates unique/query indexes', async (t) => {
    if (!mongoReady) {
      t.skip(skipReason);
      return;
    }

    await seedDatabase();
    const firstFactors = await EmissionFactor.find({ status: 'active' }).lean();
    const firstVersions = Object.fromEntries(firstFactors.map((f) => [f.code, f.version]));
    const firstUsers = await User.countDocuments();
    const firstOrgs = await Organization.countDocuments();

    await seedDatabase();
    const secondFactors = await EmissionFactor.find({ status: 'active' }).lean();
    const secondVersions = Object.fromEntries(secondFactors.map((f) => [f.code, f.version]));
    const secondUsers = await User.countDocuments();
    const secondOrgs = await Organization.countDocuments();

    assert.equal(firstFactors.length, 11);
    assert.deepEqual(secondVersions, firstVersions);
    assert.equal(firstUsers, 1);
    assert.equal(firstOrgs, 1);
    assert.equal(secondUsers, 1);
    assert.equal(secondOrgs, 1);

    // Check unique indexes on User.email, PassportLink.token, Document non-duplicate fileHash, Calculation, EmissionFactor
    const [userIdx, linkIdx, docIdx, calcIdx, efIdx] = await Promise.all([
      User.collection.indexes(),
      PassportLink.collection.indexes(),
      Document.collection.indexes(),
      Calculation.collection.indexes(),
      EmissionFactor.collection.indexes(),
    ]);
    assert.ok(userIdx.some((idx) => idx.key?.email === 1 && idx.unique === true));
    assert.ok(linkIdx.some((idx) => idx.key?.token === 1 && idx.unique === true));
    assert.ok(
      docIdx.some(
        (idx) =>
          idx.key?.organizationId === 1 &&
          idx.key?.['file.fileHash'] === 1 &&
          idx.unique === true
      )
    );
    assert.ok(
      calcIdx.some(
        (idx) => idx.key?.organizationId === 1 && idx.key?.activityId === 1 && idx.unique === true
      )
    );
    assert.ok(
      efIdx.some((idx) => idx.key?.code === 1 && idx.key?.version === 1 && idx.unique === true)
    );
  });

  it('end-to-end API, ObjectIds, dates, duplicate checks, and Passport/PDF work on MongoDB', async (t) => {
    if (!mongoReady) {
      t.skip(skipReason);
      return;
    }

    // Demo login & baseline summary
    const demo = await request(app).post('/api/v1/auth/demo');
    assert.equal(demo.status, 200);
    assert.equal(demo.body.latestPeriod, '2026-11');

    const demoSum = await request(app)
      .get('/api/v1/calculations/summary?period=2026-11')
      .set('Authorization', `Bearer ${demo.body.accessToken}`);
    assert.equal(demoSum.status, 200);
    assert.equal(demoSum.body.total, 1785);

    // Register isolated org & verify duplicate email conflict (409)
    const reg = await request(app).post('/api/v1/auth/register').send({
      name: 'Mongo Tester',
      email: 'mongo-tester@example.com',
      password: 'Password123!',
      companyName: 'Mongo Precision Works',
    });
    assert.equal(reg.status, 201);
    const token = reg.body.accessToken;

    const dupReg = await request(app).post('/api/v1/auth/register').send({
      name: 'Mongo Tester Dup',
      email: 'mongo-tester@example.com',
      password: 'Password123!',
      companyName: 'Mongo Precision Works 2',
    });
    assert.equal(dupReg.status, 409);

    // Update monthlyProduction & verify Mongoose persists subdocument updates
    const orgUpd = await request(app)
      .put('/api/v1/organizations/me')
      .set('Authorization', `Bearer ${token}`)
      .send({ periodProduction: { period: '2026-11', unitsProduced: 1000 } });
    assert.equal(orgUpd.status, 200);

    // Create, update, malformed-ID 400 / nonexistent valid-ID 404 (not CastError 500), and delete activities
    const actCreate = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .send({
        activityType: 'electricity',
        quantity: 1000,
        unit: 'kWh',
        reportingPeriodKey: '2026-11',
      });
    assert.equal(actCreate.status, 201);
    const actId = actCreate.body.activity._id;

    const badIdRes = await request(app)
      .get('/api/v1/activities/not-a-valid-objectid')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(badIdRes.status, 400);

    const missingValidIdRes = await request(app)
      .get('/api/v1/activities/507f1f77bcf86cd799439011')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(missingValidIdRes.status, 404);

    // Run local fallback calculation for 2026-11 and check summary & intensity
    const { recalculatePeriod } = require('../src/services/calculationService');
    const calcSum = await recalculatePeriod(reg.body.organization._id, '2026-11', {
      recalculate: true,
      fallbackToLocal: true,
    });
    assert.equal(calcSum.total, 675);
    assert.equal(calcSum.productionSource, 'reported');
    assert.equal(calcSum.carbonIntensity, 0.675);

    // Duplicate upload sets isDuplicate=true (partial unique index allows flagged duplicate doc)
    const samplePdf = path.join(__dirname, '..', '..', 'seed', 'sample_invoices', 'electricity_bill_nov2026.pdf');
    const up1 = await request(app)
      .post('/api/v1/documents/upload')
      .set('Authorization', `Bearer ${token}`)
      .attach('file', samplePdf);
    assert.equal(up1.status, 201);
    assert.equal(up1.body.isDuplicate, false);
    uploadsToClean.push(up1.body.file.storageKey);

    const up2 = await request(app)
      .post('/api/v1/documents/upload')
      .set('Authorization', `Bearer ${token}`)
      .attach('file', samplePdf);
    assert.equal(up2.status, 201);
    assert.equal(up2.body.isDuplicate, true);
    uploadsToClean.push(up2.body.file.storageKey);

    // Generate Passport PDF and share link on MongoDB
    const repRes = await request(app)
      .post('/api/v1/reports/generate')
      .set('Authorization', `Bearer ${token}`)
      .send({ period: '2026-11' });
    assert.equal(repRes.status, 201);
    assert.equal(repRes.body.filePath, undefined);
    const repRecord = await Report.findById(repRes.body._id).lean();
    assert.ok(repRecord?.filePath);
    reportsToClean.push(repRecord.filePath);

    const shareRes = await request(app)
      .post(`/api/v1/reports/${repRes.body._id}/share`)
      .set('Authorization', `Bearer ${token}`);
    assert.equal(shareRes.status, 201);

    const passRes = await request(app).get(`/api/v1/passport/${shareRes.body.token}`);
    assert.equal(passRes.status, 200);
    assert.equal(passRes.body.summary.total, 675);

    // Delete activity cleans up calculation
    const actDel = await request(app)
      .delete(`/api/v1/activities/${actId}`)
      .set('Authorization', `Bearer ${token}`);
    assert.equal(actDel.status, 200);
    const afterDelSum = await request(app)
      .get('/api/v1/calculations/summary?period=2026-11')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(afterDelSum.status, 200);
    assert.equal(afterDelSum.body.total, 0);
  });

  it('dbCheck refuses writer-only configuration without exposing the URI', (t) => {
    if (!mongoReady) {
      t.skip(skipReason);
      return;
    }

    assert.throws(() => execFileSync(process.execPath, ['scripts/dbCheck.js'], {
      cwd: backendDir,
      env: {
        ...process.env,
        NODE_ENV: 'development',
        USE_IN_MEMORY_DB: 'false',
        MONGODB_URI: process.env.MONGODB_URI,
        MONGODB_DIAGNOSTICS_URI: '',
        MONGODB_DIAGNOSTICS_DB: '',
      },
      encoding: 'utf-8',
    }), error => error.status === 1 && String(error.stderr).includes('CONFIG_REQUIRED') &&
      !String(error.stderr).includes(process.env.MONGODB_URI));
  });
});
