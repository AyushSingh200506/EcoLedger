const mongoose = require('mongoose');
const { createModel } = require('../config/createModel');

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
    paybackMonths: { type: Number, required: true, min: 0 },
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
    reportingPeriod: { type: String, default: '2026-11' },
  },
  { timestamps: true }
);

module.exports = createModel('Recommendation', recommendationSchema);
