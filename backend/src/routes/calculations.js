const express = require('express');

const Calculation = require('../models/Calculation');
const EmissionFactor = require('../models/EmissionFactor');
const Organization = require('../models/Organization');
const { authenticate, requireRole } = require('../middleware/auth');
const {
  getPeriodProductionInfo,
  getSummaryForPeriod,
  runCalculations,
} = require('../services/calculationService');
const { parsePeriodParam, parseYearParam, requireObjectBody, parseOptionalBoolean } = require('../utils/validation');

const router = express.Router();
router.use(authenticate);

router.post('/run', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const body = requireObjectBody(req, { allowEmpty: true });
    const period = parsePeriodParam(body.period);
    const recalculate = parseOptionalBoolean(body.recalculate, 'recalculate', false);
    const summary = await runCalculations({
      organizationId: req.organizationId,
      period: period || undefined,
      recalculate,
    });
    res.json(summary);
  } catch (err) {
    next(err);
  }
});

router.get('/summary', async (req, res, next) => {
  try {
    const period = parsePeriodParam(req.query.period);
    const year = parseYearParam(req.query.year);
    const canWrite = ['owner', 'manager'].includes(req.user?.role);
    const summary = await getSummaryForPeriod(req.organizationId, period || undefined, {
      skipAutoRetry: !canWrite,
      year: !period && year ? year : null,
    });
    res.json(summary);
  } catch (err) {
    next(err);
  }
});

router.get('/breakdown', async (req, res, next) => {
  try {
    const period = parsePeriodParam(req.query.period);
    const year = parseYearParam(req.query.year);
    const canWrite = ['owner', 'manager'].includes(req.user?.role);
    const summary = await getSummaryForPeriod(req.organizationId, period || undefined, {
      skipAutoRetry: !canWrite,
      year: !period && year ? year : null,
    });
    res.json({
      period: summary.period,
      scope1: summary.scope1,
      scope2: summary.scope2,
      scope3: summary.scope3,
      total: summary.total,
      scopeShares: summary.scopeShares,
      hotspots: summary.hotspots,
      reportingRegion: summary.reportingRegion,
      hasGeographicProxies: summary.hasGeographicProxies,
      geographicProxyActivities: summary.geographicProxyActivities,
      hasAmbiguousFactors: summary.hasAmbiguousFactors,
      ambiguousActivities: summary.ambiguousActivities,
      hasUnverifiedFactors: summary.hasUnverifiedFactors,
      unverifiedCount: summary.unverifiedCount,
      unverifiedFactorCodes: summary.unverifiedFactorCodes,
      unverifiedActivities: summary.unverifiedActivities,
      byMaterial: summary.byMaterial,
      byFuel: summary.byFuel,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/trends', async (req, res, next) => {
  try {
    const org = await Organization.findById(req.organizationId).lean();
    const calcs = await Calculation.find({
      organizationId: req.organizationId,
      status: 'calculated',
    })
      .sort({ reportingPeriod: 1 })
      .lean();

    const byPeriod = new Map();
    for (const c of calcs) {
      const p = c.reportingPeriod;
      if (!byPeriod.has(p)) {
        byPeriod.set(p, { period: p, scope1: 0, scope2: 0, scope3: 0, total: 0 });
      }
      const bucket = byPeriod.get(p);
      const val = c.emissions?.value || 0;
      if (c.scope === 1) bucket.scope1 += val;
      else if (c.scope === 2) bucket.scope2 += val;
      else if (c.scope === 3) bucket.scope3 += val;
      bucket.total += val;
    }

    const trends = Array.from(byPeriod.values())
      .sort((a, b) => a.period.localeCompare(b.period))
      .map((item) => {
        const { unitsProduced: units, productionSource } = getPeriodProductionInfo(org, item.period);
        return {
          period: item.period,
          scope1: Number(item.scope1.toFixed(2)),
          scope2: Number(item.scope2.toFixed(2)),
          scope3: Number(item.scope3.toFixed(2)),
          total: Number(item.total.toFixed(2)),
          unitsProduced: units,
          productionSource,
          carbonIntensity: units > 0 ? Number((item.total / units).toFixed(4)) : null,
        };
      });

    res.json(trends);
  } catch (err) {
    next(err);
  }
});

router.get('/intensity', async (req, res, next) => {
  try {
    const period = parsePeriodParam(req.query.period);
    const year = parseYearParam(req.query.year);
    const canWrite = ['owner', 'manager'].includes(req.user?.role);
    const summary = await getSummaryForPeriod(req.organizationId, period || undefined, {
      skipAutoRetry: !canWrite,
      year: !period && year ? year : null,
    });
    res.json({
      period: summary.period,
      totalEmissionsKg: summary.total,
      unitsProduced: summary.unitsProduced,
      productionSource: summary.productionSource,
      productionUnit: summary.productionUnit,
      carbonIntensityKgPerUnit: summary.carbonIntensity,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/factors', async (req, res, next) => {
  try {
    const factors = await EmissionFactor.find({ status: 'active' }).sort({ scope: 1, name: 1 }).lean();
    res.json(factors);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
