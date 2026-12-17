const mongoose = require('mongoose');
const { createModel } = require('../config/createModel');

const monthlyProductionSchema = new mongoose.Schema(
  {
    period: { type: String, required: true }, // YYYY-MM
    unitsProduced: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const organizationSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    industry: { type: String, default: 'manufacturing' },
    address: {
      city: { type: String, default: '' },
      state: { type: String, default: '' },
      country: { type: String, default: 'India' },
    },
    companySize: { type: String, enum: ['micro', 'small', 'medium'], default: 'small' },
    reportingCurrency: { type: String, default: 'INR' },
    production: {
      productName: { type: String, default: 'Metal Components' },
      unit: { type: String, default: 'pieces' },
      monthlyCapacity: { type: Number, default: 5000, min: 0 },
    },
    monthlyProduction: { type: [monthlyProductionSchema], default: [] },
    electricityProvider: { type: String, default: 'State Grid Utility' },
  },
  { timestamps: true }
);

module.exports = createModel('Organization', organizationSchema, (doc) => {
  if (!doc.industry) doc.industry = 'manufacturing';
  if (!doc.companySize) doc.companySize = 'small';
  if (!doc.reportingCurrency) doc.reportingCurrency = 'INR';
  if (!doc.address) doc.address = { city: '', state: '', country: 'India' };
  if (!doc.production) doc.production = { productName: 'Metal Components', unit: 'pieces', monthlyCapacity: 5000 };
  if (!Array.isArray(doc.monthlyProduction)) doc.monthlyProduction = [];
});
