const { test, before, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const jwt = require('jsonwebtoken');
const request = require('supertest');
const { startStack, capturePdf } = require('./support/auditStack');

const period = '2026-11';
const power = { activityType: 'electricity', quantity: 3000, unit: 'kWh', reportingPeriodKey: period };
const seed = require('../../seed/emission-factors.json');
let app, org, owner, viewer, api, read;
let Activity, Calculation, Document, Organization, User, Recommendation, Investment, Report, PassportLink, EmissionFactor;
let seedEmissionFactors, recalculatePeriod;

before(async t => {
  app = await startStack(t);
  // Model selection happens at import time, after the private replica set starts.
  [Activity, Calculation, Document, Organization, User, Recommendation, Investment, Report, PassportLink, EmissionFactor] =
    ['Activity', 'Calculation', 'Document', 'Organization', 'User', 'Recommendation', 'Investment',
      'Report', 'PassportLink', 'EmissionFactor'].map(name => require('../src/models/' + name));
  ({ seedEmissionFactors } = require('../src/services/seedService'));
  ({ recalculatePeriod } = require('../src/services/calculationService'));
});

function client(user) {
  const token = jwt.sign({ userId: user.id }, process.env.JWT_ACCESS_SECRET, { expiresIn: '5m' });
  return (method, url) => request(app)[method]('/api/v1' + url).set('Authorization', 'Bearer ' + token);
}

beforeEach(async () => {
  org = await Organization.create({ name: 'Test factory', production: { monthlyCapacity: 5000 } });
  const member = role => User.create({ name: role, role, organizationId: org.id,
    email: randomUUID() + '@example.test', passwordHash: 'unused' });
  owner = await member('owner');
  viewer = await member('viewer');
  api = client(owner);
  read = client(viewer);
});

async function add(fields = {}) {
  const res = await api('post', '/activities').send({ ...power, ...fields }).expect(201);
  assert.equal(res.body.calculation.status, 'calculated');
  return res.body;
}

function rawActivity(fields = {}) {
  return Activity.create({ ...power, category: 'purchased_electricity', organizationId: org.id,
    createdBy: owner.id, verificationStatus: 'verified', ...fields });
}

function document(fields = {}) {
  return Document.create({ organizationId: org.id, uploadedBy: owner.id, processingStatus: 'completed',
    file: { fileHash: randomUUID(), storageKey: randomUUID(), originalName: 'private.pdf', mimeType: 'application/pdf' },
    extractedData: { invoiceNumber: 'INV-PRIVATE', supplierName: 'Synthetic Vendor' }, ...fields });
}

function idea(fields = {}) {
  return Recommendation.create({ organizationId: org.id, reportingPeriod: period, code: 'LED_RETROFIT',
    title: 'Lighting', category: 'efficiency', description: 'Upgrade', estimatedInvestment: 35000,
    annualCostSavings: 10000, annualEmissionReduction: 300, paybackMonths: 42, priorityScore: 80, ...fields });
}

const generate = () => api('post', '/recommendations/generate').send({ period }).expect(200);
const change = (id, status, fields = {}) => api('patch', '/recommendations/' + id + '/status').send({ status, ...fields });
const confirm = (doc, fields = {}) => api('patch', '/documents/' + doc.id + '/confirm').send({ ...power, ...fields });
const publish = () => api('post', '/reports/generate').send({ period });
const preview = () => api('get', '/reports/preview?period=' + period).expect(200);

function failWrite(t, model, method) {
  t.mock.method(model, method, async () => { throw new Error('Synthetic storage failure'); });
}

test('control: Express, FastAPI, MongoDB and PDFKit agree on a 3 MWh ledger', async t => {
  const pdf = capturePdf(t);
  const { activity, calculation } = await add({ quantity: 3, unit: 'MWh' });
  assert.equal(calculation.normalizedQuantity, 3000);
  assert.equal((await Calculation.findOne({ activityId: activity._id })).emissions.value, 2025);
  assert.equal((await preview()).body.summary.total, 2025);
  assert.equal((await publish().expect(201)).body.passportData.summary.total, 2025);
  assert.equal(pdf().subarray(0, 5).toString(), '%PDF-');
});

test('control: a different organization cannot retrieve an activity', async () => {
  const { activity } = await add();
  const other = await Organization.create({ name: 'Other factory' });
  viewer.organizationId = other.id;
  await viewer.save();
  await read('get', '/activities/' + activity._id).expect(404);
});

for (const invalid of ['2026-00', '2026-13']) {
  test('API rejects impossible reporting period ' + invalid, async () => {
    await api('post', '/activities').send({ ...power, reportingPeriodKey: invalid }).expect(400);
  });
}

test('registration preserves explicitly zero capacity', async () => {
  const res = await request(app).post('/api/v1/auth/register').send({
    name: 'Fixture', companyName: 'Zero factory', email: randomUUID() + '@example.test',
    password: randomUUID(), monthlyCapacity: 0,
  }).expect(201);
  assert.equal(res.body.organization.production.monthlyCapacity, 0);
});

test('reported zero output cannot be replaced by rated capacity', async () => {
  await add();
  await api('put', '/organizations/me').send({ periodProduction: { period, unitsProduced: 0 } }).expect(200);
  const { body } = await api('get', '/calculations/intensity?period=' + period).expect(200);
  assert.deepEqual([body.unitsProduced, body.carbonIntensityKgPerUnit], [0, null]);
});

test('petrol vehicle entries use mobile combustion', async () => {
  const { activity } = await add({ activityType: 'fuel', fuelType: 'petrol', unit: 'litre' });
  assert.equal(activity.category, 'mobile_combustion');
});

test('diesel mass is rejected before entering the verified ledger', async () => {
  await api('post', '/activities').send({ ...power, activityType: 'fuel', fuelType: 'diesel', unit: 'kg' }).expect(400);
});

test('small purchases in grams cannot trigger a 500 kg steel measure', async () => {
  const { calculation } = await add({ activityType: 'purchased_material', materialType: 'steel', quantity: 500, unit: 'g' });
  assert.equal(calculation.normalizedQuantity, 0.5);
  const { body } = await generate();
  assert.deepEqual(body.map(r => r.code), []);
});

for (const status of ['rejected_invalid_input', 'pending_calculation', 'incomplete_missing_factor']) {
  test(status + ' cannot contribute to estimated diesel savings', async t => {
    await add();
    const bad = await rawActivity({ activityType: 'fuel', fuelType: 'diesel', quantity: 200,
      unit: status === 'rejected_invalid_input' ? 'kg' : 'litre', category: 'stationary_combustion' });
    await Calculation.create({ organizationId: org.id, activityId: bad.id, status, reportingPeriod: period,
      activityQuantity: bad.quantity, activityUnit: bad.unit });
    // Only the retry probe is offline. Scoring still uses the real FastAPI endpoint.
    t.mock.method(require('axios'), 'get', async () => ({ status: 503 }));
    const { body } = await generate();
    assert.ok(!body.some(r => r.code === 'DIESEL_GEN_REDUCTION'));
  });
}

test('changing non-steel spend leaves steel substitution savings unchanged', async () => {
  const material = { activityType: 'purchased_material', unit: 'kg', quantity: 100 };
  await add({ ...material, materialType: 'steel', costAmount: 5000 });
  const savings = async () => (await api('post', '/recommendations/simulate')
    .send({ period, materialSubstitutionPct: 100 }).expect(200)).body.monthlyCostSavingsInr;
  const baseline = await savings();
  await add({ ...material, materialType: 'plastic', costAmount: 95000 });
  assert.equal(await savings(), baseline);
});

test('historical recommendations use the same period factor as the ledger', async () => {
  const historical = '2023-10';
  await seedEmissionFactors([{ ...seed[0], code: 'TEST_GRID_2023', value: 0.5, reportingYear: 2023,
    validFrom: '2023-01-01', validTo: '2023-12-31' }]);
  const { calculation } = await add({ reportingPeriodKey: historical });
  assert.equal(calculation.emissionFactor.value, 0.5);
  const { body } = await api('post', '/recommendations/generate').send({ period: historical }).expect(200);
  const led = body.find(item => item.code === 'LED_RETROFIT');
  assert.equal(led.annualEmissionReduction, calculation.emissions.value * 12 * led.reductionFraction);
});

for (const status of ['suggested', 'dismissed', 'accepted', 'implemented']) {
  test('generation preserves previous month ' + status + ' records', async () => {
    await add();
    const old = await idea({ reportingPeriod: '2026-10', status });
    await generate();
    const saved = await Recommendation.findById(old.id);
    assert.equal(saved?.reportingPeriod, '2026-10');
    assert.equal(saved.status, status);
    assert.equal(saved.annualCostSavings, old.annualCostSavings);
  });
}

test('viewer recommendation reads cannot persist decisions or regenerate other periods', async () => {
  await add();
  const old = await idea({ reportingPeriod: '2026-10' });
  await read('get', '/recommendations?period=' + period).expect(200);
  const rows = await Recommendation.find({ organizationId: org.id });
  assert.deepEqual(rows.map(r => r.id), [old.id]);
});

test('public health probes never calculate a tenant ledger', async () => {
  const activity = await rawActivity();
  await request(app).get('/api/v1/health').expect(200);
  assert.equal(await Calculation.countDocuments({ activityId: activity.id }), 0);
});

test('viewer summary reads leave pending work to an authorized writer', async () => {
  const activity = await rawActivity();
  await read('get', '/calculations/summary?period=' + period).expect(200);
  assert.equal(await Calculation.countDocuments({ activityId: activity.id }), 0);
});

test('acceptance cannot book estimated expenditure as actual', async () => {
  const rec = await idea();
  const { body } = await change(rec.id, 'accepted').expect(200);
  assert.equal(body.investment.actualInvestment ?? 0, 0);
});

test('implementation preserves recorded spending and notes', async () => {
  const rec = await idea();
  await change(rec.id, 'in_progress', { actualInvestment: 31000, notes: 'Invoice confirmed' }).expect(200);
  const { body } = await change(rec.id, 'implemented').expect(200);
  assert.deepEqual([body.investment.actualInvestment, body.investment.notes], [31000, 'Invoice confirmed']);
});

test('dismissal cannot leave a planned investment active', async () => {
  const rec = await idea();
  await change(rec.id, 'accepted').expect(200);
  const res = await change(rec.id, 'dismissed');
  if ([400, 409, 422].includes(res.status)) return;
  assert.equal(res.status, 200);
  assert.equal(await Investment.countDocuments({ recommendationId: rec.id, status: 'planned' }), 0);
});

// An unreachable local calculation endpoint without sending traffic to any other process.
async function duringOutage(work) {
  const axios = require('axios');
  const { mock } = require('node:test');
  const unavailable = async () => { throw Object.assign(new Error('Test outage'), { code: 'ECONNREFUSED' }); };
  const health = mock.method(axios, 'get', unavailable);
  const client = mock.method(axios, 'create', () => ({ post: unavailable }));
  try { return await work(); } finally { client.mock.restore(); health.mock.restore(); }
}

test('uncomputed verified activity is visible in passport completeness during outages', async () => {
  const act = await rawActivity();
  const { body } = await duringOutage(preview);
  assert.ok(body.dataQuality.excludedRecords.some(row => row.activityId === act.id),
    'Verified activity absent from both the ledger and exclusions');
});

test('pending calculations are counted separately in passport quality', async () => {
  const { body } = await duringOutage(() => api('post', '/activities').send(power).expect(201));
  assert.equal(body.calculation.status, 'pending_calculation');
  const res = await duringOutage(preview);
  assert.equal(res.body.dataQuality.pendingCount, 1);
});

for (const kind of ['empty', 'pending']) {
  test('no active passport for an entirely ' + kind + ' period', async t => {
    capturePdf(t);
    if (kind === 'pending') await duringOutage(() => api('post', '/activities').send(power).expect(201));
    const res = await duringOutage(publish);
    assert.ok([400, 404, 409, 422, 503].includes(res.status) || res.body.status === 'draft',
      'Publication returned HTTP ' + res.status + ' with status ' + res.body.status);
    assert.equal(await Report.countDocuments({ organizationId: org.id, status: 'active' }), 0);
  });
}

test('an actual zero material row is different from absent Scope 3 evidence', async () => {
  await add({ activityType: 'purchased_material', materialType: 'steel', quantity: 0, unit: 'kg' });
  const { body } = await preview();
  assert.equal(body.dataQuality.calculatedCount, 1);
  assert.ok(!body.disclosures.some(d => /No Scope 3 purchased material records were verified/i.test(d)));
});

test('a checked factor outside its validity is estimated, without changing its source verification', async () => {
  const { calculation, summary } = await add({ reportingPeriodKey: '2027-01' });
  assert.equal(calculation.dataQuality, 'estimated');
  assert.equal(calculation.emissionFactor.verificationStatus, 'verified');
  assert.equal(summary.hasUnverifiedFactors, false);
});

test('passport includes normalized operands for non-base units', async () => {
  await add({ quantity: 3, unit: 'MWh' });
  const [row] = (await preview()).body.activityRows;
  assert.deepEqual([row.normalizedQuantity, row.normalizedUnit], [3000, 'kWh']);
});

test('fallback diesel precision matches Python', async () => {
  const { calculation } = await add({ activityType: 'fuel', fuelType: 'diesel', quantity: 1, unit: 'litre' });
  await duringOutage(() => recalculatePeriod(org.id, period, { recalculate: true, fallbackToLocal: true }));
  const fallback = await Calculation.findById(calculation._id);
  assert.equal(fallback.emissions.value, calculation.emissions.value);
});

test('fallback factor selection prefers an earlier year over a future year like Python', async () => {
  const base = { ...seed[0], subType: 'isolated_grid' };
  await seedEmissionFactors([2022, 2025].map(year => ({ ...base, code: 'TEST_YEAR_' + year,
    reportingYear: year, validFrom: year + '-01-01', validTo: year + '-12-31' })));
  const { calculation } = await add({ subType: base.subType, reportingPeriodKey: '2024-04' });
  assert.equal(calculation.emissionFactor.reportingYear, 2022);
  await duringOutage(() => recalculatePeriod(org.id, '2024-04', { recalculate: true, fallbackToLocal: true }));
  assert.equal((await Calculation.findById(calculation._id)).emissionFactor.reportingYear, 2022);
});

for (const [key, value] of Object.entries({ dataQuality: 'estimated', validFrom: '2026-02-01',
  validTo: '2026-06-30', subType: 'changed_grid' })) {
  test('factor revision recognizes a change to ' + key, async () => {
    const base = { ...seed[0], code: 'TEST_CHANGE_' + key, subType: 'test_' + key.toLowerCase() };
    await seedEmissionFactors([base]);
    await seedEmissionFactors([{ ...base, [key]: value }]);
    const rows = await EmissionFactor.find({ code: base.code }).sort({ version: 1 });
    assert.deepEqual(rows.map(r => r.status), ['superseded', 'active']);
  });
}

test('factor revision recognizes coherent verificationStatus/sourceStatus change and rejects conflicting aliases (H38/H39)', async () => {
  const base = { ...seed[0], code: 'TEST_CHANGE_verification', subType: 'test_verification' };
  const conflict = { ...base, code: 'TEST_CONFLICT_verification', subType: 'test_conflict_ver' };
  await seedEmissionFactors([base, conflict]);
  await seedEmissionFactors([{ ...base, verificationStatus: 'TODO_VERIFY', sourceStatus: 'TODO_VERIFY' }]);
  await assert.rejects(
    seedEmissionFactors([{ ...conflict, sourceStatus: 'TODO_VERIFY' }]),
    /status|verification/i
  );
  const rows = await EmissionFactor.find({ code: base.code }).sort({ version: 1 });
  assert.deepEqual(
    rows.map(r => [r.status, r.verificationStatus, r.sourceStatus]),
    [['superseded', 'verified', 'verified'], ['active', 'TODO_VERIFY', 'TODO_VERIFY']]
  );
  const conflictActive = await EmissionFactor.findOne({ code: conflict.code, status: 'active' });
  assert.equal(conflictActive.sourceStatus, conflictActive.verificationStatus);
});

test('invalid electricity Scope 1 revision is rejected and preserves Scope 2 active factor (H43)', async () => {
  const base = { ...seed[0], code: 'TEST_SCOPE_electricity', subType: 'test_scope_elec' };
  await seedEmissionFactors([base]);
  await assert.rejects(seedEmissionFactors([{ ...base, scope: 1 }]), /scope/i);
  const rows = await EmissionFactor.find({ code: base.code });
  assert.deepEqual(rows.map(r => [r.status, r.scope]), [['active', 2]]);
});

test('factor revision preserves existing active version when only reportingYear changes', async () => {
  const base = { ...seed[0], code: 'TEST_CHANGE_reportingYear', subType: 'test_reportingyear' };
  await seedEmissionFactors([base]);
  await seedEmissionFactors([{ ...base, reportingYear: 2025 }]);
  const rows = await EmissionFactor.find({ code: base.code }).sort({ version: 1 });
  assert.deepEqual(rows.map(r => r.status), ['active']);
});

test('zero factors rejected by Python cannot enter the active registry unchecked', async () => {
  const candidate = new EmissionFactor({ ...seed[0], code: 'TEST_ZERO', value: 0 });
  await assert.rejects(candidate.validate(), { name: 'ValidationError' });
});

test('forced recalculation retains the original factor snapshot for audit', async () => {
  const base = { ...seed[0], code: 'TEST_HISTORY', subType: 'history_grid' };
  await seedEmissionFactors([base]);
  const { calculation } = await add({ subType: base.subType });
  await seedEmissionFactors([{ ...base, value: 0.4 }]);
  await recalculatePeriod(org.id, period, { recalculate: true });
  const rows = await Calculation.find({ activityId: calculation.activityId }).lean();
  const snapshots = rows.flatMap(r => [r, ...(r.revisions || [])]).map(r => r.emissionFactor?.value);
  assert.ok(snapshots.includes(base.value) && snapshots.includes(0.4), 'Available versions: ' + snapshots);
});

for (const state of ['uploaded', 'processing']) {
  test('cannot confirm a document still ' + state, async () => {
    const doc = await document({ processingStatus: state });
    const result = await confirm(doc);
    assert.ok([400, 409, 422].includes(result.status), 'HTTP ' + result.status);
    assert.equal(await Activity.countDocuments({ documentId: doc.id }), 0);
  });
}

test('duplicate override requires an explicit boolean true', async () => {
  const doc = await document({ isDuplicate: true });
  const result = await confirm(doc, { allowDuplicate: 'false' });
  assert.ok([400, 409, 422].includes(result.status), 'HTTP ' + result.status);
});

// Synchronize the two reads so each race is independent of MongoDB scheduling.
function synchronizeReads(t, Model, method) {
  const original = Model[method];
  let reads = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const timeout = setTimeout(release, 2000);
  t.after(() => clearTimeout(timeout));
  t.mock.method(Model, method, function (...args) {
    const query = original.apply(this, args);
    const exec = query.exec;
    query.exec = async function (...params) {
      const result = await exec.apply(this, params);
      if (++reads === 2) release();
      await gate;
      return result;
    };
    return query;
  });
}

test('two simultaneous confirmations can create only one ledger entry', async t => {
  const doc = await document();
  synchronizeReads(t, Document, 'findOne');
  const responses = await Promise.all([confirm(doc), confirm(doc)]);
  assert.ok(responses.some(r => r.status === 200));
  assert.equal(await Activity.countDocuments({ documentId: doc.id }), 1);
});

test('concurrent manual submissions cannot double count a single invoice', async t => {
  synchronizeReads(t, Activity, 'findOne');
  const submit = () => api('post', '/activities').send({ ...power, invoiceNumber: 'FIXTURE-1' });
  const results = await Promise.all([submit(), submit()]);
  assert.ok(results.some(r => r.status === 201));
  assert.equal(await Activity.countDocuments({ organizationId: org.id, invoiceNumber: 'FIXTURE-1' }), 1);
});

async function newSession() {
  const res = await request(app).post('/api/v1/auth/register').send({
    name: 'Fixture', companyName: 'Session test', email: randomUUID() + '@example.test', password: randomUUID(),
  }).expect(201);
  return res.body;
}

test('a refresh credential can be consumed only once under concurrency', async t => {
  const { refreshToken } = await newSession();
  synchronizeReads(t, User, 'findById');
  const refresh = () => request(app).post('/api/v1/auth/refresh').send({ refreshToken });
  const results = await Promise.all([refresh(), refresh()]);
  assert.deepEqual(results.map(r => r.status).sort(), [200, 401]);
});

test('signed-out access credentials cannot reopen the session', async () => {
  const { accessToken } = await newSession();
  const header = 'Bearer ' + accessToken;
  await request(app).post('/api/v1/auth/logout').set('Authorization', header).expect(200);
  const res = await request(app).get('/api/v1/auth/me').set('Authorization', header);
  assert.equal(res.status, 401);
});

test('active passport uniqueness under concurrent generation', async t => {
  capturePdf(t);
  await add();
  // Both writers have superseded their predecessors before either inserts a replacement.
  const create = Report.create;
  let arrived = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const timeout = setTimeout(release, 2000);
  t.after(() => clearTimeout(timeout));
  t.mock.method(Report, 'create', async function (...args) {
    if (++arrived === 2) release();
    await gate;
    return create.apply(this, args);
  });
  const results = await Promise.all([publish(), publish()]);
  assert.ok(results.some(r => r.status === 201));
  assert.equal(await Report.countDocuments({ organizationId: org.id, reportingPeriod: period, status: 'active' }), 1);
});

test('passport PDF renders the roadmap payback interval it describes', async t => {
  capturePdf(t);
  const PDFDocument = require('pdfkit');
  const output = t.mock.method(PDFDocument.prototype, 'text');
  await add();
  await idea({ ranges: { paybackMonths: { p10: 17.1, p50: 42, p90: 63.9 } } });
  const { body } = await publish().expect(201);
  assert.equal(body.passportData.roadmap.items[0].ranges.paybackMonths.p10, 17.1);
  const lines = output.mock.calls.map(call => String(call.arguments[0])).join(' ');
  assert.ok(lines.includes('Lighting'));
  assert.ok(lines.includes('17.1') && lines.includes('63.9'), 'Only point estimates were printed');
});

test('passport separates UK geographic proxies from source-pending factors in preview and PDF', async t => {
  const pdf = capturePdf(t);
  const PDFDocument = require('pdfkit');
  const output = t.mock.method(PDFDocument.prototype, 'text');
  await add({ activityType: 'fuel', fuelType: 'diesel', quantity: 100, unit: 'litre' });
  await add({ activityType: 'fuel', fuelType: 'lpg', quantity: 100, unit: 'kg' });
  await add({ activityType: 'purchased_material', materialType: 'steel', quantity: 100, unit: 'kg' });
  await idea({ ranges: { paybackMonths: { p10: 17.1, p50: 42, p90: 63.9 } } });
  const { body } = await publish().expect(201);
  const disclosures = body.passportData.disclosures;
  const proxy = disclosures.find(d => d.startsWith('UK Secondary Factor Warning:'));
  const pending = disclosures.find(d => d.startsWith('Illustrative / Unverified Factor Warning:'));
  assert.match(proxy, /Diesel uses a UK DESNZ 2026 secondary factor as a geographic proxy for India/);
  assert.doesNotMatch(proxy, /LPG|steel|Liquid fuel/i);
  assert.match(pending, /IN_LPG_COMBUSTION_2026/);
  assert.match(pending, /MAT_STEEL_VIRGIN_2026/);
  const printed = output.mock.calls.map(call => String(call.arguments[0])).join(' ');
  assert.match(printed, /Diesel uses a UK \(DESNZ 2026\) secondary factor as a geographic proxy/);
  assert.match(printed, /LPG, Virgin steel use reference values whose sources are still pending verification/);
  assert.match(printed, /P10-P90: 17.1-63.9 mo/);
  assert.equal(pdf().subarray(0, 5).toString(), '%PDF-');
  // Check the actual PDF content streams as well as the renderer calls.
  const bytes = pdf();
  const raw = bytes.toString('latin1');
  const streams = /<<[\s\S]*?\/Length\s+(\d+)[\s\S]*?>>\r?\nstream\r?\n/g;
  const tokens = [];
  let stream;
  while ((stream = streams.exec(raw)) !== null) {
    const start = stream.index + stream[0].length;
    const data = bytes.subarray(start, start + Number(stream[1]));
    let decoded;
    try { decoded = require('node:zlib').inflateSync(data).toString('latin1'); }
    catch { decoded = data.toString('latin1'); }
    for (const op of decoded.match(/\[[^\]]*\]\s*TJ|\((?:\\.|[^\\()])*\)\s*Tj|<[0-9a-fA-F\s]+>\s*Tj/g) || []) {
      for (const token of op.match(/\((?:\\.|[^\\()])*\)|<[0-9a-fA-F\s]+>/g) || []) {
        tokens.push(token[0] === '<'
          ? Buffer.from(token.slice(1, -1).replace(/\s+/g, ''), 'hex').toString('latin1')
          : token.slice(1, -1).replace(/\\([()\\])/g, '$1'));
      }
    }
    streams.lastIndex = start + data.length;
  }
  const rendered = tokens.join('').replace(/\s+/g, ' ');
  assert.match(rendered, /Diesel uses a UK \(DESNZ 2026\) secondary factor as a geographic proxy/);
  assert.match(rendered, /sources are still pending verification/);
});

