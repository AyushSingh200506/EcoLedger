// Runtime indexes, including schema query indexes. Provisioned only by the
// explicit migration, never by Mongoose startup.
const definitions = [
  ['activities', { organizationId: 1, reportingPeriodKey: 1, activityType: 1, normalizedInvoiceNumber: 1 },
    { name: 'uniq_org_period_type_normalized_invoice', unique: true,
      partialFilterExpression: { normalizedInvoiceNumber: { $type: 'string' }, allowDuplicate: false } }],
  ['calculations', { organizationId: 1, activityId: 1 }, { unique: true }],
  ['documents', { organizationId: 1, 'file.fileHash': 1 }, { unique: true, partialFilterExpression: { isDuplicate: false } }],
  ['emissionfactors', { code: 1, version: 1 }, { unique: true }],
  ['emissionfactors', { code: 1 }, { name: 'uniq_active_emission_factor_code', unique: true, partialFilterExpression: { status: 'active' } }],
  ['investments', { organizationId: 1, recommendationId: 1 }, { unique: true }],
  ['passportlinks', { token: 1 }, { unique: true }],
  ['recommendations', { organizationId: 1, reportingPeriod: 1, code: 1 }, { unique: true }],
  ['reports', { organizationId: 1, reportingPeriod: 1 }, { unique: true, partialFilterExpression: { status: 'active' } }],
  ['users', { email: 1 }, { unique: true }],
  ['activities', { organizationId: 1 }, {}],
  ['activities', { reportingPeriodKey: 1 }, {}],
  ['activities', { organizationId: 1, reportingPeriodKey: -1, createdAt: -1 }, {}],
  ['auditlogs', { organizationId: 1 }, {}],
  ['auditlogs', { organizationId: 1, timestamp: -1 }, {}],
  ['calculations', { organizationId: 1 }, {}],
  ['calculations', { activityId: 1 }, {}],
  ['calculations', { reportingPeriod: 1 }, {}],
  ['calculations', { organizationId: 1, reportingPeriod: 1, status: 1 }, {}],
  ['documents', { organizationId: 1 }, {}],
  ['documents', { organizationId: 1, createdAt: -1 }, {}],
  ['emissionfactors', { code: 1 }, {}],
  ['emissionfactors', { status: 1, activityType: 1, subType: 1 }, {}],
  ['investments', { organizationId: 1 }, {}],
  ['passportlinks', { organizationId: 1 }, {}],
  ['passportlinks', { reportId: 1 }, {}],
  ['passportlinks', { organizationId: 1, reportId: 1 }, {}],
  ['recommendations', { organizationId: 1 }, {}],
  ['recommendations', { organizationId: 1, reportingPeriod: 1, priorityScore: -1 }, {}],
  ['recommendations', { organizationId: 1, code: 1 }, {}],
  ['reports', { organizationId: 1 }, {}],
  ['reports', { status: 1 }, {}],
  ['reports', { organizationId: 1, reportingPeriod: 1, status: 1 }, {}],
  ['reports', { organizationId: 1, generatedAt: -1 }, {}],
  ['users', { organizationId: 1 }, {}],
];
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
function matches(index, key, options) {
  return same(index.key, key) && (index.unique === true) === (options.unique === true) &&
    !index.sparse && !index.hidden &&
    (index.collation == null || index.collation.locale === 'simple') &&
    index.expireAfterSeconds == null &&
    (!options.name || index.name === options.name) &&
    same(index.partialFilterExpression || null, options.partialFilterExpression || null);
}
async function verifyRequiredIndexes(db) {
  const byCollection = new Map();
  for (const [name, key, options] of definitions) {
    if (!byCollection.has(name)) {
      try { byCollection.set(name, await db.collection(name).listIndexes().toArray()); }
      catch (error) { if (error.code === 26) return false; throw error; }
    }
    if (!byCollection.get(name).some(index => matches(index, key, options))) return false;
  }
  return true;
}
async function createRequiredIndexes(db) {
  const existing = new Map();
  for (const [name, key, options] of definitions) {
    if (!existing.has(name)) {
      try { existing.set(name, await db.collection(name).listIndexes().toArray()); }
      catch (error) { if (error.code === 26) existing.set(name, []); else throw error; }
    }
    if (existing.get(name).some(index => matches(index, key, options))) continue;
    await db.collection(name).createIndex(key, { ...options, writeConcern: { w: 'majority', j: true } });
    existing.set(name, await db.collection(name).listIndexes().toArray());
  }
}
module.exports = { verifyRequiredIndexes, createRequiredIndexes };
