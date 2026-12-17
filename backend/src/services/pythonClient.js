const fs = require('fs');
const axios = require('axios');
const FormData = require('form-data');

function getPythonClient() {
  const baseURL = process.env.PYTHON_SERVICE_URL || 'http://127.0.0.1:8000';
  const secret = process.env.INTERNAL_SERVICE_SECRET || 'ecoledger_internal_secret';
  return axios.create({
    baseURL,
    timeout: 30000,
    proxy: false,
    headers: {
      'X-Internal-Secret': secret,
    },
  });
}

async function callCarbonCalculate(payload) {
  const client = getPythonClient();
  const { data } = await client.post('/internal/carbon/calculate', payload);
  return data;
}

async function callOcrProcess(filePath, originalName, mimeType) {
  const client = getPythonClient();
  const form = new FormData();
  form.append('file', fs.createReadStream(filePath), {
    filename: originalName,
    contentType: mimeType || 'application/octet-stream',
  });
  const secret = process.env.INTERNAL_SERVICE_SECRET || 'ecoledger_internal_secret';
  const { data } = await client.post('/internal/ocr/process', form, {
    headers: {
      ...form.getHeaders(),
      'X-Internal-Secret': secret,
    },
  });
  return data;
}

async function callRecommendationsScore(payload) {
  const client = getPythonClient();
  const { data } = await client.post('/internal/recommendations/score', payload);
  return data;
}

async function callRecommendationsOptimize(payload) {
  const client = getPythonClient();
  const { data } = await client.post('/internal/recommendations/optimize', payload);
  return data;
}

async function callRecommendationsSimulate(payload) {
  const client = getPythonClient();
  const { data } = await client.post('/internal/recommendations/simulate', payload);
  return data;
}

module.exports = {
  callCarbonCalculate,
  callOcrProcess,
  callRecommendationsScore,
  callRecommendationsOptimize,
  callRecommendationsSimulate,
};