test('deleting a confirmed activity cannot strand verified evidence', async () => {
  const doc = await document();
  const res = await confirm(doc).expect(200);
  const deleted = await api('delete', '/activities/' + res.body.activity._id);
  if ([403, 409].includes(deleted.status)) return;
  assert.equal(deleted.status, 200);
  const evidence = await Document.findById(doc.id);
  assert.ok(!evidence.linkedActivityId && evidence.verificationStatus !== 'verified');
});

test('verified evidence cannot be overwritten by reprocessing', async () => {
  const doc = await document();
  await confirm(doc).expect(200);
  const res = await api('post', '/documents/' + doc.id + '/process');
  const evidence = await Document.findById(doc.id);
  assert.equal(evidence.processingStatus, 'completed');
  assert.ok([400, 409, 422].includes(res.status));
});

test('registration failure cannot leave an orphan organization', async t => {
  const companyName = randomUUID();
  failWrite(t, User, 'create');
  await request(app).post('/api/v1/auth/register').send({ name: 'Fixture', companyName,
    email: randomUUID() + '@example.test', password: randomUUID() }).expect(500);
  assert.equal(await Organization.countDocuments({ name: companyName }), 0);
});

test('failed activity creation does not leave a silently uncalculated entry', async t => {
  failWrite(t, Calculation, 'findOneAndUpdate');
  const res = await api('post', '/activities').send(power);
  assert.equal(res.status, 503);
  assert.equal(res.body.recoveryRequired, true);
  assert.ok(await Activity.findOne({ _id: res.body.activityId, organizationId: org.id }));
});

