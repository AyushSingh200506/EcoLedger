const assert = require('node:assert/strict');
const path = require('node:path');
const { AsyncLocalStorage } = require('node:async_hooks');
const mongoose = require('mongoose');

// Only the private replica set created by startStack is eligible for cleanup.
// Snapshot the seeded BSON documents before any test can change a factor.
let db, factors;
async function isolate() {
  const connection = mongoose.connection;
  assert.match(process.env.MONGODB_URI, /^mongodb:\/\/127\.0\.0\.1:\d+\/phase1\?/);
  assert.equal(connection.name, 'phase1');
  assert.equal(connection.host, '127.0.0.1');
  const registry = mongoose.model('EmissionFactor').collection;
  if (!db) {
    db = connection.db;
    factors = await registry.find({}).toArray();
    assert.ok(factors.length);
  }
  assert.equal(connection.db, db);
  const collections = Object.values(connection.collections);
  await Promise.all(collections.map(c => c.deleteMany({})));
  const counts = await Promise.all(collections.map(c => c.countDocuments({})));
  assert.ok(counts.every(n => n === 0), 'Residual records after case reset');
  await registry.insertMany(factors);
}

// Link each arrival to an actual Express request, not just two model calls.
// A timeout releases blocked requests for teardown but can never pass the test.
const requests = new AsyncLocalStorage();
const races = {
  H51: ['PATCH', '/documents/', [200, 409]],
  H52: ['POST', '/activities', [201, 409]],
  H53: ['POST', '/auth/refresh', [200, 401]],
  H55: ['POST', '/reports/generate', [201, 409]],
  H76: ['POST', '/recommendations/generate', [200, 409]],
};

function observe(t, id, app) {
  const [method, suffix, allowed] = races[id];
  const handle = app.handle;
  const arrivals = new Set();
  const responses = [];
  let release, expired = false;
  const gate = new Promise(resolve => { release = resolve; });
  const timer = setTimeout(() => { expired = true; release(); }, 10000);
  t.mock.method(app, 'handle', function (req, res, next) {
    if (req.method !== method || !req.url.startsWith('/api/v1' + suffix)) {
      return handle.call(this, req, res, next);
    }
    res.once('finish', () => responses.push(res.statusCode));
    return requests.run(req, () => handle.call(this, req, res, next));
  });
  t.arrive = async () => {
    const req = requests.getStore();
    assert.ok(req, 'No HTTP request at synchronization point');
    arrivals.add(req);
    if (arrivals.size === 2) {
      clearTimeout(timer);
      release();
    }
    await gate;
  };
  return () => {
    clearTimeout(timer);
    t.diagnostic(JSON.stringify({ id, arrivals: arrivals.size, expired, responses }));
    assert.equal(expired, false, id + ' synchronization timed out');
    assert.equal(arrivals.size, 2, id + ' did not reach two distinct requests');
    assert.equal(responses.length, 2);
    assert.ok(responses.every(code => allowed.includes(code)), id + ' unexpected HTTP ' + responses);
  };
}

