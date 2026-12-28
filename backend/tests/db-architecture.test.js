const { execFileSync, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const { runInvoiceMigration, localStore, mongoStore } = require('../src/services/invoiceMigration');
const { acquireOwnership } = require('../src/services/migrationOwnership');

async function prepareLocalDatabase(file) {
  fs.writeFileSync(file, JSON.stringify({ Activity: [] }));
  await runInvoiceMigration(localStore(file));
}

async function prepareMongoDatabase(uri) {
  const { MongoClient } = require('mongoose').mongo;
  const client = new MongoClient(uri);
  try {
    await client.connect();
    const db = client.db('ecoledger_db_arch');
    const ownership = await acquireOwnership(client, db);
    try { await runInvoiceMigration(mongoStore(db, ownership)); }
    finally { await ownership.release(); }
    const { factorManifest, deployFactors, FACTOR_VERSION } = require('../src/services/businessInitialization');
    const factors = await acquireOwnership(client, db, { resourceId: FACTOR_VERSION });
    try { await deployFactors(db, factors, await factorManifest()); }
    finally { await factors.release(); }
  } finally { await client.close(); }
}

const backendDir = path.join(__dirname, '..');
const repoRoot = path.resolve(backendDir, '..');

function runNodeScript(script, envOverrides = {}, cwd = backendDir) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  Object.assign(env, envOverrides);
  return execFileSync(process.execPath, ['-e', script], {
    cwd,
    env,
    encoding: 'utf-8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function runNodeScriptAsync(script, envOverrides = {}, cwd = backendDir) {
  return new Promise((resolve, reject) => {
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    Object.assign(env, envOverrides);
    const child = spawn(process.execPath, ['-e', script], {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString(); });
    child.stderr.on('data', (d) => { stderr += d.toString(); });
    child.on('error', reject);
    child.on('exit', (code) => {
      if (code === 0) resolve(stdout);
      else reject(new Error(`Child exited with ${code}:\n${stdout}\n${stderr}`));
    });
  });
}

function runServerWithExpectFailure(envOverrides = {}) {
  const env = { ...process.env };
  delete env.NODE_TEST_CONTEXT;
  Object.assign(env, envOverrides);
  let failure = null;
  try {
    execFileSync(process.execPath, ['src/server.js'], {
      cwd: backendDir,
      env,
      encoding: 'utf-8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (err) {
    failure = err;
  }
  assert.ok(failure && failure.status !== 0, 'Expected server.js to fail fast');
  return `${failure.stdout || ''}\n${failure.stderr || ''}`;
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

describe('Database Architecture Audit & Guardrails', () => {
  let mongod = null;
  let mongoUri = '';
  let mongoSkipReason = '';

  const prodSecrets = () => ({
    JWT_ACCESS_SECRET: crypto.randomBytes(32).toString('hex'),
    JWT_REFRESH_SECRET: crypto.randomBytes(32).toString('hex'),
    INTERNAL_SERVICE_SECRET: crypto.randomBytes(32).toString('hex'),
    CLIENT_URL: 'https://app.ecoledger.test',
  });

  before(async () => {
    try {
      const { MongoMemoryReplSet } = require('mongodb-memory-server');
      mongod = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
      mongoUri = mongod.getUri('ecoledger_db_arch');
      await prepareMongoDatabase(mongoUri);
    } catch (err) {
      mongoSkipReason = `MongoMemoryServer unavailable (${err?.message || 'unknown error'})`;
    }
  });

  after(async () => {
    if (mongod) {
      await mongod.stop();
    }
  });

  it('1. production without MONGODB_URI fails fast across config, model creation, connectDB, and server.js', () => {
    const baseProdEnv = {
      ...prodSecrets(),
      NODE_ENV: 'production',
      MONGODB_URI: '',
      USE_IN_MEMORY_DB: 'false',
      DISABLE_DB_PERSIST: 'false',
      DEMO_MODE: 'false',
    };

    const serverOut = runServerWithExpectFailure(baseProdEnv);
    assert.match(serverOut, /MONGODB_URI is required in production/i);
    assert.ok(!serverOut.includes('Using local persisted JSON'));
    assert.ok(!serverOut.includes('EcoLedger API listening'));

    for (const expr of [
      "require('./src/config/secrets').validateRuntimeConfig()",
      "require('./src/config/createModel').useExternalMongo()",
      "require('./src/models/User')",
      "require('./src/config/db').connectDB().catch((e) => { console.error(e.message); process.exit(1); })",
    ]) {
      assert.throws(() => runNodeScript(expr, baseProdEnv), /MONGODB_URI is required in production/i);
    }
  });

  it('2. production rejects invalid, placeholder, or in-memory database configurations safely without secret leaks', () => {
    const secretPlaceholder = 'mongodb+srv://<username>:<url-encoded-password>@<cluster-host>/ecoledger';
    const invalidConfigs = [
      { MONGODB_URI: 'http://localhost:27017/ecoledger', USE_IN_MEMORY_DB: 'false', DISABLE_DB_PERSIST: 'false' },
      { MONGODB_URI: secretPlaceholder, USE_IN_MEMORY_DB: 'false', DISABLE_DB_PERSIST: 'false' },
      { MONGODB_URI: 'mongodb://', USE_IN_MEMORY_DB: 'false', DISABLE_DB_PERSIST: 'false' },
      { MONGODB_URI: 'mongodb://127.0.0.1:27017/ecoledger', USE_IN_MEMORY_DB: 'true', DISABLE_DB_PERSIST: 'false' },
      { MONGODB_URI: 'mongodb://127.0.0.1:27017/ecoledger', USE_IN_MEMORY_DB: 'false', DISABLE_DB_PERSIST: 'true' },
      { MONGODB_URI: 'mongodb://127.0.0.1:27017/ecoledger', MONGODB_CONNECT_TIMEOUT_MS: 'not-a-number' },
    ];

    for (const cfg of invalidConfigs) {
      const secrets = prodSecrets();
      const out = runServerWithExpectFailure({
        ...secrets,
        NODE_ENV: 'production',
        DEMO_MODE: 'false',
        ...cfg,
      });
      assert.match(out, /\[Config Error\]|\[Startup Error\]/);
      assert.ok(!out.includes('Using local persisted JSON'));
      assert.ok(!out.includes('EcoLedger API listening'));
      assert.ok(!out.includes(secrets.JWT_ACCESS_SECRET));
      assert.ok(!out.includes(secrets.INTERNAL_SERVICE_SECRET));
    }
  });

  it('3. development without MONGODB_URI selects local persistent JSON storage', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecoledger-dev-local-'));
    const dbFile = path.join(tempDir, 'dev-db.json');
    try {
      await prepareLocalDatabase(dbFile);
      const out = runNodeScript(
        `
        (async () => {
          const { connectDB, disconnectDB } = require('./src/config/db');
          const { useExternalMongo } = require('./src/config/createModel');
          const { isDiskPersistenceDisabled } = require('./src/config/localModel');
          const User = require('./src/models/User');
          assert.equal(useExternalMongo(), false);
          assert.equal(isDiskPersistenceDisabled(), false);
          const result = await connectDB();
          assert.equal(result.mode, 'local');
          await User.create({
            name: 'Dev User',
            email: 'dev-local@example.test',
            passwordHash: 'hashed-value',
            organizationId: 'org-dev-1',
          });
          await disconnectDB();
        })().catch((e) => { console.error(e); process.exit(1); });
        `,
        {
          NODE_ENV: 'development',
          MONGODB_URI: '',
          USE_IN_MEMORY_DB: 'false',
          DISABLE_DB_PERSIST: 'false',
          LOCAL_DB_FILE: dbFile,
        }
      );
      assert.match(out, /Using local persisted JSON Mongo-compatible store/);
      assert.ok(fs.existsSync(dbFile));
      const parsed = JSON.parse(fs.readFileSync(dbFile, 'utf-8'));
      assert.equal(parsed.User.length, 1);
      assert.equal(parsed.User[0].email, 'dev-local@example.test');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('4. development with MONGODB_URI selects Mongoose across all 11 models and passes /ready', async (t) => {
    if (!mongoUri) {
      t.skip(mongoSkipReason);
      return;
    }

    const out = await runNodeScriptAsync(
      `
      const assert = require('node:assert/strict');
      const request = require('supertest');
      const mongoose = require('mongoose');
      (async () => {
        const { useExternalMongo } = require('./src/config/createModel');
        const { connectDB, disconnectDB } = require('./src/config/db');
        const app = require('./src/app');
        assert.equal(useExternalMongo(), true);
        const res = await connectDB();
        assert.equal(res.mode, 'external');
        const modelFiles = ['Activity', 'AuditLog', 'Calculation', 'Document', 'EmissionFactor', 'Investment', 'Organization', 'PassportLink', 'Recommendation', 'Report', 'User'];
        for (const name of modelFiles) {
          const m = require('./src/models/' + name);
          assert.equal(m.prototype instanceof mongoose.Model || typeof m.schema === 'object', true, name + ' must be a Mongoose model');
        }
        const ready = await request(app).get('/ready');
        assert.equal(ready.status, 200);
        assert.equal(ready.body.db, 'ok');
        await disconnectDB();
      })().catch((e) => { console.error(e); process.exit(1); });
      `,
      {
        NODE_ENV: 'development',
        MONGODB_URI: mongoUri,
        USE_IN_MEMORY_DB: 'false',
        DISABLE_DB_PERSIST: 'false',
      }
    );
    assert.match(out, /\[DB\] Connected to MongoDB/);
  });

  it('5. in-memory mode works only when explicitly permitted in test environments', () => {
    // Rejected in development
    for (const envPair of [
      { USE_IN_MEMORY_DB: 'true', DISABLE_DB_PERSIST: 'false' },
      { USE_IN_MEMORY_DB: 'false', DISABLE_DB_PERSIST: 'true' },
    ]) {
      assert.throws(
        () =>
          runNodeScript("require('./src/config/secrets').validateRuntimeConfig()", {
            NODE_ENV: 'development',
            MONGODB_URI: '',
            ...envPair,
          }),
        /permitted only when NODE_ENV=test/i
      );
    }

    // Permitted in NODE_ENV=test and does not write to disk
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecoledger-mem-only-'));
    const dbFile = path.join(tempDir, 'should-not-exist.json');
    try {
      const out = runNodeScript(
        `
        const assert = require('node:assert/strict');
        (async () => {
          const { connectDB, disconnectDB } = require('./src/config/db');
          const { isDiskPersistenceDisabled } = require('./src/config/localModel');
          const User = require('./src/models/User');
          assert.equal(isDiskPersistenceDisabled(), true);
          const res = await connectDB();
          assert.equal(res.mode, 'memory');
          await User.create({
            name: 'Mem User',
            email: 'mem@example.test',
            passwordHash: 'hash',
            organizationId: 'org-mem',
          });
          await disconnectDB();
        })().catch((e) => { console.error(e); process.exit(1); });
        `,
        {
          NODE_ENV: 'test',
          MONGODB_URI: '',
          USE_IN_MEMORY_DB: 'true',
          DISABLE_DB_PERSIST: 'true',
          LOCAL_DB_FILE: dbFile,
        }
      );
      assert.match(out, /Using in-memory test store/);
      assert.equal(fs.existsSync(dbFile), false);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('6. mocked and unreachable MongoDB connection failures do not fall back to local storage or leak secrets', () => {
    const secretUri = 'mongodb+srv://dbadmin:Sup3rS3cret%21Pass@cluster0.example.mongodb.net/ecoledger';
    const out = runNodeScript(
      `
      const assert = require('node:assert/strict');
      const mongoose = require('mongoose');
      (async () => {
        const { connectDB } = require('./src/config/db');
        mongoose.connect = async () => {
          throw new Error('Authentication failed for ' + process.env.MONGODB_URI);
        };
        let caught = null;
        try {
          await connectDB();
        } catch (err) {
          caught = err;
        }
        assert.ok(caught, 'Expected mocked connection failure to reject');
        assert.match(caught.message, /Failed to connect to MongoDB/i);
        assert.ok(!caught.message.includes('Sup3rS3cret'), 'Raw or encoded password must be redacted');
        assert.ok(!caught.message.includes(process.env.MONGODB_URI), 'Full URI must be redacted');
        assert.equal(mongoose.connection.readyState, 0);
      })().catch((e) => { console.error(e); process.exit(1); });
      `,
      {
        NODE_ENV: 'production',
        ...prodSecrets(),
        MONGODB_URI: secretUri,
        USE_IN_MEMORY_DB: 'false',
        DISABLE_DB_PERSIST: 'false',
      }
    );
    assert.ok(!out.includes('Using local persisted JSON'));
    assert.ok(!out.includes('Sup3rS3cret'));
  });

  it('7. database initialization completes before server starts listening and graceful shutdown closes DB', async (t) => {
    if (!mongoUri) {
      t.skip(mongoSkipReason);
      return;
    }

    const port = await getFreePort();
    const secrets = prodSecrets();
    const out = await runNodeScriptAsync(
      `
      const assert = require('node:assert/strict');
      const mongoose = require('mongoose');
      const events = [];
      const origConnect = mongoose.connect.bind(mongoose);
      mongoose.connect = async (...args) => {
        events.push('db_connect_start');
        const res = await origConnect(...args);
        events.push('db_connected');
        return res;
      };
      const { start, shutdown } = require('./src/server');
      (async () => {
        const srv = await start();
        events.push('server_listening');
        assert.deepEqual(events, ['db_connect_start', 'db_connected', 'server_listening']);
        assert.equal(mongoose.connection.readyState, 1);
        await shutdown('SIGTERM', 0, {
          exitFn: (code) => {
            assert.equal(code, 0);
            assert.equal(mongoose.connection.readyState, 0);
            console.log('ORDER_AND_SHUTDOWN_OK');
            process.exit(0);
          }
        });
      })().catch((e) => { console.error(e); process.exit(1); });
      `,
      {
        ...secrets,
        NODE_ENV: 'production',
        PORT: String(port),
        DEMO_MODE: 'false',
        MONGODB_URI: mongoUri,
        USE_IN_MEMORY_DB: 'false',
        DISABLE_DB_PERSIST: 'false',
        PYTHON_SERVICE_URL: 'http://127.0.0.1:59991',
      }
    );
    assert.match(out, /ORDER_AND_SHUTDOWN_OK/);
  });

  it('8 & 9. local JSON persistence survives backend restarts and preserves strict organization isolation', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecoledger-restart-iso-'));
    const dbFile = path.join(tempDir, 'restart-db.json');
    const devSecretsFile = path.join(tempDir, 'dev-secrets.json');
    const sharedAccessSecret = crypto.randomBytes(32).toString('hex');
    const sharedRefreshSecret = crypto.randomBytes(32).toString('hex');
    const sharedInternalSecret = crypto.randomBytes(32).toString('hex');

    try {
      await prepareLocalDatabase(dbFile);
      // Session 1: register two separate orgs and create Org A activity
      const session1Raw = runNodeScript(
        `
        const assert = require('node:assert/strict');
        const request = require('supertest');
        (async () => {
          const { connectDB, disconnectDB } = require('./src/config/db');
          const app = require('./src/app');
          await connectDB();

          const orgA = await request(app).post('/api/v1/auth/register').send({
            name: 'Owner A',
            email: 'owner-a@persist.test',
            password: 'Password123!',
            companyName: 'Alpha Persist Ltd',
          });
          assert.equal(orgA.status, 201);

          const orgB = await request(app).post('/api/v1/auth/register').send({
            name: 'Owner B',
            email: 'owner-b@persist.test',
            password: 'Password123!',
            companyName: 'Beta Persist Ltd',
          });
          assert.equal(orgB.status, 201);

          const act = await request(app)
            .post('/api/v1/activities')
            .set('Authorization', 'Bearer ' + orgA.body.accessToken)
            .send({
              activityType: 'electricity',
              quantity: 500,
              unit: 'kWh',
              reportingPeriodKey: '2026-11',
            });
          assert.equal(act.status, 201);

          console.log(JSON.stringify({ activityId: act.body.activity._id }));
          await disconnectDB();
        })().catch((e) => { console.error(e); process.exit(1); });
        `,
        {
          NODE_ENV: 'development',
          MONGODB_URI: '',
          USE_IN_MEMORY_DB: 'false',
          DISABLE_DB_PERSIST: 'false',
          DEMO_MODE: 'false',
          LOCAL_DB_FILE: dbFile,
          DEV_SECRETS_FILE: devSecretsFile,
          JWT_ACCESS_SECRET: sharedAccessSecret,
          JWT_REFRESH_SECRET: sharedRefreshSecret,
          INTERNAL_SERVICE_SECRET: sharedInternalSecret,
          PYTHON_SERVICE_URL: 'http://127.0.0.1:59991',
        }
      );

      const session1Match = session1Raw.trim().split(/\r?\n/).pop();
      const { activityId } = JSON.parse(session1Match);
      assert.ok(activityId);

      // Session 2 (fresh Node process = restart): data persists and Org B cannot see or fetch Org A's activity
      runNodeScript(
        `
        const assert = require('node:assert/strict');
        const request = require('supertest');
        (async () => {
          const { connectDB, disconnectDB } = require('./src/config/db');
          const app = require('./src/app');
          await connectDB();

          const loginA = await request(app).post('/api/v1/auth/login').send({
            email: 'owner-a@persist.test',
            password: 'Password123!',
          });
          assert.equal(loginA.status, 200);

          const listA = await request(app)
            .get('/api/v1/activities')
            .set('Authorization', 'Bearer ' + loginA.body.accessToken);
          assert.equal(listA.status, 200);
          assert.equal(listA.body.length, 1);
          assert.equal(listA.body[0]._id, '${activityId}');

          const loginB = await request(app).post('/api/v1/auth/login').send({
            email: 'owner-b@persist.test',
            password: 'Password123!',
          });
          assert.equal(loginB.status, 200);

          const listB = await request(app)
            .get('/api/v1/activities')
            .set('Authorization', 'Bearer ' + loginB.body.accessToken);
          assert.equal(listB.status, 200);
          assert.equal(listB.body.length, 0);

          const crossFetch = await request(app)
            .get('/api/v1/activities/${activityId}')
            .set('Authorization', 'Bearer ' + loginB.body.accessToken);
          assert.equal(crossFetch.status, 404);

          await disconnectDB();
        })().catch((e) => { console.error(e); process.exit(1); });
        `,
        {
          NODE_ENV: 'development',
          MONGODB_URI: '',
          USE_IN_MEMORY_DB: 'false',
          DISABLE_DB_PERSIST: 'false',
          DEMO_MODE: 'false',
          LOCAL_DB_FILE: dbFile,
          DEV_SECRETS_FILE: devSecretsFile,
          JWT_ACCESS_SECRET: sharedAccessSecret,
          JWT_REFRESH_SECRET: sharedRefreshSecret,
          INTERNAL_SERVICE_SECRET: sharedInternalSecret,
          PYTHON_SERVICE_URL: 'http://127.0.0.1:59991',
        }
      );
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('10. server env precedence (process.env > backend/.env > root .env) and startup work identically from backend or project root', async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecoledger-env-prec-'));
    const tempBackendEnv = path.join(tempDir, 'backend.env');
    const tempRootEnv = path.join(tempDir, 'root.env');
    fs.writeFileSync(tempBackendEnv, 'PRECEDENCE_A=from_backend\nPRECEDENCE_B=from_backend\n', 'utf-8');
    fs.writeFileSync(tempRootEnv, 'PRECEDENCE_A=from_root\nPRECEDENCE_B=from_root\nPRECEDENCE_C=from_root\n', 'utf-8');

    try {
      for (const cwd of [backendDir, repoRoot]) {
        const serverRel = cwd === backendDir ? './src/server' : './backend/src/server';
        const out = runNodeScript(
          `
          const assert = require('node:assert/strict');
          const path = require('node:path');
          const { BACKEND_ENV_PATH, ROOT_ENV_PATH, loadEnvFiles } = require('${serverRel}');
          assert.equal(BACKEND_ENV_PATH, path.resolve(${JSON.stringify(backendDir)}, '.env'));
          assert.equal(ROOT_ENV_PATH, path.resolve(${JSON.stringify(repoRoot)}, '.env'));
          loadEnvFiles([${JSON.stringify(tempBackendEnv)}, ${JSON.stringify(tempRootEnv)}]);
          console.log(JSON.stringify({
            A: process.env.PRECEDENCE_A,
            B: process.env.PRECEDENCE_B,
            C: process.env.PRECEDENCE_C,
          }));
          `,
          {
            NODE_ENV: 'test',
            MONGODB_URI: '',
            PRECEDENCE_A: 'from_process_env',
          },
          cwd
        );
        const parsed = JSON.parse(out.trim().split(/\r?\n/).pop());
        assert.deepEqual(parsed, {
          A: 'from_process_env',
          B: 'from_backend',
          C: 'from_root',
        });
      }

      if (!mongoUri) {
        t.skip(mongoSkipReason);
        return;
      }

      for (const cwd of [backendDir, repoRoot]) {
        const port = await getFreePort();
        const entry = cwd === backendDir ? './src/server' : './backend/src/server';
        const secrets = prodSecrets();
        const out = await runNodeScriptAsync(
          `
          const assert = require('node:assert/strict');
          const { start, shutdown } = require('${entry}');
          (async () => {
            await start();
            const res = await fetch('http://127.0.0.1:${port}/ready');
            assert.equal(res.status, 200);
            const body = await res.json();
            assert.equal(body.ready, true);
            assert.equal(body.db, 'ok');
            console.log('CWD_START_OK');
            await shutdown('SIGTERM', 0, { exitFn: (c) => { process.exitCode = c; } });
          })().catch((e) => { console.error(e); process.exit(1); });
          `,
          {
            ...secrets,
            NODE_ENV: 'production',
            PORT: String(port),
            DEMO_MODE: 'false',
            MONGODB_URI: mongoUri,
            USE_IN_MEMORY_DB: 'false',
            DISABLE_DB_PERSIST: 'false',
            PYTHON_SERVICE_URL: 'http://127.0.0.1:59991',
          },
          cwd
        );
        assert.match(out, /CWD_START_OK/);
      }
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('11. isValidMongoUri rejects malformed authorities/hostnames without exposing credentials, separate from connection errors', () => {
    const { isValidMongoUri } = require('../src/config/createModel');

    const validUris = [
      'mongodb://127.0.0.1:27017/ecoledger',
      'mongodb://dbuser:SafePass%21@mongo-primary.internal:27017,mongo-secondary.internal:27017/ecoledger?replicaSet=rs0',
      'mongodb://[::1]:27017/ecoledger',
      'mongodb+srv://dbadmin:Sup3rS3cret%21Pass@cluster0.example.mongodb.net/ecoledger?retryWrites=true&w=majority',
    ];
    for (const uri of validUris) {
      assert.equal(isValidMongoUri(uri), true, `Expected valid URI: ${uri}`);
    }

    const malformedWithSecret = [
      'mongodb://u:SecretLeak99@:27017/ecoledger',
      'mongodb://u:SecretLeak99@/ecoledger',
      'mongodb:///ecoledger',
      'mongodb://u:SecretLeak99@localhost:/ecoledger',
      'mongodb://u:SecretLeak99@localhost:abc/ecoledger',
      'mongodb://u:SecretLeak99@localhost:0/ecoledger',
      'mongodb://u:SecretLeak99@localhost:70000/ecoledger',
      'mongodb://u:SecretLeak99@bad..host/ecoledger',
      'mongodb://u:SecretLeak99@-badhost/ecoledger',
      'mongodb://u:SecretLeak99@host name/ecoledger',
      'mongodb://u:SecretLeak99@h1:27017,/ecoledger',
      'mongodb://u:p@ssSecretLeak99@localhost:27017/ecoledger',
      'mongodb://u:SecretLeak99@[::1/ecoledger',
      'mongodb://:SecretLeak99@localhost:27017/ecoledger',
      'mongodb+srv://u:SecretLeak99@cluster0.example.net:27017/ecoledger',
      'mongodb+srv://u:SecretLeak99@cluster0.example.net,cluster1.example.net/ecoledger',
      'mongodb+srv://u:SecretLeak99@localhost/ecoledger',
      'mongodb+srv://u:SecretLeak99@[::1]/ecoledger',
    ];

    for (const badUri of malformedWithSecret) {
      assert.equal(isValidMongoUri(badUri), false, `Expected malformed URI rejected: ${badUri}`);
      const out = runServerWithExpectFailure({
        ...prodSecrets(),
        NODE_ENV: 'production',
        DEMO_MODE: 'false',
        MONGODB_URI: badUri,
        USE_IN_MEMORY_DB: 'false',
        DISABLE_DB_PERSIST: 'false',
      });
      assert.match(out, /\[Config Error\] MONGODB_URI must be a valid non-placeholder/i);
      assert.ok(!out.includes('SecretLeak99'), 'Config validation error must never expose URI credentials');
      assert.ok(!out.includes(badUri), 'Config validation error must never echo raw URI');
    }
  });

  it('12. MONGODB_CONNECT_TIMEOUT_MS requires a finite integer >= 100 and rejects fractional or out-of-range values', () => {
    for (const validTimeout of ['100', '5000', ' 2500 ', '']) {
      const out = runNodeScript(
        "console.log(require('./src/config/createModel').validateConnectTimeoutMs())",
        {
          NODE_ENV: 'test',
          MONGODB_CONNECT_TIMEOUT_MS: validTimeout,
        }
      );
      assert.match(out.trim(), /^\d+$/);
    }

    for (const badTimeout of ['99', '0', '-50', '500.5', '100.0', '1e3', 'Infinity', 'NaN', 'abc', '99999999999999999999']) {
      assert.throws(
        () =>
          runNodeScript("require('./src/config/createModel').validateConnectTimeoutMs()", {
            NODE_ENV: 'test',
            MONGODB_CONNECT_TIMEOUT_MS: badTimeout,
          }),
        /MONGODB_CONNECT_TIMEOUT_MS must be a finite integer >= 100/i,
        `Expected invalid timeout rejected: ${badTimeout}`
      );
    }
  });

  it('13. /ready accurately reflects DB initialization state before connectDB, after connectDB, during shutdown, and after disconnectDB', async (t) => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecoledger-ready-local-'));
    const dbFile = path.join(tempDir, 'ready-db.json');
    try {
      await prepareLocalDatabase(dbFile);
      // Local JSON mode lifecycle
      await runNodeScriptAsync(
        `
        const assert = require('node:assert/strict');
        const request = require('supertest');
        (async () => {
          const app = require('./src/app');
          const { connectDB, disconnectDB, isDatabaseReady } = require('./src/config/db');

          assert.equal(isDatabaseReady(), false);
          const beforeRes = await request(app).get('/ready');
          assert.equal(beforeRes.status, 503);
          assert.equal(beforeRes.body.ready, false);
          assert.equal(beforeRes.body.db, 'down');

          await connectDB();
          assert.equal(isDatabaseReady(), true);
          const okRes = await request(app).get('/ready');
          assert.equal(okRes.status, 200);
          assert.equal(okRes.body.ready, true);
          assert.equal(okRes.body.db, 'ok');

          app.locals.isShuttingDown = true;
          const shutdownRes = await request(app).get('/ready');
          assert.equal(shutdownRes.status, 503);
          assert.equal(shutdownRes.body.backend, 'shutting_down');
          assert.equal(shutdownRes.body.db, 'down');
          app.locals.isShuttingDown = false;

          await disconnectDB();
          assert.equal(isDatabaseReady(), false);
          const afterDisconnect = await request(app).get('/ready');
          assert.equal(afterDisconnect.status, 503);
          assert.equal(afterDisconnect.body.ready, false);
          assert.equal(afterDisconnect.body.db, 'down');
        })().catch((e) => { console.error(e); process.exit(1); });
        `,
        {
          NODE_ENV: 'development',
          MONGODB_URI: '',
          USE_IN_MEMORY_DB: 'false',
          DISABLE_DB_PERSIST: 'false',
          LOCAL_DB_FILE: dbFile,
          PYTHON_SERVICE_URL: 'http://127.0.0.1:59991',
        }
      );

      if (!mongoUri) {
        t.skip(mongoSkipReason);
        return;
      }

      // Production MongoDB mode lifecycle
      await runNodeScriptAsync(
        `
        const assert = require('node:assert/strict');
        const request = require('supertest');
        (async () => {
          const app = require('./src/app');
          const { connectDB, disconnectDB, isDatabaseReady } = require('./src/config/db');

          assert.equal(isDatabaseReady(), false);
          const beforeRes = await request(app).get('/ready');
          assert.equal(beforeRes.status, 503);
          assert.equal(beforeRes.body.db, 'down');

          await connectDB();
          assert.equal(isDatabaseReady(), true);
          const okRes = await request(app).get('/ready');
          assert.equal(okRes.status, 200);
          assert.equal(okRes.body.ready, true);
          assert.equal(okRes.body.db, 'ok');

          app.locals.isShuttingDown = true;
          const shutdownRes = await request(app).get('/ready');
          assert.equal(shutdownRes.status, 503);
          assert.equal(shutdownRes.body.backend, 'shutting_down');
          app.locals.isShuttingDown = false;

          await disconnectDB();
          assert.equal(isDatabaseReady(), false);
          const afterDisconnect = await request(app).get('/ready');
          assert.equal(afterDisconnect.status, 503);
          assert.equal(afterDisconnect.body.db, 'down');
        })().catch((e) => { console.error(e); process.exit(1); });
        `,
        {
          ...prodSecrets(),
          NODE_ENV: 'production',
          DEMO_MODE: 'false',
          MONGODB_URI: mongoUri,
          USE_IN_MEMORY_DB: 'false',
          DISABLE_DB_PERSIST: 'false',
          PYTHON_SERVICE_URL: 'http://127.0.0.1:59991',
        }
      );
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('14. dbCheck.js requires explicit diagnostic configuration from either working directory', async () => {
    const runDbCheck = (scriptRel, cwd, envOverrides) =>
      new Promise((resolve, reject) => {
        const env = { ...process.env };
        delete env.NODE_TEST_CONTEXT;
        Object.assign(env, envOverrides);
        const child = spawn(process.execPath, [scriptRel], {
          cwd,
          env,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => { stdout += d.toString(); });
        child.stderr.on('data', (d) => { stderr += d.toString(); });
        child.on('error', reject);
        child.on('exit', (code) => resolve({ code, stdout, stderr }));
      });

    for (const [cwd, rel] of [
      [backendDir, 'scripts/dbCheck.js'],
      [repoRoot, 'backend/scripts/dbCheck.js'],
    ]) {
      const missingRes = await runDbCheck(rel, cwd, {
        NODE_ENV: 'development',
        MONGODB_URI: 'mongodb://127.0.0.1:1/unused',
        MONGODB_DIAGNOSTICS_URI: '',
        MONGODB_DIAGNOSTICS_DB: '',
        USE_IN_MEMORY_DB: 'false',
      });
      assert.equal(missingRes.code, 1);
      assert.match(missingRes.stderr, /CONFIG_REQUIRED/);
      assert.ok(!missingRes.stderr.includes('127.0.0.1'));
    }
  });
});