test('failed recalculation does not erase the last good result on edit', async t => {
  const { activity } = await add();
  failWrite(t, Calculation, 'findOneAndUpdate');
  await api('put', '/activities/' + activity._id).send({ quantity: 10 }).expect(500);
  const calc = await Calculation.findOne({ activityId: activity._id });
  assert.equal(calc?.emissions.value, 2025);
  assert.equal((await Activity.findById(activity._id)).quantity, 3000);
});

test('failed evidence linkage cannot create an unlinked activity', async t => {
  const doc = await document();
  const stub = t.mock.method(Document, 'findOneAndUpdate', async () => {
    throw new Error('Synthetic storage failure');
  });
  await confirm(doc).expect(500);
  assert.equal(await Activity.countDocuments({ documentId: doc.id }), 0);
  const unlinkedDoc = await Document.findById(doc.id).lean();
  assert.equal(unlinkedDoc.linkedActivityId, null);
  assert.equal(unlinkedDoc.verificationStatus, 'pending');

  stub.mock.restore();
  const retried = await confirm(doc).expect(200);
  assert.equal(retried.body.document.verificationStatus, 'verified');
  assert.equal(String(retried.body.document.linkedActivityId), String(retried.body.activity._id));
  assert.equal(await Activity.countDocuments({ documentId: doc.id }), 1);
});

