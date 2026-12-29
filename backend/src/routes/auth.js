const crypto = require('crypto');
const express = require('express');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { rateLimit, ipKeyGenerator } = require('express-rate-limit');

const AuditLog = require('../models/AuditLog');
const User = require('../models/User');
const Organization = require('../models/Organization');
const { authenticate, getJwtSecret, getRefreshSecret } = require('../middleware/auth');
const { isDemoModeEnabled, isProduction } = require('../config/secrets');
const { DEMO_EMAIL, authorizedDemoUser } = require('../services/demoIdentity');
const { getLatestCalculatedPeriod } = require('../services/calculationService');
const {
  validatePassword,
  requireObjectBody,
  parseOptionalString,
  parseNonNegativeNumber,
} = require('../utils/validation');

const router = express.Router();
const registeringEmails = new Set();
const REFRESH_COOKIE_NAME = 'ecoledger_refresh_token';
const REFRESH_COOKIE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

function parseCookies(req) {
  const header = req?.headers?.cookie;
  if (typeof header !== 'string' || !header.trim()) return {};
  const cookies = {};
  for (const part of header.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const rawVal = part.slice(eqIdx + 1).trim();
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch {
      cookies[key] = rawVal;
    }
  }
  return cookies;
}

function getRefreshCookieOptions() {
  return {
    httpOnly: true,
    sameSite: isProduction() ? 'none' : 'lax',
    secure: isProduction(),
    path: '/api/v1/auth',
    maxAge: REFRESH_COOKIE_MAX_AGE_MS,
  };
}

function setRefreshCookie(res, refreshToken) {
  if (typeof res?.cookie === 'function' && refreshToken) {
    res.cookie(REFRESH_COOKIE_NAME, refreshToken, getRefreshCookieOptions());
  }
}

function clearRefreshCookie(res) {
  if (typeof res?.clearCookie === 'function') {
    const { maxAge, ...clearOpts } = getRefreshCookieOptions();
    res.clearCookie(REFRESH_COOKIE_NAME, clearOpts);
  }
}

