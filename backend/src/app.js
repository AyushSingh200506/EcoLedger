const { STATUS_CODES } = require('node:http');
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const morgan = require('morgan');

const { isProduction } = require('./config/secrets');
const { isDatabaseReady } = require('./config/db');

const authRoutes = require('./routes/auth');
const orgRoutes = require('./routes/organizations');
const documentRoutes = require('./routes/documents');
const activityRoutes = require('./routes/activities');
const calculationRoutes = require('./routes/calculations');
const recommendationRoutes = require('./routes/recommendations');
const reportRoutes = require('./routes/reports');
const passportRoutes = require('./routes/passport');
const { checkPythonHealth, checkPythonReadiness, PythonServiceUnavailableError, UNAVAILABLE_MESSAGE } = require('./services/pythonClient');

const app = express();
app.disable('x-powered-by');
app.locals.isShuttingDown = false;

const trustProxyEnv = process.env.TRUST_PROXY;
if (trustProxyEnv === 'true') {
  app.set('trust proxy', 1);
} else if (trustProxyEnv !== undefined && trustProxyEnv !== '' && trustProxyEnv !== 'false') {
  const hops = Number(trustProxyEnv);
  app.set('trust proxy', Number.isInteger(hops) && hops >= 0 ? hops : 1);
} else if (isProduction()) {
  app.set('trust proxy', 1);
}

function resolveCorsOrigins() {
  const origins = new Set(['https://ecoledgerapp.vercel.app']);
  if (!isProduction()) {
    origins.add('http://localhost:5173');
    origins.add('http://127.0.0.1:5173');
  }
  for (const entry of (process.env.CLIENT_URL || '').split(',').map(s => s.trim())) {
    try {
      const url = new URL(entry);
      if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
          url.pathname === '/' && !url.search && !url.hash) origins.add(url.origin);
    } catch {
      // Invalid and wildcard entries never grant credentialed access.
    }
  }
  return origins;
}

const corsOrigins = resolveCorsOrigins();
app.use(
  helmet({
    crossOriginResourcePolicy: { policy: 'same-site' },
    referrerPolicy: { policy: 'no-referrer' },
  })
);
app.use(
  cors({
    origin: (origin, callback) => callback(null, Boolean(origin && corsOrigins.has(origin))),
    credentials: true,
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'Accept', 'X-Requested-With'],
  })
);
// Cross-site refresh cookies require SameSite=None in production. Reject
// untrusted browser origins on cookie-bearing authentication mutations.
app.use('/api/v1/auth', (req, res, next) => {
  const hasRefreshCookie = /(?:^|;\s*)ecoledger_refresh_token=/.test(req.headers.cookie || '');
  if (!['GET', 'HEAD', 'OPTIONS'].includes(req.method) && hasRefreshCookie &&
      req.headers.origin && !corsOrigins.has(req.headers.origin)) {
    return res.status(403).json({ error: 'Origin not allowed' });
  }
  next();
});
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
  if (app.locals.isShuttingDown) {
    return res.status(503).json({ status: 'shutting_down', service: 'ecoledger-backend' });
  }
  res.json({ status: 'ok', service: 'ecoledger-backend' });
});

app.get('/ready', async (req, res) => {
  if (app.locals.isShuttingDown) {
    return res.status(503).json({ ready: false, status: 'not_ready', backend: 'shutting_down', db: 'down', python: 'down' });
  }
  const python = await checkPythonReadiness();
  if (app.locals.isShuttingDown) {
    return res.status(503).json({ ready: false, status: 'not_ready', backend: 'shutting_down', db: 'down', python });
  }
  if (!isDatabaseReady()) {
    return res.status(503).json({ ready: false, status: 'not_ready', backend: 'ok', db: 'down', python });
  }
  res.json({ ready: true, status: python === 'ok' ? 'ready' : 'degraded', backend: 'ok', db: 'ok', python });
});

