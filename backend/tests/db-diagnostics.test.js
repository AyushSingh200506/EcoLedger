const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomBytes } = require('node:crypto');
const { MongoClient } = require('mongoose').mongo;
const { diagnoseMongo, diagnoseLocal } = require('../src/services/databaseDiagnostics');

test('diagnostics do not import application models or fall back to writer configuration', async () => {
  assert.equal(require.cache[require.resolve('../src/models/Activity')], undefined);
  let opened = false;
  await assert.rejects(diagnoseMongo({ uri: '', database: 'test',
    createClient: () => { opened = true; } }), { code: 'CONFIG_REQUIRED' });
  assert.equal(opened, false);
});

test('connection failures are sanitized and clients are closed', async () => {
  let closed = false;
  await assert.rejects(diagnoseMongo({ uri: 'synthetic', database: 'test',
    createClient: () => ({
      connect: async () => { throw new Error('SYNTHETIC_PRIVATE_MARKER'); },
      close: async () => { closed = true; },
    }),
  }), error => error.code === 'DIAGNOSTIC_FAILED' && !error.message.includes('SYNTHETIC_PRIVATE_MARKER'));
  assert.equal(closed, true);
});

test('local diagnostics read without creating or rewriting files', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ecoledger-diagnostics-'));
  const file = path.join(dir, 'database.json');
  t.after(async () => {
    await fs.unlink(file).catch(() => {});
    await fs.rmdir(dir);
  });
  await assert.rejects(diagnoseLocal(file), { code: 'LOCAL_READ_FAILED' });
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  const original = JSON.stringify({ Activity: [
    { _id: 'one', organizationId: 'org', reportingPeriodKey: '2026-11',
      activityType: 'electricity', invoiceNumber: 'PRIVATE-INVOICE', allowDuplicate: false },
    { _id: 'two', organizationId: 'org', reportingPeriodKey: '2026-11',
      activityType: 'electricity', normalizedInvoiceNumber: 'PRIVATE-INVOICE', allowDuplicate: false },
    { _id: 'three', allowDuplicate: 'true' },
  ] });
  await fs.writeFile(file, original);
  const report = await diagnoseLocal(file);
  assert.equal(report.ok, false);
  assert.equal(report.invoices.duplicateGroups, 1);
  assert.equal(report.invoices.invalidIdentities, 1);
  assert.ok(!JSON.stringify(report).includes('PRIVATE-INVOICE'));
  assert.equal(await fs.readFile(file, 'utf8'), original);
});

test('private MongoDB diagnostics use only read commands and reject writer roles', async t => {
  process.env.MONGOMS_RUNTIME_DOWNLOAD = 'false';
  const { MongoMemoryServer } = require('mongodb-memory-server');
  const rootPassword = randomBytes(24).toString('hex');
  const readPassword = randomBytes(24).toString('hex');
  const database = 'diagnostics_test';
  let server;
  try {
    server = await MongoMemoryServer.create({ auth: {
      enable: true, customRootName: 'fixture_root', customRootPwd: rootPassword,
      extraUsers: [{ createUser: 'fixture_reader', pwd: readPassword, database,
        roles: [{ role: 'read', db: database }] }],
    }, instance: { launchTimeout: 30000 } });
  } catch {
    t.skip('Private MongoDB binary unavailable');
    return;
  }
  const base = server.getUri(database);
  const rootUri = base.replace('mongodb://', `mongodb://fixture_root:${rootPassword}@`) + '?authSource=admin';
  const readUri = base.replace('mongodb://', `mongodb://fixture_reader:${readPassword}@`) + '?authSource=' + database;
  const setup = new MongoClient(rootUri);
  t.after(async () => { await setup.close(); await server.stop(); });
  await setup.connect();
  const db = setup.db(database);
  const names = ['activities', 'auditlogs', 'calculations', 'documents', 'emissionfactors',
    'investments', 'organizations', 'passportlinks', 'recommendations', 'reports', 'users'];
  for (const name of names) await db.collection(name).insertOne({ fixture: true });
  await db.collection('activities').createIndex(
    { organizationId: 1, reportingPeriodKey: 1, activityType: 1, normalizedInvoiceNumber: 1 },
    { name: 'uniq_org_period_type_normalized_invoice', unique: true,
      partialFilterExpression: { normalizedInvoiceNumber: { $type: 'string' }, allowDuplicate: false } }
  );
  await db.collection('activities').insertOne({ organizationId: 'org', reportingPeriodKey: '2026-11',
    activityType: 'electricity', invoiceNumber: 'PRIVATE-INVOICE',
    normalizedInvoiceNumber: 'PRIVATE-INVOICE', allowDuplicate: false });
  // The extra fixture has no invoice identity and is intentionally already normalized.
  const fixture = await db.collection('activities').findOne({ fixture: true });
  await db.collection('activities').updateOne({ _id: fixture._id }, { $set: { allowDuplicate: false } });
  const commands = [];
  const createClient = (uri, options) => {
    const client = new MongoClient(uri, { ...options, monitorCommands: true });
    client.on('commandStarted', event => {
      commands.push(event.commandName);
      if (event.commandName === 'aggregate') {
        assert.ok(!event.command.pipeline.some(stage => '$out' in stage || '$merge' in stage));
      }
    });
    return client;
  };
  const report = await diagnoseMongo({ uri: readUri, database, createClient });
  assert.equal(report.ok, true);
  assert.equal(report.collections.activities.count, 2);
  assert.equal(report.invoiceIndexReady, true);
  assert.ok(!JSON.stringify(report).includes('PRIVATE-INVOICE'));
  await assert.rejects(diagnoseMongo({ uri: rootUri, database, createClient }), { code: 'READ_ROLE_REQUIRED' });
  const allowed = new Set(['hello', 'ismaster', 'isMaster', 'connectionStatus', 'ping',
    'listCollections', 'listIndexes', 'aggregate', 'find', 'getMore', 'endSessions']);
  assert.deepEqual(commands.filter(command => !allowed.has(command)), []);
  assert.ok(commands.includes('listIndexes') && commands.includes('aggregate'));
  assert.equal(await db.collection('activities').countDocuments(), 2);
});
