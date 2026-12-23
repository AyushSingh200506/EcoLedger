const express = require('express');

const Activity = require('../models/Activity');
const Calculation = require('../models/Calculation');
const EmissionFactor = require('../models/EmissionFactor');
const Investment = require('../models/Investment');
const Organization = require('../models/Organization');
const Recommendation = require('../models/Recommendation');
const { authenticate, requireRole } = require('../middleware/auth');
const { logAudit } = require('../services/auditService');
const { getLatestPeriod, getPeriodUnitsProduced, getSummaryForPeriod } = require('../services/calculationService');
const { parsePeriodParam } = require('../utils/validation');
const {
  callRecommendationsFrontier,
  callRecommendationsOptimize,
  callRecommendationsScore,
  callRecommendationsSimulate,
} = require('../services/pythonClient');

const router = express.Router();
router.use(authenticate);

async function buildPeriodMetrics(organizationId, period) {
  const targetPeriod = period || (await getLatestPeriod(organizationId));
  if (!targetPeriod) {
    return {
      targetPeriod: null,
      unitsProduced: 0,
      summary: { total: 0, scope1: 0, scope2: 0, scope3: 0 },
      elecKwh: 0,
      elecCost: 0,
      dieselL: 0,
      dieselCost: 0,
      steelKg: 0,
      plasticKg: 0,
      materialCost: 0,
    };
  }
  const org = await Organization.findById(organizationId).lean();
  const activities = await Activity.find({
    organizationId,
    reportingPeriodKey: targetPeriod,
    verificationStatus: 'verified',
  }).lean();
  const summary = await getSummaryForPeriod(organizationId, targetPeriod);

  let elecKwh = 0;
  let elecCost = 0;
  let dieselL = 0;
  let dieselCost = 0;
  let steelKg = 0;
  let plasticKg = 0;
  let materialCost = 0;

  for (const a of activities) {
    const qty = Number(a.quantity) || 0;
    const cost = Number(a.cost?.amount) || 0;
    const unit = (a.unit || '').toLowerCase();

    if (a.activityType === 'electricity') {
      elecKwh += unit === 'mwh' ? qty * 1000 : qty;
      elecCost += cost;
    } else if (a.activityType === 'fuel' && a.fuelType === 'diesel') {
      dieselL += unit === 'kl' ? qty * 1000 : qty;
      dieselCost += cost;
    } else if (a.activityType === 'purchased_material') {
      const kg = unit === 'tonne' || unit === 'tonnes' || unit === 'mt' ? qty * 1000 : qty;
      if (a.materialType === 'steel') steelKg += kg;
      if (a.materialType === 'plastic') plasticKg += kg;
      materialCost += cost;
    }
  }

  return {
    targetPeriod,
    unitsProduced: getPeriodUnitsProduced(org, targetPeriod),
    summary,
    elecKwh,
    elecCost,
    dieselL,
    dieselCost,
    steelKg,
    plasticKg,
    materialCost,
  };
}

async function getActiveRecommendationFactors() {
  const active = await EmissionFactor.find({ status: 'active' }).sort({ version: -1 }).lean();
  const findFactor = (code, activityType, subType) =>
    active.find((f) => f.code === code) ||
    active.find((f) => f.activityType === activityType && f.subType === subType);

  const grid = findFactor('IN_GRID_ELECTRICITY_2026', 'electricity', 'grid');
  const diesel = findFactor('IN_DIESEL_COMBUSTION_2026', 'fuel', 'diesel');
  const steelVirgin = findFactor('MAT_STEEL_VIRGIN_2026', 'purchased_material', 'steel');
  const steelRecycled = findFactor('MAT_STEEL_RECYCLED_2026', 'purchased_material', 'recycled_steel');
  const plastic = findFactor('MAT_PLASTIC_AVG_2026', 'purchased_material', 'plastic');

  const factors = {};
  if (grid?.value != null) factors.gridKgPerKwh = Number(grid.value);
  if (diesel?.value != null) factors.dieselKgPerLitre = Number(diesel.value);
  if (steelVirgin?.value != null) factors.steelVirginKgPerKg = Number(steelVirgin.value);
  if (steelRecycled?.value != null) factors.steelRecycledKgPerKg = Number(steelRecycled.value);
  if (plastic?.value != null) factors.plasticKgPerKg = Number(plastic.value);
  return factors;
}