function createAuthLimiter(actionName) {
  return rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 10,
    standardHeaders: true,
    legacyHeaders: false,
    skip: () => !isProduction() && process.env.DISABLE_RATE_LIMIT === 'true',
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
    {
      userId: user._id,
      organizationId: user.organizationId,
      role: user.role,
      tokenVersion: user.tokenVersion ?? 0,
    },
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
    const body = requireObjectBody(req);
    const { name, email, password, companyName, city, state, productName, productUnit, monthlyCapacity } = body;
    if (normalizedEmail === DEMO_EMAIL) {
      return res.status(400).json({ error: 'Email is reserved' });
    }
    if (!name || !email || !password || !companyName) {
      return res.status(400).json({ error: 'name, email, password, and companyName are required' });
    }
    if (
      typeof name !== 'string' ||
      typeof email !== 'string' ||
      typeof password !== 'string' ||
      typeof companyName !== 'string'
    ) {
      return res.status(400).json({ error: 'name, email, password, and companyName must be strings' });
    }
    if (!name.trim() || !email.trim() || !companyName.trim()) {
      return res.status(400).json({ error: 'name, email, password, and companyName are required' });
    }
    const cleanCity = parseOptionalString(city, 'city', { trim: true, allowNull: true }) || '';
    const cleanState = parseOptionalString(state, 'state', { trim: true, allowNull: true }) || '';
    const cleanProductName = parseOptionalString(productName, 'productName', { trim: true, allowNull: true });
    const cleanProductUnit = parseOptionalString(productUnit, 'productUnit', { trim: true, allowNull: true });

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

    let parsedCapacity = 1000;
    if (monthlyCapacity !== undefined && monthlyCapacity !== null && monthlyCapacity !== '') {
      parsedCapacity = parseNonNegativeNumber(monthlyCapacity, 'monthlyCapacity', {
        required: true,
        allowEmpty: false,
        message: 'monthlyCapacity must be a non-negative number',
      });
    }

    orgId = candidateOrgId;
    const org = await Organization.create({
      _id: orgId,
      name: companyName,
      industry: 'manufacturing',
      address: { city: cleanCity, state: cleanState, country: 'India' },
      production: {
        productName: cleanProductName || 'Manufactured Components',
        unit: cleanProductUnit || 'pieces',
        monthlyCapacity: parsedCapacity,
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

    setRefreshCookie(res, tokens.refreshToken);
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
    const body = requireObjectBody(req);
    const { email, password } = body;
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }
    if (typeof email !== 'string' || typeof password !== 'string') {
      return res.status(400).json({ error: 'Email and password must be strings' });
    }

    const normalizedEmail = String(email).trim().toLowerCase();
    if (normalizedEmail === DEMO_EMAIL && (isProduction() || !isDemoModeEnabled())) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const user = await User.findOne({ email: normalizedEmail });
    if (!user || (normalizedEmail === DEMO_EMAIL && !await authorizedDemoUser(user))) {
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
    setRefreshCookie(res, tokens.refreshToken);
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
    requireObjectBody(req, { allowEmpty: true });
    if (isProduction() || !isDemoModeEnabled()) {
      return res.status(404).json({ error: 'Not found' });
    }
    const user = await User.findOne({ email: DEMO_EMAIL, isVerified: true });
    if (!user || !await authorizedDemoUser(user)) return res.status(404).json({ error: 'Demo account is not initialized' });
    const tokens = issueTokens(user);
    user.refreshTokenHash = hashRefreshToken(tokens.refreshToken);
    await user.save();

    const [org, latestPeriod] = await Promise.all([
      Organization.findById(user.organizationId).lean(),
      getLatestCalculatedPeriod(user.organizationId),
    ]);
    setRefreshCookie(res, tokens.refreshToken);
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
    const body = requireObjectBody(req, { allowEmpty: true });
    if (body.refreshToken !== undefined && body.refreshToken !== null && typeof body.refreshToken !== 'string') {
      return res.status(400).json({ error: 'refreshToken must be a string' });
    }
    const cookies = parseCookies(req);
    const bodyToken = typeof body.refreshToken === 'string' ? body.refreshToken.trim() : '';
    const cookieToken = typeof cookies[REFRESH_COOKIE_NAME] === 'string' ? cookies[REFRESH_COOKIE_NAME].trim() : '';
    const refreshToken = bodyToken || cookieToken;
    if (!refreshToken) {
      clearRefreshCookie(res);
      return res.status(400).json({ error: 'refreshToken is required' });
    }

    const decoded = jwt.verify(refreshToken, getRefreshSecret());
    if (decoded?.type !== 'refresh' || !decoded?.userId) {
      clearRefreshCookie(res);
      return res.status(401).json({ error: 'Invalid refresh token' });
    }
    const user = await User.findById(decoded.userId);
    if (!user || !user.refreshTokenHash) {
      clearRefreshCookie(res);
      return res.status(401).json({ error: 'Invalid refresh token' });
    }
    const org = await Organization.findById(user.organizationId).select('_id').lean();
    if (!org) {
      clearRefreshCookie(res);
      return res.status(401).json({ error: 'Organization no longer exists' });
    }
    if (user.email === DEMO_EMAIL && !await authorizedDemoUser(user)) {
      clearRefreshCookie(res);
      return res.status(401).json({ error: 'Demo mode is disabled' });
    }

    const match = verifyRefreshTokenHash(refreshToken, user.refreshTokenHash);
    if (!match) {
      clearRefreshCookie(res);
      return res.status(401).json({ error: 'Refresh token mismatch' });
    }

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
    if (!rotated) {
      clearRefreshCookie(res);
      return res.status(401).json({ error: 'Refresh token mismatch' });
    }

    setRefreshCookie(res, tokens.refreshToken);
    res.json(tokens);
  } catch (err) {
    if (err?.status === 400 && err?.isPublicValidation) {
      return next(err);
    }
    clearRefreshCookie(res);
    return res.status(401).json({ error: 'Invalid or expired refresh token' });
  }
});

router.post('/logout', authenticate, async (req, res, next) => {
  try {
    requireObjectBody(req, { allowEmpty: true });
    const nextVersion = Number(req.user.tokenVersion ?? 0) + 1;
    await User.findByIdAndUpdate(req.user._id, {
      $set: { refreshTokenHash: null, tokenVersion: nextVersion },
    });
    clearRefreshCookie(res);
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