test('failed investment write preserves the previous decision', async t => {
  const rec = await idea();
  failWrite(t, Investment, 'findOneAndUpdate');
  await change(rec.id, 'accepted').expect(500);
  assert.equal((await Recommendation.findById(rec.id)).status, 'suggested');
});

test('failed factor replacement leaves an active version', async t => {
  const base = { ...seed[0], code: 'TEST_FAILURE', subType: 'test_failure' };
  await seedEmissionFactors([base]);
  failWrite(t, EmissionFactor, 'create');
  await assert.rejects(seedEmissionFactors([{ ...base, value: 0.4 }]), /Synthetic storage/);
  assert.equal(await EmissionFactor.countDocuments({ code: base.code, status: 'active' }), 1);
});

test('failed report replacement preserves the previous active passport', async t => {
  capturePdf(t);
  await add();
  const existing = (await publish().expect(201)).body;
  failWrite(t, Report, 'create');
  const failure = await publish().expect(503);
  assert.equal(failure.body.recoveryRequired, true);
  assert.equal((await Report.findById(existing._id)).status, 'active');
});

async function sharedReport(t) {
  capturePdf(t);
  const doc = await document();
  await confirm(doc).expect(200);
  const report = (await publish().expect(201)).body;
  const share = (await api('post', '/reports/' + report._id + '/share').expect(201)).body;
  return { report, share };
}

