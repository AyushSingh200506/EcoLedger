const mongoose = require('mongoose');
const { createModel } = require('../config/createModel');

const emissionFactorSchema = new mongoose.Schema(
  {
    code: { type: String, required: true, index: true },
    activityType: { type: String, enum: ['electricity', 'fuel', 'purchased_material'], required: true },
    category: { type: String, required: true },
    subType: { type: String, required: true, lowercase: true },
    name: { type: String, required: true },
    region: { type: String, default: 'India' },
    value: {
      type: Number,
      required: true,
      validate: {
        validator: (v) => Number.isFinite(Number(v)) && Number(v) > 0,
        message: 'Emission factor value must be greater than 0',
      },
    },
    unit: { type: String, required: true },
    expectedActivityUnit: { type: String, required: true },
    scope: { type: Number, enum: [1, 2, 3], required: true },
    dataQuality: { type: String, enum: ['activity_based', 'estimated', 'supplier_specific'], default: 'activity_based' },
    sourceStatus: { type: String, enum: ['verified', 'TODO_VERIFY'], default: null },
    verificationStatus: { type: String, enum: ['verified', 'TODO_VERIFY'], default: null },
    source: {
      name: { type: String, required: true },
      url: { type: String, default: null },
      reference: { type: String, default: null },
    },
    validFrom: { type: Date },
    validTo: { type: Date },
    reportingYear: { type: Number, default: 2026 },
    version: { type: Number, default: 1 },
    status: { type: String, enum: ['draft', 'active', 'archived', 'superseded'], default: 'active' },
  },
  { timestamps: true }
);

const ALLOWED_SCOPE_BY_ACTIVITY = {
  electricity: 2,
  fuel: 1,
  purchased_material: 3,
};

function createFactorValidationError(message, field = null) {
  const err = new Error(message);
  err.name = 'ValidationError';
  err.status = 400;
  if (field) err.errors = { [field]: { message } };
  return err;
}

function normalizeAndValidateEmissionFactor(doc) {
  if (!Number.isFinite(Number(doc.value)) || Number(doc.value) <= 0) {
    throw createFactorValidationError('Emission factor value must be greater than 0', 'value');
  }
  if (doc.activityType && doc.scope !== undefined && doc.scope !== null) {
    const expectedScope = ALLOWED_SCOPE_BY_ACTIVITY[doc.activityType];
    if (expectedScope !== undefined && Number(doc.scope) !== expectedScope) {
      throw createFactorValidationError(
        `Invalid scope ${doc.scope} for activityType '${doc.activityType}'. Expected scope ${expectedScope}.`,
        'scope'
      );
    }
  }
  if (
    doc.verificationStatus &&
    doc.sourceStatus &&
    doc.verificationStatus !== doc.sourceStatus
  ) {
    throw createFactorValidationError(
      'Conflicting verificationStatus and sourceStatus aliases',
      'verificationStatus'
    );
  }
  const status = doc.verificationStatus || doc.sourceStatus || 'TODO_VERIFY';
  doc.verificationStatus = status;
  if (!doc.sourceStatus) doc.sourceStatus = status;
}

emissionFactorSchema.index({ code: 1, version: 1 }, { unique: true });
emissionFactorSchema.index(
  { code: 1 },
  {
    unique: true,
    name: 'uniq_active_emission_factor_code',
    partialFilterExpression: { status: 'active' },
  }
);
emissionFactorSchema.index({ status: 1, activityType: 1, subType: 1 });

emissionFactorSchema.pre('validate', function (next) {
  try {
    normalizeAndValidateEmissionFactor(this);
    next();
  } catch (err) {
    next(err);
  }
});

module.exports = createModel('EmissionFactor', emissionFactorSchema, normalizeAndValidateEmissionFactor);
// The deployment runner validates and casts even when the application uses the local model.
module.exports.factorSchema = emissionFactorSchema;