app.get('/api/v1/health', async (req, res) => {
  if (app.locals.isShuttingDown) {
    return res.status(503).json({ backend: 'shutting_down', python: 'down' });
  }
  const python = await checkPythonHealth();
  res.json({ backend: 'ok', python });
});

// The server installs this check after verifying the complete manifest at startup.
app.use('/api/v1', async (req, res, next) => {
  if (!app.locals.factorDeploymentGuard) return next();
  try { await app.locals.factorDeploymentGuard(); next(); }
  catch { res.status(503).json({ error: 'Factor deployment is unavailable' }); }
});

app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/organizations', orgRoutes);
app.use('/api/v1/documents', documentRoutes);
app.use('/api/v1/activities', activityRoutes);
app.use('/api/v1/calculations', calculationRoutes);
app.use('/api/v1/recommendations', recommendationRoutes);
app.use('/api/v1/reports', reportRoutes);
app.use('/api/v1/passport', passportRoutes);

// The existing validators throw plain errors. Only their fixed messages are public.
const validationMessages = new Set([
  'Quantity cannot be negative',
  'Cost amount cannot be negative',
  'allowDuplicate must be a boolean',
  'Invalid activityType',
  'unit is required',
  'fuelType is required for fuel activities',
  'materialType is required for purchased_material activities',
  'activityType must be a plain string',
  'scope must be a plain string',
  'Invalid activityType. Allowed: electricity, fuel, purchased_material',
  'Invalid scope. Allowed: 1, 2, 3',
]);
for (const field of ['period', 'reportingPeriodKey', 'periodProduction.period', 'year']) {
  const format = field === 'year' ? 'YYYY' : 'YYYY-MM';
  validationMessages.add(`${field} is required and must match ${format} format`);
  validationMessages.add(`${field} must be a string in ${format} format`);
  validationMessages.add(`${field} must be in ${format} format`);
  if (field !== 'year') {
    validationMessages.add(`${field} must be in YYYY-MM format (month 01-12)`);
  }
}

function publicError(err) {
  const status = err?.status;
  if (status !== undefined && (!Number.isInteger(status) || status < 400 || status > 599)) {
    return [500, 'Internal server error'];
  }
  if (status === 503 && err instanceof PythonServiceUnavailableError) {
    return [503, UNAVAILABLE_MESSAGE];
  }
  if (status >= 500) return [status, 'Internal server error'];
  if (err?.name === 'MulterError') {
    return err.code === 'LIMIT_FILE_SIZE' ? [413, 'File too large'] : [400, 'Invalid file upload'];
  }
  if (err?.code === 11000) return [409, 'Duplicate record conflicts with an existing unique entry'];
  if (err?.name === 'CastError' && err.path === '_id') return [404, 'Resource not found'];
  if (status === 400 && err.code === 'UNSUPPORTED_UPLOAD_TYPE') {
    return [400, 'Unsupported file type. Upload PDF, PNG, JPG, JPEG, or CSV with matching MIME type.'];
  }
  if (status === 400 && err.type === 'entity.parse.failed') return [400, 'Invalid JSON body'];
  const validationMessage = status === 400 ? err.message : undefined;
  if (status === 400 && (err.isPublicValidation || validationMessages.has(validationMessage))) {
    return [400, validationMessage];
  }
  if (err?.name === 'ValidationError') {
    // The model includes the supplied unit in this error. Never echo that value.
    if (typeof validationMessage === 'string' && validationMessage.startsWith("Incompatible unit '")) {
      return [400, 'Incompatible unit for this activity type.'];
    }
    return [400, 'Invalid input. Check the supplied fields.'];
  }
  if (status !== undefined) return [status, STATUS_CODES[status] || 'Invalid request'];
  return [500, 'Internal server error'];
}

app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const [status, message] = publicError(err);

  const logStatus = Number.isInteger(status) ? status : '-';
  console.error(`[API Error] ${req.method} ${logRoute(req)} -> ${logStatus}`);
  res.status(status).json({ error: message });
});

module.exports = app;
