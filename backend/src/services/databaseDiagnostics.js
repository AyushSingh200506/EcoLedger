const path = require('node:path');
const fs = require('node:fs/promises');
const { MongoClient } = require('mongoose').mongo;
const { normalizeInvoiceNumber } = require('../utils/validation');

// Explicit names keep diagnostic output independent of arbitrary collection data.
const COLLECTIONS = {
  activities: 'Activity', auditlogs: 'AuditLog', calculations: 'Calculation',
  documents: 'Document', emissionfactors: 'EmissionFactor', investments: 'Investment',
  organizations: 'Organization', passportlinks: 'PassportLink',
  recommendations: 'Recommendation', reports: 'Report', users: 'User',
};
const INVOICE_KEY = { organizationId: 1, reportingPeriodKey: 1, activityType: 1, normalizedInvoiceNumber: 1 };
const INVOICE_INDEX = 'uniq_org_period_type_normalized_invoice';
const SAFE_INDEX_FIELDS = new Set([
  '_id', 'organizationId', 'reportingPeriodKey', 'activityType', 'normalizedInvoiceNumber',
  'allowDuplicate', 'activityId', 'reportingPeriod', 'status', 'code', 'version', 'email',
  'createdAt', 'generatedAt', 'userId', 'timestamp', 'reportId', 'token', 'file.fileHash',
  'isDuplicate', 'recommendationId', 'priorityScore', 'subType',
]);

class DiagnosticError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

function summarizeIndex(index) {
  const keys = Object.entries(index.key || {}).map(([field, direction]) => ({
    field: SAFE_INDEX_FIELDS.has(field) ? field : '[other]',
    direction: [1, -1, 'text', 'hashed', '2dsphere'].includes(direction) ? direction : '[other]',
  }));
  const partial = index.partialFilterExpression;
  const partialFilter = partial ? {
    normalizedInvoiceNumber: partial.normalizedInvoiceNumber?.$type === 'string' ? { $type: 'string' } : undefined,
    allowDuplicate: partial.allowDuplicate === false ? false : undefined,
    isDuplicate: partial.isDuplicate === false ? false : undefined,
    status: partial.status === 'active' ? 'active' : undefined,
    otherConditions: Object.keys(partial).some(key =>
      !['normalizedInvoiceNumber', 'allowDuplicate', 'isDuplicate', 'status'].includes(key)),
  } : null;
  return {
    name: [INVOICE_INDEX, '_id_'].includes(index.name) ? index.name : '[other]',
    keys, unique: index.unique === true, sparse: index.sparse === true, partialFilter,
  };
}

function hasInvoiceIndex(indexes) {
  return indexes.some(index => index.name === INVOICE_INDEX && index.unique === true &&
    JSON.stringify(index.key) === JSON.stringify(INVOICE_KEY) &&
    index.partialFilterExpression?.normalizedInvoiceNumber?.$type === 'string' &&
    index.partialFilterExpression?.allowDuplicate === false &&
    Object.keys(index.partialFilterExpression).length === 2);
}

async function inspectInvoices(rows) {
  const groups = new Map();
  const result = { scanned: 0, invalidIdentities: 0, pendingNormalization: 0, duplicateGroups: 0 };
  for await (const row of rows) {
    result.scanned++;
    const source = normalizeInvoiceNumber(row.invoiceNumber);
    const normalized = normalizeInvoiceNumber(row.normalizedInvoiceNumber);
    const invalid = (row.invoiceNumber != null && typeof row.invoiceNumber !== 'string') ||
      (row.normalizedInvoiceNumber != null && typeof row.normalizedInvoiceNumber !== 'string') ||
      (row.allowDuplicate !== undefined && typeof row.allowDuplicate !== 'boolean') ||
      (source && normalized && source !== normalized) ||
      (!source && normalized && row.normalizedInvoiceNumber !== normalized);
    if (invalid) result.invalidIdentities++;
    else if ((row.normalizedInvoiceNumber ?? null) !== (source || normalized || null) ||
      row.allowDuplicate === undefined) result.pendingNormalization++;
    const identity = source || normalized;
    if (!identity || row.allowDuplicate === true) continue;
    // Keys stay in memory and are never included in diagnostic output.
    const key = JSON.stringify([String(row.organizationId || ''), row.reportingPeriodKey || '',
      row.activityType || '', identity]);
    groups.set(key, (groups.get(key) || 0) + 1);
  }
  for (const count of groups.values()) if (count > 1) result.duplicateGroups++;
  return result;
}

function invoicesClean(result) {
  return !result.invalidIdentities && !result.pendingNormalization && !result.duplicateGroups;
}

