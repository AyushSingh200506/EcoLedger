const jwt = require('jsonwebtoken');
const Organization = require('../models/Organization');
const User = require('../models/User');
const { getJwtAccessSecret, getJwtRefreshSecret, isDemoModeEnabled } = require('../config/secrets');
const { DEMO_EMAIL } = require('../services/seedService');

function getJwtSecret() {
  return getJwtAccessSecret();
}

function getRefreshSecret() {
  return getJwtRefreshSecret();
}

async function authenticate(req, res, next) {
  try {
    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : null;

    if (!token) {
      return res.status(401).json({ error: 'Authentication required' });
    }

    const decoded = jwt.verify(token, getJwtSecret());
    const user = await User.findById(decoded.userId).select('-passwordHash -refreshTokenHash');
    if (!user) {
      return res.status(401).json({ error: 'Invalid authentication token' });
    }
    const org = await Organization.findById(user.organizationId).select('_id').lean();
    if (!org) {
      return res.status(401).json({ error: 'Invalid authentication token: organization not found' });
    }
    if (user.email === DEMO_EMAIL && !isDemoModeEnabled()) {
      return res.status(401).json({ error: 'Demo mode is disabled' });
    }

    req.user = user;
    req.organizationId = user.organizationId;
    next();
  } catch (err) {
    return res.status(401).json({ error: 'Invalid or expired token' });
  }
}

function requireRole(...roles) {
  return (req, res, next) => {
    if (!req.user || !roles.includes(req.user.role)) {
      return res.status(403).json({ error: 'Insufficient permissions for this action' });
    }
    next();
  };
}

module.exports = { authenticate, requireRole, getJwtSecret, getRefreshSecret };
