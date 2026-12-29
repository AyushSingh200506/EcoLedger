const fs = require('fs');
const axios = require('axios');
const FormData = require('form-data');
const { getInternalServiceSecret } = require('../config/secrets');

const UNAVAILABLE_MESSAGE = 'Calculation service unavailable. Start the Python service on port 8000.';

class PythonServiceUnavailableError extends Error {
  constructor(message = UNAVAILABLE_MESSAGE, { code = null, method = null, url = null } = {}) {
    super(message);
    this.name = 'PythonServiceUnavailableError';
    this.status = 503;
    this.code = code;
    this.method = method;
    this.url = url;
  }
}

function getPythonBaseUrl() {
  return (process.env.PYTHON_SERVICE_URL || 'http://127.0.0.1:8000').trim().replace(/\/+$/, '');
}

function safePythonEndpoint(raw = getPythonBaseUrl()) {
  try {
    const url = new URL(raw);
    return ['http:', 'https:'].includes(url.protocol) ? url.origin : '[configured service]';
  } catch {
    return '[configured service]';
  }
}

function getPythonClient() {
  const secret = getInternalServiceSecret();
  return axios.create({
    baseURL: getPythonBaseUrl(),
    timeout: Number(process.env.PYTHON_SERVICE_TIMEOUT_MS) || 30000,
    proxy: false,
    headers: {
      'X-Internal-Secret': secret,
    },
  });
}

function isUnreachableError(err) {
  if (!err) return false;
  if (!err.response) return true;
  const code = String(err.code || '').toUpperCase();
  if (
    code === 'ECONNREFUSED' ||
    code === 'ECONNABORTED' ||
    code === 'ETIMEDOUT' ||
    code === 'ENOTFOUND' ||
    code === 'ECONNRESET' ||
    code === 'ERR_NETWORK'
  ) {
    return true;
  }
  return false;
}

function handlePythonError(err, method, endpointPath) {
  const rawStatus = err?.response?.status;
  const status = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : null;
  const allowedCodes = ['ECONNREFUSED', 'ECONNABORTED', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNRESET', 'ERR_NETWORK'];
  const code = allowedCodes.includes(err?.code) ? err.code : status ? `HTTP_${status}` : 'UNKNOWN';

  if (status === 401 || status === 403) {
    // Upstream internal auth rejections must never appear as end-user 401/403 responses.
    console.error(
      `[PythonClient Error] upstream internal authentication failed (${code} on ${method} ${endpointPath}) — verify INTERNAL_SERVICE_SECRET matches on backend and Python services`
    );
    throw new PythonServiceUnavailableError(UNAVAILABLE_MESSAGE, {
      code,
      method,
      url: endpointPath,
    });
  }

  // Upstream response bodies and exception messages can contain document data or credentials.
  console.error(`[PythonClient Error] request failed (${code})`);

  if (isUnreachableError(err) || status === 503) {
    throw new PythonServiceUnavailableError(UNAVAILABLE_MESSAGE, {
      code,
      method,
      url: endpointPath,
    });
  }

  const isValidation = status === 400 || status === 422;
  const cleanErr = new Error(
    isValidation ? 'Invalid calculation or optimization parameters.' : 'Python service request failed.'
  );
  cleanErr.name = 'PythonServiceError';
  cleanErr.status = status >= 400 && status < 500 ? status : 502;
  cleanErr.isPublicValidation = isValidation;
  cleanErr.code = code;
  cleanErr.method = method;
  cleanErr.url = endpointPath;
  throw cleanErr;
}

async function postToPython(endpointPath, payload, extraConfig = {}) {
  const client = getPythonClient();
  try {
    const { data } = await client.post(endpointPath, payload, extraConfig);
    return data;
  } catch (err) {
    handlePythonError(err, 'POST', endpointPath);
  }
}

async function checkPythonHealth(timeoutMs = 2000) {
  try {
    const { status, data } = await axios.get(`${getPythonBaseUrl()}/health`, {
      timeout: timeoutMs,
      proxy: false,
    });
    return status === 200 && data?.status === 'ok' ? 'ok' : 'down';
  } catch {
    return 'down';
  }
}

async function checkPythonReadiness(timeoutMs = 2000) {
  try {
    const { status, data } = await axios.get(`${getPythonBaseUrl()}/ready`, {
      timeout: timeoutMs,
      proxy: false,
      validateStatus: () => true,
    });
    if (status === 200 && data?.status === 'ok') return 'ok';
    return 'degraded';
  } catch {
    return 'down';
  }
}

async function callCarbonCalculate(payload) {
  return postToPython('/internal/carbon/calculate', payload);
}

async function callOcrProcess(filePath, originalName, mimeType) {
  const form = new FormData();
  form.append('file', fs.createReadStream(filePath), {
    filename: originalName,
    contentType: mimeType || 'application/octet-stream',
  });
  const secret = getInternalServiceSecret();
  return postToPython('/internal/ocr/process', form, {
    headers: {
      ...form.getHeaders(),
      'X-Internal-Secret': secret,
    },
  });
}

async function callRecommendationsScore(payload) {
  return postToPython('/internal/recommendations/score', payload);
}

async function callRecommendationsOptimize(payload) {
  return postToPython('/internal/recommendations/optimize', payload);
}

async function callRecommendationsFrontier(payload) {
  return postToPython('/internal/recommendations/frontier', payload);
}

async function callRecommendationsSimulate(payload) {
  return postToPython('/internal/recommendations/simulate', payload);
}

module.exports = {
  UNAVAILABLE_MESSAGE,
  PythonServiceUnavailableError,
  checkPythonHealth,
  checkPythonReadiness,
  safePythonEndpoint,
  callCarbonCalculate,
  callOcrProcess,
  callRecommendationsScore,
  callRecommendationsOptimize,
  callRecommendationsFrontier,
  callRecommendationsSimulate,
};
