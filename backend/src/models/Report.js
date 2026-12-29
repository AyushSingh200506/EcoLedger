const mongoose = require('mongoose');
const { createModel } = require('../config/createModel');
const { PERIOD_REGEX } = require('../utils/validation');

const reportSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    reportingPeriod: { type: String, required: true, trim: true, match: PERIOD_REGEX },
    title: { type: String, required: true },
    status: { type: String, enum: ['active', 'superseded'], default: 'active', index: true },
    supersededAt: { type: Date, default: null },
    supersededByReportId: { type: mongoose.Schema.Types.ObjectId, ref: 'Report', default: null },
    totalEmissions: { type: Number, required: true },
    scope1Emissions: { type: Number, default: 0 },
    scope2Emissions: { type: Number, default: 0 },
    scope3Emissions: { type: Number, default: 0 },
    carbonIntensity: { type: Number, default: null },
    productionUnits: { type: Number, default: 0 },
    productionSource: { type: String, default: 'none' },
    productionUnit: { type: String, default: 'unit' },
    unit: { type: String, default: 'kgCO2e' },
    disclosures: { type: [String], default: [] },
    passportData: { type: mongoose.Schema.Types.Mixed, default: null },
    pdfData: { type: String, default: null },
    filePath: { type: String, required: true },
    fileUrl: { type: String, required: true },
    generatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    generatedAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

reportSchema.index({ organizationId: 1, reportingPeriod: 1, status: 1 });
reportSchema.index(
  { organizationId: 1, reportingPeriod: 1 },
  { unique: true, partialFilterExpression: { status: 'active' } }
);
reportSchema.index({ organizationId: 1, generatedAt: -1 });

module.exports = createModel('Report', reportSchema, (doc) => {
  if (!doc.reportingPeriod || typeof doc.reportingPeriod !== 'string' || !PERIOD_REGEX.test(doc.reportingPeriod.trim())) {
    const err = new Error('reportingPeriod must be in YYYY-MM format (month 01-12)');
    err.name = 'ValidationError';
    err.status = 400;
    throw err;
  }
  doc.reportingPeriod = doc.reportingPeriod.trim();
  if (!doc.status) doc.status = 'active';
  if (!doc.generatedAt) doc.generatedAt = doc.createdAt || new Date().toISOString();
});