async function generateRecommendationsForPeriod(organizationId, period) {
  const targetPeriod = period || (await getLatestPeriod(organizationId));
  if (!targetPeriod) return [];

  const [m, factors] = await Promise.all([
    buildPeriodMetrics(organizationId, targetPeriod),
    getActiveRecommendationFactors(),
  ]);

  const scoredRes = await callRecommendationsScore({
    monthlyElectricityKwh: m.elecKwh,
    monthlyElectricityCostInr: m.elecCost,
    monthlyDieselLitres: m.dieselL,
    monthlyDieselCostInr: m.dieselCost,
    monthlySteelKg: m.steelKg,
    monthlyPlasticKg: m.plasticKg,
    totalMonthlyEmissionsKg: m.summary.total,
    unitsProducedMonthly: m.unitsProduced,
    factors,
  });
  const scored = Array.isArray(scoredRes) ? scoredRes : scoredRes?.recommendations || [];

  // Keep accepted/implemented statuses if recommendation code already exists
  const existing = await Recommendation.find({ organizationId }).lean();
  const statusByCode = new Map(existing.map((e) => [e.code, e.status]));

  await Recommendation.deleteMany({
    organizationId,
    status: { $in: ['suggested', 'dismissed'] },
  });

  const created = [];
  for (const item of scored) {
    const prevStatus = statusByCode.get(item.code);
    if (prevStatus && ['accepted', 'in_progress', 'implemented'].includes(prevStatus)) {
      const updated = await Recommendation.findOneAndUpdate(
        { organizationId, code: item.code },
        {
          ...item,
          reportingPeriod: targetPeriod,
        },
        { new: true }
      );
      created.push(updated);
    } else {
      const doc = await Recommendation.create({
        organizationId,
        ...item,
        status: 'suggested',
        reportingPeriod: targetPeriod,
      });
      created.push(doc);
    }
  }

  return created.sort((a, b) => b.priorityScore - a.priorityScore);
}

router.post('/generate', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const requestedPeriod = parsePeriodParam(req.body.period);
    const period = requestedPeriod || (await getLatestPeriod(req.organizationId));
    if (!period) return res.json([]);
    const recs = await generateRecommendationsForPeriod(req.organizationId, period);
    res.json(recs);
  } catch (err) {
    next(err);
  }
});

router.get('/', async (req, res, next) => {
  try {
    const requestedPeriod = parsePeriodParam(req.query.period);
    if (requestedPeriod) {
      const hasCalc = await Calculation.findOne({
        organizationId: req.organizationId,
        reportingPeriod: requestedPeriod,
        status: 'calculated',
      })
        .select('_id')
        .lean();
      if (!hasCalc) {
        return res.json([]);
      }
      let periodRecs = await Recommendation.find({
        organizationId: req.organizationId,
        reportingPeriod: requestedPeriod,
      })
        .sort({ priorityScore: -1 })
        .lean();
      if (periodRecs.length === 0) {
        periodRecs = await generateRecommendationsForPeriod(req.organizationId, requestedPeriod);
      }
      return res.json(periodRecs);
    }

    let recs = await Recommendation.find({ organizationId: req.organizationId })
      .sort({ priorityScore: -1 })
      .lean();
    if (recs.length === 0) {
      const latestPeriod = await getLatestPeriod(req.organizationId);
      if (latestPeriod) {
        recs = await generateRecommendationsForPeriod(req.organizationId, latestPeriod);
      }
    }
    res.json(recs);
  } catch (err) {
    next(err);
  }
});