const revisions = {
  async H12(t, { api, power, generate, org, Activity, Calculation }) {
    const diesel = { ...power, activityType: 'fuel', fuelType: 'diesel', unit: 'kg' };
    const res = await api('post', '/activities').send(diesel);
    const filter = { organizationId: org.id };
    if ([400, 422].includes(res.status)) {
      assert.match(res.body.error, /unit|diesel|kilogram|kg/i);
      assert.equal(await Activity.countDocuments(filter), 0);
      assert.equal(await Calculation.countDocuments(filter), 0);
      return;
    }
    assert.equal(res.status, 201);
    const calc = await Calculation.findOne({ activityId: res.body.activity._id });
    assert.equal(calc.status, 'rejected_invalid_input');
    assert.equal(res.body.summary.rejectedCount, 1);
    assert.equal(res.body.summary.total, 0);
    const { body } = await generate();
    assert.ok(!body.some(r => r.code === 'DIESEL_GEN_REDUCTION'),
      'Rejected diesel mass still drives litre-based savings');
  },

  async H30(t, { api, power, duringOutage, preview }) {
    const { body } = await duringOutage(() => api('post', '/activities').send(power).expect(201));
    assert.equal(body.calculation.status, 'pending_calculation');
    const { body: data } = await duringOutage(preview);
    assert.equal(data.summary.pendingCount, 1);
    assert.equal(data.summary.total, 0);
    assert.equal(data.dataQuality.calculatedCount, 0);
    assert.deepEqual(data.dataQuality.excludedRecords.map(r => [r.activityId, r.status]),
      [[body.activity._id, 'pending_calculation']]);
  },

  async H35(t, { add, preview }) {
    const { calculation } = await add({ quantity: 3, unit: 'MWh' });
    const { body } = await preview();
    assert.equal(body.activityRows.length, 1);
    const row = body.activityRows[0];
    assert.deepEqual([row.quantity, row.unit, row.factorUnit], [3, 'MWh', 'kgCO2e/kWh']);
    assert.deepEqual([calculation.normalizedQuantity, calculation.normalizedUnit], [3000, 'kWh']);
    assert.equal(row.factorValue, calculation.emissionFactor.value);
    // The ledger rounds to four decimal places. 3000 * 0.675 is not exact in JS.
    assert.equal(row.emissionsKg, Number((row.quantity * 1000 * row.factorValue).toFixed(4)));
    assert.equal(row.emissionsKg, 2025);
    assert.equal(body.summary.total, row.emissionsKg);
  },

  async H39(t, { seed, seedEmissionFactors, EmissionFactor }) {
    const base = { ...seed[0], code: 'STATUS_REVISION', subType: 'status_grid' };
    const conflict = { ...base, code: 'STATUS_CONFLICT', subType: 'conflict_grid' };
    await seedEmissionFactors([base, conflict]);
    await seedEmissionFactors([{ ...base, sourceStatus: 'TODO_VERIFY', verificationStatus: 'TODO_VERIFY' }]);
    try {
      await seedEmissionFactors([{ ...conflict, sourceStatus: 'TODO_VERIFY' }]);
    } catch (err) {
      assert.match(err.message, /status|verification/i);
    }
    const current = await EmissionFactor.findOne({ code: conflict.code, status: 'active' });
    assert.equal(current.sourceStatus, current.verificationStatus, 'Conflicting active status aliases');
    const rows = await EmissionFactor.find({ code: base.code }).sort({ version: 1 });
    assert.deepEqual(rows.map(r => [r.status, r.sourceStatus, r.verificationStatus]),
      [['superseded', 'verified', 'verified'], ['active', 'TODO_VERIFY', 'TODO_VERIFY']]);
  },

  async H43(t, { seed, seedEmissionFactors, EmissionFactor }) {
    const base = { ...seed[0], code: 'GRID_SCOPE', subType: 'scope_grid' };
    await seedEmissionFactors([base]);
    // Purchased electricity must remain Scope 2. Silent acceptance is not validation.
    const rejection = await seedEmissionFactors([{ ...base, scope: 1 }]).then(
      () => null, err => err);
    const rows = await EmissionFactor.find({ code: base.code });
    assert.deepEqual(rows.map(r => [r.status, r.scope]), [['active', 2]]);
    assert.match(rejection?.message ?? '', /scope/i, 'Invalid grid scope change went unreported');
  },

  async H45(t, { seed, seedEmissionFactors, EmissionFactor }) {
    const base = { ...seed[0], code: 'GRID_YEAR', subType: 'year_grid' };
    await seedEmissionFactors([base]);
    await seedEmissionFactors([{ ...base, reportingYear: 2025,
      validFrom: '2025-01-01', validTo: '2025-12-31' }]);
    const rows = await EmissionFactor.find({ code: base.code }).sort({ version: 1 });
    assert.deepEqual(rows.map(r => [r.status, r.reportingYear,
      r.validFrom.getUTCFullYear(), r.validTo.getUTCFullYear()]),
    [['superseded', 2026, 2026, 2026], ['active', 2025, 2025, 2025]]);
  },

  async H46(t, { seed, seedEmissionFactors, EmissionFactor, api, power }) {
    const zero = { ...seed[0], value: 0, code: 'ZERO_GRID', subType: 'zero_grid' };
    try {
      await seedEmissionFactors([zero]);
    } catch (err) {
      assert.equal(err.name, 'ValidationError');
      assert.ok(err.errors?.value, 'Unexpected validation field');
      assert.equal(await EmissionFactor.countDocuments({ code: zero.code }), 0);
      return;
    }
    assert.equal(await EmissionFactor.countDocuments({ code: zero.code, status: 'active' }), 1);
    const axios = require('axios');
    const create = axios.create;
    const failures = [];
    t.mock.method(axios, 'create', function (...params) {
      const client = create.apply(this, params);
      client.interceptors.response.use(undefined, error => {
        failures.push(...(error.response?.data?.detail ?? []).map(d => d.loc));
        throw error;
      });
      return client;
    });
    const result = await api('post', '/activities').send({ ...power, subType: zero.subType });
    if (result.status === 422) {
      assert.ok(failures.some(loc => loc.includes('emissionFactors') && loc.at(-1) === 'value'),
        'Unexpected downstream rejection field');
      t.diagnostic(JSON.stringify({ id: 'H46', failures }));
    }
    assert.equal(result.status, 201, 'Active registry factor rejected downstream, HTTP ' + result.status);
    const calc = result.body.calculation;
    assert.equal(calc.status, 'calculated');
    assert.equal(calc.emissionFactor.code, zero.code);
    assert.equal(calc.emissions.value, 0);
  },

  async H58(t, { api, confirm, document, Document, Activity }) {
    // The disposable mirror has real upload storage. Use real OCR twice with a
    // human correction between the reads so an overwrite is observable.
    const pdf = path.resolve('..', 'seed', 'sample_invoices', 'electricity_bill_nov2026.pdf');
    const { body: doc } = await api('post', '/documents/upload').attach('file', pdf).expect(201);
    const processUrl = '/documents/' + doc._id + '/process';
    const { body: first } = await api('post', processUrl).expect(200);
    const original = first.extractedData.quantity;
    assert.ok(first.rawText && Number.isFinite(original) && original > 0);
    assert.equal(first.extractedData.activityType, 'electricity');
    const corrected = original + 7;
    await confirm({ id: doc._id }, { quantity: corrected }).expect(200);
    const before = await Document.findById(doc._id).lean();
    assert.equal(before.extractedData.quantity, corrected);
    assert.equal(before.verificationStatus, 'verified');
    assert.equal(before.processingStatus, 'completed');
    const res = await api('post', processUrl);
    assert.ok([200, 400, 409, 422].includes(res.status), 'Unexpected processing status ' + res.status);
    const after = await Document.findById(doc._id).lean();
    const linked = await Activity.findById(before.linkedActivityId);
    t.diagnostic(JSON.stringify({ id: 'H58', original, corrected, status: res.status,
      after: after.extractedData.quantity, ledger: linked.quantity }));
    assert.equal(linked.quantity, corrected);
    for (const key of ['linkedActivityId', 'verificationStatus', 'processingStatus', 'rawText', 'file']) {
      assert.deepEqual(after[key], before[key], key);
    }
    // Exercise the old missing-file branch separately. It must not alter
    // the verified correction or detach the evidence, even on storage failure.
    const missing = await document();
    await confirm(missing, { quantity: 123, invoiceNumber: 'MISSING-123' }).expect(200);
    const snapshot = await Document.findById(missing.id).lean();
    const absent = await api('post', '/documents/' + missing.id + '/process');
    assert.ok([400, 404, 409, 422].includes(absent.status));
    const saved = await Document.findById(missing.id).lean();
    assert.deepEqual(saved.extractedData, snapshot.extractedData);
    assert.deepEqual(saved.linkedActivityId, snapshot.linkedActivityId);
    assert.equal(saved.verificationStatus, 'verified');
    t.diagnostic(JSON.stringify({ id: 'H58', missingFileStatus: absent.status,
      missingFileState: saved.processingStatus }));
    assert.deepEqual([after.extractedData.quantity, saved.processingStatus], [corrected, 'completed'],
      'Reprocessing changed verified evidence or its completed state');
    assert.deepEqual(after.extractedData, before.extractedData);
  },

  async H74(t, { add, generate, Recommendation, EmissionFactor }) {
    await add();
    const grid = await EmissionFactor.updateMany({ activityType: 'electricity' }, { status: 'superseded' });
    assert.ok(grid.modifiedCount > 0);
    // Observe the real scoring response, including its documented defaultsUsed.
    const axios = require('axios');
    const create = axios.create;
    const scores = [];
    t.mock.method(axios, 'create', function (...params) {
      const client = create.apply(this, params);
      client.interceptors.response.use(res => {
        if (res.config.url === '/internal/recommendations/score') scores.push(res.data);
        return res;
      });
      return client;
    });
    const { body } = await generate();
    assert.equal(scores.length, 1);
    assert.equal(scores[0].usedDefaults, true);
    assert.ok(scores[0].defaultsUsed.includes('gridKgPerKwh'));
    const led = body.find(item => item.code === 'LED_RETROFIT');
    assert.ok(led, 'Missing LED result, fallback provenance was not exercised');
    const saved = await Recommendation.findById(led._id).lean();
    const keys = saved.defaultsUsed ?? saved.assumptions?.defaultsUsed ??
      saved.assumptionDetails.map(detail => detail.parameter);
    assert.ok(keys.includes('gridKgPerKwh'), 'Scorer reported grid fallback but persisted record lost it');
  },

  async H75(t, { add, generate, api, period }) {
    const measure = require('../seed/measures.json').find(m => m.id === 'LED_RETROFIT');
    const observations = [];
    for (const [label, fields] of [['omitted', {}], ['zero', { costAmount: 0 }],
      ['priced', { costAmount: 30000 }]]) {
      const { activity } = await add(fields);
      const { body } = await generate();
      const led = body.find(r => r.code === measure.id && r.reportingPeriod === period);
      assert.ok(led);
      const rate = led.annualCostSavings / (activity.quantity * 12 * measure.annualSavingFraction.likely);
      assert.ok(Number.isFinite(rate) && rate > 0);
      const details = led.assumptionDetails.filter(d => /INR\s*\/\s*kWh/i.test(d.unit));
      if (label === 'priced') assert.equal(rate, 10, 'Control must use the actual 10 INR/kWh rate');
      else observations.push([label, rate, details.some(d => d.likely === rate && Boolean(d.source))]);
      await api('delete', '/activities/' + activity._id).expect(200);
    }
    t.diagnostic(JSON.stringify({ id: 'H75', observations }));
    assert.deepEqual(observations.map(([label, , disclosed]) => [label, disclosed]),
      [['omitted', true], ['zero', true]], 'Computed tariff lacks a matching sourced assumption');
  },
};

module.exports = { isolate, observe, races, revisions };
