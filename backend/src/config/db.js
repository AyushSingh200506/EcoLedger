const mongoose = require('mongoose');
const { useExternalMongo } = require('./createModel');
const { loadFromDisk, clearLocalDb } = require('./localModel');

async function connectDB() {
  if (useExternalMongo()) {
    const uri = process.env.MONGODB_URI.trim();
    await mongoose.connect(uri);
    console.log('[DB] Connected to external MongoDB');
    return { mode: 'external', uri };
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
