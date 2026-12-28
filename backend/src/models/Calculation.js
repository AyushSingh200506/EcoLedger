const mongoose = require('mongoose');
const { createModel } = require('../config/createModel');
const { PERIOD_REGEX } = require('../utils/validation');

const calculationSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    activityId: { type: mongoose.Schema.Types.ObjectId, ref: 'Activity', required: true, index: true },
    status: {
      type: String,
      enum: ['calculated', 'incomplete_missing_factor', 'rejected_invalid_input', 'pending_calculation'],
      default: 'calculated',
    },
    errorMessage: { type: String, default: null },
    warning: { type: String, default: null },
    scope: { type: Number, enum: [1, 2, 3, null], default: null },
    activityQuantity: { type: Number, required: true },
    activityUnit: { type: String, required: true },
    normalizedQuantity: { type: Number, default: null },
    normalizedUnit: { type: String, default: null },
    emissionFactor: {
      factorId: { type: mongoose.Schema.Types.ObjectId, ref: 'EmissionFactor', default: null },
      code: { type: String, default: null },
      name: { type: String, default: null },
      region: { type: String, default: null },
      value: { type: Number, default: null },
      unit: { type: String, default: null },
      version: { type: Number, default: null },
      reportingYear: { type: Number, default: null },
      sourceName: { type: String, default: null },
      sourceUrl: { type: String, default: null },
      sourceReference: { type: String, default: null },
      sourceStatus: { type: String, default: null },
      verificationStatus: { type: String, default: null },
      geographicProxy: { type: Boolean, default: false },
      ambiguousSelection: { type: Boolean, default: false },
      ambiguousCodes: { type: [String], default: [] },
      dataQuality: { type: String, default: null },
    },
    emissions: {
      value: { type: Number, default: 0 },
      unit: { type: String, default: 'kgCO2e' },
    },
    calculationMethod: { type: String, default: 'activity_based' },
    dataQuality: { type: String, enum: ['activity_based', 'estimated', 'supplier_specific'], default: 'activity_based' },
    revisions: { type: [mongoose.Schema.Types.Mixed], default: [] },
    reportingPeriod: { type: String, required: true, trim: true, match: PERIOD_REGEX, index: true },
    calculatedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

calculationSchema.index({ organizationId: 1, activityId: 1 }, { unique: true });
calculationSchema.index({ organizationId: 1, reportingPeriod: 1, status: 1 });

module.exports = createModel('Calculation', calculationSchema, (doc) => {
  if (!doc.reportingPeriod || typeof doc.reportingPeriod !== 'string' || !PERIOD_REGEX.test(doc.reportingPeriod.trim())) {
    const err = new Error('reportingPeriod must be in YYYY-MM format (month 01-12)');
    err.name = 'ValidationError';
    err.status = 400;
    throw err;
  }
  doc.reportingPeriod = doc.reportingPeriod.trim();
});
