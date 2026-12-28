const PERIOD_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/;
const YEAR_REGEX = /^\d{4}$/;
const OBJECT_ID_REGEX = /^[a-f0-9]{24}$/i;
const SHARE_TOKEN_REGEX = /^[A-Za-z0-9_-]{8,128}$/;

const COMMON_PASSWORDS = new Set([
  'password123',
  'password1234',
  '1234567890',
  '123456789012',
  'qwerty12345',
  'qwertyuiop',
  'admin12345',
  'administrator',
  'letmein1234',
  'welcome1234',
  'changeme123',
  'ecoledger123',
  'iloveyou123',
]);

function makeValidationError(message) {
  const err = new Error(message);
  err.status = 400;
  err.isPublicValidation = true;
  return err;
}

function isPlainObject(value) {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function requireObjectBody(req, { allowEmpty = false } = {}) {
  const hasNonEmptyPayload =
    Number(req?.headers?.['content-length'] || 0) > 0 || Boolean(req?.headers?.['transfer-encoding']);
  if (hasNonEmptyPayload && typeof req?.is === 'function' && !req.is(['application/json', 'application/*+json'])) {
    throw makeValidationError('Request body must be a JSON object');
  }
  if (
    !allowEmpty &&
    !hasNonEmptyPayload &&
    req?.headers &&
    isPlainObject(req.body) &&
    Object.keys(req.body).length === 0
  ) {
    throw makeValidationError('Request body must be a JSON object');
  }
  if (req.body === undefined) {
    if (allowEmpty) return {};
    throw makeValidationError('Request body must be a JSON object');
  }
  if (!isPlainObject(req.body)) {
    throw makeValidationError('Request body must be a JSON object');
  }
  return req.body;
}

function parseOptionalString(value, fieldName, { trim = false, allowNull = true } = {}) {
  if (value === undefined) return undefined;
  if (value === null) {
    if (allowNull) return null;
    throw makeValidationError(`${fieldName} must be a string`);
  }
  if (typeof value !== 'string') {
    throw makeValidationError(`${fieldName} must be a string`);
  }
  return trim ? value.trim() : value;
}

function parseNonNegativeNumber(
  value,
  fieldName,
  { required = false, allowEmpty = false, message = null } = {}
) {
  const errorMessage = message || `${fieldName} must be a non-negative number`;
  if (value === undefined || value === null || (allowEmpty && value === '')) {
    if (required) {
      throw makeValidationError(errorMessage);
    }
    return undefined;
  }
  if (
    typeof value === 'boolean' ||
    typeof value === 'object' ||
    (typeof value === 'string' && value.trim() === '')
  ) {
    throw makeValidationError(errorMessage);
  }
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) {
    throw makeValidationError(errorMessage);
  }
  return num;
}

function parseOptionalBoolean(value, fieldName, defaultValue = undefined) {
  if (value === undefined) return defaultValue;
  if (typeof value !== 'boolean') {
    throw makeValidationError(`${fieldName} must be a boolean`);
  }
  return value;
}

function validatePassword(password, email = '') {
  if (typeof password !== 'string' || password.length < 10) {
    return { valid: false, error: 'Password must be at least 10 characters long.' };
  }
  const normalizedPass = password.trim().toLowerCase();
  const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
  if (normalizedEmail && normalizedPass === normalizedEmail) {
    return { valid: false, error: 'Password must not be the same as your email address.' };
  }
  if (COMMON_PASSWORDS.has(normalizedPass)) {
    return { valid: false, error: 'Password is too common. Choose a stronger password.' };
  }
  return { valid: true };
}

function parsePeriodParam(raw, { required = false, fieldName = 'period' } = {}) {
  if (raw === undefined || raw === null || raw === '') {
    if (required) {
      throw makeValidationError(`${fieldName} is required and must match YYYY-MM format`);
    }
    return null;
  }

  if (typeof raw !== 'string') {
    // Coerce explicitly to avoid operator objects like { $ne: 'zzz' } reaching filters
    String(raw);
    throw makeValidationError(`${fieldName} must be a string in YYYY-MM format`);
  }

  const normalized = String(raw).trim();
  if (!PERIOD_REGEX.test(normalized)) {
    throw makeValidationError(`${fieldName} must be in YYYY-MM format (month 01-12)`);
  }
  return normalized;
}

function isValidCalendarPeriod(value) {
  return typeof value === 'string' && PERIOD_REGEX.test(value.trim());
}

function coerceFilterString(raw, fieldName = 'filter', allowedValues = null) {
  if (raw === undefined || raw === null || raw === '') {
    return null;
  }
  if (typeof raw !== 'string') {
    String(raw);
    throw makeValidationError(`${fieldName} must be a plain string`);
  }
  const normalized = String(raw).trim();
  if (allowedValues && !allowedValues.includes(normalized)) {
    throw makeValidationError(`Invalid ${fieldName}. Allowed: ${allowedValues.join(', ')}`);
  }
  return normalized;
}

function parseYearParam(raw, { required = false, fieldName = 'year' } = {}) {
  if (raw === undefined || raw === null || raw === '') {
    if (required) {
      throw makeValidationError(`${fieldName} is required and must match YYYY format`);
    }
    return null;
  }
  if (typeof raw !== 'string') {
    String(raw);
    throw makeValidationError(`${fieldName} must be a string in YYYY format`);
  }
  const normalized = String(raw).trim();
  if (!YEAR_REGEX.test(normalized)) {
    throw makeValidationError(`${fieldName} must be in YYYY format`);
  }
  return normalized;
}

function normalizeInvoiceNumber(raw) {
  if (typeof raw !== 'string') return null;
  const collapsed = raw.trim().replace(/\s+/g, ' ');
  return collapsed ? collapsed.toUpperCase() : null;
}

function parseObjectIdParam(raw, fieldName = 'id') {
  if (typeof raw !== 'string') {
    throw makeValidationError(`Invalid ${fieldName}: must be a 24-character hex ObjectId`);
  }
  const normalized = raw.trim();
  if (!OBJECT_ID_REGEX.test(normalized)) {
    throw makeValidationError(`Invalid ${fieldName}: must be a 24-character hex ObjectId`);
  }
  return normalized;
}

function parseShareTokenParam(raw, fieldName = 'token') {
  if (typeof raw !== 'string') {
    throw makeValidationError(`Invalid ${fieldName} format`);
  }
  const normalized = raw.trim();
  if (!SHARE_TOKEN_REGEX.test(normalized)) {
    throw makeValidationError(`Invalid ${fieldName} format`);
  }
  return normalized;
}

function parseOptionalBooleanQuery(raw, fieldName = 'flag') {
  if (raw === undefined || raw === null || raw === '') {
    return undefined;
  }
  if (typeof raw !== 'string') {
    throw makeValidationError(`${fieldName} must be 'true' or 'false'`);
  }
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'true') return true;
  if (normalized === 'false') return false;
  throw makeValidationError(`${fieldName} must be 'true' or 'false'`);
}

module.exports = {
  PERIOD_REGEX,
  YEAR_REGEX,
  OBJECT_ID_REGEX,
  SHARE_TOKEN_REGEX,
  COMMON_PASSWORDS,
  isPlainObject,
  requireObjectBody,
  parseOptionalString,
  parseNonNegativeNumber,
  parseOptionalBoolean,
  parseObjectIdParam,
  parseShareTokenParam,
  parseOptionalBooleanQuery,
  isValidCalendarPeriod,
  validatePassword,
  parsePeriodParam,
  parseYearParam,
  coerceFilterString,
  normalizeInvoiceNumber,
};
