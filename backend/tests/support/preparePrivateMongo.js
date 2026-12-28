// Test fixture only. Populate an empty private standalone server with the
// post-migration state. Ownership itself is tested on a replica set.
async function preparePrivateMongo(uri, { deployFactors = false } = {}) {
  const address = new URL(uri);
  if (address.protocol !== 'mongodb:' || address.hostname !== '127.0.0.1' ||
      !address.port || address.username || address.password) {
    throw Error('Private loopback MongoDB required for test fixture');
  }
  const { MongoClient } = require('mongoose').mongo;
  const { createRequiredIndexes } = require('../../src/services/requiredDatabaseIndexes');
  const { ID } = require('../../src/services/invoiceMigration');
  const client = new MongoClient(uri);
  try {
    await client.connect();
    const db = client.db();
    await createRequiredIndexes(db);
    await db.collection('ecoledger_migrations').insertOne({ _id: ID, version: 1, revision: 0,
      state: 'completed', phase: 'complete', verification: { consistency: true, index: true } });
    await db.collection('ecoledger_migration_leases').insertOne({ _id: ID, owner: null,
      mode: 'idle', fence: 1, expiresAt: new Date(0) });
    if (deployFactors) {
      const { acquireOwnership } = require('../../src/services/migrationOwnership');
      const { factorManifest, deployFactors: deploy, FACTOR_VERSION } = require('../../src/services/businessInitialization');
      const ownership = await acquireOwnership(client, db, { resourceId: FACTOR_VERSION });
      try { await deploy(db, ownership, await factorManifest()); }
      finally { await ownership.release(); }
    }
  } finally { await client.close(); }
}
module.exports = { preparePrivateMongo };
