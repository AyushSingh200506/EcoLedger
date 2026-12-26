const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');

const User = require('../models/User');
const Organization = require('../models/Organization');
const { authenticate, getJwtSecret, getRefreshSecret } = require('../middleware/auth');
const { isDemoModeEnabled } = require('../config/secrets');
const { logAudit } = require('../services/auditService');
const { seedDemoCompany, DEMO_EMAIL } = require('../services/seedService');
const { getLatestCalculatedPeriod } = require('../services/calculationService');
const { validatePassword } = require('../utils/validation');

const router = express.Router();

function createAuthLimiter(actionName) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => process.env.DISABLE_RATE_LIMIT === 'true',
    keyGenerator: (req) => {
      const ip = ipKeyGenerator(req.ip || 'unknown');
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      return `${actionName}:${ip}:${email || 'none'}`;
    },
    message: { error: 'Too many authentication attempts. Please try again in 15 minutes.' },
  });
}

const loginLimiter = createAuthLimiter('login');
const registerLimiter = createAuthLimiter('register');
const refreshLimiter = createAuthLimiter('refresh');

function hashRefreshToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function verifyRefreshTokenHash(token, storedHash) {
  if (!token || typeof storedHash !== 'string' || storedHash.length === 0) {
    return false;
  }
  const candidate = hashRefreshToken(token);
  const a = Buffer.from(candidate, 'utf8');
  const b = Buffer.from(storedHash, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function issueTokens(user) {
  const accessToken = jwt.sign(
    { userId: user._id, organizationId: user.organizationId, role: user.role },
    getJwtSecret(),
    { expiresIn: process.env.JWT_EXPIRES_IN || '1d' }
  );
  const refreshToken = jwt.sign(
    { userId: user._id, type: 'refresh', jti: crypto.randomBytes(16).toString('hex') },
    getRefreshSecret(),
    { expiresIn: process.env.JWT_REFRESH_EXPIRES_IN || '7d' }
  );
  return { accessToken, refreshToken };
}

router.post('/register', registerLimiter, async (req, res, next) => {
  try {
    const { name, email, password, companyName, city, state, productName, productUnit, monthlyCapacity } = req.body;
    if (!name || !email || !password || !companyName) {
      return res.status(400).json({ error: 'name, email, password, and companyName are required' });
    }

    const passwordCheck = validatePassword(password, email);
    if (!passwordCheck.valid) {
      return res.status(400).json({ error: passwordCheck.error });
    }

    const existing = await User.findOne({ email: String(email).trim().toLowerCase() });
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
      email: String(email).trim().toLowerCase(),
      passwordHash,
      role: 'owner',
      organizationId: org._id,
    });

    const tokens = issueTokens(user);
    user.refreshTokenHash = hashRefreshToken(tokens.refreshToken);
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
      latestPeriod: null,
      ...tokens,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/login', loginLimiter, async (req, res, next) => {
  try {
    const { email, password } = req.body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    if (normalizedEmail === DEMO_EMAIL && !isDemoModeEnabled()) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const user = await User.findOne({ email: normalizedEmail });
    if (!user) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const valid = await bcrypt.compare(password, user.passwordHash);
    if (!valid) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const tokens = issueTokens(user);
    user.refreshTokenHash = hashRefreshToken(tokens.refreshToken);
    await user.save();

    const [org, latestPeriod] = await Promise.all([
      Organization.findById(user.organizationId).lean(),
      getLatestCalculatedPeriod(user.organizationId),
    ]);
    res.json({
      user: { id: user._id, name: user.name, email: user.email, role: user.role, organizationId: user.organizationId },
      organization: org,
      latestPeriod,
      ...tokens,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/demo', async (req, res, next) => {
  try {
    if (!isDemoModeEnabled()) {
      return res.status(404).json({ error: 'Not found' });
    }
    const user = await seedDemoCompany();
    const tokens = issueTokens(user);
    user.refreshTokenHash = hashRefreshToken(tokens.refreshToken);
    await user.save();

    const [org, latestPeriod] = await Promise.all([
      Organization.findById(user.organizationId).lean(),
      getLatestCalculatedPeriod(user.organizationId),
    ]);
    res.json({
      user: { id: user._id, name: user.name, email: user.email, role: user.role, organizationId: user.organizationId },
      organization: org,
      latestPeriod,
      ...tokens,
    });
  } catch (err) {
    next(err);
  }
});

router.post('/refresh', refreshLimiter, async (req, res, next) => {
  try {
    const { refreshToken } = req.body;
    if (!refreshToken) return res.status(400).json({ error: 'refreshToken is required' });

    const decoded = jwt.verify(refreshToken, getRefreshSecret());
    const user = await User.findById(decoded.userId);
    if (!user || !user.refreshTokenHash) {
      return res.status(401).json({ error: 'Invalid refresh token' });
    }
    const org = await Organization.findById(user.organizationId).select('_id').lean();
    if (!org) {
      return res.status(401).json({ error: 'Organization no longer exists' });
    }
    if (user.email === DEMO_EMAIL && !isDemoModeEnabled()) {
      return res.status(401).json({ error: 'Demo mode is disabled' });
    }

    const match = verifyRefreshTokenHash(refreshToken, user.refreshTokenHash);
    if (!match) return res.status(401).json({ error: 'Refresh token mismatch' });

    const previousHash = user.refreshTokenHash;
    const tokens = issueTokens(user);
    const rotated = await User.findOneAndUpdate(
      {
        _id: user._id,
        organizationId: user.organizationId,
        refreshTokenHash: previousHash,
      },
      { $set: { refreshTokenHash: hashRefreshToken(tokens.refreshToken) } },
      { upsert: false, returnDocument: 'after' }
    );
    if (!rotated) return res.status(401).json({ error: 'Refresh token mismatch' });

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
    const [org, latestPeriod] = await Promise.all([
      Organization.findById(req.organizationId).lean(),
      getLatestCalculatedPeriod(req.organizationId),
    ]);
    res.json({ user: req.user, organization: org, latestPeriod });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
