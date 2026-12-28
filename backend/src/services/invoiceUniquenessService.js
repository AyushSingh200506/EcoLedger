const Activity = require('../models/Activity');
const { useExternalMongo } = require('../config/createModel');
const { classifyIdentity: classify, mongoSnapshotFilter } = require('./invoiceIdentity');
const classifyIdentity = row => classify(row, useExternalMongo());

const INVOICE_UNIQUE_INDEX_NAME = 'uniq_org_period_type_normalized_invoice';
const IDENTITY_FIELDS = ['invoiceNumber', 'normalizedInvoiceNumber', 'allowDuplicate'];
const SCOPE_FIELDS = ['organizationId', 'reportingPeriodKey', 'activityType'];
const MAX_RECLASSIFICATIONS = 3;

async function readRawActivities(id) {
  if (useExternalMongo()) {
    // Capture server-side BSON types as well as values. Driver deserialization
    // alone cannot distinguish every BSON numeric type or a missing field.
    return Activity.collection
      .aggregate([
        ...(id === undefined ? [] : [{ $match: { _id: id } }]),
        { $project: {
          _id: 1, organizationId: 1, reportingPeriodKey: 1, activityType: 1,
          invoiceNumber: 1, normalizedInvoiceNumber: 1, allowDuplicate: 1,
          _identityTypes: Object.fromEntries([...IDENTITY_FIELDS, ...SCOPE_FIELDS]
            .map(field => [field, { $type: '$' + field }])),
        } },
      ])
      .toArray();
  }
  return Activity.find(id === undefined ? {} : { _id: id }).lean();
}

function localSnapshotFilter(row) {
  const filter = { _id: row._id, __v: row.__v === undefined
    ? { $exists: false } : { $type: 'number', $in: [row.__v] } };
  for (const field of IDENTITY_FIELDS) {
    const value = row[field];
    if (value === undefined) filter[field] = { $exists: false };
    else if (value === null) filter[field] = { $exists: true, $in: [null] };
    else filter[field] = { $type: typeof value === 'boolean' ? 'bool' : 'string', $in: [value] };
  }
  return filter;
}

function identityReviewError(reviews) {
  const err = new Error(`Invoice identity requires review for ${reviews.length} activity record(s).`);
  err.code = 'LEGACY_INVOICE_IDENTITY_REVIEW_REQUIRED';
  err.reviews = reviews;
  return err;
}

/**
 * Read-only preflight that scans persisted Activity records for unresolved
 * normalized invoice collisions across (organizationId, reportingPeriodKey, activityType, normalizedInvoiceNumber).
 * Intentional overrides (allowDuplicate === true) are excluded; missing allowDuplicate is treated as false.
 */
async function checkLegacyInvoiceDuplicates() {
  const rows = await readRawActivities();
  const groups = new Map();
  const reviews = [];
  let pendingCount = 0;

  for (const row of rows) {
    const identity = classifyIdentity(row);
    if (identity.reasons.length) reviews.push({ activityId: String(row._id), reasons: identity.reasons });
    else if (Object.keys(identity.patch).length) pendingCount++;
    if (row.allowDuplicate === true) continue;
    const normInv = identity.effectiveNorm;
    if (!normInv) continue;

    const key = [
      String(row.organizationId || ''),
      String(row.reportingPeriodKey || ''),
      String(row.activityType || ''),
      normInv,
    ].join('|');

    if (!groups.has(key)) {
      groups.set(key, []);
    }
    groups.get(key).push({ row, normInv });
  }

  const conflicts = [];
  for (const entries of groups.values()) {
    if (entries.length < 2) continue;
    const first = entries[0].row;
    conflicts.push({
      organizationId: String(first.organizationId || ''),
      reportingPeriodKey: String(first.reportingPeriodKey || ''),
      activityType: String(first.activityType || ''),
      normalizedInvoiceNumber: entries[0].normInv,
      count: entries.length,
      activityIds: entries.map((e) => String(e.row._id)),
      rawInvoiceNumbers: entries.map((e) => e.row.invoiceNumber ?? null),
      recommendedAction:
        'Remove accidental duplicates or explicitly set allowDuplicate: true on intentional overrides before creating the unique index.',
    });
  }

  return {
    ok: conflicts.length === 0 && reviews.length === 0,
    conflictCount: conflicts.length,
    totalScanned: rows.length,
    conflicts,
    reviewCount: reviews.length,
    reviews,
    pendingCount,
  };
}

