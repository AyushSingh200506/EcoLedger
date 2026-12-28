const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { assertValidDatabaseConfig } = require('./createModel');

const MIN_SECRET_LENGTH = 32;
const REQUIRED_SECRETS = [
  'JWT_ACCESS_SECRET',
  'JWT_REFRESH_SECRET',
  'INTERNAL_SERVICE_SECRET',
];
const DEFAULT_DEV_SECRETS_FILE = path.join(__dirname, '..', '..', '.dev-secrets.json');
const PLACEHOLDER_PREFIXES = ['replace-with-', 'changeme', 'your-secret', 'example-'];

const ephemeralSecrets = new Map();
const warnedKeys = new Set();

function isProduction() {
  return process.env.NODE_ENV === 'production';
}

function isDemoModeEnabled() {
  const authorizedEnvironment = process.env.NODE_ENV === 'development' ||
    (process.env.NODE_ENV === 'test' && Boolean(process.env.NODE_TEST_CONTEXT));
  return authorizedEnvironment && process.env.DEMO_MODE === 'true';
}

function isTest() {
  return process.env.NODE_ENV === 'test';
}

function getDevSecretsPath() {
  return process.env.DEV_SECRETS_FILE || DEFAULT_DEV_SECRETS_FILE;
}

function isPlaceholderSecret(value) {
  const low = String(value || '').trim().toLowerCase();
  return PLACEHOLDER_PREFIXES.some((prefix) => low.startsWith(prefix));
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
    if (!value || value.length < MIN_SECRET_LENGTH || isPlaceholderSecret(value)) {
      throw new Error(
        `[Security Error] ${envName} must be configured with a non-placeholder value of at least ${MIN_SECRET_LENGTH} characters in production.`
      );
    }
    return value;
  }

  if (value && !isPlaceholderSecret(value)) {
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
      if (savedVal.length >= MIN_SECRET_LENGTH && !isPlaceholderSecret(savedVal)) {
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
  const resolved = {};
  for (const name of REQUIRED_SECRETS) {
    resolved[name] = getSecret(name);
  }
  if (isProduction()) {
    if (resolved.JWT_ACCESS_SECRET === resolved.JWT_REFRESH_SECRET) {
      throw new Error(
        '[Security Error] JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be distinct in production.'
      );
    }
    if (
      resolved.INTERNAL_SERVICE_SECRET === resolved.JWT_ACCESS_SECRET ||
      resolved.INTERNAL_SERVICE_SECRET === resolved.JWT_REFRESH_SECRET
    ) {
      throw new Error(
        '[Security Error] INTERNAL_SERVICE_SECRET must not reuse a JWT signing secret in production.'
      );
    }
  }
  if (isProduction() && process.env.DEMO_MODE === 'true') {
    console.warn(
        '[SECURITY WARNING] DEMO_MODE=true is ignored for demo authentication in production.'
    );
  }
}

function validateHttpUrl(rawUrl, envName) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`[Config Error] ${envName} must be a valid URL.`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`[Config Error] ${envName} must use http:// or https:// protocol.`);
  }
}

function validateRuntimeConfig() {
  if (process.env.PORT !== undefined && process.env.PORT !== '') {
    const portNum = Number(process.env.PORT);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new Error('[Config Error] PORT must be an integer between 1 and 65535.');
    }
  }

  if (process.env.PYTHON_SERVICE_URL !== undefined && process.env.PYTHON_SERVICE_URL.trim() !== '') {
    validateHttpUrl(process.env.PYTHON_SERVICE_URL.trim(), 'PYTHON_SERVICE_URL');
  }

  if (process.env.PYTHON_SERVICE_TIMEOUT_MS !== undefined && process.env.PYTHON_SERVICE_TIMEOUT_MS.trim() !== '') {
    const t = Number(process.env.PYTHON_SERVICE_TIMEOUT_MS);
    if (!Number.isFinite(t) || t < 1000) {
      throw new Error('[Config Error] PYTHON_SERVICE_TIMEOUT_MS must be a number >= 1000.');
    }
  }

  if (process.env.CLIENT_URL !== undefined && process.env.CLIENT_URL.trim() !== '') {
    const origins = process.env.CLIENT_URL.split(',').map((s) => s.trim()).filter(Boolean);
    for (const origin of origins) {
      if (origin === '*') {
        throw new Error('[Config Error] CLIENT_URL wildcard "*" cannot be combined with credentialed cookies.');
      }
      validateHttpUrl(origin, 'CLIENT_URL');
    }
  }

  assertValidDatabaseConfig();

  if (isProduction()) {
    if (process.env.DISABLE_RATE_LIMIT === 'true') {
      console.warn(
        '[Security Warning] DISABLE_RATE_LIMIT=true is ignored in production; auth rate limiting remains enforced.'
      );
    }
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
  isPlaceholderSecret,
  validateSecrets,
  validateRuntimeConfig,
  getJwtAccessSecret,
  getJwtRefreshSecret,
  getInternalServiceSecret,
};
