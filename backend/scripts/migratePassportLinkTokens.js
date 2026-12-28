// Explicit maintenance operation. Supply dedicated migration credentials in the
// process environment and run with --apply after backing up the database.
const { MongoClient } = require('mongoose').mongo;
const { acquireOwnership, startRenewal } = require('../src/services/migrationOwnership');
const { hashShareToken, LEGACY_TOKEN, TOKEN_HASH } = require('../src/services/passportToken');

function isObjectId(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    value._bsontype === 'ObjectId' && typeof value.toHexString === 'function' &&
    /^[a-f0-9]{24}$/i.test(value.toHexString());
}

// All writes are conditional and leave expiry, revocation and ownership intact.
// The caller supplies fenced ownership; a failed or interrupted run can be repeated.
async function migrateLegacyLinks(db, ownership) {
  if (!ownership) throw new Error('MIGRATION_OWNERSHIP_REQUIRED');
  const links = db.collection('passportlinks');
  const reports = db.collection('reports');
  const indexes = await links.listIndexes().toArray();
  if (!indexes.some(index => index.key && Object.keys(index.key).length === 1 &&
      index.key.token === 1 && index.unique === true && !index.sparse &&
      !index.partialFilterExpression && (!index.collation || index.collation.locale === 'simple'))) {
    throw new Error('UNIQUE_TOKEN_INDEX_REQUIRED');
  }
  const counts = { scanned: 0, hashed: 0, migrated: 0, malformed: 0, conflicts: 0, changed: 0 };
  const cursor = links.find({}, { projection: {
    _id: 1, organizationId: 1, reportId: 1, reportingPeriod: 1, token: 1,
  } }).sort({ _id: 1 });
  for await (const row of cursor) {
    counts.scanned++;
    if (!isObjectId(row._id) || !isObjectId(row.organizationId) || !isObjectId(row.reportId) ||
        typeof row.reportingPeriod !== 'string' || !/^\d{4}-(0[1-9]|1[0-2])$/.test(row.reportingPeriod) ||
        typeof row.token !== 'string') {
      counts.malformed++;
      continue;
    }
    if (TOKEN_HASH.test(row.token)) { counts.hashed++; continue; }
    if (!LEGACY_TOKEN.test(row.token)) { counts.malformed++; continue; }
    const digest = hashShareToken(row.token);
    let outcome;
    try {
      outcome = await ownership.write(async session => {
        const report = await reports.findOne({ _id: row.reportId, organizationId: row.organizationId,
          reportingPeriod: row.reportingPeriod }, { session, projection: { _id: 1 } });
        if (!report) return 'conflicts';
        // The token index is global, so a collision in any organization is a conflict.
        if (await links.findOne({ token: digest }, { session, projection: { _id: 1 } })) return 'conflicts';
        const result = await links.updateOne({ _id: row._id, organizationId: row.organizationId,
          reportId: row.reportId, reportingPeriod: row.reportingPeriod, token: row.token },
        { $set: { token: digest } }, { session, upsert: false });
        return result.matchedCount === 1 ? 'migrated' : 'changed';
      });
    } catch (error) {
      if (error?.code !== 11000) throw error;
      outcome = 'conflicts';
    }
    counts[outcome]++;
  }
  return counts;
}

async function main(args = process.argv.slice(2)) {
  if (args.length !== 1 || args[0] !== '--apply') throw new Error('EXPLICIT_APPLY_REQUIRED');
  // No dotenv loading and no fallback to application credentials.
  const uri = process.env.MONGODB_MIGRATION_URI;
  const database = process.env.MONGODB_MIGRATION_DB;
  if (!uri || !/^mongodb(?:\+srv)?:\/\//i.test(uri) || !database ||
      !/^[A-Za-z0-9_-]{1,63}$/.test(database) || ['admin', 'local', 'config'].includes(database.toLowerCase())) {
    throw new Error('EXPLICIT_MIGRATION_CONFIGURATION_REQUIRED');
  }
  const client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000 });
  let ownership, renewal;
  try {
    await client.connect();
    const hello = await client.db('admin').command({ hello: 1 });
    if (!hello.setName && hello.msg !== 'isdbgrid') throw new Error('REPLICA_SET_REQUIRED');
    const db = client.db(database);
    ownership = await acquireOwnership(client, db, { resourceId: 'passport-link-token-hash-v1' });
    renewal = startRenewal(ownership);
    const counts = await migrateLegacyLinks(db, ownership);
    renewal.assert();
    return counts;
  } finally {
    try {
      if (renewal) await renewal.stop();
      if (ownership) await ownership.release();
    } finally { await client.close(); }
  }
}

if (require.main === module) main().then(counts => {
  console.log(JSON.stringify(counts));
  if (counts.malformed || counts.conflicts || counts.changed) process.exitCode = 2;
}).catch(() => {
  // Driver messages can contain connection details or token values.
  console.error('[Passport token migration] Not completed. Check configuration and migration state.');
  process.exitCode = 1;
});

module.exports = { migrateLegacyLinks };
