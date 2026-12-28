const { randomUUID } = require('node:crypto');
const { ID } = require('./invoiceMigration');

const LEASE_MS = 30000;
const wc = { w: 'majority', j: true };
const fail = code => Object.assign(new Error(code), { code });
const expiry = ms => ({ $add: ['$$NOW', ms] });

// A write to the lease document in the SAME transaction as each protected
// write serializes it against takeover. Requires a replica set or mongos.
async function acquireOwnership(client, db, { owner = randomUUID(), leaseMs = LEASE_MS, resourceId = ID } = {}) {
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 100) throw fail('INVALID_LEASE');
  if (typeof resourceId !== 'string' || !/^[a-z0-9:-]{1,120}$/.test(resourceId)) throw fail('INVALID_LEASE');
  const leases = db.collection('ecoledger_migration_leases');
  try {
    await leases.updateOne({ _id: resourceId }, { $setOnInsert: {
      owner: null, fence: 0, mode: 'idle', expiresAt: new Date(0), touches: 0,
    } }, { upsert: true, writeConcern: wc });
  } catch (e) { if (e.code !== 11000) throw e; }
  const lease = await leases.findOneAndUpdate(
    { _id: resourceId, mode: { $ne: 'ddl' }, $expr: { $lte: ['$expiresAt', '$$NOW'] } },
    [{ $set: { owner: { $literal: owner }, fence: { $add: ['$fence', 1] },
      mode: 'leased', expiresAt: expiry(leaseMs), updatedAt: '$$NOW' } }],
    { returnDocument: 'after', writeConcern: wc }
  );
  if (!lease) throw fail('MIGRATION_OWNERSHIP_BUSY');
  const identity = { _id: resourceId, owner, fence: lease.fence };
  const live = { ...identity, mode: 'leased', $expr: { $gt: ['$expiresAt', '$$NOW'] } };
  const renew = async () => {
    const result = await leases.updateOne(live, [{ $set: { expiresAt: expiry(leaseMs), updatedAt: '$$NOW' } }],
      { writeConcern: wc });
    if (result.matchedCount !== 1 && !await leases.findOne({ ...identity, mode: 'ddl' })) {
      throw fail('MIGRATION_OWNERSHIP_LOST');
    }
  };
  return {
    owner, fence: lease.fence, renew,
    async write(operation) {
      const session = client.startSession();
      try {
        return await session.withTransaction(async () => {
          const guarded = await leases.updateOne(live, { $inc: { touches: 1 } }, { session });
          if (guarded.matchedCount !== 1) throw fail('MIGRATION_OWNERSHIP_LOST');
          return operation(session);
        }, { readConcern: { level: 'snapshot' }, writeConcern: wc, readPreference: 'primary' });
      } finally { await session.endSession(); }
    },
    // MongoDB cannot transactionally build an index on an existing collection.
    // Enter a non-expiring barrier before DDL. Ambiguous outcomes leave it
    // locked for an operator to reconcile, never for automatic lease takeover.
    async indexBuild(operation) {
      const entered = await leases.updateOne(live, [{ $set: { mode: 'ddl', updatedAt: '$$NOW' } }], { writeConcern: wc });
      if (entered.matchedCount !== 1) throw fail('MIGRATION_OWNERSHIP_LOST');
      const result = await operation();
      const left = await leases.updateOne({ ...identity, mode: 'ddl' },
        [{ $set: { mode: 'leased', expiresAt: expiry(leaseMs), updatedAt: '$$NOW' } }], { writeConcern: wc });
      if (left.matchedCount !== 1) throw fail('MIGRATION_OWNERSHIP_LOST');
      return result;
    },
    async release() {
      await leases.updateOne({ ...identity, mode: 'leased' },
        { $set: { owner: null, mode: 'idle', expiresAt: new Date(0) } }, { writeConcern: wc });
    },
  };
}

// Run renewal independently of long scans. A failed renewal stops the worker
// at its next checkpoint; transactional fencing remains the write authority.
function startRenewal(ownership, leaseMs = LEASE_MS) {
  let lost = false, pending = Promise.resolve();
  const timer = setInterval(() => {
    pending = pending.then(() => ownership.renew()).catch(() => { lost = true; });
  }, Math.floor(leaseMs / 3));
  timer.unref();
  return { assert: () => { if (lost) throw fail('MIGRATION_OWNERSHIP_LOST'); },
    stop: async () => { clearInterval(timer); await pending; } };
}

module.exports = { acquireOwnership, startRenewal, LEASE_MS };
