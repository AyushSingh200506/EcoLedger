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
  return process.env.PYTHON_SERVICE_URL || 'http://127.0.0.1:8000';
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
  const status = err?.response?.status;
  const code = err?.code || (status ? `HTTP_${status}` : 'UNKNOWN');
  const shortMsg =
    err?.response?.data?.detail ||
    err?.response?.data?.error ||
    err?.message ||
    'Python request failed';

  // Log only safe metadata — never log request headers, secrets, or raw axios error objects
  console.error(`[PythonClient Error] ${method} ${endpointPath} -> ${status || code}: ${shortMsg}`);

  if (isUnreachableError(err)) {
    throw new PythonServiceUnavailableError(UNAVAILABLE_MESSAGE, {
      code,
      method,
      url: endpointPath,
    });
  }

  const cleanErr = new Error(String(shortMsg));
  cleanErr.name = 'PythonServiceError';
  cleanErr.status = status >= 400 && status < 500 ? status : 502;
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
  callCarbonCalculate,
  callOcrProcess,
  callRecommendationsScore,
  callRecommendationsOptimize,
  callRecommendationsFrontier,
  callRecommendationsSimulate,
};
