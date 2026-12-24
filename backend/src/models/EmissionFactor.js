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
    value: { type: Number, required: true, min: 0 },
    unit: { type: String, required: true },
    expectedActivityUnit: { type: String, required: true },
    scope: { type: Number, enum: [1, 2, 3], required: true },
    dataQuality: { type: String, enum: ['activity_based', 'estimated', 'supplier_specific'], default: 'activity_based' },
    sourceStatus: { type: String, enum: ['verified', 'TODO_VERIFY'], default: 'verified' },
    verificationStatus: { type: String, enum: ['verified', 'TODO_VERIFY'], default: 'verified' },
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

emissionFactorSchema.index({ code: 1, version: 1 }, { unique: true });
emissionFactorSchema.index({ status: 1, activityType: 1, subType: 1 });

module.exports = createModel('EmissionFactor', emissionFactorSchema, (doc) => {
  const status = doc.verificationStatus || doc.sourceStatus || 'verified';
  doc.verificationStatus = status;
  if (!doc.sourceStatus) doc.sourceStatus = status;
});
