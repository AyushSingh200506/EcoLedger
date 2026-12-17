const mongoose = require('mongoose');
const { LocalModel } = require('./localModel');

function useExternalMongo() {
  const uri = process.env.MONGODB_URI && process.env.MONGODB_URI.trim();
  const forceLocal = process.env.USE_IN_MEMORY_DB === 'true';
  return Boolean(uri && !forceLocal);
}

function createModel(name, schema, localValidator = null) {
  if (useExternalMongo()) {
    return mongoose.models[name] || mongoose.model(name, schema);
  }
  return new LocalModel(name, localValidator);
}

module.exports = { createModel, useExternalMongo };