/**
 * Run the read-only preflight before backfilling missing normalization fields (never setting allowDuplicate: true)
 * and creating the Activity partial unique index on MongoDB.
 */
async function prepareInvoiceUniquenessIndex({ createIndex = true } = {}) {
  const preflight = await checkLegacyInvoiceDuplicates();
  if (!preflight.ok) {
    if (preflight.reviewCount && !preflight.conflictCount) throw identityReviewError(preflight.reviews);
    const preview = preflight.conflicts
      .slice(0, 5)
      .map(
        (c) =>
          `${c.organizationId}/${c.reportingPeriodKey}/${c.activityType}/${c.normalizedInvoiceNumber} (${c.count} rows: ${c.activityIds.join(', ')})`
      )
      .join('; ');
    const err = new Error(
      `Cannot create invoice uniqueness index: found ${preflight.conflictCount} unresolved duplicate group(s). ${preview}`
    );
    err.code = 'LEGACY_DUPLICATE_INVOICES_FOUND';
    err.report = preflight;
    throw err;
  }

  // Each write is conditional on the exact snapshot. Reclassify a changed
  // record instead of applying its old patch.
  const rows = await readRawActivities();
  const mongo = useExternalMongo();
  for (let row of rows) {
    let completed = false;
    for (let attempt = 0; attempt <= MAX_RECLASSIFICATIONS; attempt += 1) {
      const identity = classifyIdentity(row);
      if (identity.reasons.length) {
        throw identityReviewError([{ activityId: String(row._id), reasons: identity.reasons }]);
      }
      if (!Object.keys(identity.patch).length) { completed = true; break; }
      const updated = mongo
        ? await Activity.collection.updateOne(mongoSnapshotFilter(row), { $set: identity.patch })
        : await Activity.findOneAndUpdate(localSnapshotFilter(row), { $set: identity.patch }, { new: true });
      if (mongo ? updated.matchedCount === 1 : Boolean(updated)) { completed = true; break; }
      const [current] = await readRawActivities(row._id);
      if (!current) { completed = true; break; } // Deleted concurrently.
      row = current;
    }
    if (!completed) {
      const error = new Error('Activity identity changed repeatedly during invoice normalization.');
      error.code = 'LEGACY_INVOICE_IDENTITY_CHANGED';
      throw error;
    }
  }

  // Changes since the first scan can introduce a new collision or review
  // item. Never build the unique index on the strength of a stale scan.
  const finalCheck = await checkLegacyInvoiceDuplicates();
  if (!finalCheck.ok) {
    if (finalCheck.reviewCount) throw identityReviewError(finalCheck.reviews);
    const error = new Error('Invoice duplicates appeared during normalization.');
    error.code = 'LEGACY_DUPLICATE_INVOICES_FOUND';
    error.report = finalCheck;
    throw error;
  }
  if (finalCheck.pendingCount) {
    const error = new Error('New or changed activities still require invoice normalization. Retry the migration.');
    error.code = 'LEGACY_INVOICE_IDENTITY_CHANGED';
    throw error;
  }

  if (createIndex && useExternalMongo()) {
    await Activity.createIndexes();
  }

  return {
    ok: true,
    preflight,
    indexCreated: Boolean(createIndex && useExternalMongo()),
  };
}

module.exports = {
  INVOICE_UNIQUE_INDEX_NAME,
  classifyIdentity,
  mongoSnapshotFilter,
  checkLegacyInvoiceDuplicates,
  prepareInvoiceUniquenessIndex,
};
