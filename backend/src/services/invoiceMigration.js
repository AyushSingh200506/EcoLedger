const fs = require('node:fs/promises');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { MongoClient } = require('mongoose').mongo;
const { classifyIdentity, mongoSnapshotFilter } = require('./invoiceIdentity');
const INVOICE_UNIQUE_INDEX_NAME = 'uniq_org_period_type_normalized_invoice';

const ID = 'invoice-identity-v1';
const KEY = { organizationId: 1, reportingPeriodKey: 1, activityType: 1, normalizedInvoiceNumber: 1 };
const OPTIONS = { name: INVOICE_UNIQUE_INDEX_NAME, unique: true,
  partialFilterExpression: { normalizedInvoiceNumber: { $type: 'string' }, allowDuplicate: false } };
const FIELDS = ['invoiceNumber', 'normalizedInvoiceNumber', 'allowDuplicate', 'organizationId', 'reportingPeriodKey', 'activityType'];
const now = () => new Date().toISOString();
const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const failure = code => Object.assign(new Error(code), { code });

function newRecord() {
  return { _id: ID, version: 1, revision: 0, state: 'running', phase: 'normalize',
    createdAt: now(), updatedAt: now(), processedCount: 0, conflictCount: 0,
    progress: { scanned: 0, lastId: null }, verification: { consistency: false, index: false } };
}

function indexValid(indexes) {
  return indexes.some(i => i.name === OPTIONS.name && i.unique === true &&
    equal(i.key, KEY) && equal(i.partialFilterExpression, OPTIONS.partialFilterExpression) &&
    !i.sparse && !i.hidden);
}

// Full scans are intentional. A persisted cursor is progress information, never
// permission to skip records after a crash or concurrent edit.
async function scan(store, onRow) {
  let scanned = 0, conflicts = 0, pending = 0;
  const groups = new Map();
  const reviewSamples = [];
  const review = (row, reasons) => {
    if (reviewSamples.length < 50) reviewSamples.push({ activityId: String(row._id), reasons });
  };
  for await (const row of store.rows()) {
    scanned++;
    const identity = classifyIdentity(row, store.mongo);
    if (identity.reasons.length) { conflicts++; review(row, identity.reasons); }
    if (Object.keys(identity.patch).length) pending++;
    if (identity.effectiveNorm && row.allowDuplicate !== true) {
      const key = JSON.stringify([String(row.organizationId || ''), row.reportingPeriodKey || '',
        row.activityType || '', identity.effectiveNorm]);
      const group = groups.get(key) || { count: 0, first: row };
      group.count++;
      if (group.count === 2) { review(group.first, ['duplicate_identity']); review(row, ['duplicate_identity']); }
      else if (group.count > 2) review(row, ['duplicate_identity']);
      groups.set(key, group);
    }
    if (onRow) await onRow(row, identity, scanned);
  }
  for (const group of groups.values()) if (group.count > 1) conflicts++;
  return { scanned, conflicts, pending, reviewSamples };
}

async function runInvoiceMigration(store, hooks = {}) {
  let record = await store.getRecord();
  if (record && (record.version !== 1 || record._id !== ID)) throw failure('UNSUPPORTED_MIGRATION_RECORD');
  if (store.owned && record?.state === 'completed') {
    const current = await scan(store);
    if (current.conflicts || current.pending) throw failure('COMPLETED_MIGRATION_DRIFT');
    if (await store.verifyIndex()) return record;
    // Permit provisioning newly required runtime indexes without rewriting data.
  }
  if (!record) { record = newRecord(); await store.saveRecord(record, null); }
  const save = async changes => {
    const next = { ...record, ...changes, revision: record.revision + 1, updatedAt: now() };
    await store.saveRecord(next, record.revision);
    record = next;
  };
  try {
    // Even a completed record is reverified; it is never treated as proof of current health.
    await save({ state: 'running', phase: 'normalize', completedAt: null, reviewSamples: [],
      verification: { consistency: false, index: false },
      progress: { scanned: 0, lastId: null }, errorCode: null });
    const preflight = await scan(store);
    await save({ conflictCount: preflight.conflicts, reviewSamples: preflight.reviewSamples });
    if (preflight.conflicts) throw failure('MANUAL_REVIEW_REQUIRED');
    const normalized = await scan(store, async (row, identity, scanned) => {
      if (identity.reasons.length) throw failure('IDENTITY_CHANGED');
      if (Object.keys(identity.patch).length) {
        const changed = await store.update(row, identity.patch);
        if (!changed) throw failure('IDENTITY_CHANGED');
        // A crash between the write and this checkpoint is safe: the next
        // full scan observes the already-normalized row.
        await save({ processedCount: record.processedCount + 1,
          progress: { scanned, lastId: String(row._id) } });
        if (hooks.afterUpdate) await hooks.afterUpdate(row);
      } else if (scanned % 100 === 0) {
        await save({ progress: { scanned, lastId: String(row._id) } });
      }
    });
    await save({ phase: 'index', progress: { scanned: normalized.scanned, lastId: null } });
    const check = await scan(store);
    if (check.conflicts || check.pending) {
      await save({ conflictCount: check.conflicts, reviewSamples: check.reviewSamples });
      throw failure('CONSISTENCY_CHECK_FAILED');
    }
    await save({ verification: { consistency: true, index: false }, conflictCount: 0 });
    await store.ensureIndex();
    await save({ phase: 'verify' });
    const final = await scan(store);
    const validIndex = await store.verifyIndex();
    if (final.conflicts || final.pending || !validIndex) {
      await save({ conflictCount: final.conflicts, reviewSamples: final.reviewSamples,
        verification: { consistency: !final.conflicts && !final.pending, index: validIndex } });
      throw failure('FINAL_VERIFICATION_FAILED');
    }
    await save({ state: 'completed', phase: 'complete', completedAt: now(),
      conflictCount: 0, verification: { consistency: true, index: true } });
    return record;
  } catch (error) {
    // If a checkpoint acknowledgement was lost, a stale revision must not
    // overwrite a newer record. Surface journal failures to the operator.
    try {
      await save({ state: 'recovery_required', completedAt: null,
        errorCode: ['MANUAL_REVIEW_REQUIRED', 'IDENTITY_CHANGED', 'CONSISTENCY_CHECK_FAILED',
          'FINAL_VERIFICATION_FAILED'].includes(error.code) ? error.code : 'STEP_FAILED' });
    } catch {
      throw failure('JOURNAL_RECOVERY_REQUIRED');
    }
    throw failure(record.errorCode);
  }
}

