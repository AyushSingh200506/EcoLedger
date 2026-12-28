const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomBytes, randomUUID } = require('node:crypto');
const request = require('supertest');
const jwt = require('jsonwebtoken');

module.exports = function register(mode) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecoledger-recovery-'));
  Object.assign(process.env, {
    NODE_ENV: 'test', USE_IN_MEMORY_DB: mode === 'local' ? 'true' : 'false',
    DISABLE_DB_PERSIST: 'true', DISABLE_RATE_LIMIT: 'true', DEMO_MODE: 'false',
    MONGOMS_RUNTIME_DOWNLOAD: 'false', REPORT_DIR: dir,
    JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
    JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
    INTERNAL_SERVICE_SECRET: randomBytes(32).toString('hex'),
  });
  delete process.env.MONGODB_URI;
  let mongo, db, app, Activity, Calculation, Report, Organization, User, token, org, client;
  before(async () => {
    if (mode === 'mongo') {
      const { MongoMemoryServer } = require('mongodb-memory-server');
      mongo = await MongoMemoryServer.create();
      process.env.MONGODB_URI = mongo.getUri('recovery-test');
      await require('./preparePrivateMongo').preparePrivateMongo(process.env.MONGODB_URI);
    }
    const python = require('../../src/services/pythonClient');
    let calculate;
    python.checkPythonHealth = async () => 'ok';
    python.callCarbonCalculate = async (payload) => ({
      results: payload.activities.map(a => calculate({
        _id: a.activityId, ...a, reportingPeriodKey: a.reportingPeriod,
      }, payload.emissionFactors, payload.region)),
    });
    app = require('../../src/app');
    [Activity, Calculation, Report, Organization, User] =
      ['Activity', 'Calculation', 'Report', 'Organization', 'User'].map(n => require('../../src/models/' + n));
    ({ localCalculateActivity: calculate } = require('../../src/services/calculationService'));
    db = require('../../src/config/db');
    await db.connectDB();
    await require('../../src/services/seedService').seedEmissionFactors();
    org = await Organization.create({ name: 'Recovery fixture' });
    const user = await User.create({ organizationId: org._id, name: 'Owner', role: 'owner',
      email: randomUUID() + '@example.test', passwordHash: 'unused' });
    token = jwt.sign({ userId: String(user._id) }, process.env.JWT_ACCESS_SECRET);
    client = (method, url) => request(app)[method]('/api/v1' + url).set('Authorization', 'Bearer ' + token);
  });
  after(async () => {
    try { if (db) await db.disconnectDB(); }
    finally {
      if (mongo) await mongo.stop();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  const activity = { activityType: 'electricity', quantity: 3000, unit: 'kWh', reportingPeriodKey: '2026-11' };
  const add = fields => client('post', '/activities').send({ ...activity, ...fields });
  const publish = () => client('post', '/reports/generate').send({ period: '2026-11' });

  test(mode + ': report insert committed but acknowledgement lost keeps the published PDF', async t => {
    await add().expect(201);
    const create = Report.create.bind(Report);
    const stub = t.mock.method(Report, 'create', async (...args) => {
      await create(...args);
      throw new Error('lost acknowledgement');
    });
    const result = await publish().expect(201);
    stub.mock.restore();
    const saved = await Report.findOne({ _id: result.body._id, organizationId: org._id }).lean();
    assert.equal(saved.status, 'active');
    assert.ok(fs.statSync(saved.filePath).size > 0);
  });

  test(mode + ': uncertain report write and failed reconciliation retain candidate', async t => {
    let candidate;
    const create = t.mock.method(Report, 'create', async data => {
      candidate = data;
      throw new Error('write outcome unknown');
    });
    const find = Report.findOne.bind(Report);
    const lookup = t.mock.method(Report, 'findOne', (filter, ...rest) => {
      if (candidate && String(filter._id) === String(candidate._id)) throw new Error('read unavailable');
      return find(filter, ...rest);
    });
    const response = await publish().expect(503);
    assert.equal(response.body.recoveryRequired, true);
    create.mock.restore();
    lookup.mock.restore();
    assert.ok(candidate && fs.statSync(candidate.filePath).size > 0);
    assert.equal(await Report.countDocuments({ _id: candidate._id, organizationId: org._id }), 0);
  });

  test(mode + ': lost superseding acknowledgement restores the previous report', async t => {
    await add().expect(201);
    const first = (await publish().expect(201)).body;
    const update = Report.updateMany.bind(Report);
    const stub = t.mock.method(Report, 'updateMany', async (filter, changes) => {
      const result = await update(filter, changes);
      if (changes.$set?.status === 'superseded') throw new Error('supersede acknowledgement lost');
      return result;
    });
    const response = await publish().expect(503);
    stub.mock.restore();
    assert.equal(response.body.recoveryRequired, true);
    const restored = await Report.findOne({ _id: first._id, organizationId: org._id }).lean();
    assert.equal(restored.status, 'active');
    assert.ok(fs.existsSync(restored.filePath));
  });

  test(mode + ': late superseding write is fenced after an ambiguous acknowledgement', async t => {
    await add().expect(201);
    const first = (await publish().expect(201)).body;
    const update = Report.updateMany.bind(Report);
    let release, late;
    const gate = new Promise(resolve => { release = resolve; });
    const stub = t.mock.method(Report, 'updateMany', (filter, changes) => {
      if (changes.$set?.status === 'superseded') {
        late = gate.then(() => update(filter, changes));
        throw new Error('superseding write outcome unknown');
      }
      return update(filter, changes);
    });
    await publish().expect(503);
    stub.mock.restore();
    release();
    const result = await late;
    assert.equal(result.modifiedCount, 0);
    assert.equal((await Report.findOne({ _id: first._id, organizationId: org._id }).lean()).status, 'active');
  });

  test(mode + ': failed restoration is surfaced and preserves recovery evidence', async t => {
    await add().expect(201);
    const first = (await publish().expect(201)).body;
    const update = Report.updateMany.bind(Report);
    const stub = t.mock.method(Report, 'updateMany', (filter, changes) => {
      if (changes.$set?.status === 'active') throw new Error('restoration failed');
      return update(filter, changes);
    });
    let candidate;
    const create = t.mock.method(Report, 'create', async data => {
      candidate = data;
      throw new Error('unknown insert outcome');
    });
    const response = await publish().expect(503);
    create.mock.restore();
    stub.mock.restore();
    assert.equal(response.body.recoveryRequired, true);
    assert.equal(response.body.reportId, candidate._id);
    const predecessor = await Report.findOne({ _id: first._id, organizationId: org._id }).lean();
    assert.equal(predecessor.status, 'superseded');
    assert.equal(String(predecessor.supersededByReportId), String(candidate._id));
    assert.ok(fs.existsSync(predecessor.filePath));
    assert.ok(fs.existsSync(candidate.filePath));
  });

  test(mode + ': lost restoration acknowledgement is reconciled', async t => {
    await add().expect(201);
    const first = (await publish().expect(201)).body;
    const update = Report.updateMany.bind(Report);
    const stub = t.mock.method(Report, 'updateMany', async (filter, changes) => {
      const result = await update(filter, changes);
      if (changes.$set?.status === 'active') throw new Error('restoration acknowledgement lost');
      return result;
    });
    const create = t.mock.method(Report, 'create', async () => {
      throw Object.assign(new Error('definite rejection'), { name: 'ValidationError', status: 500 });
    });
    await publish().expect(500);
    create.mock.restore();
    stub.mock.restore();
    assert.equal((await Report.findOne({ _id: first._id, organizationId: org._id }).lean()).status, 'active');
  });

  test(mode + ': late replacement cannot displace a restored predecessor', async t => {
    await add().expect(201);
    const first = (await publish().expect(201)).body;
    const create = Report.create.bind(Report);
    let release, late, candidate;
    const gate = new Promise(resolve => { release = resolve; });
    const stub = t.mock.method(Report, 'create', data => {
      candidate = data;
      late = gate.then(() => create(data));
      throw new Error('replacement outcome unknown');
    });
    await publish().expect(503);
    stub.mock.restore();
    assert.ok(fs.existsSync(candidate.filePath));
    const rejected = assert.rejects(late, { code: 11000 });
    release();
    await rejected;
    assert.equal((await Report.findOne({ _id: first._id, organizationId: org._id }).lean()).status, 'active');
  });

  test(mode + ': delayed calculation after a negative lookup retains its activity', async t => {
    const update = Calculation.findOneAndUpdate.bind(Calculation);
    let release, late;
    const gate = new Promise(resolve => { release = resolve; });
    const stub = t.mock.method(Calculation, 'findOneAndUpdate', (...args) => {
      late = gate.then(() => update(...args));
      throw new Error('calculation acknowledgement lost before completion');
    });
    const response = await add({ invoiceNumber: 'DELAYED-CALCULATION' }).expect(503);
    stub.mock.restore();
    const scope = { organizationId: org._id, activityId: response.body.activityId };
    assert.equal(await Calculation.findOne(scope).lean(), null);
    assert.ok(await Activity.findOne({ _id: response.body.activityId, organizationId: org._id }).lean());
    release();
    await late;
    assert.equal(await Calculation.countDocuments(scope), 1);
    assert.ok(await Activity.findOne({ _id: response.body.activityId, organizationId: org._id }).lean());
  });

  test(mode + ': failed calculation and failed create compensation expose recovery', async t => {
    const calc = t.mock.method(Calculation, 'findOneAndUpdate', async () => { throw new Error('calculation failed'); });
    const deletion = t.mock.method(Activity, 'deleteOne', async () => { throw new Error('rollback failed'); });
    const result = await add({ invoiceNumber: 'RECOVERY-CREATE' }).expect(503);
    calc.mock.restore();
    deletion.mock.restore();
    assert.equal(result.body.recoveryRequired, true);
    assert.ok(await Activity.findOne({ _id: result.body.activityId, organizationId: org._id }).lean());
  });

  test(mode + ': partial calculation write and failed edit rollback remain observable', async t => {
    const created = await add({ invoiceNumber: 'RECOVERY-EDIT' }).expect(201);
    const update = Calculation.findOneAndUpdate.bind(Calculation);
    const calc = t.mock.method(Calculation, 'findOneAndUpdate', async (...args) => {
      await update(...args);
      throw new Error('lost calculation acknowledgement');
    });
    const result = await client('put', '/activities/' + created.body.activity._id).send({ quantity: 10 }).expect(503);
    calc.mock.restore();
    assert.equal(result.body.recoveryRequired, true);
    const saved = await Activity.findOne({ _id: result.body.activityId, organizationId: org._id }).lean();
    const calculation = await Calculation.findOne({ activityId: saved._id, organizationId: org._id }).lean();
    assert.equal(saved.quantity, 10);
    assert.equal(calculation.activityQuantity, 10);
  });

  test(mode + ': failed edit compensation is surfaced', async t => {
    const created = await add({ invoiceNumber: 'RECOVERY-ROLLBACK' }).expect(201);
    const calc = t.mock.method(Calculation, 'findOneAndUpdate', async () => { throw new Error('calculation failed'); });
    const rollback = t.mock.method(Activity, 'findOneAndUpdate', async () => { throw new Error('rollback failed'); });
    const result = await client('put', '/activities/' + created.body.activity._id).send({ quantity: 12 }).expect(503);
    calc.mock.restore();
    rollback.mock.restore();
    assert.equal(result.body.recoveryRequired, true);
    assert.equal((await Activity.findOne({ _id: result.body.activityId, organizationId: org._id }).lean()).quantity, 12);
  });
};
