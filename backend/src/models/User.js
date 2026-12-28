const mongoose = require('mongoose');
const { createModel } = require('../config/createModel');

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    passwordHash: { type: String, required: true },
    role: { type: String, enum: ['owner', 'manager', 'viewer'], default: 'owner' },
    organizationId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    isVerified: { type: Boolean, default: true },
    tokenVersion: { type: Number, default: 0 },
    refreshTokenHash: { type: String, default: null },
  },
  { timestamps: true }
);

module.exports = createModel('User', userSchema, (doc) => {
  if (!doc.role) doc.role = 'owner';
  if (doc.tokenVersion === undefined || doc.tokenVersion === null) doc.tokenVersion = 0;
  if (doc.email) doc.email = doc.email.toLowerCase().trim();
});