test('viewer cannot obtain raw sharing credentials', async t => {
  const { report, share } = await sharedReport(t);
  const res = await read('get', '/reports/' + report._id + '/shares');
  assert.ok([200, 403].includes(res.status));
  assert.ok(!res.text.includes(share.token), 'Viewer received the buyer credential');
});

test('sharing credentials are not stored verbatim', async t => {
  const { share } = await sharedReport(t);
  assert.equal(await PassportLink.countDocuments({ token: share.token }), 0);
});

test('public passport omits private invoice identifiers and original filenames by default', async t => {
  const { share } = await sharedReport(t);
  const res = await request(app).get('/api/v1' + share.sharePath).expect(200);
  assert.ok(!['INV-PRIVATE', 'private.pdf', 'Synthetic Vendor'].some(value => res.text.includes(value)),
    'Unredacted evidence returned in public JSON');
});

test('superseded links stop working or explicitly identify outdated results', async t => {
  const { share } = await sharedReport(t);
  await publish().expect(201);
  const res = await request(app).get('/api/v1' + share.sharePath);
  assert.ok([404, 410].includes(res.status) || (res.status === 200 && res.body.status === 'superseded'),
    'Superseded passport presented as current');
});

test('unrecognized member roles cannot grant manager privileges', async () => {
  const res = await api('post', '/organizations/me/members').send({
    name: 'Member', email: randomUUID() + '@example.test', password: randomUUID(), role: 'typo',
  });
  assert.ok([400, 422].includes(res.status) || res.body.role === 'viewer', 'Assigned role: ' + res.body.role);
});

