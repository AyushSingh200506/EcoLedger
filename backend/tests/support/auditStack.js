// Private, disposable services. No supplied database URI, .env file or external AI provider is used.
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createInterface } = require('node:readline');
const { Writable } = require('node:stream');

const root = path.resolve(__dirname, '../../..');
const pythonDir = path.join(root, 'python-services');
const interpreter = path.join(pythonDir, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');

async function startStack(t) {
  Object.assign(process.env, {
    NODE_ENV: 'test', DEMO_MODE: 'false', DISABLE_DB_PERSIST: 'true',
    USE_IN_MEMORY_DB: 'false', DISABLE_RATE_LIMIT: 'true', MONGOMS_RUNTIME_DOWNLOAD: 'false',
    JWT_ACCESS_SECRET: randomBytes(32).toString('hex'),
    JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
    INTERNAL_SERVICE_SECRET: randomBytes(32).toString('hex'),
  });
  delete process.env.MONGODB_URI;
  delete process.env.TEST_MONGODB_URI;
  const { MongoMemoryReplSet } = require('mongodb-memory-server');
  const mongo = await MongoMemoryReplSet.create({ replSet: { count: 1, storageEngine: 'wiredTiger' } });
  process.env.MONGODB_URI = mongo.getUri('phase1');
  let db, child;
  t.after(async () => {
    if (child && child.exitCode === null) child.kill();
    try { if (db) await db.disconnectDB(); } finally { await mongo.stop(); }
  });

  // Bind port zero before reporting readiness, avoiding races with local development servers.
  const bootstrap = [
    'import socket, uvicorn, dotenv',
    'dotenv.load_dotenv = lambda *a, **kw: False',
    'from app.main import app',
    's = socket.socket()',
    's.bind(("127.0.0.1", 0))',
    's.listen()',
    'print(s.getsockname()[1], flush=True)',
    'uvicorn.Server(uvicorn.Config(app, log_level="error")).run(sockets=[s])',
  ].join('\n');
  child = spawn(fs.existsSync(interpreter) ? interpreter : 'python', ['-B', '-c', bootstrap], {
    cwd: pythonDir, windowsHide: true, stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, GEMINI_API_KEY: '', OPENAI_API_KEY: '', LLM_API_KEY: '',
      APP_ENV: 'test', PYTHON_DOTENV_DISABLED: '1' },
  });
  const lines = createInterface({ input: child.stdout });
  const [port] = await Promise.race([
    once(lines, 'line', { signal: AbortSignal.timeout(30000) }),
    once(child, 'exit').then(() => { throw new Error('Private FastAPI process exited before startup'); }),
  ]);
  if (!/^\d+$/.test(port)) throw new Error('FastAPI did not report its bound port');
  process.env.PYTHON_SERVICE_URL = 'http://127.0.0.1:' + port;

  const app = require('../../src/app');
  const { MongoClient } = require('mongoose').mongo;
  const { acquireOwnership } = require('../../src/services/migrationOwnership');
  const { runInvoiceMigration, mongoStore } = require('../../src/services/invoiceMigration');
  const client = new MongoClient(process.env.MONGODB_URI);
  try {
    await client.connect();
    const database = client.db();
    const lock = await acquireOwnership(client, database);
    try { await runInvoiceMigration(mongoStore(database, lock)); }
    finally { await lock.release(); }
  } finally { await client.close(); }
  db = require('../../src/config/db');
  await db.connectDB();
  const python = require('../../src/services/pythonClient');
  if (await python.checkPythonHealth(10000) !== 'ok') throw new Error('Private FastAPI unavailable');
  await require('../../src/services/seedService').seedEmissionFactors();
  return app;
}

// Keep PDFKit's real output in memory. Never open an application report file.
function capturePdf(t) {
  const buffers = [];
  const original = fs.createWriteStream;
  t.mock.method(fs, 'createWriteStream', function (file, ...args) {
    if (path.dirname(file) !== path.join(root, 'backend', 'generated_reports')) {
      return original.call(this, file, ...args);
    }
    return new Writable({ write(chunk, enc, done) { buffers.push(chunk); done(); } });
  });
  return () => Buffer.concat(buffers);
}

module.exports = { startStack, capturePdf };
