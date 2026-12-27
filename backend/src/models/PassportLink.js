const mongoose = require('mongoose');
const { createModel } = require('../config/createModel');
const { PERIOD_REGEX } = require('../utils/validation');

const passportLinkSchema = new mongoose.Schema(
  {
    token: { type: String, required: true, unique: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    reportId: { type: mongoose.Schema.Types.ObjectId, ref: 'Report', required: true, index: true },
    reportingPeriod: { type: String, required: true, trim: true, match: PERIOD_REGEX },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

passportLinkSchema.index({ organizationId: 1, reportId: 1 });

module.exports = createModel('PassportLink', passportLinkSchema, (doc) => {
  if (!doc.reportingPeriod || typeof doc.reportingPeriod !== 'string' || !PERIOD_REGEX.test(doc.reportingPeriod.trim())) {
    const err = new Error('reportingPeriod must be in YYYY-MM format (month 01-12)');
    err.name = 'ValidationError';
    err.status = 400;
    throw err;
  }
  doc.reportingPeriod = doc.reportingPeriod.trim();
});
