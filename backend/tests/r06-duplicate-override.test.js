// Focused R06 coverage uses in-memory models and never persists test data.
const { test, before } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');

Object.assign(process.env, {
  NODE_ENV: 'test', USE_IN_MEMORY_DB: 'true', DISABLE_DB_PERSIST: 'true',
  DISABLE_RATE_LIMIT: 'true', DEMO_MODE: 'false',
  JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
  JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
  INTERNAL_SERVICE_SECRET: randomBytes(32).toString('hex'),
});
delete process.env.MONGODB_URI;

const request = require('supertest');
const jwt = require('jsonwebtoken');
const calculationService = require('../src/services/calculationService');
calculationService.runCalculations = async () => ({ status: 'test' });
const app = require('../src/app');
const Organization = require('../src/models/Organization');
const User = require('../src/models/User');
const Activity = require('../src/models/Activity');
const Document = require('../src/models/Document');

let organization, owner, viewer, otherOwner;
async function member(org, role) {
  const user = await User.create({ organizationId: org._id, role, name: role,
    email: randomUUID() + '@example.test', passwordHash: 'unused' });
  return jwt.sign({ userId: String(user._id) }, process.env.JWT_ACCESS_SECRET);
}
before(async () => {
  organization = await Organization.create({ name: 'R06 test' });
  const other = await Organization.create({ name: 'R06 other' });
  owner = await member(organization, 'owner');
  viewer = await member(organization, 'viewer');
  otherOwner = await member(other, 'owner');
});

const omitted = Symbol('omitted');
const cases = [
  ['omitted', omitted, 409], ['false', false, 409], ['true', true, null],
  ['string true', 'true', 400], ['string false', 'false', 400], ['empty string', '', 400],
  ['number zero', 0, 400], ['number one', 1, 400], ['negative number', -1, 400],
  ['null', null, 400], ['empty array', [], 400], ['array true', [true], 400],
  ['empty object', {}, 400], ['object', { value: true }, 400],
];
const fields = invoiceNumber => ({ activityType: 'electricity', quantity: 12, unit: 'kWh',
  reportingPeriodKey: '2026-11', invoiceNumber });
const override = value => value === omitted ? {} : { allowDuplicate: value };
const api = (method, url, token = owner) => request(app)[method]('/api/v1' + url)
  .set('Authorization', 'Bearer ' + token);

async function seedInvoice() {
  const invoiceNumber = randomUUID();
  await Activity.create({ ...fields(invoiceNumber), organizationId: organization._id,
    category: 'purchased_electricity', sourceType: 'manual', verificationStatus: 'verified' });
  return invoiceNumber;
}
async function document(invoiceNumber, isDuplicate) {
  return Document.create({ organizationId: organization._id, verificationStatus: 'pending',
    processingStatus: 'completed', isDuplicate, uploadedBy: jwt.decode(owner).userId,
    extractedData: { invoiceNumber, activityType: 'electricity', unit: 'kWh', billingMonth: '2026-11' },
    file: { originalName: 'test.pdf', storageKey: randomUUID(), fileHash: randomUUID(), mimeType: 'application/pdf' } });
}
const countInvoice = invoiceNumber => Activity.countDocuments({ organizationId: organization._id, invoiceNumber });

for (const [label, value, expected] of cases) {
  test('manual duplicate override — ' + label, async () => {
    const invoice = await seedInvoice();
    const response = await api('post', '/activities').send({ ...fields(invoice), ...override(value) });
    assert.equal(response.status, expected ?? 201);
    assert.equal(await countInvoice(invoice), expected === null ? 2 : 1);
  });
  for (const isDuplicate of [false, true]) {
    test('document ' + (isDuplicate ? 'file' : 'invoice') + ' duplicate override — ' + label, async () => {
      const invoice = await seedInvoice();
      const doc = await document(invoice, isDuplicate);
      const response = await api('patch', '/documents/' + doc._id + '/confirm')
        .send({ ...fields(invoice), ...override(value) });
      assert.equal(response.status, expected ?? 200);
      assert.equal(await countInvoice(invoice), expected === null ? 2 : 1);
      const saved = await Document.findById(doc._id).lean();
      assert.equal(saved.verificationStatus, expected === null ? 'verified' : 'pending');
      if (expected !== null) assert.ok(!saved.linkedActivityId);
    });
  }
}

test('override does not bypass authorization or organization isolation', async () => {
  const invoice = await seedInvoice();
  const doc = await document(invoice, true);
  await api('post', '/activities', viewer).send({ ...fields(invoice), allowDuplicate: true }).expect(403);
  await api('patch', '/documents/' + doc._id + '/confirm', viewer)
    .send({ ...fields(invoice), allowDuplicate: true }).expect(403);
  await api('patch', '/documents/' + doc._id + '/confirm', otherOwner)
    .send({ ...fields(invoice), allowDuplicate: true }).expect(404);
  await api('post', '/activities', otherOwner).send({ ...fields(invoice) }).expect(201);
  assert.equal(await countInvoice(invoice), 1);
});

test('non-boolean overrides are rejected even without a duplicate', async () => {
  const invoice = randomUUID();
  const doc = await document(invoice, false);
  await api('post', '/activities').send({ ...fields(invoice), allowDuplicate: 'true' }).expect(400);
  await api('patch', '/documents/' + doc._id + '/confirm')
    .send({ ...fields(invoice), allowDuplicate: null }).expect(400);
  assert.equal(await countInvoice(invoice), 0);
});