test('viewer document list does not return raw invoice text', async () => {
  await document({ rawText: 'Confidential account details' });
  const res = await read('get', '/documents');
  assert.ok([200, 403].includes(res.status));
  assert.ok(!res.text.includes('Confidential account details'));
});

test('internal storage errors are not reflected to clients', async t => {
  failWrite(t, Activity, 'create');
  const res = await api('post', '/activities').send(power).expect(500);
  assert.ok(!res.text.includes('Synthetic storage failure'));
});

test('a failed ledger audit write cannot be silently acknowledged as fully successful', async t => {
  const AuditLog = require('../src/models/AuditLog');
  failWrite(t, AuditLog, 'create');
  const res = await api('post', '/activities').send(power);
  assert.ok(res.status >= 400 || res.body.auditPending || res.body.warning,
    'The write succeeded without a persisted audit entry or warning');
});

test('scoring preserves which emergency factor was used when the registry is missing one', async t => {
  await add();
  // Simulate an unavailable grid factor after a successful ledger calculation.
  const find = EmissionFactor.find;
  t.mock.method(EmissionFactor, 'find', function (filter, ...args) {
    return find.call(this, { ...filter, activityType: { $ne: 'electricity' } }, ...args);
  });
  const { body } = await generate();
  const led = body.find(r => r.code === 'LED_RETROFIT');
  if (!led) return; // Withholding the affected measure is also safe.
  const saved = await Recommendation.findById(led._id).lean();
  assert.ok(JSON.stringify(saved).includes('gridKgPerKwh'),
    'Persisted recommendation lost the missing grid factor disclosure');
});

