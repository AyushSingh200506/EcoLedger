const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const User = require('../models/User');
const Organization = require('../models/Organization');
const { authenticate, getJwtSecret, getRefreshSecret } = require('../middleware/auth');
const { logAudit } = require('../services/auditService');
const { seedDemoCompany } = require('../services/seedService');

const router = express.Router();

function issueTokens(user) {
  const accessToken = jwt.sign(
    { userId: user._id, organizationId: user.organizationId, role: user.role },
    getJwtSecret(),
    { expiresIn: process.env.JWT_EXPIRES_IN || '1d' }
  );
  const refreshToken = jwt.sign(
    { userId: user._id, type: 'refresh' },
    getRefreshSecret(),
    { expiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '7d' }
  );
  return { accessToken, refreshToken };
}

router.post('/register', async (req, res, next) => {
  try {
    const { name, email, password, companyName, city, state, productName, productUnit, monthlyCapacity } = req.body;
    if (!name || !email || !password || !companyName) {
      return res.status(400).json({ error: 'name, email, password, and companyName are required' });
    }

    const existing = await User.findOne({ email: email.toLowerCase() });
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }

    const org = await Organization.create({
      name: companyName,
      industry: 'manufacturing',
      address: { city: city || '', state: state || '', country: 'India' },
      production: {
        productName: productName || 'Manufactured Components',
        unit: productUnit || 'pieces',
        monthlyCapacity: Number(monthlyCapacity) || 1000,
      },
    });

    const passwordHash = await bcrypt.hash(password, 10);
    const user = await User.create({
      name,
      email: email.toLowerCase(),
      passwordHash,
      role: 'owner',
      organizationId: org._id,
    });

    const tokens = issueTokens(user);
    user.refreshTokenHash = await bcrypt.hash(tokens.refreshToken, 8);
    await user.save();

    await logAudit({
      organizationId: org._id,
      userId: user._id,
      action: 'ORG_REGISTERED',
      entityType: 'Organization',
      entityId: org._id,
    });

    res.status(201).json({
      user: { id: user._id, name: user.name, email: user.email, role: user.role, organizationId: org._id },
      organization: org,
      ...tokens,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/login', async (req, res, next) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const user = await User.findOne({ email: email.toLowerCase() });
    if (!user) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const tokens = issueTokens(user);
    user.refreshTokenHash = await bcrypt.hash(tokens.refreshToken, 8);
    await user.save();

    const org = await Organization.findById(user.organizationId).lean();
    res.json({
      user: { id: user._id, name: user.name, email: user.email, role: user.role, organizationId: user.organizationId },
      organization: org,
      ...tokens,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/demo', async (req, res, next) => {
  try {
    const user = await seedDemoCompany();
    const tokens = issueTokens(user);
    user.refreshTokenHash = await bcrypt.hash(tokens.refreshToken, 8);
    await user.save();

    const org = await Organization.findById(user.organizationId).lean();
    res.json({
      user: { id: user._id, name: user.name, email: user.email, role: user.role, organizationId: user.organizationId },
      organization: org,
      ...tokens,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/refresh', async (req, res, next) => {
  try {
    const { refreshToken } = req.body;
    if (!refreshToken) return res.status(400).json({ error: 'refreshToken is required' });

    const decoded = jwt.verify(refreshToken, getRefreshSecret());
    const user = await User.findById(decoded.userId);
    if (!user || !user.refreshTokenHash) {
      return res.status(401).json({ error: 'Invalid refresh token' });
    }

    const match = await bcrypt.compare(refreshToken, user.refreshTokenHash);
    if (!match) return res.status(401).json({ error: 'Refresh token mismatch' });

    const tokens = issueTokens(user);
    user.refreshTokenHash = await bcrypt.hash(tokens.refreshToken, 8);
    await user.save();

    res.json(tokens);
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired refresh token' });
  }
});

router.post('/logout', authenticate, async (req, res, next) => {
  try {
    await User.findByIdAndUpdate(req.user._id, { refreshTokenHash: null });
    res.json({ message: 'Logged out successfully' });
  } catch (err) {
    next(err);
  }
});

router.get('/me', authenticate, async (req, res, next) => {
  try {
    const org = await Organization.findById(req.organizationId).lean();
    res.json({ user: req.user, organization: org });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
