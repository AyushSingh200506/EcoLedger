import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FRONTEND_DIR = path.resolve(__dirname, '../..');
const REPO_ROOT = path.resolve(FRONTEND_DIR, '..');
const BACKEND_DIR = path.join(REPO_ROOT, 'backend');
const backendRequire = createRequire(path.join(BACKEND_DIR, 'package.json'));

export function getFreePort() {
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

async function waitForHttpReady(url, checkFn, timeoutMs = 20_000, childRef = null) {
  const deadline = Date.now() + timeoutMs;
  let lastErr = null;
  while (Date.now() < deadline) {
    if (childRef && childRef.exitCode !== null) {
      throw new Error(`Process exited prematurely with code ${childRef.exitCode}`);
    }
    try {
      const res = await fetch(url);
      if (await checkFn(res)) return;
      lastErr = new Error(`Unexpected status ${res.status} from ${url}`);
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}: ${lastErr?.message || 'unknown error'}`);
}

async function stopChildProcess(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolve();
    }, 3000);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill('SIGTERM');
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

export async function startPython({ internalServiceSecret } = {}) {
  const pythonDir = path.join(REPO_ROOT, 'python-services');
  const candidates = [
    path.join(REPO_ROOT, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
    path.join(pythonDir, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python'),
  ];
  const pythonExe = candidates.find((p) => fs.existsSync(p)) || (process.platform === 'win32' ? 'py' : 'python3');
  const port = await getFreePort();
  const baseArgs = pythonExe === 'py' ? ['-3', '-m', 'uvicorn'] : ['-m', 'uvicorn'];

  let logs = '';
  const child = spawn(
    pythonExe,
    [...baseArgs, 'app.main:app', '--host', '127.0.0.1', '--port', String(port)],
    {
      cwd: pythonDir,
      env: {
        ...process.env,
        APP_ENV: 'test',
        INTERNAL_SERVICE_SECRET: internalServiceSecret || crypto.randomBytes(32).toString('hex'),
        GEMINI_API_KEY: '',
        OPENAI_API_KEY: '',
        LLM_API_KEY: '',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  child.stdout.on('data', (c) => { logs += c.toString(); });
  child.stderr.on('data', (c) => { logs += c.toString(); });

  try {
    await waitForHttpReady(
      `http://127.0.0.1:${port}/ready`,
      async (res) => res.status === 200,
      25_000,
      child
    );
  } catch (err) {
    await stopChildProcess(child);
    throw new Error(`Python failed to start: ${err.message}\nLogs:\n${logs}`);
  }

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    async stop() {
      await stopChildProcess(child);
    },
  };
}

