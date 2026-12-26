const express = require('express');
const bcrypt = require('bcryptjs');

const Organization = require('../models/Organization');
const User = require('../models/User');
const { authenticate, requireRole } = require('../middleware/auth');
const { logAudit } = require('../services/auditService');
const { validatePassword, parsePeriodParam } = require('../utils/validation');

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
    const org = await Organization.findById(req.organizationId);
    if (!org) return res.status(404).json({ error: 'Organization not found' });

    const { name, address, companySize, production, electricityProvider, periodProduction } = req.body;
    if (name) org.name = name;
    if (address) {
      const prevAddr = org.address?.toObject ? org.address.toObject() : org.address || {};
      org.address = { ...prevAddr, ...address };
    }
    if (companySize) org.companySize = companySize;
    if (electricityProvider) org.electricityProvider = electricityProvider;
    if (production) {
      const prevProd = org.production?.toObject ? org.production.toObject() : org.production || {};
      org.production = { ...prevProd, ...production };
    }
    if (!Array.isArray(org.monthlyProduction)) org.monthlyProduction = [];

    if (periodProduction && periodProduction.period && periodProduction.unitsProduced >= 0) {
      const validPeriod = parsePeriodParam(periodProduction.period, {
        required: true,
        fieldName: 'periodProduction.period',
      });
      const idx = org.monthlyProduction.findIndex((p) => p.period === validPeriod);
      if (idx >= 0) {
        org.monthlyProduction[idx].unitsProduced = Number(periodProduction.unitsProduced);
      } else {
        org.monthlyProduction.push({
          period: validPeriod,
          unitsProduced: Number(periodProduction.unitsProduced),
        });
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
      .select('-passwordHash -refreshTokenHash')
      .lean();
    res.json(members);
  } catch (err) {
    next(err);
  }
});

router.post('/me/members', requireRole('owner'), async (req, res, next) => {
  try {
    const { name, email, password, role } = req.body;
    if (!name || !email || !password) {
      return res.status(400).json({ error: 'name, email, and password are required' });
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
