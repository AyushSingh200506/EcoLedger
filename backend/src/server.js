const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
require('dotenv').config();

const app = require('./app');
const { connectDB } = require('./config/db');
const { seedDatabase } = require('./services/seedService');

const PORT = Number(process.env.PORT) || 5000;

async function start() {
  await connectDB();
  await seedDatabase();
  app.listen(PORT, () => {
    console.log(`[Backend] EcoLedger API listening on http://localhost:${PORT}`);
  });
}

start().catch((err) => {
  console.error('[Startup Error]', err);
  process.exit(1);
});