export async function startBackend({
  nodeEnv = 'development',
  demoMode = true,
  disableRateLimit = true,
  jwtExpiresIn = '1d',
  clientUrl,
  pythonServiceUrl,
  internalServiceSecret,
  seedFactors = false,
} = {}) {
  const port = await getFreePort();
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecoledger-e2e-'));
  const dbFile = path.join(tempDir, 'ecoledger-db.json');
  const devSecretsFile = path.join(tempDir, 'dev-secrets.json');
  const uploadsDir = path.join(tempDir, 'uploads');
  const reportsDir = path.join(tempDir, 'reports');
  fs.mkdirSync(uploadsDir, { recursive: true });
  fs.mkdirSync(reportsDir, { recursive: true });

  let mongod = null;
  const env = { ...process.env };
  delete env.MONGODB_URI;
  delete env.CLIENT_URL;
  if (nodeEnv === 'production') {
    const { MongoMemoryReplSet } = backendRequire('mongodb-memory-server');
    const { MongoClient } = backendRequire('mongoose').mongo;
    const { acquireOwnership } = backendRequire(path.join(BACKEND_DIR, 'src/services/migrationOwnership.js'));
    const { runInvoiceMigration, mongoStore } = backendRequire(path.join(BACKEND_DIR, 'src/services/invoiceMigration.js'));
    const { factorManifest, deployFactors, FACTOR_VERSION } = backendRequire(path.join(BACKEND_DIR, 'src/services/businessInitialization.js'));

    mongod = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
    const prodUri = mongod.getUri('ecoledger_e2e_prod');
    const client = new MongoClient(prodUri);
    try {
      await client.connect();
      const db = client.db('ecoledger_e2e_prod');
      const ownership = await acquireOwnership(client, db);
      try {
        await runInvoiceMigration(mongoStore(db, ownership));
      } finally {
        await ownership.release();
      }
      const factors = await acquireOwnership(client, db, { resourceId: FACTOR_VERSION });
      try {
        await deployFactors(db, factors, await factorManifest());
      } finally {
        await factors.release();
      }
    } finally {
      await client.close();
    }
    env.MONGODB_URI = prodUri;
  }
  const shouldSeedLocal = seedFactors && nodeEnv !== 'production';
  if (shouldSeedLocal) {
    const seedPath = path.join(REPO_ROOT, 'seed', 'emission-factors.json');
    const rawFactors = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
    const emissionfactors = rawFactors.map((item) => ({
      ...item,
      _id: crypto.randomBytes(12).toString('hex'),
      status: 'active',
    }));
    fs.writeFileSync(dbFile, JSON.stringify({ emissionfactors }, null, 2), 'utf8');
  }
  Object.assign(env, {
    NODE_ENV: nodeEnv,
    PORT: String(port),
    DEMO_MODE: demoMode ? 'true' : 'false',
    DISABLE_RATE_LIMIT: disableRateLimit ? 'true' : 'false',
    JWT_EXPIRES_IN: jwtExpiresIn,
    JWT_ACCESS_SECRET: crypto.randomBytes(32).toString('hex'),
    JWT_REFRESH_SECRET: crypto.randomBytes(32).toString('hex'),
    INTERNAL_SERVICE_SECRET: internalServiceSecret || crypto.randomBytes(32).toString('hex'),
    LOCAL_DB_FILE: dbFile,
    DEV_SECRETS_FILE: devSecretsFile,
    UPLOAD_DIR: uploadsDir,
    REPORT_DIR: reportsDir,
    PYTHON_SERVICE_URL: pythonServiceUrl || 'http://127.0.0.1:19999',
    USE_IN_MEMORY_DB: nodeEnv === 'production' || shouldSeedLocal ? 'false' : 'true',
    DISABLE_DB_PERSIST: nodeEnv === 'production' || shouldSeedLocal ? 'false' : 'true',
  });
  if (clientUrl) {
    env.CLIENT_URL = clientUrl;
  }

  let logs = '';
  const child = spawn(process.execPath, [path.join(BACKEND_DIR, 'src', 'server.js')], {
    cwd: BACKEND_DIR,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => {
    logs += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    logs += chunk.toString();
  });

  try {
    await waitForHttpReady(
      `http://127.0.0.1:${port}/health`,
      async (res) => res.status === 200,
      30_000,
      child
    );
  } catch (err) {
    await stopChildProcess(child);
    if (mongod) await mongod.stop().catch(() => {});
    fs.rmSync(tempDir, { recursive: true, force: true });
    throw new Error(`Backend failed to start: ${err.message}\nLogs:\n${logs}`);
  }

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    tempDir,
    dbFile,
    getLogs: () => logs,
    async stop() {
      await stopChildProcess(child);
      if (mongod) await mongod.stop().catch(() => {});
      fs.rmSync(tempDir, { recursive: true, force: true });
    },
  };
}