router.get('/investments/all', async (req, res, next) => {
  try {
    const investments = await Investment.find({ organizationId: req.organizationId })
      .sort({ updatedAt: -1 })
      .lean();
    res.json(investments);
  } catch (err) {
    next(err);
  }
});

async function getEligibleOptimizationActions(organizationId, targetPeriod = null) {
  const query = targetPeriod ? { organizationId, reportingPeriod: targetPeriod } : { organizationId };
  const allRecs = await Recommendation.find(query).lean();
  if (allRecs.length === 0) return { latestPeriod: targetPeriod, actions: [] };

  const periods = allRecs
    .map((r) => r.reportingPeriod)
    .filter(Boolean)
    .sort((a, b) => b.localeCompare(a));
  const latestPeriod = targetPeriod || periods[0] || null;

  const excludedStatuses = new Set(['dismissed', 'in_progress', 'implemented']);
  const eligible = allRecs.filter(
    (r) => (!latestPeriod || r.reportingPeriod === latestPeriod) && !excludedStatuses.has(r.status)
  );

  return {
    latestPeriod,
    actions: eligible.map((r) => ({
      id: String(r._id),
      title: r.title,
      estimatedInvestment: r.estimatedInvestment,
      annualEmissionReduction: r.annualEmissionReduction,
      annualCostSavings: r.annualCostSavings,
      priorityScore: r.priorityScore,
      group: r.group || null,
      reductionFraction: r.reductionFraction ?? null,
      excludes: Array.isArray(r.excludes) ? r.excludes : [],
      capexTriple: r.triples?.capex || null,
      savingTriple: r.triples?.annualSaving || null,
      co2Triple: r.triples?.annualCo2 || null,
    })),
  };
}

function parseOptimizationParams(body = {}) {
  const mode = body.mode ?? 'max_co2';
  if (!['max_co2', 'max_npv'].includes(mode)) {
    return { error: "mode must be 'max_co2' or 'max_npv'" };
  }

  let maxPaybackMonths = 48;
  if (body.maxPaybackMonths === null) {
    maxPaybackMonths = null;
  } else if (body.maxPaybackMonths !== undefined && body.maxPaybackMonths !== '') {
    const parsed = Number(body.maxPaybackMonths);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return { error: 'maxPaybackMonths must be a positive number or null' };
    }
    maxPaybackMonths = parsed;
  }

  let discountRate = 0.10;
  if (body.discountRate !== undefined && body.discountRate !== '') {
    const parsed = Number(body.discountRate);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
      return { error: 'discountRate must be between 0 and 1' };
    }
    discountRate = parsed;
  }

  let horizonYears = 7;
  if (body.horizonYears !== undefined && body.horizonYears !== '') {
    const parsed = Number(body.horizonYears);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) {
      return { error: 'horizonYears must be an integer between 1 and 50' };
    }
    horizonYears = parsed;
  }

  return { mode, maxPaybackMonths, discountRate, horizonYears };
}

router.post('/optimize', async (req, res, next) => {
  try {
    const budget = Number(req.body.budget);
    if (Number.isNaN(budget) || budget < 0) {
      return res.status(400).json({ error: 'Valid non-negative budget is required' });
    }
    const params = parseOptimizationParams(req.body);
    if (params.error) {
      return res.status(400).json({ error: params.error });
    }

    const requestedPeriod = req.body.period !== undefined && req.body.period !== '' ? parsePeriodParam(req.body.period) : null;
    const { actions } = await getEligibleOptimizationActions(req.organizationId, requestedPeriod);
    const opt = await callRecommendationsOptimize({
      budget,
      actions,
      ...params,
    });

    res.json(opt);
  } catch (err) {
    next(err);
  }
});

