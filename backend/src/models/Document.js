const mongoose = require('mongoose');
const { createModel } = require('../config/createModel');

const documentSchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    documentType: {
      type: String,
      enum: ['electricity_bill', 'fuel_invoice', 'material_invoice', 'other'],
      default: 'other',
    },
    file: {
      originalName: { type: String, required: true },
      storageKey: { type: String, required: true },
      mimeType: { type: String, required: true },
      sizeBytes: { type: Number, default: 0 },
      fileHash: { type: String },
    },
    isDuplicate: { type: Boolean, default: false },
    duplicateOfDocumentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Document', default: null },
    processingStatus: {
      type: String,
      enum: ['uploaded', 'processing', 'completed', 'failed'],
      default: 'uploaded',
    },
    extractionEngine: { type: String, default: null },
    rawText: { type: String, default: '' },
    extractedData: {
      type: mongoose.Schema.Types.Mixed,
      default: null,
    },
    verificationStatus: {
      type: String,
      enum: ['pending', 'verified', 'rejected'],
      default: 'pending',
    },
    linkedActivityId: { type: mongoose.Schema.Types.ObjectId, ref: 'Activity', default: null },
    uploadedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    errorMessage: { type: String, default: null },
  },
  { timestamps: true }
);

documentSchema.index(
  { organizationId: 1, 'file.fileHash': 1 },
  { unique: true, partialFilterExpression: { isDuplicate: false } }
);
documentSchema.index({ organizationId: 1, createdAt: -1 });

module.exports = createModel('Document', documentSchema);
