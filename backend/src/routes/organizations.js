const express = require('express');
const bcrypt = require('bcryptjs');

const Organization = require('../models/Organization');
const User = require('../models/User');
const { authenticate, requireRole } = require('../middleware/auth');
const { logAudit } = require('../services/auditService');
const { DEMO_EMAIL } = require('../services/demoIdentity');
const {
  validatePassword,
  parsePeriodParam,
  isPlainObject,
  requireObjectBody,
  parseOptionalString,
  parseNonNegativeNumber,
} = require('../utils/validation');

const router = express.Router();

router.use(authenticate);

router.get('/me', async (req, res, next) => {
  try {
    const org = await Organization.findById(req.organizationId).lean();
    if (!org) return res.status(404).json({ error: 'Organization not found' });
    res.json(org);
  } catch (err) {
    next(err);
  }
});

router.put('/me', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const body = requireObjectBody(req);
    const { name, address, companySize, production, electricityProvider, periodProduction } = body;

    if (name !== undefined) {
      const cleanName = parseOptionalString(name, 'name', { trim: true, allowNull: false });
      if (!cleanName) return res.status(400).json({ error: 'name must be a non-empty string' });
    }
    if (companySize !== undefined) {
      const cleanSize = parseOptionalString(companySize, 'companySize', { trim: true, allowNull: false });
      if (!['micro', 'small', 'medium'].includes(cleanSize)) {
        return res.status(400).json({ error: 'companySize must be one of: micro, small, medium' });
      }
    }
    if (electricityProvider !== undefined) {
      parseOptionalString(electricityProvider, 'electricityProvider', { allowNull: true });
    }
    if (address !== undefined) {
      if (!isPlainObject(address)) {
        return res.status(400).json({ error: 'address must be a JSON object' });
      }
      parseOptionalString(address.city, 'address.city', { allowNull: true });
      parseOptionalString(address.state, 'address.state', { allowNull: true });
      parseOptionalString(address.country, 'address.country', { allowNull: true });
    }
    if (production !== undefined) {
      if (!isPlainObject(production)) {
        return res.status(400).json({ error: 'production must be a JSON object' });
      }
      parseOptionalString(production.productName, 'production.productName', { allowNull: true });
      parseOptionalString(production.unit, 'production.unit', { allowNull: true });
      if (production.monthlyCapacity !== undefined) {
        parseNonNegativeNumber(production.monthlyCapacity, 'production.monthlyCapacity', {
          required: true,
          allowEmpty: false,
        });
      }
    }
    let validatedPeriodProd = null;
    if (periodProduction !== undefined) {
      if (!isPlainObject(periodProduction)) {
        return res.status(400).json({ error: 'periodProduction must be a JSON object' });
      }
      const validPeriod = parsePeriodParam(periodProduction.period, {
        required: true,
        fieldName: 'periodProduction.period',
      });
      const validUnits = parseNonNegativeNumber(
        periodProduction.unitsProduced,
        'periodProduction.unitsProduced',
        { required: true, allowEmpty: false }
      );
      validatedPeriodProd = { period: validPeriod, unitsProduced: validUnits };
    }

    const org = await Organization.findById(req.organizationId);
    if (!org) return res.status(404).json({ error: 'Organization not found' });

    if (typeof name === 'string' && name.trim()) org.name = name.trim();
    if (address) {
      const prevAddr = org.address?.toObject ? org.address.toObject() : org.address || {};
      const nextAddr = {
        city: prevAddr.city ?? '',
        state: prevAddr.state ?? '',
        country: prevAddr.country ?? 'India',
      };
      if (Object.hasOwn(address, 'city')) nextAddr.city = address.city;
      if (Object.hasOwn(address, 'state')) nextAddr.state = address.state;
      if (Object.hasOwn(address, 'country')) nextAddr.country = address.country;
      org.address = nextAddr;
    }
    if (companySize) org.companySize = companySize;
    if (electricityProvider) org.electricityProvider = electricityProvider;
    if (production) {
      const prevProd = org.production?.toObject ? org.production.toObject() : org.production || {};
      const nextProd = {
        productName: prevProd.productName ?? 'Metal Components',
        unit: prevProd.unit ?? 'pieces',
        monthlyCapacity: prevProd.monthlyCapacity ?? 5000,
      };
      if (Object.hasOwn(production, 'productName')) nextProd.productName = production.productName;
      if (Object.hasOwn(production, 'unit')) nextProd.unit = production.unit;
      if (Object.hasOwn(production, 'monthlyCapacity')) {
        nextProd.monthlyCapacity = Number(production.monthlyCapacity);
      }
      org.production = nextProd;
    }
    if (!Array.isArray(org.monthlyProduction)) org.monthlyProduction = [];

    if (validatedPeriodProd) {
      const idx = org.monthlyProduction.findIndex((p) => p.period === validatedPeriodProd.period);
      if (idx >= 0) {
        org.monthlyProduction[idx].unitsProduced = validatedPeriodProd.unitsProduced;
      } else {
        org.monthlyProduction.push(validatedPeriodProd);
      }
      if (typeof org.markModified === 'function') {
        org.markModified('monthlyProduction');
      }
    }

    await org.save();
    await logAudit({
      organizationId: org._id,
      userId: req.user._id,
      action: 'ORG_UPDATED',
      entityType: 'Organization',
      entityId: org._id,
    });

    res.json(org);
  } catch (err) {
    next(err);
  }
});

router.get('/me/members', async (req, res, next) => {
  try {
    const members = await User.find({ organizationId: req.organizationId })
      .select('-passwordHash -refreshTokenHash -tokenVersion')
      .lean();
    res.json(members);
  } catch (err) {
    next(err);
  }
});

router.post('/me/members', requireRole('owner'), async (req, res, next) => {
  try {
    const body = requireObjectBody(req);
    const { name, email, password, role } = body;
    if (!name || !email || !password) {
      return res.status(400).json({ error: 'name, email, and password are required' });
    }
    if (typeof name !== 'string' || typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'name, email, and password must be strings' });
    }
    if (!name.trim() || !email.trim()) {
      return res.status(400).json({ error: 'name, email, and password are required' });
    }
    if (email.trim().toLowerCase() === DEMO_EMAIL) {
      return res.status(400).json({ error: 'Email is reserved' });
    }
    if (typeof role !== 'string' || !['owner', 'manager', 'viewer'].includes(role)) {
      return res.status(400).json({
        error: 'role must be one of: owner, manager, viewer',
      });
    }
    const passwordCheck = validatePassword(password, email);
    if (!passwordCheck.valid) {
      return res.status(400).json({ error: passwordCheck.error });
    }
    const existing = await User.findOne({ email: String(email).trim().toLowerCase() });
    if (existing) {
      return res.status(409).json({ error: 'Email already registered' });
    }
    const passwordHash = await bcrypt.hash(password, 10);
    const member = await User.create({
      name,
      email: email.toLowerCase(),
      passwordHash,
      role,
      organizationId: req.organizationId,
    });
    res.status(201).json({
      id: member._id,
      name: member.name,
      email: member.email,
      role: member.role,
      organizationId: member.organizationId,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
