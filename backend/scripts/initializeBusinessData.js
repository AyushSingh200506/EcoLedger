// No environment-file loading. Each command requires explicit operator approval.
const mongoose = require('mongoose');
const { acquireOwnership, startRenewal } = require('../src/services/migrationOwnership');
const { verifyMongoStartup } = require('../src/services/databaseStartupGate');
const { loadEnvFiles } = require('../src/config/env');

async function main(args = process.argv.slice(2)) {
  loadEnvFiles();
  const [command, ...options] = args;
  const valid = command === 'factors' || command === 'demo'
    ? options.length === 1 && options[0] === '--apply'
    : command === 'recover' && options.length === 3 && options[0] === '--organization' &&
      /^[a-f0-9]{24}$/i.test(options[1]) && options[2] === '--apply';
  if (!valid) throw Object.assign(new Error(), { code: 'INVALID_ARGUMENTS' });
  if (command === 'demo' && process.env.NODE_ENV !== 'development') {
    throw Object.assign(new Error(), { code: 'DEVELOPMENT_ONLY' });
  }
  if (!process.env.MONGODB_URI) throw Object.assign(new Error(), { code: 'MONGODB_REQUIRED' });
  let ownership, renewal;
  try {
    await mongoose.connect(process.env.MONGODB_URI, { autoIndex: false, autoCreate: false,
      serverSelectionTimeoutMS: 5000 });
    const db = mongoose.connection.db, client = mongoose.connection.getClient();
    if (command === 'demo' && (process.env.ECOLEDGER_DEMO_DATABASE !== db.databaseName ||
        !/[_-](dev|development|test)$/i.test(db.databaseName))) {
      throw Object.assign(new Error(), { code: 'DEMO_DATABASE_REQUIRED' });
    }
    const hello = await db.admin().command({ hello: 1 });
    if (!hello.setName && hello.msg !== 'isdbgrid') throw Object.assign(new Error(), { code: 'REPLICA_SET_REQUIRED' });
    await verifyMongoStartup(db);
    const { factorManifest, deployFactors, recoverCalculations } = require('../src/services/businessInitialization');
    const organization = command === 'recover' ? new mongoose.Types.ObjectId(options[1]) : null;
    const resourceId = command === 'factors' ? 'emission-factors-2026-v1' :
      command === 'demo' ? 'demo-company-v1' : 'calculation-recovery-v1:' + options[1].toLowerCase();
    ownership = await acquireOwnership(client, db, { resourceId });
    renewal = startRenewal(ownership);
    let result;
    if (command === 'factors') result = await deployFactors(db, ownership, await factorManifest());
    else if (command === 'recover') result = await recoverCalculations(db, ownership, organization);
    else {
      const { seedDemoCompany, DEMO_EMAIL } = require('../src/services/seedService');
      result = await ownership.write(async session => {
        const journal = db.collection('ecoledger_business_operations');
        const prior = await journal.findOne({ _id: resourceId }, { session });
        if (prior) {
          const user = await db.collection('users').findOne({ _id: prior.userId, email: DEMO_EMAIL }, { session });
          if (prior.version !== 1 || prior.state !== 'completed' || !user ||
              (prior.organizationId && String(prior.organizationId) !== String(user.organizationId)) ||
              !await db.collection('organizations').findOne({ _id: user.organizationId }, { session })) {
            throw Object.assign(new Error(), { code: 'DEMO_STATE_CONFLICT' });
          }
          if (!prior.organizationId) await journal.updateOne({ _id: resourceId, userId: user._id },
            { $set: { organizationId: user.organizationId } }, { session });
          return { state: 'already_initialized' };
        }
        if (await db.collection('users').findOne({ email: DEMO_EMAIL }, { session })) {
          throw Object.assign(new Error(), { code: 'DEMO_STATE_CONFLICT' });
        }
        const user = await seedDemoCompany({ session, skipCalculations: true });
        await journal.insertOne({ _id: resourceId, version: 1, state: 'completed',
          userId: user._id, organizationId: user.organizationId, createdAt: new Date() }, { session });
        return { state: 'completed' };
      });
    }
    renewal.assert();
    console.log(JSON.stringify(result));
  } finally {
    if (renewal) await renewal.stop();
    try { if (ownership) await ownership.release(); }
    finally { await mongoose.disconnect(); }
  }
}

if (require.main === module) main().catch(error => {
  const allowed = ['INVALID_ARGUMENTS', 'DEVELOPMENT_ONLY', 'MONGODB_REQUIRED', 'REPLICA_SET_REQUIRED',
    'MIGRATION_OWNERSHIP_BUSY', 'MIGRATION_OWNERSHIP_LOST', 'FACTOR_MANIFEST_MISMATCH',
    'FACTOR_VERIFICATION_UPGRADE_REQUIRES_REVIEW', 'DEMO_STATE_CONFLICT', 'DEMO_DATABASE_REQUIRED',
    'ORGANIZATION_NOT_FOUND'];
  console.error('[Business initialization] ' + (allowed.includes(error.code) ? error.code :
    'Operation failed. Check readiness and operation state before retrying.'));
  process.exitCode = 1;
});
module.exports = { main };
