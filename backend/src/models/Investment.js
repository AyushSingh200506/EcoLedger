const mongoose = require('mongoose');
const { createModel } = require('../config/createModel');

const investmentSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    recommendationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Recommendation', required: true },
    title: { type: String, required: true },
    status: {
      type: String,
      enum: ['planned', 'in_progress', 'completed', 'cancelled'],
      default: 'planned',
    },
    estimatedInvestment: { type: Number, default: 0 },
    actualInvestment: { type: Number, default: 0 },
    expectedAnnualSavings: { type: Number, default: 0 },
    expectedAnnualReductionKg: { type: Number, default: 0 },
    implementationDate: { type: Date, default: null },
    notes: { type: String, default: '' },
  },
  { timestamps: true }
);

investmentSchema.index({ organizationId: 1, recommendationId: 1 }, { unique: true });

module.exports = createModel('Investment', investmentSchema);
