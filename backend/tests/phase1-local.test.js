// Local persistence tests use only in-process collections and simulated disk failures.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

process.env.NODE_ENV = 'test';
process.env.USE_IN_MEMORY_DB = 'true';
process.env.DISABLE_DB_PERSIST = 'true';
delete process.env.MONGODB_URI;
const User = require('../src/models/User');
const Activity = require('../src/models/Activity');
const { LocalModel, loadFromDisk, saveToDisk } = require('../src/config/localModel');

function fakeDisk(t) {
  // Exercise the real non-test branch without reading or writing any project file.
  const previous = { ...process.env };
  t.after(() => {
    for (const key of ['NODE_ENV', 'NODE_TEST_CONTEXT', 'DISABLE_DB_PERSIST', 'LOCAL_DB_FILE']) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  });
  t.mock.method(fs, 'existsSync', () => true);
  t.mock.method(fs, 'readFileSync', () => '{truncated');
  t.mock.method(fs, 'writeFileSync', () => { throw new Error('Simulated disk full'); });
  process.env.LOCAL_DB_FILE = path.resolve('synthetic-test-only.json');
  delete process.env.NODE_TEST_CONTEXT;
  process.env.NODE_ENV = 'development';
  process.env.DISABLE_DB_PERSIST = 'false';
}

test('a corrupt local store cannot silently initialize an empty ledger', t => {
  fakeDisk(t);
  assert.throws(loadFromDisk);
});

test('failed local persistence propagates to the caller', t => {
  fakeDisk(t);
  assert.throws(saveToDisk);
});

test('local user email uniqueness matches the MongoDB index', async () => {
  const fixture = { name: 'Test', email: 'local@example.test', passwordHash: 'unused', organizationId: 'a' };
  await User.create(fixture);
  await assert.rejects(User.create({ ...fixture, email: 'LOCAL@example.test' }));
});

test('local activity validation rejects negative expenditure', async () => {
  await assert.rejects(Activity.create({ organizationId: 'a', activityType: 'electricity', unit: 'kWh',
    quantity: 1, reportingPeriodKey: '2026-11', cost: { amount: -12, currency: 'INR' } }));
});

test('unsupported query operators cannot silently include unmatched rows', async () => {
  const model = new LocalModel('TestRange');
  await model.create({ value: 1 });
  const rows = await model.find({ value: { $gt: 2 } }).lean();
  assert.equal(rows.length, 0);
});

test('independent changes from two local readers survive or raise a conflict', async () => {
  const model = new LocalModel('TestConcurrent');
  const first = await model.create({ quantity: 1, notes: '' });
  const second = await model.findById(first._id);
  first.quantity = 2;
  await first.save();
  second.notes = 'verified';
  try { await second.save(); } catch (error) {
    assert.match(error.message, /conflict|version|concurrent/i);
    return;
  }
  assert.equal((await model.findById(first._id)).quantity, 2);
});
