const PERIOD_REGEX = /^\d{4}-(0[1-9]|1[0-2])$/;
const YEAR_REGEX = /^\d{4}$/;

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
  return err;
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

module.exports = {
  PERIOD_REGEX,
  YEAR_REGEX,
  COMMON_PASSWORDS,
  isValidCalendarPeriod,
  validatePassword,
  parsePeriodParam,
  parseYearParam,
  coerceFilterString,
};