export async function startVite({ backendPort, port: requestedPort }) {
  const port = requestedPort || (await getFreePort());
  const viteBin = path.join(FRONTEND_DIR, 'node_modules', 'vite', 'bin', 'vite.js');
  let logs = '';
  const child = spawn(
    process.execPath,
    [viteBin, '--port', String(port), '--strictPort', '--host', '127.0.0.1'],
    {
      cwd: FRONTEND_DIR,
      env: {
        ...process.env,
        VITE_API_TARGET: `http://127.0.0.1:${backendPort}`,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    }
  );
  child.stdout.on('data', (chunk) => {
    logs += chunk.toString();
  });
  child.stderr.on('data', (chunk) => {
    logs += chunk.toString();
  });

  try {
    await waitForHttpReady(
      `http://127.0.0.1:${port}/login`,
      async (res) => res.status === 200,
      20_000,
      child
    );
  } catch (err) {
    await stopChildProcess(child);
    throw new Error(`Vite failed to start: ${err.message}\nLogs:\n${logs}`);
  }

  return {
    port,
    url: `http://127.0.0.1:${port}`,
    getLogs: () => logs,
    async stop() {
      await stopChildProcess(child);
    },
  };
}

function derLen(n) {
  if (n < 128) return Buffer.from([n]);
  const bytes = [];
  let v = n;
  while (v > 0) {
    bytes.unshift(v & 0xff);
    v >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function tlv(tag, ...parts) {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
}

export function createSelfSignedCert() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const oid = (bytes) => tlv(0x06, Buffer.from(bytes));
  const utc = (d) => tlv(0x17, Buffer.from(`${d.toISOString().replace(/[-:T]/g, '').slice(2, 14)}Z`));
  const sha256RsaAlg = tlv(0x30, oid([0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b]), Buffer.from([0x05, 0x00]));
  const cn = tlv(0x30, tlv(0x31, tlv(0x30, oid([0x55, 0x04, 0x03]), tlv(0x0c, Buffer.from('127.0.0.1')))));
  const sanExt = tlv(
    0x30,
    oid([0x55, 0x1d, 0x11]),
    tlv(0x04, tlv(0x30, tlv(0x87, Buffer.from([127, 0, 0, 1]))))
  );
  const now = new Date(Date.now() - 60_000);
  const later = new Date(Date.now() + 86_400_000);
  const serial = crypto.randomBytes(8);
  serial[0] = (serial[0] & 0x7f) | 0x01;

  const tbs = tlv(
    0x30,
    tlv(0xa0, tlv(0x02, Buffer.from([2]))),
    tlv(0x02, serial),
    sha256RsaAlg,
    cn,
    tlv(0x30, utc(now), utc(later)),
    cn,
    spki,
    tlv(0xa3, tlv(0x30, sanExt))
  );
  const sig = crypto.sign('sha256', tbs, privateKey);
  const certDer = tlv(0x30, tbs, sha256RsaAlg, tlv(0x03, Buffer.concat([Buffer.from([0]), sig])));
  return {
    cert: `-----BEGIN CERTIFICATE-----\n${certDer.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END CERTIFICATE-----\n`,
    key: privateKey.export({ type: 'pkcs8', format: 'pem' }),
  };
}

export async function startHttpsProxy({ backendPort, vitePort, port: requestedPort }) {
  const port = requestedPort || (await getFreePort());
  const { cert, key } = createSelfSignedCert();

  const server = https.createServer({ key, cert }, (req, res) => {
    const isApi = typeof req.url === 'string' && req.url.startsWith('/api');
    const targetPort = isApi ? backendPort : vitePort;
    const proxyReq = http.request(
      {
        hostname: '127.0.0.1',
        port: targetPort,
        path: req.url,
        method: req.method,
        headers: {
          ...req.headers,
          host: `127.0.0.1:${targetPort}`,
          'x-forwarded-proto': 'https',
        },
      },
      (proxyRes) => {
        res.writeHead(proxyRes.statusCode || 502, proxyRes.headers);
        proxyRes.pipe(res);
      }
    );
    proxyReq.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502);
      res.end(err.message);
    });
    req.pipe(proxyReq);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });

  return {
    port,
    url: `https://127.0.0.1:${port}`,
    async stop() {
      await new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

export async function startTestStack(options = {}) {
  const vitePort = await getFreePort();
  const viteOrigin = `http://127.0.0.1:${vitePort}`;
  let python = null;
  let internalSecret = options.internalServiceSecret;
  if (options.withPython) {
    internalSecret = internalSecret || crypto.randomBytes(32).toString('hex');
    python = await startPython({ internalServiceSecret: internalSecret });
  }
  const backend = await startBackend({
    clientUrl: options.clientUrl ?? viteOrigin,
    pythonServiceUrl: python?.url,
    internalServiceSecret: internalSecret,
    seedFactors: Boolean(options.seedFactors ?? options.withPython),
    ...options,
  });
  const vite = await startVite({ backendPort: backend.port, port: vitePort });
  return {
    python,
    backend,
    vite,
    baseUrl: vite.url,
    async stop() {
      await vite.stop();
      await backend.stop();
      if (python) await python.stop();
    },
  };
}
