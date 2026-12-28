const { ID, localStore } = require('./invoiceMigration');
const { verifyRequiredIndexes } = require('./requiredDatabaseIndexes');

const fail = code => Object.assign(new Error('[DB Startup] ' + code +
  '. Run the explicit migration or reconcile its ownership before starting the backend.'), { code });

function completed(record) {
  return record?._id === ID && record.version === 1 && record.state === 'completed' &&
    record.phase === 'complete' && record.verification?.consistency === true &&
    record.verification?.index === true;
}

async function verifyMongoStartup(db) {
  try {
    const lease = await db.collection('ecoledger_migration_leases').findOne({ _id: ID });
    if (!lease || lease.mode !== 'idle' || lease.owner !== null) throw fail('MIGRATION_OWNERSHIP_UNRESOLVED');
    const record = await db.collection('ecoledger_migrations').findOne({ _id: ID });
    if (!completed(record)) throw fail('MIGRATION_REQUIRED');
    if (!await verifyRequiredIndexes(db)) throw fail('REQUIRED_INDEX_MISSING_OR_INCOMPATIBLE');
  } catch (error) {
    if (['MIGRATION_OWNERSHIP_UNRESOLVED', 'MIGRATION_REQUIRED',
      'REQUIRED_INDEX_MISSING_OR_INCOMPATIBLE'].includes(error.code)) throw error;
    throw fail('MIGRATION_VERIFICATION_FAILED');
  }
}

async function verifyLocalStartup(file) {
  try {
    const store = localStore(file);
    if (!completed(await store.getRecord()) || !await store.verifyIndex()) throw fail('MIGRATION_REQUIRED');
  } catch { throw fail('LOCAL_MIGRATION_REQUIRED'); }
}

module.exports = { verifyMongoStartup, verifyLocalStartup };
