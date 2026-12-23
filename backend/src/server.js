const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
require('dotenv').config({ path: path.join(__dirname, '..', '..', '..', '.env') });
require('dotenv').config();

const app = require('./app');
const { connectDB } = require('./config/db');
const { isDemoModeEnabled, validateSecrets } = require('./config/secrets');
const { checkPythonHealth } = require('./services/pythonClient');
const { seedDatabase } = require('./services/seedService');

const PORT = Number(process.env.PORT) || 5000;

async function start() {
  validateSecrets();
  console.log(`Demo mode: ${isDemoModeEnabled() ? 'on' : 'off'}`);
  await connectDB();
  await seedDatabase();
  app.listen(PORT, async () => {
    console.log(`[Backend] EcoLedger API listening on http://localhost:${PORT}`);
    const pyHealth = await checkPythonHealth();
    if (pyHealth !== 'ok') {
      console.warn(
        `[Startup Warning] Python calculation service is down at ${process.env.PYTHON_SERVICE_URL || 'http://127.0.0.1:8000'}. Start the Python service on port 8000.`
      );
    }
  });
}

start().catch((err) => {
  console.error('[Startup Error]', err?.message || String(err));
  process.exit(1);
});
