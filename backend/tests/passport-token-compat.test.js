// Isolated route and migration tests. No MongoDB connection or environment files.
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const path = require('node:path');
const express = require('express');
const request = require('supertest');
const { Types } = require('mongoose');
const { hashShareToken, findPassportLinkByToken } = require('../src/services/passportToken');
const { migrateLegacyLinks } = require('../scripts/migratePassportLinkTokens');
const { LocalModel, isDiskPersistenceDisabled } = require('../src/config/localModel');

const id = n => new Types.ObjectId(n.toString(16).padStart(24, '0'));
const token = n => n.toString(16).padStart(48, '0');
const orgA = id(1), orgB = id(2), reportA = id(3), reportB = id(4);
const period = '2026-11';
const same = (a, b) => String(a) === String(b);
const matches = (row, filter) => Object.entries(filter).every(([key, value]) => same(row[key], value));

function fixture() {
  const reports = [
    { _id: reportA, organizationId: orgA, reportingPeriod: period, status: 'active',
      passportData: { reportingPeriod: period, activityRows: [{ supplierName: 'private', quantity: 1 }] } },
    { _id: reportB, organizationId: orgB, reportingPeriod: period, status: 'active', passportData: {} },
  ];
  const links = [];
  const add = (n, overrides = {}) => {
    const row = { _id: id(100 + n), organizationId: orgA, reportId: reportA,
      reportingPeriod: period, token: token(n), expiresAt: new Date(Date.now() + 60000),
      revokedAt: null, ...overrides };
    links.push(row);
    return row;
  };
  const wrap = row => row && ({ ...row, async save() { row.revokedAt = this.revokedAt; } });
  const Link = {
    findOne(filter) {
      const row = links.find(item => matches(item, filter));
      return { lean: async () => row && { ...row },
        then: (resolve, reject) => Promise.resolve(wrap(row)).then(resolve, reject) };
    },
    async create(data) {
      const row = { _id: id(1000 + links.length), ...data };
      links.push(row);
      return row;
    },
  };
  const Report = { findOne(filter) {
    return { lean: async () => reports.find(row => matches(row, filter)) };
  } };
  const db = { collection(name) {
    if (name === 'reports') return { findOne: async filter => reports.find(row => matches(row, filter)) };
    if (name !== 'passportlinks') throw Error('Unexpected collection');
    return {
      listIndexes() { return { toArray: async () => [{ key: { token: 1 }, unique: true }] }; },
      find() { return { sort() { return (async function* () { yield* [...links]; })(); } }; },
      findOne: async filter => links.find(row => matches(row, filter)),
      async updateOne(filter, update) {
        const row = links.find(item => matches(item, filter));
        if (!row) return { matchedCount: 0 };
        if (links.some(item => item !== row && item.token === update.$set.token)) {
          throw Object.assign(Error('Duplicate'), { code: 11000 });
        }
        row.token = update.$set.token;
        return { matchedCount: 1 };
      },
    };
  } };
  return { reports, links, add, Link, Report, db, ownership: { write: async fn => fn({}) } };
}

// Load the production routes with only their persistence/auth dependencies
// replaced. The scoped authorization filters and response logic remain real.
function makeApp(f) {
  const routeDir = path.resolve(__dirname, '../src/routes');
  const originalLoad = Module._load;
  Module._load = function (name, parent, ...rest) {
    if (parent && path.dirname(parent.filename) === routeDir &&
        ['passport.js', 'reports.js'].includes(path.basename(parent.filename))) {
      if (name === '../models/PassportLink') return f.Link;
      if (name === '../models/Report') return f.Report;
      if (name === '../middleware/auth') return {
        authenticate(req, res, next) { req.organizationId = req.get('x-org') === 'b' ? orgB : orgA;
          req.user = { _id: id(9) }; next(); },
        requireRole: () => (req, res, next) => next(),
      };
      if (name === '../services/auditService') return { logAudit: async () => true };
      if (name === '../services/calculationService' || name === '../services/reportService') return {};
    }
    return originalLoad.call(this, name, parent, ...rest);
  };
  try {
    for (const name of ['passport', 'reports']) delete require.cache[require.resolve('../src/routes/' + name)];
    const app = express();
    app.use(express.json());
    app.use('/api/v1/passport', require('../src/routes/passport'));
    app.use('/api/v1/reports', require('../src/routes/reports'));
    return app;
  } finally { Module._load = originalLoad; }
}
after(() => {
  for (const name of ['passport', 'reports']) delete require.cache[require.resolve('../src/routes/' + name)];
});

