const mongoose = require('mongoose');
const { createModel } = require('../config/createModel');
const { PERIOD_REGEX } = require('../utils/validation');

const recommendationSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    code: { type: String, required: true },
    title: { type: String, required: true },
    category: { type: String, required: true },
    problemIdentified: { type: String, default: '' },
    description: { type: String, required: true },
    estimatedInvestment: { type: Number, required: true, min: 0 },
    annualCostSavings: { type: Number, required: true, min: 0 },
    annualEmissionReduction: { type: Number, required: true, min: 0 },
    paybackMonths: { type: Number, default: null, min: 0 },
    roiPct: { type: Number, default: 0 },
    financialScore: { type: Number, default: 0 },
    carbonScore: { type: Number, default: 0 },
    feasibilityScore: { type: Number, default: 0 },
    priorityScore: { type: Number, required: true },
    status: {
      type: String,
      enum: ['suggested', 'accepted', 'in_progress', 'implemented', 'dismissed'],
      default: 'suggested',
    },
    reportingPeriod: {
      type: String,
      trim: true,
      default: null,
      validate: {
        validator: (v) => v === null || v === undefined || (typeof v === 'string' && PERIOD_REGEX.test(v)),
        message: 'reportingPeriod must be in YYYY-MM format (month 01-12)',
      },
    },
    group: { type: String, default: null },
    reductionFraction: { type: Number, default: null },
    excludes: { type: [String], default: [] },
    ranges: { type: mongoose.Schema.Types.Mixed, default: null },
    probabilityPaybackUnderCap: { type: Number, default: null },
    assumptionsStatus: {
      type: String,
      enum: ['sourced', 'partly_unverified', 'unverified'],
      default: 'unverified',
    },
    assumptionDetails: { type: [mongoose.Schema.Types.Mixed], default: [] },
    triples: { type: mongoose.Schema.Types.Mixed, default: null },
  },
  { timestamps: true }
);

recommendationSchema.index({ organizationId: 1, reportingPeriod: 1, priorityScore: -1 });
recommendationSchema.index({ organizationId: 1, reportingPeriod: 1, code: 1 }, { unique: true });
recommendationSchema.index({ organizationId: 1, code: 1 });

module.exports = createModel('Recommendation', recommendationSchema, (doc) => {
  if (doc.reportingPeriod !== undefined && doc.reportingPeriod !== null) {
    if (typeof doc.reportingPeriod !== 'string' || !PERIOD_REGEX.test(doc.reportingPeriod.trim())) {
      const err = new Error('reportingPeriod must be in YYYY-MM format (month 01-12)');
      err.name = 'ValidationError';
      err.status = 400;
      throw err;
    }
    doc.reportingPeriod = doc.reportingPeriod.trim();
  }
});
