const { normalizeInvoiceNumber } = require('../utils/validation');
const IDENTITY_FIELDS = ['invoiceNumber', 'normalizedInvoiceNumber', 'allowDuplicate'];
const SCOPE_FIELDS = ['organizationId', 'reportingPeriodKey', 'activityType'];

function classifyIdentity(row, mongo = false) {
  const source = row.invoiceNumber;
  const normalized = row.normalizedInvoiceNumber;
  const types = mongo ? row._identityTypes : null;
  const localType = value => value === undefined ? 'missing' : value === null ? 'null'
    : Array.isArray(value) ? 'array' : typeof value === 'boolean' ? 'bool' : typeof value;
  const validType = (field, allowed) => allowed.includes(types ? types[field] : localType(row[field]));
  const reasons = [];
  if (!validType('invoiceNumber', ['string', 'null', 'missing'])) reasons.push('invalid_source_type');
  if (!validType('normalizedInvoiceNumber', ['string', 'null', 'missing'])) reasons.push('invalid_normalized_type');
  if (!validType('allowDuplicate', ['bool', 'missing'])) reasons.push('invalid_override_type');

  const sourceNorm = normalizeInvoiceNumber(source);
  const existingNorm = normalizeInvoiceNumber(normalized);
  if (sourceNorm && existingNorm && sourceNorm !== existingNorm) reasons.push('conflicting_identity');
  // A noncanonical normalized-only value needs review before an index can
  // safely rely on it. Its original value is retained.
  if (!sourceNorm && existingNorm && normalized !== existingNorm) reasons.push('noncanonical_legacy_identity');

  const patch = {};
  const desiredNorm = sourceNorm || existingNorm || null;
  if ((normalized ?? null) !== desiredNorm) patch.normalizedInvoiceNumber = desiredNorm;
  if (row.allowDuplicate === undefined) patch.allowDuplicate = false;
  // LocalModel validates every update through Activity's normalizer, which
  // derives the normalized value from invoiceNumber. Never let that erase
  // a normalized-only legacy identity.
  if (!types && !sourceNorm && existingNorm && Object.keys(patch).length) {
    reasons.push('local_normalized_only_requires_review');
  }
  return { reasons, patch, effectiveNorm: sourceNorm || existingNorm };
}

function mongoSnapshotFilter(row) {
  const checks = [];
  for (const field of [...IDENTITY_FIELDS, ...SCOPE_FIELDS]) {
    const type = row._identityTypes[field];
    checks.push({ $eq: [{ $type: '$' + field }, type] });
    if (type !== 'missing' && type !== 'null') {
      checks.push({ $eq: ['$' + field, { $literal: row[field] }] });
    }
  }
  // Raw collection access avoids Mongoose casting the original BSON values.
  return { _id: row._id, $expr: { $and: checks } };
}

module.exports = { classifyIdentity, mongoSnapshotFilter };