test('legacy, migrated and new links use the same public protections', async () => {
  const f = fixture(), app = makeApp(f);
  const legacy = f.add(1);
  const get = t => request(app).get('/api/v1/passport/' + t);
  const before = await get(token(1));
  assert.equal(before.status, 200);
  assert.ok(!Object.hasOwn(before.body.activityRows[0], 'supplierName'));
  const result = await migrateLegacyLinks(f.db, f.ownership);
  assert.equal(result.migrated, 1);
  assert.ok(legacy.token === hashShareToken(token(1)));
  assert.equal((await get(token(1))).status, 200);
  assert.equal((await get(legacy.token)).status, 404);
  const created = await request(app).post('/api/v1/reports/' + reportA + '/share').send({});
  assert.equal(created.status, 201);
  const raw = created.body.token;
  assert.ok(f.links.some(row => row.token === hashShareToken(raw)));
  assert.ok(!f.links.some(row => row.token === raw));
  assert.equal((await get(raw)).status, 200);
  assert.equal((await get(hashShareToken(raw))).status, 404);
  const again = await migrateLegacyLinks(f.db, f.ownership);
  assert.equal(again.migrated, 0);
  assert.equal(again.hashed, 2);
});

test('legacy revocation, expiry, ownership and superseded reports remain enforced', async () => {
  const f = fixture(), app = makeApp(f);
  f.add(2); f.add(3, { expiresAt: new Date(0) }); f.add(4, { revokedAt: new Date() });
  f.add(5, { reportId: reportB }); f.add(6);
  const get = n => request(app).get('/api/v1/passport/' + token(n));
  const revoke = (n, org) => request(app).delete('/api/v1/reports/' + reportA + '/share/' + token(n))
    .set('x-org', org);
  assert.equal((await get(3)).status, 410);
  assert.equal((await get(4)).status, 410);
  assert.equal((await get(5)).status, 404);
  assert.equal((await revoke(2, 'b')).status, 404);
  assert.equal((await request(app).post('/api/v1/reports/' + reportA + '/share')
    .set('x-org', 'b').send({})).status, 404);
  assert.equal((await request(app).delete('/api/v1/reports/' + reportA + '/share/' + f.links[0]._id)
    .set('x-org', 'b')).status, 404);
  assert.equal((await get(2)).status, 200);
  assert.equal((await revoke(2, 'a')).status, 200);
  assert.equal((await get(2)).status, 410);
  f.reports[0].status = 'superseded';
  assert.equal((await get(6)).status, 410);
});

test('public passport requires a valid future Date for legacy and hashed links', async () => {
  const f = fixture(), app = makeApp(f);
  const cases = [
    ['missing', undefined],
    ['null', null],
    ['invalid Date', new Date(NaN)],
    ['malformed string', 'not-a-date'],
    ['date string', new Date(Date.now() + 60000).toISOString()],
    ['number', Date.now() + 60000],
    ['expired', new Date(0)],
  ];
  let n = 20;
  for (const hashed of [false, true]) {
    for (const [label, expiry] of cases) {
      const current = n++;
      const row = f.add(current, { expiresAt: expiry });
      if (label === 'missing') delete row.expiresAt;
      if (hashed) row.token = hashShareToken(token(current));
      const response = await request(app).get('/api/v1/passport/' + token(current));
      assert.equal(response.status, 410, label);
      assert.deepEqual(response.body, { error: 'Passport share link has expired' }, label);
    }
    const current = n++;
    const row = f.add(current, { expiresAt: new Date(Date.now() + 60000) });
    if (hashed) row.token = hashShareToken(token(current));
    const response = await request(app).get('/api/v1/passport/' + token(current));
    assert.equal(response.status, 200);
    assert.equal(response.body.readOnly, true);
  }
});

