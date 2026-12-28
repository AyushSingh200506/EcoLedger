const { BACKEND_ENV_PATH, ROOT_ENV_PATH, loadEnvFiles } = require('./config/env');

loadEnvFiles();

const app = require('./app');
const { connectDB, disconnectDB } = require('./config/db');
const { isDemoModeEnabled, isProduction, validateRuntimeConfig, validateSecrets } = require('./config/secrets');
const { checkPythonHealth, safePythonEndpoint } = require('./services/pythonClient');
const { verifyFactorDeployment, assertFactorDeploymentState,
  safeFactorVerificationError } = require('./services/businessInitialization');
const mongoose = require('mongoose');

let server = null;
let shuttingDown = false;

async function shutdown(signal, exitCode = 0, { exitFn = (code) => process.exit(code) } = {}) {
  if (shuttingDown) return;
  shuttingDown = true;
  app.locals.isShuttingDown = true;
  console.log(`[Backend] Received ${signal}; draining HTTP connections and closing database...`);

  const forceTimer = setTimeout(() => {
    console.error('[Backend] Shutdown timed out; forcing exit.');
    exitFn(1);
  }, 10000);
  forceTimer.unref();

  try {
    if (server) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
    await disconnectDB();
    clearTimeout(forceTimer);
    console.log('[Backend] Graceful shutdown complete.');
    exitFn(exitCode);
  } catch (err) {
    clearTimeout(forceTimer);
    console.error('[Shutdown Error]', err?.message || String(err));
    exitFn(1);
  }
}

async function start() {
  validateSecrets();
  validateRuntimeConfig();
  const PORT = Number(process.env.PORT) || 5000;
  console.log(`Demo mode: ${!isProduction() && isDemoModeEnabled() ? 'on' : 'off'}`);
  const database = await connectDB();
  if (database.mode === 'external') {
    try { await verifyFactorDeployment(mongoose.connection.db); }
    catch (error) {
      console.error('[Factor deployment verification]', JSON.stringify(safeFactorVerificationError(error)));
      await disconnectDB();
      throw new Error('[Startup Error] A verified factor deployment is required.');
    }
    app.locals.factorDeploymentGuard = () => assertFactorDeploymentState(mongoose.connection.db);
  }
  server = app.listen(PORT, async () => {
    console.log(`[Backend] EcoLedger API listening on http://localhost:${PORT}`);
    const pyHealth = await checkPythonHealth();
    if (pyHealth !== 'ok') {
      console.warn(
        `[Startup Warning] Python calculation service is down at ${safePythonEndpoint()}.`
      );
    }
  });
  return server;
}

if (require.main === module) {
  process.on('SIGTERM', () => shutdown('SIGTERM', 0));
  process.on('SIGINT', () => shutdown('SIGINT', 0));
  process.on('unhandledRejection', (reason) => {
    console.error('[UnhandledRejection]', reason?.message || String(reason));
  });
  process.on('uncaughtException', (err) => {
    console.error('[UncaughtException]', err?.message || String(err));
    shutdown('uncaughtException', 1);
  });

  start().catch((err) => {
    console.error('[Startup Error]', err?.message || String(err));
    process.exit(1);
  });
}

module.exports = { start, shutdown, loadEnvFiles, BACKEND_ENV_PATH, ROOT_ENV_PATH };
