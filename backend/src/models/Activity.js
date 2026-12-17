const mongoose = require('mongoose');
const { createModel } = require('../config/createModel');

const activitySchema = new mongoose.Schema(
  {
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    activityType: {
      type: String,
      enum: ['electricity', 'fuel', 'purchased_material'],
      required: true,
    },
    category: {
      type: String,
      enum: ['purchased_electricity', 'stationary_combustion', 'mobile_combustion', 'purchased_goods'],
      required: true,
    },
    subType: { type: String, trim: true, lowercase: true, default: '' },
    fuelType: { type: String, trim: true, lowercase: true, default: null },
    materialType: { type: String, trim: true, lowercase: true, default: null },
    supplierName: { type: String, trim: true, default: null },
    invoiceNumber: { type: String, trim: true, default: null },
    quantity: { type: Number, required: true, min: [0, 'Quantity cannot be negative'] },
    unit: { type: String, required: true, trim: true },
    reportingPeriodKey: { type: String, required: true, match: /^\d{4}-\d{2}$/, index: true }, // e.g. 2026-11
    reportingPeriod: {
      startDate: { type: Date },
      endDate: { type: Date },
    },
    cost: {
      amount: { type: Number, default: 0, min: 0 },
      currency: { type: String, default: 'INR' },
    },
    sourceType: { type: String, enum: ['manual', 'document'], default: 'manual' },
    documentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Document', default: null },
    verificationStatus: { type: String, enum: ['pending', 'verified'], default: 'verified' },
    notes: { type: String, default: '' },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true }
);

function normalizeAndValidateActivity(doc) {
  if (doc.quantity === undefined || doc.quantity === null || Number(doc.quantity) < 0) {
    throw new Error('Quantity cannot be negative');
  }
  if (!['electricity', 'fuel', 'purchased_material'].includes(doc.activityType)) {
    throw new Error('Invalid activityType');
  }
  if (doc.activityType === 'electricity') {
    doc.category = 'purchased_electricity';
    doc.subType = doc.subType || 'grid';
    doc.fuelType = null;
    doc.materialType = null;
  } else if (doc.activityType === 'fuel') {
    if (!doc.fuelType && !doc.subType) {
      throw new Error('fuelType is required for fuel activities');
    }
    doc.fuelType = (doc.fuelType || doc.subType).toLowerCase();
    doc.subType = doc.fuelType;
    doc.materialType = null;
    if (!['stationary_combustion', 'mobile_combustion'].includes(doc.category)) {
      doc.category = doc.fuelType === 'petrol' ? 'mobile_combustion' : 'stationary_combustion';
    }
  } else if (doc.activityType === 'purchased_material') {
    if (!doc.materialType && !doc.subType) {
      throw new Error('materialType is required for purchased_material activities');
    }
    doc.materialType = (doc.materialType || doc.subType).toLowerCase();
    doc.subType = doc.materialType;
    doc.fuelType = null;
    doc.category = 'purchased_goods';
  }
}

activitySchema.pre('validate', function (next) {
  try {
    normalizeAndValidateActivity(this);
    next();
  } catch (err) {
    next(err);
  }
});

module.exports = createModel('Activity', activitySchema, normalizeAndValidateActivity);
