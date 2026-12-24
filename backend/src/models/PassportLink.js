const mongoose = require('mongoose');
const { createModel } = require('../config/createModel');

const passportLinkSchema = new mongoose.Schema(
  {
    token: { type: String, required: true, unique: true },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    reportId: { type: mongoose.Schema.Types.ObjectId, ref: 'Report', required: true, index: true },
    reportingPeriod: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    revokedAt: { type: Date, default: null },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

passportLinkSchema.index({ organizationId: 1, reportId: 1 });

module.exports = createModel('PassportLink', passportLinkSchema);