router.post('/frontier', async (req, res, next) => {
  try {
    const params = parseOptimizationParams(req.body);
    if (params.error) {
      return res.status(400).json({ error: params.error });
    }

    const requestedPeriod = req.body.period !== undefined && req.body.period !== '' ? parsePeriodParam(req.body.period) : null;
    const { actions } = await getEligibleOptimizationActions(req.organizationId, requestedPeriod);
    const frontier = await callRecommendationsFrontier({
      actions,
      maxPaybackMonths: params.maxPaybackMonths,
      discountRate: params.discountRate,
      horizonYears: params.horizonYears,
      maxPoints: 30,
    });

    res.json(frontier);
  } catch (err) {
    next(err);
  }
});

router.post('/simulate', async (req, res, next) => {
  try {
    const {
      period,
      electricityReductionPct = 0,
      dieselReductionPct = 0,
      materialSubstitutionPct = 0,
      solarGenerationKwh = 0,
    } = req.body;

    const requestedPeriod = parsePeriodParam(period);
    const targetPeriod = requestedPeriod || (await getLatestPeriod(req.organizationId));
    const [m, factors] = await Promise.all([
      buildPeriodMetrics(req.organizationId, targetPeriod),
      getActiveRecommendationFactors(),
    ]);
    const simResult = await callRecommendationsSimulate({
      baselineScope1Kg: m.summary.scope1,
      baselineScope2Kg: m.summary.scope2,
      baselineScope3Kg: m.summary.scope3,
      monthlyElectricityKwh: m.elecKwh,
      monthlyElectricityCostInr: m.elecCost,
      monthlyDieselLitres: m.dieselL,
      monthlyDieselCostInr: m.dieselCost,
      monthlySteelKg: m.steelKg,
      monthlyMaterialCostInr: m.materialCost,
      unitsProducedMonthly: m.unitsProduced,
      electricityReductionPct: Number(electricityReductionPct),
      dieselReductionPct: Number(dieselReductionPct),
      materialSubstitutionPct: Number(materialSubstitutionPct),
      solarGenerationKwh: Number(solarGenerationKwh),
      factors,
    });

    res.json(simResult);
  } catch (err) {
    next(err);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const rec = await Recommendation.findOne({ _id: req.params.id, organizationId: req.organizationId }).lean();
    if (!rec) return res.status(404).json({ error: 'Recommendation not found' });
    res.json(rec);
  } catch (err) {
    next(err);
  }
});

router.patch('/:id/status', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const { status, actualInvestment, notes } = req.body;
    const allowed = ['suggested', 'accepted', 'in_progress', 'implemented', 'dismissed'];
    if (!allowed.includes(status)) {
      return res.status(400).json({ error: `Invalid status. Allowed: ${allowed.join(', ')}` });
    }

    const rec = await Recommendation.findOneAndUpdate(
      { _id: req.params.id, organizationId: req.organizationId },
      { status },
      { new: true }
    );
    if (!rec) return res.status(404).json({ error: 'Recommendation not found' });

    let investment = null;
    if (['accepted', 'in_progress', 'implemented'].includes(status)) {
      const invStatus =
        status === 'accepted' ? 'planned' : status === 'in_progress' ? 'in_progress' : 'completed';
      investment = await Investment.findOneAndUpdate(
        { organizationId: req.organizationId, recommendationId: rec._id },
        {
          organizationId: req.organizationId,
          recommendationId: rec._id,
          title: rec.title,
          status: invStatus,
          estimatedInvestment: rec.estimatedInvestment,
          actualInvestment: actualInvestment !== undefined ? Number(actualInvestment) : rec.estimatedInvestment,
          expectedAnnualSavings: rec.annualCostSavings,
          expectedAnnualReductionKg: rec.annualEmissionReduction,
          implementationDate: status === 'implemented' ? new Date() : null,
          notes: notes || '',
        },
        { upsert: true, new: true }
      );
    }

    await logAudit({
      organizationId: req.organizationId,
      userId: req.user._id,
      action: 'RECOMMENDATION_STATUS_UPDATED',
      entityType: 'Recommendation',
      entityId: rec._id,
      details: { status },
    });

    res.json({ recommendation: rec, investment });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
