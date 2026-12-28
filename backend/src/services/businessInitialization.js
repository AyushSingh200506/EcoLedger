const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const mongoose = require('mongoose');
const EmissionFactor = require('../models/EmissionFactor');
const { localCalculateActivity } = require('./calculationService');

const FACTOR_VERSION = 'emission-factors-2026-v1';
const MANIFEST_HASH = 'ee3e7e2c6f91f82b96e84ffc2399455618fb6d68bcc27274eaae15262a65758f';
const fail = code => Object.assign(new Error(code), { code });
const hash = data => crypto.createHash('sha256').update(JSON.stringify(data)).digest('hex');

async function factorManifest() {
  const file = path.join(__dirname, '..', '..', '..', 'seed', 'emission-factors.json');
  const entries = JSON.parse(await fs.readFile(file, 'utf8'));
  if (!Array.isArray(entries) || hash(entries) !== MANIFEST_HASH) throw fail('FACTOR_MANIFEST_MISMATCH');
  return entries;
}

async function validateFactor(entry) {
  const value = structuredClone(entry);
  delete value._id;
  const status = value.verificationStatus || value.sourceStatus || 'TODO_VERIFY';
  if (!['verified', 'TODO_VERIFY'].includes(status) ||
      (value.sourceStatus && value.sourceStatus !== status)) throw fail('INVALID_FACTOR_PROVENANCE');
  value.verificationStatus = status;
  value.sourceStatus = status;
  const model = new mongoose.Document(value, EmissionFactor.factorSchema);
  await model.validate();
  if (!value.code || !value.source?.name || !value.activityType || !value.category ||
      !value.subType || !value.name || !value.unit || !value.expectedActivityUnit ||
      !Number.isFinite(Number(value.value)) || Number(value.value) <= 0 ||
      ![1, 2, 3].includes(value.scope) || value.status !== 'active') throw fail('INVALID_FACTOR');
  const cast = model.toObject();
  return Object.fromEntries(Object.keys(value).map(key => [key, cast[key]]));
}

// Compare only manifest-owned fields. Database IDs, timestamps and version
// history remain untouched when an equivalent factor is already active.
function equivalent(current, desired) {
  const normalize = value => {
    if (value instanceof Date) return value.toISOString();
    if (Array.isArray(value)) return value.map(normalize);
    if (value && typeof value === 'object') return Object.fromEntries(
      Object.keys(value).sort().map(key => [key, normalize(value[key])]));
    return value;
  };
  const fields = Object.keys(desired).filter(key => !['version', 'status', 'createdAt', 'updatedAt', '__v'].includes(key));
  return fields.every(key => JSON.stringify(normalize(current[key])) === JSON.stringify(normalize(desired[key])));
}

async function validatedManifest(entries) {
  if (hash(entries) !== MANIFEST_HASH) throw fail('FACTOR_MANIFEST_MISMATCH');
  const factors = await Promise.all(entries.map(validateFactor));
  if (new Set(factors.map(f => f.code)).size !== factors.length) throw fail('DUPLICATE_FACTOR_CODE');
  return factors;
}

async function verifyFactorDeployment(db, { session } = {}) {
  const factors = await validatedManifest(await factorManifest());
  const options = session ? { session } : {};
  const record = await db.collection('ecoledger_business_operations').findOne({ _id: FACTOR_VERSION }, options);
  if (record?.state !== 'completed' || record.version !== 1 || record.manifestHash !== MANIFEST_HASH ||
      record.next !== factors.length ||
      record.verification?.manifest !== true || record.verification?.count !== factors.length) {
    throw fail('FACTOR_DEPLOYMENT_REQUIRED');
  }
  // Extra active codes can also affect runtime factor selection. Fail closed
  // rather than silently mixing them into the pinned deployment.
  const active = await db.collection('emissionfactors').find(
    { status: 'active' }, options).limit(factors.length + 1).toArray();
  if (active.length !== factors.length || factors.some(f => {
    const stored = active.find(a => a.code === f.code);
    return !stored || !equivalent(stored, f) ||
      ['validFrom', 'validTo'].some(k => f[k] instanceof Date && !(stored[k] instanceof Date));
  })) throw fail('FACTOR_DEPLOYMENT_REQUIRED');
  return true;
}

async function assertFactorDeploymentState(db) {
  // A completed journal alone cannot detect changes made by an older writer
  // or an operator after publication. Check the live set on every request.
  return verifyFactorDeployment(db);
}

