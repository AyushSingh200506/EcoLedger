const path = require('path');
require('dotenv').config({ path: path.join(__dirname, '..', '.env') });
require('dotenv').config({ path: path.join(__dirname, '..', '..', '.env') });
require('dotenv').config();

const { connectDB, disconnectDB } = require('../src/config/db');
const { useExternalMongo } = require('../src/config/createModel');
const Organization = require('../src/models/Organization');
const User = require('../src/models/User');

async function main() {
  const uri = process.env.MONGODB_URI && process.env.MONGODB_URI.trim();
  if (!uri) {
    console.error('[DB Check] MONGODB_URI is not set. Set MONGODB_URI in backend/.env to check MongoDB.');
    process.exit(1);
  }
  if (!useExternalMongo()) {
    console.error('[DB Check] USE_IN_MEMORY_DB=true disables external MongoDB. Unset it to check MongoDB.');
    process.exit(1);
  }

  await connectDB();
  try {
    const [userCount, orgCount] = await Promise.all([
      User.countDocuments(),
      Organization.countDocuments(),
    ]);
    console.log(`[DB Check] Users: ${userCount}, Organizations: ${orgCount}`);
  } finally {
    await disconnectDB();
  }
}

main().catch((err) => {
  console.error('[DB Check Error]', err?.message || String(err));
  process.exit(1);
});
