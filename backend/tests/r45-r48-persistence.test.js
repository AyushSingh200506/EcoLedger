const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
process.env.NODE_ENV = 'test';
process.env.USE_IN_MEMORY_DB = 'true';
delete process.env.MONGODB_URI;
const { LocalModel, clearLocalDb, loadFromDisk } = require('../src/config/localModel');
const User = require('../src/models/User');
const Activity = require('../src/models/Activity');

function disk(t) {
  const keys = ['NODE_ENV', 'NODE_TEST_CONTEXT', 'DISABLE_DB_PERSIST', 'LOCAL_DB_FILE'];
  const before = Object.fromEntries(keys.map(k => [k, process.env[k]]));
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ecoledger-local-regression-'));
  process.env.LOCAL_DB_FILE = path.join(directory, 'db.json');
  delete process.env.NODE_TEST_CONTEXT;
  process.env.NODE_ENV = 'development';
  process.env.DISABLE_DB_PERSIST = 'false';
  clearLocalDb();
  t.after(() => {
    t.mock.restoreAll();
    for (const k of keys) if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k];
    fs.rmSync(directory, { recursive: true });
    clearLocalDb();
  });
  return process.env.LOCAL_DB_FILE;
}

for (const boundary of ['writeFileSync', 'fsyncSync', 'renameSync']) {
  test(`R45 ${boundary} failure preserves disk and memory across mutation kinds`, async t => {
    const filename = disk(t);
    const model = new LocalModel('Durable');
    const row = await model.create({ value: 1 });
    const bytes = fs.readFileSync(filename);
    const original = await model.find().lean();
    t.mock.method(fs, boundary, () => { throw new Error('Injected disk failure'); });
    const operations = [
      () => model.create({ value: 2 }),
      () => model.insertMany([{ value: 3 }, { value: 4 }]),
      () => model.findByIdAndUpdate(row._id, { value: 5 }),
      () => model.findOneAndUpdate({ value: 99 }, { value: 99 }, { upsert: true }),
      () => model.updateMany({}, { value: 6 }),
      () => model.deleteOne({ _id: row._id }),
      () => model.deleteMany({}),
      () => model.findOneAndDelete({ _id: row._id }),
      () => { row.value = 7; return row.save(); },
    ];
    for (const operation of operations) {
      await assert.rejects(operation, /Injected disk failure/);
      assert.deepEqual(await model.find().lean(), original);
      assert.deepEqual(fs.readFileSync(filename), bytes);
    }
    t.mock.restoreAll();
    await row.save();
    clearLocalDb();
    loadFromDisk();
    assert.equal((await model.findById(row._id)).value, 7);
    assert.deepEqual(fs.readdirSync(path.dirname(filename)), ['db.json']);
  });
}

test('R45 malformed collection cannot partially replace live state', async t => {
  const filename = disk(t);
  const model = new LocalModel('Preserved');
  await model.create({ value: 11 });
  const before = await model.find().lean();
  for (const raw of ['{truncated', 'null', '[]', '{"Preserved":[],"Broken":{}}', '{"Preserved":[{}]}']) {
    fs.writeFileSync(filename, raw);
    assert.throws(loadFromDisk);
    assert.deepEqual(await model.find().lean(), before);
  }
});

test('R46 normalized uniqueness holds for create, batch, update and save', async () => {
  clearLocalDb();
  const fixture = { name: 'Fixture', organizationId: 'organization', passwordHash: 'synthetic', email: 'one@example.test' };
  const one = await User.create(fixture);
  const two = await User.create({ ...fixture, email: 'two@example.test' });
  await assert.rejects(User.create({ ...fixture, email: ' ONE@EXAMPLE.TEST ' }), { code: 11000 });
  await assert.rejects(User.insertMany([{ ...fixture, email: 'batch@example.test' }, { ...fixture, email: 'BATCH@example.test' }]), { code: 11000 });
  await assert.rejects(User.findByIdAndUpdate(two._id, { email: 'ONE@example.test' }), { code: 11000 });
  await assert.rejects(User.updateMany({}, { email: 'same@example.test' }), { code: 11000 });
  two.email = 'ONE@example.test';
  await assert.rejects(two.save(), { code: 11000 });
  assert.equal(await User.countDocuments(), 2);
  assert.equal((await User.findById(one._id)).email, fixture.email);
  assert.equal((await User.findById(two._id)).email, 'two@example.test');
});

test('R46 negative expenditure rejected by create, batch, conditional update and save', async () => {
  clearLocalDb();
  const fixture = { organizationId: 'org', activityType: 'electricity', quantity: 1, unit: 'kWh', reportingPeriodKey: '2026-11', cost: { amount: 1 } };
  const row = await Activity.create(fixture);
  await assert.rejects(Activity.create({ ...fixture, cost: { amount: -1 } }));
  await assert.rejects(Activity.insertMany([fixture, { ...fixture, cost: { amount: -1 } }]));
  await assert.rejects(Activity.findByIdAndUpdate(row._id, { 'cost.amount': -1 }));
  await assert.rejects(Activity.updateMany({}, { 'cost.amount': -1 }));
  row.cost.amount = -1;
  await assert.rejects(row.save());
  assert.equal(await Activity.countDocuments(), 1);
  assert.equal((await Activity.findById(row._id)).cost.amount, 1);
});

test('R47 supported comparisons and malformed operators fail closed', async () => {
  clearLocalDb();
  const model = new LocalModel('Queries');
  await model.insertMany([{ value: 1 }, { value: 3 }]);
  assert.equal(await model.countDocuments({ value: { $gt: 2 } }), 1);
  assert.equal(await model.countDocuments({ value: { $in: [1] } }), 1);
  assert.equal(await model.countDocuments({ value: { $ne: 1 } }), 1);
  assert.equal(await model.countDocuments({ value: { $type: 'number' } }), 2);
  for (const condition of [{ $unknown: 2 }, { $type: 'unsupported' }, { $in: 1 }, { $nin: null }]) {
    await assert.rejects(model.find({ value: condition }).lean().exec(), TypeError);
    await assert.rejects(model.updateMany({ value: condition }, { value: 99 }), TypeError);
    assert.deepEqual((await model.find().lean()).map(x => x.value), [1, 3]);
  }
});

test('R48 competing saves conflict, conditional updates invalidate readers, deleted rows stay deleted', async () => {
  clearLocalDb();
  const model = new LocalModel('Revisions');
  const row = await model.create({ value: 1 });
  const a = await model.findById(row._id);
  const b = await model.findById(row._id);
  a.value = 2; b.value = 3;
  const outcomes = await Promise.allSettled([a.save(), b.save()]);
  assert.equal(outcomes.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(outcomes.find(x => x.status === 'rejected').reason.status, 409);
  const stale = await model.findById(row._id);
  await model.updateMany({}, { value: 4 });
  await assert.rejects(stale.save(), { status: 409 });
  const deleted = await model.findById(row._id);
  await model.deleteOne({ _id: row._id });
  await assert.rejects(deleted.save(), { status: 409 });
  assert.equal(await model.countDocuments(), 0);
});

test('R46 explicit Activity IDs remain unique in ordinary and batch insertion', async () => {
  clearLocalDb();
  const model = new LocalModel('IDs');
  await model.create({ _id: 'reserved' });
  await assert.rejects(model.create({ _id: 'reserved' }), { code: 11000 });
  await assert.rejects(model.insertMany([{ _id: 'other' }, { _id: 'other' }]), { code: 11000 });
  assert.equal(await model.countDocuments(), 1);
});
