const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');

const AuditLog = require('../models/AuditLog');
const User = require('../models/User');
const Organization = require('../models/Organization');
const { authenticate, getJwtSecret, getRefreshSecret } = require('../middleware/auth');
const { isDemoModeEnabled } = require('../config/secrets');
const { seedDemoCompany, DEMO_EMAIL } = require('../services/seedService');
const { getLatestCalculatedPeriod } = require('../services/calculationService');
const { validatePassword } = require('../utils/validation');

const router = express.Router();
const registeringEmails = new Set();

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
  const rawEmail = req.body?.email;
  const normalizedEmail = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
  let emailLockAcquired = false;
  let orgId = null;
  let userId = null;
  let auditId = null;
  let registrationRequestId = null;

  try {
    const { name, email, password, companyName, city, state, productName, productUnit, monthlyCapacity } = req.body;
    if (!name || !email || !password || !companyName) {
      return res.status(400).json({ error: 'name, email, password, and companyName are required' });
    }

    const passwordCheck = validatePassword(password, email);
    if (!passwordCheck.valid) {
      return res.status(400).json({ error: passwordCheck.error });
    }

    const existing = await User.findOne({ email: normalizedEmail });
    if (existing) {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }

    if (registeringEmails.has(normalizedEmail)) {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }
    registeringEmails.add(normalizedEmail);
    emailLockAcquired = true;

    const existingAfterLock = await User.findOne({ email: normalizedEmail });
    if (existingAfterLock) {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }

    const candidateOrgId = crypto.randomBytes(12).toString('hex');
    const candidateUserId = crypto.randomBytes(12).toString('hex');
    const candidateAuditId = crypto.randomBytes(12).toString('hex');
    registrationRequestId = crypto.randomBytes(16).toString('hex');

    const passwordHash = await bcrypt.hash(password, 10);
    const tokens = issueTokens({ _id: candidateUserId, organizationId: candidateOrgId, role: 'owner' });
    const refreshTokenHash = hashRefreshToken(tokens.refreshToken);

    orgId = candidateOrgId;
    const org = await Organization.create({
      _id: orgId,
      name: companyName,
      industry: 'manufacturing',
      address: { city: city || '', state: state || '', country: 'India' },
      production: {
        productName: productName || 'Manufactured Components',
        unit: productUnit || 'pieces',
        monthlyCapacity: Number(monthlyCapacity) || 1000,
      },
    });

    userId = candidateUserId;
    const user = await User.create({
      _id: userId,
      name,
      email: normalizedEmail,
      passwordHash,
      role: 'owner',
      organizationId: org._id,
      refreshTokenHash,
    });

    auditId = candidateAuditId;
    await AuditLog.create({
      _id: auditId,
      organizationId: org._id,
      userId: user._id,
      action: 'ORG_REGISTERED',
      entityType: 'Organization',
      entityId: org._id,
      details: { registrationRequestId },
    });

    res.status(201).json({
      user: { id: user._id, name: user.name, email: user.email, role: user.role, organizationId: org._id },
      organization: org,
      latestPeriod: null,
      ...tokens,
    });
  } catch (err) {
    if (userId && orgId) {
      await (async () => {
        const persistedUser = await User.findOne({ _id: userId, organizationId: orgId })
          .select('_id organizationId')
          .lean();
        if (persistedUser) {
          await User.deleteOne({ _id: userId, organizationId: orgId });
        }
      })().catch((rbErr) => {
        console.error('[Auth] Registration rollback failed deleting User:', rbErr?.message);
      });
    }
    if (orgId) {
      await (async () => {
        const persistedOrg = await Organization.findOne({ _id: orgId }).select('_id').lean();
        if (persistedOrg) {
          await Organization.deleteOne({ _id: orgId });
        }
      })().catch((rbErr) => {
        console.error('[Auth] Registration rollback failed deleting Organization:', rbErr?.message);
      });
    }
    if (auditId && userId && orgId) {
      await (async () => {
        const persistedAudit = await AuditLog.findOne({
          _id: auditId,
          organizationId: orgId,
          userId,
          action: 'ORG_REGISTERED',
          entityType: 'Organization',
          entityId: orgId,
        })
          .select('_id')
          .lean();
        if (persistedAudit) {
          await AuditLog.create({
            organizationId: orgId,
            userId,
            action: 'ORG_REGISTRATION_ROLLED_BACK',
            entityType: 'Organization',
            entityId: orgId,
            details: {
              registrationRequestId,
              originalAuditId: auditId,
              rolledBackUserId: userId,
              rolledBackOrganizationId: orgId,
              reason: 'Registration aborted after ambiguous ORG_REGISTERED audit write',
            },
          });
        }
      })().catch((rbErr) => {
        console.error('[Auth] Registration audit compensation failed:', rbErr?.message);
      });
    }
    if (err?.code === 11000 && !auditId) {
      return res.status(409).json({ error: 'An account with this email already exists' });
    }
    next(err);
  } finally {
    if (emailLockAcquired) {
      registeringEmails.delete(normalizedEmail);
    }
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