test('local JSON round trips restore only canonical Passport expiry dates', async () => {
  assert.ok(isDiskPersistenceDisabled(), 'This test requires disk persistence disabled');
  const f = fixture();
  const localLinks = new LocalModel('PassportLink');
  f.Link = localLinks;
  const app = makeApp(f);
  const future = new Date(Date.now() + 60000);
  let n = 100;
  for (const hashed of [false, true]) {
    const current = n++;
    const row = JSON.parse(JSON.stringify({
      _id: id(current).toString(), organizationId: orgA.toString(), reportId: reportA.toString(),
      reportingPeriod: period, token: hashed ? hashShareToken(token(current)) : token(current),
      expiresAt: future, revokedAt: null,
    }));
    await localLinks.create(row);
    const read = await localLinks.findOne({ token: row.token }).lean();
    assert.ok(read.expiresAt instanceof Date);
    assert.equal(read.expiresAt.toISOString(), future.toISOString());
    assert.equal((await request(app).get('/api/v1/passport/' + token(current))).status, 200);
  }
  for (const expiry of [undefined, null, Date.now() + 60000, 'invalid',
    '2026-02-30T00:00:00.000Z', future.toISOString().replace('.000Z', 'Z').replace(/\.\d{3}Z$/, 'Z'),
    new Date(0).toISOString()]) {
    const current = n++;
    await localLinks.create(JSON.parse(JSON.stringify({
      _id: id(current).toString(), organizationId: orgA.toString(), reportId: reportA.toString(),
      reportingPeriod: period, token: token(current), expiresAt: expiry,
    })));
    const response = await request(app).get('/api/v1/passport/' + token(current));
    assert.equal(response.status, 410);
    assert.deepEqual(response.body, { error: 'Passport share link has expired' });
  }
  for (const [overrides, status] of [
    [{ revokedAt: new Date().toISOString() }, 410],
    [{ reportId: reportB.toString() }, 404],
    [{ organizationId: orgB.toString() }, 404],
  ]) {
    const current = n++;
    await localLinks.create({
      _id: id(current).toString(), organizationId: orgA.toString(), reportId: reportA.toString(),
      reportingPeriod: period, token: token(current), expiresAt: future.toISOString(), ...overrides,
    });
    assert.equal((await request(app).get('/api/v1/passport/' + token(current))).status, status);
  }
});

test('lookup retries the digest if migration occurs between reads', async () => {
  const f = fixture();
  const row = f.add(7);
  let reads = 0;
  const model = { findOne(filter) {
    if (++reads === 2) row.token = hashShareToken(token(7));
    return f.Link.findOne(filter);
  } };
  assert.ok(await findPassportLinkByToken(model, token(7), {}, { lean: true }));
  assert.equal(reads, 3);
});

test('migration rejects malformed, conflicting and changed records and resumes safely', async () => {
  const f = fixture();
  f.add(8);
  f.add(9, { token: hashShareToken(token(8)), organizationId: orgB, reportId: reportB });
  f.add(10, { token: ['malformed'] });
  f.add(11, { reportId: reportB });
  f.add(12);
  const collection = f.db.collection.bind(f.db);
  f.db.collection = name => {
    const c = collection(name);
    if (name !== 'passportlinks') return c;
    return { ...c, async updateOne(filter, update, options) {
      if (same(filter._id, id(112))) return { matchedCount: 0 };
      return c.updateOne(filter, update, options);
    } };
  };
  const result = await migrateLegacyLinks(f.db, f.ownership);
  assert.equal(result.malformed, 1);
  assert.equal(result.conflicts, 2);
  assert.equal(result.changed, 1);
  assert.equal(result.migrated, 0);
  f.db.collection = collection;
  const retry = await migrateLegacyLinks(f.db, f.ownership);
  assert.equal(retry.migrated, 1);
  assert.equal(retry.conflicts, 2);
  assert.equal(retry.malformed, 1);
});

test('migration requires a unique index before changing records', async () => {
  const f = fixture(), row = f.add(13);
  const collection = f.db.collection.bind(f.db);
  f.db.collection = name => name === 'passportlinks'
    ? { ...collection(name), listIndexes: () => ({ toArray: async () => [] }) }
    : collection(name);
  await assert.rejects(migrateLegacyLinks(f.db, f.ownership), /UNIQUE_TOKEN_INDEX_REQUIRED/);
  assert.ok(row.token === token(13));
});

test('an ambiguous write can be retried without hashing twice', async () => {
  const f = fixture(), row = f.add(14);
  const collection = f.db.collection.bind(f.db);
  f.db.collection = name => {
    const c = collection(name);
    if (name !== 'passportlinks') return c;
    return { ...c, async updateOne(...args) {
      await c.updateOne(...args);
      throw Error('Simulated acknowledgement loss');
    } };
  };
  await assert.rejects(migrateLegacyLinks(f.db, f.ownership), /acknowledgement loss/);
  f.db.collection = collection;
  const retry = await migrateLegacyLinks(f.db, f.ownership);
  assert.equal(retry.migrated, 0);
  assert.equal(retry.hashed, 1);
  assert.ok(row.token === hashShareToken(token(14)));
});