function mongoStore(db, ownership) {
  if (!ownership) throw failure('MIGRATION_OWNERSHIP_REQUIRED');
  const activities = db.collection('activities'), journal = db.collection('ecoledger_migrations');
  const writeConcern = { w: 'majority', j: true };
  const write = operation => ownership.write(operation);
  const opts = session => ({ session });
  return {
    mongo: true,
    owned: true,
    getRecord: () => journal.findOne({ _id: ID }),
    async saveRecord(record, revision) {
      return write(async session => {
        if (revision === null) { await journal.insertOne(record, opts(session)); return; }
        const result = await journal.replaceOne({ _id: ID, revision }, record, opts(session));
        if (result.matchedCount !== 1) throw failure('JOURNAL_CONFLICT');
      });
    },
    rows: () => activities.aggregate([{ $project: {
      _id: 1, ...Object.fromEntries(FIELDS.map(f => [f, 1])),
      _identityTypes: Object.fromEntries(FIELDS.map(f => [f, { $type: '$' + f }]))
    } }]),
    async update(row, patch) {
      return write(async session => {
        const result = await activities.updateOne(mongoSnapshotFilter(row), { $set: patch }, opts(session));
        return result.matchedCount === 1;
      });
    },
    ensureIndex: () => ownership.indexBuild(() => require('./requiredDatabaseIndexes').createRequiredIndexes(db)),
    verifyIndex: () => require('./requiredDatabaseIndexes').verifyRequiredIndexes(db),
  };
}

// Local mode requires exclusive offline ownership of the entire JSON file.
// The index declaration is a local marker, not a uniqueness constraint.
function localStore(file) {
  const read = async () => {
    const data = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    if (!data || Array.isArray(data) || typeof data !== 'object' ||
      (data.Activity !== undefined && !Array.isArray(data.Activity))) throw failure('INVALID_LOCAL_DATABASE');
    return data;
  };
  const write = async data => {
    const temp = path.join(path.dirname(file), '.' + path.basename(file) + '.' + randomUUID() + '.tmp');
    const handle = await fs.open(temp, 'wx', 0o600);
    try { await handle.writeFile(JSON.stringify(data, null, 2)); await handle.sync(); }
    finally { await handle.close(); }
    await fs.rename(temp, file);
  };
  return {
    mongo: false,
    getRecord: async () => (await read()).DatabaseMigration?.find(r => r._id === ID) || null,
    async saveRecord(record, revision) {
      const data = await read();
      const records = data.DatabaseMigration || [];
      const index = records.findIndex(r => r._id === ID);
      if ((revision === null && index !== -1) ||
          (revision !== null && (index === -1 || records[index].revision !== revision))) throw failure('JOURNAL_CONFLICT');
      if (index === -1) records.push(record); else records[index] = record;
      data.DatabaseMigration = records;
      await write(data);
    },
    rows: async function* () { yield* ((await read()).Activity || []); },
    async update(row, patch) {
      const data = await read();
      const current = (data.Activity || []).find(r => r._id === row._id);
      if (!current || !FIELDS.every(f => equal(current[f], row[f]))) return false;
      Object.assign(current, patch);
      await write(data);
      return true;
    },
    async ensureIndex() {
      const data = await read();
      const indexes = data.DatabaseMigrationIndex || [];
      data.DatabaseMigrationIndex = [...indexes.filter(i => i.name !== OPTIONS.name),
        { _id: OPTIONS.name, key: KEY, ...OPTIONS }];
      await write(data);
    },
    async verifyIndex() {
      const data = await read();
      return indexValid(data.DatabaseMigrationIndex || []);
    },
  };
}

module.exports = { ID, runInvoiceMigration, mongoStore, localStore };