test('an omitted invoice price is disclosed when falling back to an illustrative tariff', async () => {
  await add({ costAmount: 0 });
  const { body } = await generate();
  const led = body.find(r => r.code === 'LED_RETROFIT');
  assert.ok(led && led.annualCostSavings > 0);
  assert.ok(/tariff|electricity price|per kWh/i.test(JSON.stringify(led.assumptionDetails)),
    'The price used for projected savings was not disclosed');
});

test('concurrent generation stores at most one recommendation per measure and period', async t => {
  await add();
  const remove = Recommendation.deleteMany;
  let arrived = 0, release;
  const gate = new Promise(resolve => { release = resolve; });
  const timeout = setTimeout(release, 2000);
  t.after(() => clearTimeout(timeout));
  t.mock.method(Recommendation, 'deleteMany', async function (...args) {
    const result = await remove.apply(this, args);
    if (++arrived === 2) release();
    await gate;
    return result;
  });
  const requests = await Promise.all([0, 1].map(() => api('post', '/recommendations/generate').send({ period })));
  assert.ok(requests.some(r => r.status === 200));
  const rows = await Recommendation.find({ organizationId: org.id, reportingPeriod: period });
  assert.ok(rows.length > 0);
  assert.equal(rows.length, new Set(rows.map(r => r.code)).size);
});

