const mongoose = require('mongoose');
const { useExternalMongo } = require('./createModel');
const { loadFromDisk, clearLocalDb } = require('./localModel');

function sanitizeMongoErrorMessage(message, uri) {
  let safe = String(message || 'Unknown database connection error');
  if (uri) {
    safe = safe.split(uri).join('<redacted-uri>');
  }
  return safe.replace(/mongodb(\+srv)?:\/\/[^@\s]+@/gi, 'mongodb$1://<redacted>@');
}

async function connectDB() {
  if (useExternalMongo()) {
    const uri = process.env.MONGODB_URI.trim();
    const timeoutMs = Number(process.env.MONGODB_CONNECT_TIMEOUT_MS) || 5000;
    try {
      await mongoose.connect(uri, {
        serverSelectionTimeoutMS: timeoutMs,
        connectTimeoutMS: timeoutMs,
      });
      await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
    } catch (err) {
      const safeMsg = sanitizeMongoErrorMessage(err?.message, uri);
      throw new Error(`[DB] Failed to connect to MongoDB: ${safeMsg}`);
    }
    console.log('[DB] Connected to MongoDB');
    return { mode: 'external' };
  }

  loadFromDisk();
  console.log('[DB] Using local persisted JSON Mongo-compatible store (set MONGODB_URI for Atlas)');
  return { mode: 'local', uri: 'local://ecoledger-db.json' };
}

async function disconnectDB() {
  if (useExternalMongo()) {
    await mongoose.disconnect();
  } else {
    clearLocalDb();
  }
}

module.exports = { connectDB, disconnectDB };
