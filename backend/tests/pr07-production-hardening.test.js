const { preparePrivateMongo } = require('./support/preparePrivateMongo');
process.env.NODE_ENV = 'test';
process.env.USE_IN_MEMORY_DB = 'true';
process.env.DISABLE_DB_PERSIST = 'true';
process.env.DEMO_MODE = 'false';
process.env.DISABLE_RATE_LIMIT = 'true';

const { execFileSync, spawn } = require('node:child_process');
const crypto = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const backendDir = path.join(__dirname, '..');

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

describe('PR07 Production & Deployment Hardening', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ecoledger-pr07-'));
  const isolatedUploads = path.join(tempRoot, 'uploads');
  const isolatedReports = path.join(tempRoot, 'reports');
  fs.mkdirSync(isolatedUploads, { recursive: true });
  fs.mkdirSync(isolatedReports, { recursive: true });

  const prevUploadDir = process.env.UPLOAD_DIR;
  const prevReportDir = process.env.REPORT_DIR;

  let app;
  let connectDB;
  let disconnectDB;
  let seedEmissionFactors;
  let validateRuntimeConfig;
  let Document;
  let prodMongod = null;
  let prodMongoUri = '';
  let prodMongoSkipReason = '';

  before(async () => {
    process.env.UPLOAD_DIR = isolatedUploads;
    process.env.REPORT_DIR = isolatedReports;

    app = require('../src/app');
    ({ connectDB, disconnectDB } = require('../src/config/db'));
    ({ seedEmissionFactors } = require('../src/services/seedService'));
    ({ validateRuntimeConfig } = require('../src/config/secrets'));
    Document = require('../src/models/Document');

    await connectDB();
    await seedEmissionFactors();

    try {
      const { MongoMemoryReplSet } = require('mongodb-memory-server');
      prodMongod = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
      prodMongoUri = prodMongod.getUri('ecoledger_pr07_prod');
      await preparePrivateMongo(prodMongoUri, { deployFactors: true });
    } catch (err) {
      prodMongoSkipReason = `MongoMemoryServer unavailable (${err?.message || 'unknown error'})`;
    }
  });

  after(async () => {
    if (prevUploadDir === undefined) delete process.env.UPLOAD_DIR;
    else process.env.UPLOAD_DIR = prevUploadDir;
    if (prevReportDir === undefined) delete process.env.REPORT_DIR;
    else process.env.REPORT_DIR = prevReportDir;

    await disconnectDB();
    if (prodMongod) {
      await prodMongod.stop();
    }
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  it('rejects placeholder, reused, or weak production secrets and invalid runtime URLs/ports', () => {
    assert.throws(() => {
      execFileSync(process.execPath, ['-e', "require('./src/config/secrets')"], {
        cwd: backendDir,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          JWT_ACCESS_SECRET: 'replace-with-random-secret-at-least-32-chars',
          JWT_REFRESH_SECRET: 'b'.repeat(32),
          INTERNAL_SERVICE_SECRET: 'c'.repeat(32),
        },
        stdio: 'pipe',
      });
    });

    assert.throws(() => {
      execFileSync(process.execPath, ['-e', "require('./src/config/secrets')"], {
        cwd: backendDir,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          JWT_ACCESS_SECRET: 'same-secret-32-characters-long!!',
          JWT_REFRESH_SECRET: 'same-secret-32-characters-long!!',
          INTERNAL_SERVICE_SECRET: 'c'.repeat(32),
        },
        stdio: 'pipe',
      });
    });

    assert.throws(() => {
      execFileSync(process.execPath, ['-e', "require('./src/config/secrets')"], {
        cwd: backendDir,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          JWT_ACCESS_SECRET: 'a'.repeat(32),
          JWT_REFRESH_SECRET: 'b'.repeat(32),
          INTERNAL_SERVICE_SECRET: 'a'.repeat(32),
        },
        stdio: 'pipe',
      });
    });

    const invalidConfigs = [
      { PORT: 'notaport' },
      { PORT: '70000' },
      { PYTHON_SERVICE_URL: 'ftp://127.0.0.1:8000' },
      { CLIENT_URL: '*' },
      { CLIENT_URL: 'not-a-url' },
      { MONGODB_URI: 'http://localhost:27017/db', USE_IN_MEMORY_DB: 'false' },
      { PYTHON_SERVICE_TIMEOUT_MS: '100' },
    ];
    for (const badEnv of invalidConfigs) {
      assert.throws(() => {
        execFileSync(
          process.execPath,
          ['-e', "require('./src/config/secrets').validateRuntimeConfig()"],
          {
            cwd: backendDir,
            env: {
              ...process.env,
              NODE_ENV: 'test',
              ...badEnv,
            },
            stdio: 'pipe',
          }
        );
      });
    }
    assert.doesNotThrow(() => validateRuntimeConfig());
  });

  it('sets security headers, locks production CORS fallback, and ignores DISABLE_RATE_LIMIT in production', async (t) => {
    const res = await request(app).get('/health');
    assert.equal(res.status, 200);
    assert.equal(res.headers['x-powered-by'], undefined);
    assert.equal(res.headers['x-content-type-options'], 'nosniff');
    assert.equal(res.headers['referrer-policy'], 'no-referrer');
    assert.equal(res.headers['cross-origin-resource-policy'], 'same-site');

    if (!prodMongoUri) {
      t.skip(prodMongoSkipReason);
      return;
    }

    // Production child process check: unconfigured CLIENT_URL blocks localhost CORS, and DISABLE_RATE_LIMIT=true is ignored
    const prodCheckScript = `
      const request = require('supertest');
      const assert = require('node:assert/strict');
      const { connectDB, disconnectDB } = require('./src/config/db');
      const app = require('./src/app');
      (async () => {
        await connectDB();
        const corsRes = await request(app).get('/health').set('Origin', 'http://localhost:5173');
        assert.equal(corsRes.headers['access-control-allow-origin'], undefined);
        for (let i = 0; i < 10; i++) {
          await request(app).post('/api/v1/auth/login').send({ email: 'prod-rl@test.local', password: 'WrongPassword1!' });
        }
        const blocked = await request(app).post('/api/v1/auth/login').send({ email: 'prod-rl@test.local', password: 'WrongPassword1!' });
        assert.equal(blocked.status, 429);
        await disconnectDB();
      })().catch((e) => { console.error(e); process.exit(1); });
    `;
    await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['-e', prodCheckScript], {
        cwd: backendDir,
        env: {
          ...process.env,
          NODE_ENV: 'production',
          MONGODB_URI: prodMongoUri,
          USE_IN_MEMORY_DB: 'false',
          DISABLE_DB_PERSIST: 'false',
          DISABLE_RATE_LIMIT: 'true',
          CLIENT_URL: '',
          JWT_ACCESS_SECRET: crypto.randomBytes(32).toString('hex'),
          JWT_REFRESH_SECRET: crypto.randomBytes(32).toString('hex'),
          INTERNAL_SERVICE_SECRET: crypto.randomBytes(32).toString('hex'),
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let errOut = '';
      child.stdout.on('data', (d) => { errOut += d.toString(); });
      child.stderr.on('data', (d) => { errOut += d.toString(); });
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code === 0) resolve();
        else reject(new Error(`prodCheckScript failed (${code}):\n${errOut}`));
      });
    });
  });

  it('isolates UPLOAD_DIR/REPORT_DIR, blocks SVG-as-CSV, blocks traversal storageKey, and cleans failed upload files', async () => {
    const reg = await request(app)
      .post('/api/v1/auth/register')
      .send({
        companyName: 'Upload Hardening Co',
        name: 'Uploader',
        email: 'uploader@pr07.test',
        password: 'StrongPassword!123',
      });
    assert.equal(reg.status, 201);
    const token = reg.body.accessToken;

    // 1. Disguised SVG/HTML uploaded as .csv must return 400 and leave zero temp files
    const svgCsv = await request(app)
      .post('/api/v1/documents/upload')
      .set('Authorization', `Bearer ${token}`)
      .attach('file', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), {
        filename: 'evil.csv',
        contentType: 'text/csv',
      });
    assert.equal(svgCsv.status, 400);
    assert.deepEqual(fs.readdirSync(isolatedUploads), []);

    // 2. If Document.create fails after multer writes temp file, temp file must be cleaned up
    const origCreate = Document.create.bind(Document);
    Document.create = async () => {
      throw new Error('Injected Document DB failure');
    };
    try {
      const failUpload = await request(app)
        .post('/api/v1/documents/upload')
        .set('Authorization', `Bearer ${token}`)
        .attach('file', Buffer.from('%PDF-1.4\nTest\n%%EOF'), {
          filename: 'fail-cleanup.pdf',
          contentType: 'application/pdf',
        });
      assert.equal(failUpload.status, 500);
      assert.deepEqual(fs.readdirSync(isolatedUploads), []);
    } finally {
      Document.create = origCreate;
    }

    // 3. Path traversal storageKey on process fails safely with 404 FILE_MISSING
    const okUpload = await request(app)
      .post('/api/v1/documents/upload')
      .set('Authorization', `Bearer ${token}`)
      .attach('file', Buffer.from('%PDF-1.4\nValid Invoice\n%%EOF'), {
        filename: 'valid.pdf',
        contentType: 'application/pdf',
      });
    assert.equal(okUpload.status, 201);
    assert.equal(fs.readdirSync(isolatedUploads).length, 1);

    await Document.findByIdAndUpdate(okUpload.body._id, {
      $set: { 'file.storageKey': '../../package.json' },
    });
    const procRes = await request(app)
      .post(`/api/v1/documents/${okUpload.body._id}/process`)
      .set('Authorization', `Bearer ${token}`);
    assert.equal(procRes.status, 404);

    // 4. Report generation & download use isolated REPORT_DIR cleanly with nosniff header
    await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .send({
        activityType: 'electricity',
        quantity: 100,
        unit: 'kWh',
        reportingPeriodKey: '2026-11',
      });
    const { recalculatePeriod } = require('../src/services/calculationService');
    await recalculatePeriod(reg.body.organization._id, '2026-11', { recalculate: true, fallbackToLocal: true });

    const repRes = await request(app)
      .post('/api/v1/reports/generate')
      .set('Authorization', `Bearer ${token}`)
      .send({ period: '2026-11' });
    assert.equal(repRes.status, 201);
    assert.equal(fs.readdirSync(isolatedReports).length, 1);

    const dlRes = await request(app)
      .get(`/api/v1/reports/${repRes.body._id}/download`)
      .set('Authorization', `Bearer ${token}`);
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(dlRes.body.subarray(0, 5).toString('latin1'), '%PDF-');
  });

  it('reports 503 during shutdown on /health, /ready, /api/v1/health and exits cleanly on SIGTERM without secret leakage', async (t) => {
    const okReady = await request(app).get('/ready');
    assert.equal(okReady.status, 200);
    assert.equal(okReady.body.ready, true);

    app.locals.isShuttingDown = true;
    try {
      assert.equal((await request(app).get('/health')).status, 503);
      assert.equal((await request(app).get('/ready')).status, 503);
      assert.equal((await request(app).get('/api/v1/health')).status, 503);
    } finally {
      app.locals.isShuttingDown = false;
    }

    if (!prodMongoUri) {
      t.skip(prodMongoSkipReason);
      return;
    }

    const port = await getFreePort();
    const jwtAccess = crypto.randomBytes(32).toString('hex');
    const jwtRefresh = crypto.randomBytes(32).toString('hex');
    const internalSecret = crypto.randomBytes(32).toString('hex');

    let output = '';
    const child = spawn(process.execPath, [path.join(backendDir, 'src', 'server.js')], {
      cwd: backendDir,
      env: {
        ...process.env,
        NODE_ENV: 'production',
        PORT: String(port),
        DEMO_MODE: 'false',
        MONGODB_URI: prodMongoUri,
        USE_IN_MEMORY_DB: 'false',
        DISABLE_DB_PERSIST: 'false',
        CLIENT_URL: `https://127.0.0.1:${port}`,
        PYTHON_SERVICE_URL: 'http://127.0.0.1:59994',
        UPLOAD_DIR: isolatedUploads,
        REPORT_DIR: isolatedReports,
        JWT_ACCESS_SECRET: jwtAccess,
        JWT_REFRESH_SECRET: jwtRefresh,
        INTERNAL_SERVICE_SECRET: internalSecret,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', (d) => { output += d.toString(); });
    child.stderr.on('data', (d) => { output += d.toString(); });

    try {
      const deadline = Date.now() + 15000;
      let ready = false;
      while (Date.now() < deadline && !ready) {
        if (child.exitCode !== null) break;
        try {
          const r = await fetch(`http://127.0.0.1:${port}/ready`);
          if (r.status === 200) ready = true;
        } catch {
          await new Promise((r) => setTimeout(r, 100));
        }
      }
      assert.equal(ready, true, `server did not become ready:\n${output}`);

      if (process.platform === 'win32') {
        // On Windows OS, SIGTERM terminates child processes directly without invoking Node signal handlers;
        // verify clean server startup/readiness/no-secret-leakage and directly verify server.shutdown() drain path.
        child.kill('SIGTERM');
        await new Promise((resolve) => {
          const t = setTimeout(resolve, 4000);
          child.once('exit', () => { clearTimeout(t); resolve(); });
        });
        const drainPort = await getFreePort();
        const drainOut = await new Promise((resolve, reject) => {
          const drainChild = spawn(
            process.execPath,
            ['-e', "const { start, shutdown } = require('./src/server'); start().then(() => shutdown('SIGTERM', 0, { exitFn: (c) => process.exit(c) })).catch((e) => { console.error(e); process.exit(1); });"],
            {
              cwd: backendDir,
              env: {
                ...process.env,
                NODE_ENV: 'production',
                PORT: String(drainPort),
                DEMO_MODE: 'false',
                MONGODB_URI: prodMongoUri,
                USE_IN_MEMORY_DB: 'false',
                DISABLE_DB_PERSIST: 'false',
                CLIENT_URL: 'https://127.0.0.1',
                PYTHON_SERVICE_URL: 'http://127.0.0.1:59994',
                UPLOAD_DIR: isolatedUploads,
                REPORT_DIR: isolatedReports,
                JWT_ACCESS_SECRET: jwtAccess,
                JWT_REFRESH_SECRET: jwtRefresh,
                INTERNAL_SERVICE_SECRET: internalSecret,
              },
              stdio: ['ignore', 'pipe', 'pipe'],
            }
          );
          let out = '';
          drainChild.stdout.on('data', (d) => { out += d.toString(); });
          drainChild.stderr.on('data', (d) => { out += d.toString(); });
          drainChild.on('error', reject);
          drainChild.on('exit', (code) => {
            if (code === 0) resolve(out);
            else reject(new Error(`drainChild exited ${code}:\n${out}`));
          });
        });
        assert.match(drainOut, /Graceful shutdown complete/);
      } else {
        child.kill('SIGTERM');
        const exitCode = await new Promise((resolve) => {
          const t = setTimeout(() => resolve(-1), 8000);
          child.once('exit', (code) => {
            clearTimeout(t);
            resolve(code);
          });
        });
        assert.equal(exitCode, 0, `unexpected SIGTERM exit code ${exitCode}:\n${output}`);
        assert.match(output, /Graceful shutdown complete/);
      }
      assert.ok(!output.includes(jwtAccess));
      assert.ok(!output.includes(jwtRefresh));
      assert.ok(!output.includes(internalSecret));
      assert.ok(!output.includes(prodMongoUri));
    } finally {
      if (child.exitCode === null) {
        child.kill('SIGKILL');
      }
    }
  });
});