test('access logs redact public passport credentials', async t => {
  const marker = 'synthetic-link-for-log-redaction';
  const original = process.stdout.write;
  const output = [];
  t.mock.method(process.stdout, 'write', function (chunk, ...rest) {
    if (typeof chunk === 'string' && chunk.includes('/passport/')) {
      output.push(chunk);
      return true;
    }
    return original.call(this, chunk, ...rest);
  });
  await request(app).get('/api/v1/passport/' + marker).expect(404);
  assert.ok(!output.join('').includes(marker), 'Access log included the full share path');
});

test('an upload with a PDF label and plain text contents is rejected', async t => {
  // Simulate disk storage without creating an upload file.
  const fs = require('node:fs');
  const { Writable } = require('node:stream');
  const path = require('node:path');
  const chunks = [];
  const original = fs.readFileSync;
  t.mock.method(fs, 'createWriteStream', () => new Writable({
    write(chunk, encoding, done) { chunks.push(chunk); this.bytesWritten = Buffer.concat(chunks).length; done(); },
  }));
  t.mock.method(fs, 'readFileSync', function (file, ...args) {
    if (typeof file === 'string' && path.dirname(file) === path.resolve(__dirname, '../uploads')) {
      return Buffer.concat(chunks);
    }
    return original.call(this, file, ...args);
  });
  const res = await api('post', '/documents/upload').attach('file', Buffer.from('Invoice text only'),
    { filename: 'fixture.pdf', contentType: 'application/pdf' });
  assert.ok([400, 415, 422].includes(res.status), 'HTTP ' + res.status);
  assert.equal(await Document.countDocuments({ organizationId: org.id }), 0);
});
