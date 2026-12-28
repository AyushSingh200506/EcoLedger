// Explicit maintenance command. Never imported by application startup or dbCheck.
const { MongoClient } = require('mongoose').mongo;
const { runInvoiceMigration, mongoStore, localStore } = require('../src/services/invoiceMigration');
const { acquireOwnership, startRenewal } = require('../src/services/migrationOwnership');
const { loadEnvFiles } = require('../src/config/env');

// Use the same environment precedence as startup, but require dedicated
// migration credentials. Never substitute the application's MONGODB_URI.
function loadMigrationConfig({ env = process.env, loadConfig = loadEnvFiles } = {}) {
  loadConfig();
  const uri = env.MONGODB_MIGRATION_URI;
  const database = env.MONGODB_MIGRATION_DB;
  if (!uri || !database || !/^[A-Za-z0-9_-]{1,63}$/.test(database) ||
      ['admin', 'local', 'config'].includes(database.toLowerCase())) {
    throw new Error('Explicit migration connection and application database required.');
  }
  return { uri, database };
}

async function main(args = process.argv.slice(2)) {
  if (!args.includes('--apply')) {
    throw new Error('Explicit --apply required. Stop application writers before migration.');
  }
  const local = args[0] === '--local';
  if (local ? args.length !== 5 || args[1] !== '--file' || !args[2] : args.length !== 1 ||
      args[0] !== '--apply') {
    throw new Error('Usage: --apply, or --local --file <json> --apply --single-owner');
  }
  if (local && (!args.includes('--apply') || !args.includes('--single-owner') ||
      !args[2].toLowerCase().endsWith('.json') || require('node:path').basename(args[2]).startsWith('.env'))) {
    throw new Error('An explicit local JSON file and both approval flags are required.');
  }
  let client, ownership, renewal;
  try {
    let store;
    if (local) store = localStore(require('node:path').resolve(args[2]));
    else {
      const { uri, database } = loadMigrationConfig();
      client = new MongoClient(uri, { serverSelectionTimeoutMS: 5000, appName: 'EcoLedger invoice migration' });
      await client.connect();
      const hello = await client.db('admin').command({ hello: 1 });
      if (!hello.setName && hello.msg !== 'isdbgrid') throw Object.assign(new Error(), { code: 'REPLICA_SET_REQUIRED' });
      const db = client.db(database);
      ownership = await acquireOwnership(client, db);
      renewal = startRenewal(ownership);
      store = mongoStore(db, ownership);
    }
    const record = await runInvoiceMigration(store);
    if (renewal) renewal.assert();
    console.log(JSON.stringify({ migration: record._id, state: record.state, phase: record.phase,
      processedCount: record.processedCount, conflictCount: record.conflictCount, verification: record.verification }));
  } finally {
    if (renewal) await renewal.stop();
    try { if (ownership) await ownership.release(); }
    finally { if (client) await client.close().catch(() => {}); }
  }
}

if (require.main === module) main().catch(error => {
  const allowed = ['MANUAL_REVIEW_REQUIRED', 'IDENTITY_CHANGED', 'CONSISTENCY_CHECK_FAILED',
    'FINAL_VERIFICATION_FAILED', 'JOURNAL_RECOVERY_REQUIRED', 'JOURNAL_CONFLICT', 'UNSUPPORTED_MIGRATION_RECORD',
    'MIGRATION_OWNERSHIP_BUSY', 'MIGRATION_OWNERSHIP_LOST', 'REPLICA_SET_REQUIRED', 'COMPLETED_MIGRATION_DRIFT'];
  console.error('[Invoice migration] Not completed. ' +
    (allowed.includes(error.code) ? error.code : 'Check configuration and migration state before retrying.'));
  process.exitCode = 1;
});

module.exports = { main, loadMigrationConfig };
