const mongoose = require('mongoose');
const { createModel } = require('../config/createModel');
const { PERIOD_REGEX } = require('../utils/validation');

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
    reportingPeriodKey: { type: String, required: true, trim: true, match: PERIOD_REGEX, index: true }, // e.g. 2026-11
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

activitySchema.index({ organizationId: 1, reportingPeriodKey: -1, createdAt: -1 });

const UNIT_ALIASES = {
  kwh: 'kWh',
  mwh: 'MWh',
  l: 'litre',
  litre: 'litre',
  litres: 'litre',
  liter: 'litre',
  liters: 'litre',
  kl: 'kL',
  kg: 'kg',
  kilogram: 'kg',
  kilograms: 'kg',
  g: 'g',
  gram: 'g',
  grams: 'g',
  tonne: 'tonne',
  tonnes: 'tonne',
  mt: 'tonne',
  ton: 'tonne',
  tons: 'tonne',
  m3: 'm3',
  cubic_meter: 'm3',
  scm: 'm3',
};

const ALLOWED_UNITS_BY_TYPE = {
  electricity: ['kWh', 'MWh'],
  fuel: ['litre', 'kL', 'kg', 'tonne', 'm3'],
  purchased_material: ['kg', 'g', 'tonne'],
};

function createValidationError(message) {
  const err = new Error(message);
  err.name = 'ValidationError';
  err.status = 400;
  return err;
}

function normalizeAndValidateActivity(doc) {
  if (
    !doc.reportingPeriodKey ||
    typeof doc.reportingPeriodKey !== 'string' ||
    !PERIOD_REGEX.test(doc.reportingPeriodKey.trim())
  ) {
    throw createValidationError('reportingPeriodKey must be in YYYY-MM format (month 01-12)');
  }
  doc.reportingPeriodKey = doc.reportingPeriodKey.trim();

  if (doc.quantity === undefined || doc.quantity === null || Number.isNaN(Number(doc.quantity)) || Number(doc.quantity) < 0) {
    throw createValidationError('Quantity cannot be negative');
  }
  if (!['electricity', 'fuel', 'purchased_material'].includes(doc.activityType)) {
    throw createValidationError('Invalid activityType');
  }
  if (!doc.unit || !String(doc.unit).trim()) {
    throw createValidationError('unit is required');
  }
  const rawUnit = String(doc.unit).trim();
  const normalizedUnit = UNIT_ALIASES[rawUnit.toLowerCase().replace(/\s+/g, '_')] || rawUnit;
  const allowedUnits = ALLOWED_UNITS_BY_TYPE[doc.activityType];
  if (!allowedUnits.includes(normalizedUnit)) {
    throw createValidationError(
      `Incompatible unit '${doc.unit}' for ${doc.activityType}. Allowed units: ${allowedUnits.join(', ')}`
    );
  }
  doc.unit = normalizedUnit;

  if (doc.activityType === 'electricity') {
    doc.category = 'purchased_electricity';
    doc.subType = doc.subType || 'grid';
    doc.fuelType = null;
    doc.materialType = null;
  } else if (doc.activityType === 'fuel') {
    if (!doc.fuelType && !doc.subType) {
      throw createValidationError('fuelType is required for fuel activities');
    }
    doc.fuelType = (doc.fuelType || doc.subType).toLowerCase();
    doc.subType = doc.fuelType;
    doc.materialType = null;
    if (!['stationary_combustion', 'mobile_combustion'].includes(doc.category)) {
      doc.category = doc.fuelType === 'petrol' ? 'mobile_combustion' : 'stationary_combustion';
    }
  } else if (doc.activityType === 'purchased_material') {
    if (!doc.materialType && !doc.subType) {
      throw createValidationError('materialType is required for purchased_material activities');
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
