const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadMigrationConfig } = require('../scripts/migrateInvoiceIdentity');

test('migration configuration requires dedicated credentials and a database', () => {
  for (const env of [
    {},
    { MONGODB_URI: 'mongodb://example.invalid/app', MONGODB_MIGRATION_DB: 'app' },
    { MONGODB_MIGRATION_URI: 'mongodb://example.invalid/app' },
    { MONGODB_MIGRATION_URI: 'mongodb://example.invalid/app', MONGODB_MIGRATION_DB: 'admin' },
  ]) {
    assert.throws(() => loadMigrationConfig({ env, loadConfig: () => {} }),
      /Explicit migration connection and application database required/);
  }
});

test('migration configuration loads the intended configuration before resolving dedicated values', () => {
  const env = { MONGODB_URI: 'mongodb://example.invalid/application' };
  let loaded = false;
  const config = loadMigrationConfig({
    env,
    loadConfig: () => {
      loaded = true;
      env.MONGODB_MIGRATION_URI = 'mongodb://example.invalid/maintenance';
      env.MONGODB_MIGRATION_DB = 'ecoledger_test';
    },
  });
  assert.equal(loaded, true);
  assert.deepEqual(config, {
    uri: 'mongodb://example.invalid/maintenance',
    database: 'ecoledger_test',
  });
});