async function deployFactors(db, ownership, entries, { afterItem } = {}) {
  const factors = await validatedManifest(entries);
  const journal = db.collection('ecoledger_business_operations');
  const collection = db.collection('emissionfactors');
  // Publication, superseding, and the verification record commit together.
  // The pinned manifest is small enough for a single transaction.
  await ownership.write(async session => {
    const state = await journal.findOne({ _id: FACTOR_VERSION }, { session });
    if (state && state.manifestHash !== MANIFEST_HASH) throw fail('FACTOR_MANIFEST_MISMATCH');
    for (let index = 0; index < factors.length; index++) {
      const factor = factors[index];
      const active = await collection.findOne({ code: factor.code, status: 'active' }, { session });
      if (active && factor.verificationStatus === 'verified' &&
          (active.verificationStatus !== 'verified' || active.sourceStatus !== 'verified')) {
        throw fail('FACTOR_VERIFICATION_UPGRADE_REQUIRES_REVIEW');
      }
      const typedDates = !active || ['validFrom', 'validTo'].every(k =>
        !(factor[k] instanceof Date) || active[k] instanceof Date);
      if (!active || !equivalent(active, factor) || !typedDates) {
        const latest = await collection.findOne({ code: factor.code }, { session, sort: { version: -1 } });
        const version = latest ? Number(latest.version) + 1 : Number(factor.version || 1);
        if (!Number.isSafeInteger(version) || version < 1) throw fail('INVALID_FACTOR_VERSION');
        if (active) {
          const replaced = await collection.updateOne({ _id: active._id, status: 'active' },
            { $set: { status: 'superseded', updatedAt: new Date() } }, { session });
          if (replaced.matchedCount !== 1) throw fail('FACTOR_CHANGED');
        }
        const timestamp = new Date();
        await collection.insertOne({ ...factor, version, createdAt: timestamp, updatedAt: timestamp, __v: 0 }, { session });
      }
      if (afterItem) await afterItem(index);
    }
    await journal.updateOne({ _id: FACTOR_VERSION }, { $set: {
      version: 1, manifestHash: MANIFEST_HASH, state: 'completed', next: factors.length,
      verification: { manifest: true, count: factors.length }, updatedAt: new Date()
    }, $setOnInsert: { createdAt: new Date() } }, { upsert: true, session });
    await verifyFactorDeployment(db, { session });
  });
  return { version: FACTOR_VERSION, count: factors.length, state: 'completed' };
}

async function recoverCalculations(db, ownership, organizationId, { afterItem } = {}) {
  if (!organizationId) throw fail('ORGANIZATION_REQUIRED');
  const activities = db.collection('activities'), calculations = db.collection('calculations');
  const org = await db.collection('organizations').findOne({ _id: organizationId });
  if (!org) throw fail('ORGANIZATION_NOT_FOUND');
  let processed = 0;
  const cursor = activities.find({ organizationId, verificationStatus: 'verified' }, { projection: { _id: 1 } });
  for await (const candidate of cursor) {
    const saved = await ownership.write(async session => {
      await verifyFactorDeployment(db, { session });
      const activity = await activities.findOne({ _id: candidate._id, organizationId,
        verificationStatus: 'verified' }, { session });
      if (!activity) return false;
      const existing = await calculations.findOne({ organizationId, activityId: activity._id }, { session });
      if (existing && existing.status !== 'pending_calculation') return false;
      const factors = await db.collection('emissionfactors').find({ status: 'active' }, { session }).toArray();
      const result = localCalculateActivity(activity, factors, org.address?.country || 'India');
      // A write to the source serializes recovery against concurrent activity edits.
      await activities.updateOne({ _id: activity._id, organizationId, verificationStatus: 'verified' },
        { $inc: { __v: 1 } }, { session });
      const value = { organizationId, activityId: activity._id, status: result.status,
        errorMessage: result.errorMessage || null, warning: result.warning || null, scope: result.scope ?? null,
        activityQuantity: result.activityQuantity, activityUnit: result.activityUnit,
        normalizedQuantity: result.normalizedQuantity ?? null, normalizedUnit: result.normalizedUnit ?? null,
        emissionFactor: result.emissionFactor || {},
        emissions: { value: result.emissionsValue || 0, unit: result.emissionsUnit || 'kgCO2e' },
        calculationMethod: result.calculationMethod || 'activity_based', dataQuality: result.dataQuality || 'activity_based',
        reportingPeriod: result.reportingPeriod, calculatedAt: new Date(), updatedAt: new Date() };
      if (existing) {
        const updated = await calculations.updateOne({ _id: existing._id, status: 'pending_calculation' },
          { $set: value, $inc: { __v: 1 } }, { session });
        if (updated.matchedCount !== 1) throw fail('CALCULATION_CHANGED');
      } else await calculations.insertOne({ ...value, __v: 0, createdAt: new Date() }, { session });
      return true;
    });
    if (saved) { processed++; if (afterItem) await afterItem(candidate._id); }
  }
  return { processed };
}

module.exports = { FACTOR_VERSION, factorManifest, deployFactors, recoverCalculations,
  verifyFactorDeployment, assertFactorDeploymentState };
