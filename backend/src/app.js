const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');

const authRoutes = require('./routes/auth');
const orgRoutes = require('./routes/organizations');
const documentRoutes = require('./routes/documents');
const activityRoutes = require('./routes/activities');
const calculationRoutes = require('./routes/calculations');
const recommendationRoutes = require('./routes/recommendations');
const reportRoutes = require('./routes/reports');
const passportRoutes = require('./routes/passport');
const { checkPythonHealth } = require('./services/pythonClient');
const { recalculatePendingCalculations } = require('./services/calculationService');

const app = express();

app.use(helmet({ crossOriginResourcePolicy: false }));
app.use(
  cors({
    origin: process.env.CLIENT_URL || ['http://localhost:5173', 'http://127.0.0.1:5173'],
    credentials: true,
  })
);
app.use(express.json({ limit: '5mb' }));

const logMounts = new Set([
  '/api/v1/auth', '/api/v1/organizations', '/api/v1/documents', '/api/v1/activities',
  '/api/v1/calculations', '/api/v1/recommendations', '/api/v1/reports', '/api/v1/passport',
]);

function logRoute(req) {
  const route = req.route?.path;
  if (typeof route !== 'string' || !route) return '[unmatched]';
  // Express can restore the parent mount before the error handler runs.
  const base = (req.baseUrl || '').toLowerCase();
  if (base && !logMounts.has(base)) return '[unmatched]';
  return base + route;
}

morgan.token('ecoledger-route', logRoute);
app.use(morgan(':method :ecoledger-route :status :response-time ms - :res[content-length]'));

app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'ecoledger-backend' });
});

app.get('/api/v1/health', async (req, res) => {
  const python = await checkPythonHealth();
  if (python === 'ok') {
    await recalculatePendingCalculations({ fallbackToLocal: false }).catch(() => {});
  }
  res.json({ backend: 'ok', python });
});

app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/organizations', orgRoutes);
app.use('/api/v1/documents', documentRoutes);
app.use('/api/v1/activities', activityRoutes);
app.use('/api/v1/calculations', calculationRoutes);
app.use('/api/v1/recommendations', recommendationRoutes);
app.use('/api/v1/reports', reportRoutes);
app.use('/api/v1/passport', passportRoutes);

app.use((err, req, res, next) => {
  let status = err?.status || 500;
  let message = err?.message || 'Internal server error';

  if (err && err.name === 'MulterError') {
    status = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
  } else if (err?.code === 11000) {
    status = 409;
    message = 'Duplicate record conflicts with an existing unique entry';
  } else if (err?.name === 'CastError' && err?.path === '_id') {
    status = 404;
    message = 'Resource not found';
  } else if (err?.name === 'ValidationError') {
    status = 400;
  }

  const logStatus = Number.isInteger(status) ? status : '-';
  console.error(`[API Error] ${req.method} ${logRoute(req)} -> ${logStatus}`);
  res.status(status).json({ error: message });
});

module.exports = app;