async function assertReadRole(client, database) {
  const status = await client.db('admin').command({ connectionStatus: 1, showPrivileges: false });
  const users = status.authInfo?.authenticatedUsers;
  const roles = status.authInfo?.authenticatedUserRoles;
  // Require precisely the built-in read role on the selected database.
  if (!Array.isArray(users) || users.length !== 1 || !Array.isArray(roles) ||
      roles.length !== 1 || roles[0].role !== 'read' || roles[0].db !== database) {
    throw new DiagnosticError('READ_ROLE_REQUIRED', 'Diagnostics require only the built-in read role on the target database.');
  }
}

async function diagnoseMongo({ uri, database, createClient = (address, options) => new MongoClient(address, options) }) {
  if (typeof uri !== 'string' || !uri.trim() || typeof database !== 'string' ||
      !/^[A-Za-z0-9_-]{1,63}$/.test(database) || ['admin', 'local', 'config'].includes(database.toLowerCase())) {
    throw new DiagnosticError('CONFIG_REQUIRED', 'Set the diagnostic URI and application database name explicitly.');
  }
  let client;
  try {
    client = createClient(uri, { serverSelectionTimeoutMS: 5000, connectTimeoutMS: 5000,
      appName: 'EcoLedger read-only diagnostics', readPreference: 'primary' });
    await client.connect();
    await assertReadRole(client, database);
    const db = client.db(database);
    await db.command({ ping: 1 });
    const present = await db.listCollections({ name: { $in: Object.keys(COLLECTIONS) } },
      { nameOnly: true, maxTimeMS: 10000 }).toArray();
    const names = new Set(present.filter(c => c.type === 'collection').map(c => c.name));
    const collections = {};
    let invoiceIndexReady = false;
    for (const name of Object.keys(COLLECTIONS)) {
      if (!names.has(name)) { collections[name] = { present: false }; continue; }
      const collection = db.collection(name);
      const count = await collection.countDocuments({}, { maxTimeMS: 10000 });
      const indexes = await collection.listIndexes({ maxTimeMS: 10000 }).toArray();
      if (name === 'activities') invoiceIndexReady = hasInvoiceIndex(indexes);
      collections[name] = { present: true, count, indexes: indexes.map(summarizeIndex) };
    }
    const invoices = names.has('activities')
      ? await inspectInvoices(db.collection('activities').find({}, { projection: {
        organizationId: 1, reportingPeriodKey: 1, activityType: 1,
        invoiceNumber: 1, normalizedInvoiceNumber: 1, allowDuplicate: 1,
      }, maxTimeMS: 30000 }))
      : null;
    const missingCollections = Object.keys(COLLECTIONS).filter(name => !names.has(name));
    return { mode: 'mongo', ok: !missingCollections.length && invoiceIndexReady && !!invoices && invoicesClean(invoices),
      collections, missingCollections, invoiceIndexReady, invoices };
  } catch (error) {
    if (error instanceof DiagnosticError) throw error;
    throw new DiagnosticError('DIAGNOSTIC_FAILED', 'Read-only database inspection failed. Check connectivity, permissions and database availability.');
  } finally {
    if (client) await client.close().catch(() => {});
  }
}

async function diagnoseLocal(file = process.env.LOCAL_DB_FILE || path.join(__dirname, '..', '..', 'data', 'ecoledger-db.json')) {
  if (typeof file !== 'string' || !file.toLowerCase().endsWith('.json') ||
      path.basename(file).toLowerCase().startsWith('.env')) {
    throw new DiagnosticError('LOCAL_PATH_INVALID', 'The local diagnostic path must be a JSON database file.');
  }
  try {
    const raw = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, ''));
    if (!raw || Array.isArray(raw) || typeof raw !== 'object' ||
        Object.values(raw).some(rows => !Array.isArray(rows) || rows.some(row =>
          !row || Array.isArray(row) || typeof row !== 'object' || typeof row._id !== 'string' || !row._id))) {
      throw new Error('Invalid snapshot');
    }
    const collections = Object.fromEntries(Object.entries(COLLECTIONS).map(([name, local]) =>
      [name, { present: Object.hasOwn(raw, local), count: (raw[local] || []).length }]));
    const invoices = await inspectInvoices(raw.Activity || []);
    return { mode: 'local', ok: invoicesClean(invoices), collections, invoices,
      indexInspection: 'Local JSON has no persisted MongoDB indexes.' };
  } catch {
    throw new DiagnosticError('LOCAL_READ_FAILED', 'Local JSON database is missing, unreadable or invalid. No files were created.');
  }
}

module.exports = { DiagnosticError, diagnoseMongo, diagnoseLocal, inspectInvoices, assertReadRole };
