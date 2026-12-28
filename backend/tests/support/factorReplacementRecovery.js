const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');

module.exports = function factorReplacementRecovery(mode) {
  process.env.NODE_ENV = 'test';
  process.env.DEMO_MODE = 'false';
  process.env.DISABLE_RATE_LIMIT = 'true';
  process.env.DISABLE_DB_PERSIST = 'true';
  process.env.USE_IN_MEMORY_DB = mode === 'local' ? 'true' : 'false';
  delete process.env.MONGODB_URI;
  let server, db, Factor, seed, unavailable;
  const prefix = 'RECOVERY_' + randomBytes(6).toString('hex');
  let sequence = 0;

  before(async () => {
    if (mode === 'mongo') {
      try {
        process.env.MONGOMS_RUNTIME_DOWNLOAD = 'false';
        const { MongoMemoryServer } = require('mongodb-memory-server');
        server = await MongoMemoryServer.create({
          binary: { checkMD5: false },
          instance: { launchTimeout: 30000 },
        });
        process.env.MONGODB_URI = server.getUri('ecoledger_factor_recovery');
        await require('./preparePrivateMongo').preparePrivateMongo(process.env.MONGODB_URI);
        delete process.env.DISABLE_DB_PERSIST;
      } catch {
        unavailable = 'Private MongoDB instance unavailable';
        return;
      }
    }
    db = require('../../src/config/db');
    Factor = require('../../src/models/EmissionFactor');
    seed = require('../../src/services/seedService').seedEmissionFactors;
    await db.connectDB();
  });

  after(async () => {
    if (db) await db.disconnectDB();
    if (server) await server.stop();
  });

  async function fixture(t) {
    if (unavailable) { t.skip(unavailable); return null; }
    const base = {
      code: prefix + '_' + (++sequence), activityType: 'electricity', category: 'purchased_electricity',
      subType: 'grid', name: 'Test grid', region: 'India', value: 0.6, unit: 'kgCO2e/kWh',
      expectedActivityUnit: 'kWh', scope: 2, source: { name: 'Test source' },
      verificationStatus: 'verified', sourceStatus: 'verified',
    };
    await seed([base]);
    return base;
  }

  test(mode + ': failed successor restores previous active version', async t => {
    const base = await fixture(t); if (!base) return;
    t.mock.method(Factor, 'create', async () => { throw new Error('insert failed'); });
    await assert.rejects(seed([{ ...base, value: 0.4 }]), /insert failed/);
    const active = await Factor.findOne({ code: base.code, status: 'active' }).lean();
    assert.equal(active.version, 1);
    assert.equal(await Factor.countDocuments({ code: base.code }), 1);
  });

  test(mode + ': lost insert acknowledgement retains the committed successor', async t => {
    const base = await fixture(t); if (!base) return;
    const create = Factor.create.bind(Factor);
    t.mock.method(Factor, 'create', async (...args) => {
      await create(...args);
      throw new Error('acknowledgement lost');
    });
    await seed([{ ...base, value: 0.4 }]);
    const active = await Factor.findOne({ code: base.code, status: 'active' }).lean();
    assert.equal(active.version, 2);
    assert.equal(await Factor.countDocuments({ code: base.code }), 2);
  });

  test(mode + ': failed restoration is surfaced as requiring recovery', async t => {
    const base = await fixture(t); if (!base) return;
    const update = Factor.findOneAndUpdate.bind(Factor);
    t.mock.method(Factor, 'findOneAndUpdate', (query, changes, ...rest) => {
      if (changes.$set.status === 'active') throw new Error('restore failed');
      return update(query, changes, ...rest);
    });
    t.mock.method(Factor, 'create', async () => { throw new Error('insert failed'); });
    await assert.rejects(seed([{ ...base, value: 0.4 }]), err =>
      err.code === 'FACTOR_REPLACEMENT_RECOVERY_REQUIRED' && err.cause instanceof AggregateError);
    assert.equal(await Factor.countDocuments({ code: base.code, status: 'active' }), 0);
  });

  test(mode + ': unavailable reconciliation never blindly restores', async t => {
    const base = await fixture(t); if (!base) return;
    const find = Factor.findOne.bind(Factor);
    t.mock.method(Factor, 'findOne', query => {
      if (query._id) throw new Error('lookup failed');
      return find(query);
    });
    t.mock.method(Factor, 'create', async () => { throw new Error('unknown write outcome'); });
    await assert.rejects(seed([{ ...base, value: 0.4 }]), { code: 'FACTOR_REPLACEMENT_RECOVERY_REQUIRED' });
    assert.equal(await Factor.countDocuments({ code: base.code, status: 'active' }), 0);
  });

  test(mode + ': competing replacements cannot leave two active versions', async t => {
    const base = await fixture(t); if (!base) return;
    await Promise.allSettled([seed([{ ...base, value: 0.4 }]), seed([{ ...base, value: 0.5 }])]);
    assert.equal(await Factor.countDocuments({ code: base.code, status: 'active' }), 1);
  });
};
