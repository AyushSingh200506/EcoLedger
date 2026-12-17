const mongoose = require('mongoose');
const { createModel } = require('../config/createModel');

const reportSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    reportingPeriod: { type: String, required: true },
    title: { type: String, required: true },
    totalEmissions: { type: Number, required: true },
    scope1Emissions: { type: Number, default: 0 },
    scope2Emissions: { type: Number, default: 0 },
    scope3Emissions: { type: Number, default: 0 },
    carbonIntensity: { type: Number, default: null },
    productionUnits: { type: Number, default: 0 },
    unit: { type: String, default: 'kgCO2e' },
    disclosures: { type: [String], default: [] },
    filePath: { type: String, required: true },
    fileUrl: { type: String, required: true },
    generatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    generatedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

module.exports = createModel('Report', reportSchema);
