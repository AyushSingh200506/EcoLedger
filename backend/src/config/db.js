const mongoose = require('mongoose');
const { useExternalMongo, validateConnectTimeoutMs } = require('./createModel');
const { loadFromDisk, clearLocalDb, getDbFilePath, isDiskPersistenceDisabled } = require('./localModel');
const { verifyMongoStartup, verifyLocalStartup } = require('../services/databaseStartupGate');

function sanitizeMongoErrorMessage(message, uri) {
  let safe = String(message || 'Unknown database connection error');
  if (uri) {
    safe = safe.split(uri).join('<redacted-uri>');
    try {
      const parsed = new URL(uri);
      if (parsed.password) {
        safe = safe.split(parsed.password).join('<redacted>');
        safe = safe.split(decodeURIComponent(parsed.password)).join('<redacted>');
      }
      if (parsed.username) {
        safe = safe.split(`${parsed.username}:`).join('<redacted>:');
      }
    } catch {
      // Fall back to scheme-level regex redaction below
    }
  }
  return safe.replace(/mongodb(\+srv)?:\/\/[^@\s]+@/gi, 'mongodb$1://<redacted>@');
}

let errorListenerAttached = false;
let dbInitialized = false;

function isDatabaseReady() {
  if (!dbInitialized) {
    return false;
  }
  try {
    if (useExternalMongo()) {
      return mongoose.connection.readyState === 1;
    }
    return process.env.NODE_ENV !== 'production';
  } catch {
    return false;
  }
}

async function connectDB() {
  dbInitialized = false;
  if (useExternalMongo()) {
    const uri = process.env.MONGODB_URI.trim();
    const timeoutMs = validateConnectTimeoutMs();
    if (!errorListenerAttached) {
      errorListenerAttached = true;
      mongoose.connection.on('error', (connErr) => {
        console.error(`[DB Error] ${sanitizeMongoErrorMessage(connErr?.message, process.env.MONGODB_URI)}`);
      });
    }
    try {
      await mongoose.connect(uri, {
        serverSelectionTimeoutMS: timeoutMs,
        connectTimeoutMS: timeoutMs,
        socketTimeoutMS: Math.max(timeoutMs * 4, 45000),
        maxPoolSize: 20,
        autoIndex: false,
        autoCreate: false,
      });
      await verifyMongoStartup(mongoose.connection.db);
    } catch (err) {
      dbInitialized = false;
      await mongoose.disconnect().catch(() => {});
      if (err?.message?.startsWith('[DB Startup]')) {
        throw err;
      }
      const safeMsg = sanitizeMongoErrorMessage(err?.message, uri);
      throw new Error(`[DB] Failed to connect to MongoDB: ${safeMsg}`);
    }
    dbInitialized = true;
    console.log('[DB] Connected to MongoDB');
    return { mode: 'external' };
  }

  try {
    if (!isDiskPersistenceDisabled()) await verifyLocalStartup(getDbFilePath());
    loadFromDisk();
  } catch (err) {
    dbInitialized = false;
    throw err;
  }
  dbInitialized = true;
  if (isDiskPersistenceDisabled()) {
    console.log('[DB] Using in-memory test store (disk persistence disabled)');
    return { mode: 'memory', uri: 'memory://local' };
  }
  console.log(`[DB] Using local persisted JSON Mongo-compatible store at ${getDbFilePath()} (set MONGODB_URI for Atlas)`);
  return { mode: 'local', uri: `local://${getDbFilePath()}` };
}

async function disconnectDB() {
  dbInitialized = false;
  if (mongoose.connection.readyState !== 0) {
    await mongoose.disconnect();
  }
  clearLocalDb();
}

module.exports = { connectDB, disconnectDB, isDatabaseReady, sanitizeMongoErrorMessage };
