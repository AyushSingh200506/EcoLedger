const mongoose = require('mongoose');
const { LocalModel } = require('../config/localModel');
const { useExternalMongo } = require('../config/createModel');
const { isDemoModeEnabled } = require('../config/secrets');

const DEMO_EMAIL = 'owner@abcmanufacturing.com';
const DEMO_OPERATION = 'demo-company-v1';
const localJournal = new LocalModel('EcoledgerBusinessOperation');

async function demoRecord() {
  if (useExternalMongo()) {
    if (!mongoose.connection.db) return null;
    return mongoose.connection.db.collection('ecoledger_business_operations').findOne({ _id: DEMO_OPERATION });
  }
  return localJournal.findById(DEMO_OPERATION);
}

function sameId(a, b) {
  const valid = id => (typeof id === 'string' || id instanceof mongoose.Types.ObjectId) &&
    /^[a-f0-9]{24}$/i.test(String(id));
  return valid(a) && valid(b) && String(a).toLowerCase() === String(b).toLowerCase();
}

async function authorizedDemoUser(user) {
  if (!isDemoModeEnabled() || user?.email !== DEMO_EMAIL || user.isVerified !== true ||
      user.role !== 'owner') return false;
  const record = await demoRecord();
  return record?._id === DEMO_OPERATION && record.version === 1 && record.state === 'completed' &&
    sameId(record.userId, user._id) && sameId(record.organizationId, user.organizationId);
}

// Test fixtures use the same identity checks as the explicit development command.
async function recordTestDemo(user) {
  if (process.env.NODE_ENV !== 'test' || !process.env.NODE_TEST_CONTEXT) throw new Error('Test fixture only');
  const record = { _id: DEMO_OPERATION, version: 1, state: 'completed',
    userId: user._id, organizationId: user.organizationId };
  if (useExternalMongo()) {
    const { _id, ...fields } = record;
    await mongoose.connection.db.collection('ecoledger_business_operations')
      .updateOne({ _id }, { $set: fields }, { upsert: true });
  } else await localJournal.findOneAndUpdate({ _id: DEMO_OPERATION }, { $set: record },
    { upsert: true, new: true });
}

module.exports = { DEMO_EMAIL, DEMO_OPERATION, authorizedDemoUser, recordTestDemo };
