const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const mongoose = require('mongoose');
const { factorSchema } = require('../src/models/EmissionFactor');
const { factorManifest, verifyFactorDeployment, safeFactorVerificationError,
  FACTOR_VERSION } = require('../src/services/businessInitialization');

async function fixture() {
  const entries = await factorManifest();
  const manifestHash = crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex');
  const factors = await Promise.all(entries.map(async entry => {
    const value = structuredClone(entry);
    delete value._id;
    value.verificationStatus = value.verificationStatus || value.sourceStatus || 'TODO_VERIFY';
    value.sourceStatus = value.verificationStatus;
    const doc = new mongoose.Document(value, factorSchema);
    await doc.validate();
    const cast = doc.toObject();
    return Object.fromEntries(Object.keys(value).map(key => [key, cast[key]]));
  }));
  const journal = { _id: FACTOR_VERSION, version: 1, state: 'completed', manifestHash,
    next: factors.length, verification: { manifest: true, count: factors.length } };
  const db = { collection(name) {
    if (name === 'ecoledger_business_operations') return { findOne: async () => journal };
    if (name === 'emissionfactors') return { find: () => ({
      limit(n) { return { toArray: async () => factors.slice(0, n) }; }
    }) };
    throw Error('Unexpected collection');
  } };
  return { db, factors, journal };
}

test('verification distinguishes journal, count and factor mismatches safely', async () => {
  const { db, factors, journal } = await fixture();
  assert.equal(await verifyFactorDeployment(db), true);
  journal.state = 'running';
  await assert.rejects(verifyFactorDeployment(db), error => {
    assert.equal(safeFactorVerificationError(error).diagnostic.reason, 'journal_incomplete_or_mismatched');
    return true;
  });
  journal.state = 'completed';
  const first = factors.shift();
  await assert.rejects(verifyFactorDeployment(db), error => {
    assert.equal(safeFactorVerificationError(error).diagnostic.reason, 'active_count_mismatch');
    return true;
  });
  factors.unshift(first);
  first.value += 1;
  await assert.rejects(verifyFactorDeployment(db), error => {
    assert.deepEqual(safeFactorVerificationError(error).diagnostic.fields, ['value']);
    return true;
  });
});

test('date type drift is reported even when the ISO value matches', async () => {
  const { db, factors } = await fixture();
  const factor = factors.find(f => f.validFrom instanceof Date);
  assert.ok(factor);
  factor.validFrom = factor.validFrom.toISOString();
  await assert.rejects(verifyFactorDeployment(db), error => {
    const diagnostic = safeFactorVerificationError(error).diagnostic;
    assert.equal(diagnostic.reason, 'active_factor_mismatch');
    assert.deepEqual(diagnostic.dateTypes, ['validFrom']);
    return true;
  });
});

test('driver and diagnostic errors cannot leak arbitrary secret text', () => {
  const marker = 'mongodb://user:secret@private.example/?token=secret';
  const safe = safeFactorVerificationError(Object.assign(new Error(marker), {
    name: marker, code: marker, verificationDiagnostic: { reason: marker }
  }));
  assert.ok(!JSON.stringify(safe).includes(marker));
  assert.deepEqual(safe, { name: 'Error', code: 'UNCLASSIFIED', message: 'Verification operation failed' });
  const forged = safeFactorVerificationError({ code: 'FACTOR_DEPLOYMENT_REQUIRED',
    verificationDiagnostic: { reason: 'active_factor_mismatch', fields: ['value', marker] } });
  assert.deepEqual(forged.diagnostic.fields, ['value']);
});
