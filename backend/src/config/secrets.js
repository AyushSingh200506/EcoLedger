const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const MIN_SECRET_LENGTH = 32;
const REQUIRED_SECRETS = [
  'JWT_ACCESS_SECRET',
  'JWT_REFRESH_SECRET',
  'INTERNAL_SERVICE_SECRET',
];
const DEFAULT_DEV_SECRETS_FILE = path.join(__dirname, '..', '..', '.dev-secrets.json');

const ephemeralSecrets = new Map();
const warnedKeys = new Set();

function isProduction() {
  return process.env.NODE_ENV === 'production';
}

function isDemoModeEnabled() {
  if (isProduction()) {
    return process.env.DEMO_MODE === 'true';
  }
  return process.env.DEMO_MODE !== 'false';
}

function isTest() {
  return process.env.NODE_ENV === 'test';
}

function getDevSecretsPath() {
  return process.env.DEV_SECRETS_FILE || DEFAULT_DEV_SECRETS_FILE;
}

function loadDevSecretsFile() {
  const filePath = getDevSecretsPath();
  try {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, 'utf-8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed;
      }
    }
  } catch (err) {
    console.warn(`[Security Warning] Could not read dev secrets file: ${err.message}`);
  }
  return {};
}

function saveDevSecretsFile(secretsObj) {
  const filePath = getDevSecretsPath();
  try {
    fs.writeFileSync(filePath, JSON.stringify(secretsObj, null, 2), { mode: 0o600 });
  } catch (err) {
    console.warn(`[Security Warning] Could not persist dev secrets file: ${err.message}`);
  }
}

function getSecret(envName) {
  const raw = process.env[envName];
  const value = typeof raw === 'string' ? raw.trim() : '';

  if (isProduction()) {
    if (!value || value.length < MIN_SECRET_LENGTH) {
      throw new Error(
        `[Security Error] ${envName} must be configured and at least ${MIN_SECRET_LENGTH} characters in production.`
      );
    }
    return value;
  }

  if (value) {
    if (value.length < MIN_SECRET_LENGTH && !warnedKeys.has(`${envName}:short`)) {
      warnedKeys.add(`${envName}:short`);
      console.warn(
        `[Security Warning] ${envName} is shorter than ${MIN_SECRET_LENGTH} characters in ${process.env.NODE_ENV || 'development'} mode.`
      );
    }
    return value;
  }

  if (!ephemeralSecrets.has(envName)) {
    if (!isTest()) {
      const persisted = loadDevSecretsFile();
      const savedVal = typeof persisted[envName] === 'string' ? persisted[envName].trim() : '';
      if (savedVal.length >= MIN_SECRET_LENGTH) {
        ephemeralSecrets.set(envName, savedVal);
        return savedVal;
      }
      const generated = crypto.randomBytes(32).toString('hex');
      persisted[envName] = generated;
      saveDevSecretsFile(persisted);
      ephemeralSecrets.set(envName, generated);
      if (!warnedKeys.has(`${envName}:devsaved`)) {
        warnedKeys.add(`${envName}:devsaved`);
        console.warn(
          `[Security Warning] ${envName} is not set; generated and saved a persistent development secret.`
        );
      }
      return generated;
    }

    ephemeralSecrets.set(envName, crypto.randomBytes(32).toString('hex'));
    if (!warnedKeys.has(`${envName}:missing`)) {
      warnedKeys.add(`${envName}:missing`);
      console.warn(
        `[Security Warning] ${envName} is not set; generated an ephemeral random secret for ${process.env.NODE_ENV || 'development'} mode.`
      );
    }
  }
  return ephemeralSecrets.get(envName);
}

function validateSecrets() {
  for (const name of REQUIRED_SECRETS) {
    getSecret(name);
  }
  if (isProduction() && isDemoModeEnabled()) {
    console.warn(
      '[SECURITY WARNING] DEMO_MODE=true is enabled in production! Demo accounts and /api/v1/auth/demo are active in a production environment.'
    );
  }
}

function getJwtAccessSecret() {
  return getSecret('JWT_ACCESS_SECRET');
}

function getJwtRefreshSecret() {
  return getSecret('JWT_REFRESH_SECRET');
}

function getInternalServiceSecret() {
  return getSecret('INTERNAL_SERVICE_SECRET');
}

// Fail fast on import when NODE_ENV=production without valid secrets
if (isProduction()) {
  validateSecrets();
}

module.exports = {
  MIN_SECRET_LENGTH,
  REQUIRED_SECRETS,
  isProduction,
  isDemoModeEnabled,
  validateSecrets,
  getJwtAccessSecret,
  getJwtRefreshSecret,
  getInternalServiceSecret,
};
