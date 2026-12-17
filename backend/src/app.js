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

const app = express();

app.use(helmet({ crossOriginResourcePolicy: false }));
app.use(
  cors({
    origin: process.env.CLIENT_URL || ['http://localhost:5173', 'http://127.0.0.1:5173'],
    credentials: true,
  })
);
app.use(express.json({ limit: '5mb' }));
app.use(morgan('dev'));

app.get('/health', (req, res) => {
  res.json({ status: 'ok', service: 'ecoledger-backend' });
});

app.use('/api/v1/auth', authRoutes);
app.use('/api/v1/organizations', orgRoutes);
app.use('/api/v1/documents', documentRoutes);
app.use('/api/v1/activities', activityRoutes);
app.use('/api/v1/calculations', calculationRoutes);
app.use('/api/v1/recommendations', recommendationRoutes);
app.use('/api/v1/reports', reportRoutes);

app.use((err, req, res, next) => {
  console.error('[API Error]', err);
  const status = err.status || 500;
  res.status(status).json({ error: err.message || 'Internal server error' });
});

module.exports = app;
