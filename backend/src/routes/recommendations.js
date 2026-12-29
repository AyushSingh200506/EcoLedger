const express = require('express');

const Activity = require('../models/Activity');
const Calculation = require('../models/Calculation');
const EmissionFactor = require('../models/EmissionFactor');
const Investment = require('../models/Investment');
const Organization = require('../models/Organization');
const Recommendation = require('../models/Recommendation');
const { authenticate, requireRole } = require('../middleware/auth');
const { logAudit } = require('../services/auditService');
const {
  convertActivityQuantity,
  getLatestPeriod,
  getPeriodBoundsUtc,
  getPeriodUnitsProduced,
  getSummaryForPeriod,
  isFactorValidForPeriod,
} = require('../services/calculationService');
const {
  parsePeriodParam,
  parseObjectIdParam,
  requireObjectBody,
  parseNonNegativeNumber,
  parseOptionalString,
} = require('../utils/validation');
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
    verificationStatus: { $ne: 'pending' },
  }).lean();
  const calcs = activities.length > 0
    ? await Calculation.find({
        organizationId,
        activityId: { $in: activities.map((a) => a._id) },
      })
        .select('activityId status emissionFactor emissions normalizedQuantity')
        .lean()
    : [];
  const calculatedByActivity = new Map(
    calcs.filter((c) => c.status === 'calculated').map((c) => [String(c.activityId), c])
  );
  const summary = await getSummaryForPeriod(organizationId, targetPeriod, { skipAutoRetry: true });

  let elecKwh = 0;
  let elecCost = 0;
  let elecEmissionsKg = 0;
  let dieselL = 0;
  let dieselCost = 0;
  let dieselEmissionsKg = 0;
  let steelKg = 0;
  let steelEmissionsKg = 0;
  let plasticKg = 0;
  let plasticEmissionsKg = 0;
  let materialCost = 0;

  for (const a of activities) {
    const calc = calculatedByActivity.get(String(a._id));
    if (!calc) continue;
    const qty = Number(a.quantity) || 0;
    const cost = Number(a.cost?.amount) || 0;
    const emKg = Number(calc.emissions?.value) || 0;

    if (a.activityType === 'electricity') {
      const kwh = convertActivityQuantity(qty, a.unit, 'kWh');
      if (kwh !== null) {
        elecKwh += kwh;
        elecEmissionsKg += emKg;
      }
      elecCost += cost;
    } else if (a.activityType === 'fuel' && a.fuelType === 'diesel') {
      const litres = convertActivityQuantity(qty, a.unit, 'litre');
      if (litres !== null) {
        dieselL += litres;
        dieselEmissionsKg += emKg;
      }
      dieselCost += cost;
    } else if (a.activityType === 'purchased_material') {
      const kg = convertActivityQuantity(qty, a.unit, 'kg');
      if (a.materialType === 'steel') {
        if (kg !== null) {
          steelKg += kg;
          steelEmissionsKg += emKg;
        }
        materialCost += cost;
      }
      if (a.materialType === 'plastic' && kg !== null) {
        plasticKg += kg;
        plasticEmissionsKg += emKg;
      }
    }
  }

  const ledgerFactors = {};
  if (elecKwh > 0 && elecEmissionsKg > 0) {
    ledgerFactors.gridKgPerKwh = Number((elecEmissionsKg / elecKwh).toFixed(6));
  }
  if (dieselL > 0 && dieselEmissionsKg > 0) {
    ledgerFactors.dieselKgPerLitre = Number((dieselEmissionsKg / dieselL).toFixed(6));
  }
  if (steelKg > 0 && steelEmissionsKg > 0) {
    ledgerFactors.steelVirginKgPerKg = Number((steelEmissionsKg / steelKg).toFixed(6));
  }
  if (plasticKg > 0 && plasticEmissionsKg > 0) {
    ledgerFactors.plasticKgPerKg = Number((plasticEmissionsKg / plasticKg).toFixed(6));
  }

  return {
    targetPeriod,
    region: org?.address?.country || 'India',
    unitsProduced: getPeriodUnitsProduced(org, targetPeriod),
    summary,
    elecKwh,
    elecCost,
    dieselL,
    dieselCost,
    steelKg,
    plasticKg,
    materialCost,
    ledgerFactors,
  };
}

async function getActiveRecommendationFactors(targetPeriod = null, region = 'India', ledgerFactors = {}) {
  const active = await EmissionFactor.find({ status: 'active' }).sort({ version: -1 }).lean();
  const bounds = targetPeriod ? getPeriodBoundsUtc(targetPeriod) : { start: null, end: null, year: null };
  const targetRegion = String(region || 'India').trim().toLowerCase();
  const scoreRegion = (f) => {
    const fRegion = String(f.region || '').trim().toLowerCase();
    if (fRegion === targetRegion) return 2;
    if (fRegion === 'global') return 1;
    return 0;
  };
  const codeKey = (f) => String(f.code || f.name || '').trim().toUpperCase();

  const findFactor = (preferredCode, activityType, subType) => {
    const candidates = active.filter(
      (f) => f.activityType === activityType && String(f.subType || '').toLowerCase() === subType
    );
    if (candidates.length === 0) return null;

    const sortFn = (list) =>
      [...list].sort((a, b) => {
        const rDiff = scoreRegion(b) - scoreRegion(a);
        if (rDiff !== 0) return rDiff;
        const yDiff = Number(b.reportingYear || 0) - Number(a.reportingYear || 0);
        if (yDiff !== 0) return yDiff;
        if ((b.code === preferredCode) !== (a.code === preferredCode)) {
          return b.code === preferredCode ? 1 : -1;
        }
        const vDiff = Number(b.version || 1) - Number(a.version || 1);
        if (vDiff !== 0) return vDiff;
        return codeKey(b).localeCompare(codeKey(a));
      });

    if (bounds.year != null || (bounds.start && bounds.end)) {
      const valid = candidates.filter((f) => isFactorValidForPeriod(f, bounds));
      if (valid.length > 0) return sortFn(valid)[0];

      const isEarlier = (f) => {
        if (bounds.start) {
          const vt = f.validTo ? new Date(f.validTo) : null;
          const vf = f.validFrom ? new Date(f.validFrom) : null;
          if (vt && !Number.isNaN(vt.getTime())) return vt < bounds.start;
          if (vf && !Number.isNaN(vf.getTime())) return vf < bounds.start;
        }
        if (bounds.year != null && f.reportingYear != null) {
          return Number(f.reportingYear) < bounds.year;
        }
        return false;
      };
      const earlier = candidates.filter(isEarlier);
      if (earlier.length > 0) {
        return [...earlier].sort((a, b) => {
          const rDiff = scoreRegion(b) - scoreRegion(a);
          if (rDiff !== 0) return rDiff;
          const ta = new Date(a.validTo || a.validFrom || 0).getTime() || 0;
          const tb = new Date(b.validTo || b.validFrom || 0).getTime() || 0;
          if (tb !== ta) return tb - ta;
          const yDiff = Number(b.reportingYear || 0) - Number(a.reportingYear || 0);
          if (yDiff !== 0) return yDiff;
          return Number(b.version || 1) - Number(a.version || 1);
        })[0];
      }
      return [...candidates].sort((a, b) => {
        const rDiff = scoreRegion(b) - scoreRegion(a);
        if (rDiff !== 0) return rDiff;
        const ta = a.validFrom ? new Date(a.validFrom).getTime() : Infinity;
        const tb = b.validFrom ? new Date(b.validFrom).getTime() : Infinity;
        if (ta !== tb) return ta - tb;
        const yDiff = Number(a.reportingYear || 0) - Number(b.reportingYear || 0);
        if (yDiff !== 0) return yDiff;
        return Number(b.version || 1) - Number(a.version || 1);
      })[0];
    }
    return sortFn(candidates)[0];
  };

  const grid = findFactor('IN_GRID_ELECTRICITY_2026', 'electricity', 'grid');
  const diesel = findFactor('IN_DIESEL_COMBUSTION_2026', 'fuel', 'diesel');
  const steelVirgin = findFactor('MAT_STEEL_VIRGIN_2026', 'purchased_material', 'steel');
  const steelRecycled = findFactor('MAT_STEEL_RECYCLED_2026', 'purchased_material', 'recycled_steel');
  const plastic = findFactor('MAT_PLASTIC_AVG_2026', 'purchased_material', 'plastic');

  const factors = {};
  if (grid?.value != null) {
    factors.gridKgPerKwh = ledgerFactors.gridKgPerKwh ?? Number(grid.value);
  }
  if (diesel?.value != null) {
    factors.dieselKgPerLitre = ledgerFactors.dieselKgPerLitre ?? Number(diesel.value);
  }
  if (steelVirgin?.value != null) {
    factors.steelVirginKgPerKg = ledgerFactors.steelVirginKgPerKg ?? Number(steelVirgin.value);
  }
  if (steelRecycled?.value != null) factors.steelRecycledKgPerKg = Number(steelRecycled.value);
  if (plastic?.value != null) {
    factors.plasticKgPerKg = ledgerFactors.plasticKgPerKg ?? Number(plastic.value);
  }
  return factors;
}

async function generateRecommendationsForPeriod(organizationId, period) {
  const targetPeriod = period || (await getLatestPeriod(organizationId));
  if (!targetPeriod) return [];

  const m = await buildPeriodMetrics(organizationId, targetPeriod);
  const factors = await getActiveRecommendationFactors(targetPeriod, m.region, m.ledgerFactors);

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
  const defaultsUsed = Array.isArray(scoredRes?.defaultsUsed) ? scoredRes.defaultsUsed : [];

  // Preserve accepted/in_progress/implemented statuses only within the same reporting period
  const existing = await Recommendation.find({ organizationId, reportingPeriod: targetPeriod }).lean();
  const existingByCode = new Map(existing.map((e) => [e.code, e]));

  const created = [];
  for (const item of scored) {
    const assumptionDetails = Array.isArray(item.assumptionDetails) ? [...item.assumptionDetails] : [];
    if (defaultsUsed.length > 0) {
      assumptionDetails.push({
        parameter: 'Emergency Factor Fallback',
        unit: 'factorKeys',
        source: 'TODO_VERIFY',
        sourceDisplay: `ILLUSTRATIVE_DEFAULTS used: ${defaultsUsed.join(', ')}`,
        defaultsUsed,
      });
    }
    const payload = { ...item, assumptionDetails, reportingPeriod: targetPeriod };
    const previous = existingByCode.get(item.code);
    if (previous && previous.status !== 'suggested') {
      created.push(previous);
      continue;
    }

    let doc;
    try {
      const identity = { organizationId, reportingPeriod: targetPeriod, code: item.code };
      if (previous) {
        doc = await Recommendation.findOneAndUpdate(
          { ...identity, status: 'suggested' },
          { $set: { ...payload, organizationId } },
          { upsert: false, new: true }
        );
        if (!doc) doc = await Recommendation.findOne(identity).lean();
      } else {
        doc = await Recommendation.create({ ...payload, ...identity, status: 'suggested' });
      }
    } catch (err) {
      if (err?.code === 11000) {
        doc = await Recommendation.findOne({ organizationId, reportingPeriod: targetPeriod, code: item.code }).lean();
      } else {
        throw err;
      }
    }
    if (doc) created.push(doc);
  }

  return created.sort((a, b) => b.priorityScore - a.priorityScore);
}

router.post('/generate', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const body = requireObjectBody(req, { allowEmpty: true });
    const requestedPeriod = parsePeriodParam(body.period);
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
      const periodRecs = await Recommendation.find({
        organizationId: req.organizationId,
        reportingPeriod: requestedPeriod,
      })
        .sort({ priorityScore: -1 })
        .lean();
      return res.json(periodRecs);
    }

    const recs = await Recommendation.find({ organizationId: req.organizationId })
      .sort({ priorityScore: -1 })
      .lean();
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

function normalizeRangeTriple(triple) {
  if (!triple || typeof triple !== 'object') return null;
  const low = Number(triple.low);
  const likely = Number(triple.likely);
  const high = Number(triple.high);
  if (![low, likely, high].every((n) => Number.isFinite(n) && n >= 0)) return null;
  if (!(low <= likely && likely <= high)) return null;
  return { low, likely, high };
}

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
    actions: eligible.map((r) => {
      const estimatedInvestment = Number(r.estimatedInvestment);
      const annualEmissionReduction = Number(r.annualEmissionReduction);
      const annualCostSavings = Number(r.annualCostSavings);
      if (
        !Number.isFinite(estimatedInvestment) || estimatedInvestment < 0 ||
        !Number.isFinite(annualEmissionReduction) || annualEmissionReduction < 0 ||
        !Number.isFinite(annualCostSavings) || annualCostSavings < 0
      ) {
        const err = new Error('Recommendation financial or emission fields are invalid for optimization');
        err.status = 400;
        err.isPublicValidation = true;
        throw err;
      }

      const rawPriority = Number(r.priorityScore);
      const priorityScore = Number.isFinite(rawPriority) ? rawPriority : 0;
      const rawFrac = r.reductionFraction;
      const parsedFrac = rawFrac === null || rawFrac === undefined || rawFrac === '' ? null : Number(rawFrac);
      const reductionFraction =
        parsedFrac !== null && Number.isFinite(parsedFrac) && parsedFrac >= 0 && parsedFrac <= 1
          ? parsedFrac
          : null;

      return {
        id: String(r._id),
        title: String(r.title || r.code || r._id),
        estimatedInvestment,
        annualEmissionReduction,
        annualCostSavings,
        priorityScore,
        group: typeof r.group === 'string' && r.group.trim() ? r.group.trim() : null,
        reductionFraction,
        excludes: Array.isArray(r.excludes) ? r.excludes.filter((id) => typeof id === 'string' && id.trim()) : [],
        capexTriple: normalizeRangeTriple(r.triples?.capex),
        savingTriple: normalizeRangeTriple(r.triples?.annualSaving),
        co2Triple: normalizeRangeTriple(r.triples?.annualCo2),
      };
    }),
  };
}

function parseOptimizationParams(body = {}) {
  const mode = body.mode ?? 'max_co2';
  if (typeof mode !== 'string' || !['max_co2', 'max_npv'].includes(mode)) {
    return { error: "mode must be 'max_co2' or 'max_npv'" };
  }

  let maxPaybackMonths = 48;
  if (body.maxPaybackMonths === null) {
    maxPaybackMonths = null;
  } else if (body.maxPaybackMonths !== undefined && body.maxPaybackMonths !== '') {
    if (typeof body.maxPaybackMonths === 'boolean' || typeof body.maxPaybackMonths === 'object') {
      return { error: 'maxPaybackMonths must be a positive number or null' };
    }
    const parsed = Number(body.maxPaybackMonths);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      return { error: 'maxPaybackMonths must be a positive number or null' };
    }
    maxPaybackMonths = parsed;
  }

  let discountRate = 0.10;
  if (body.discountRate !== undefined && body.discountRate !== '') {
    if (typeof body.discountRate === 'boolean' || typeof body.discountRate === 'object') {
      return { error: 'discountRate must be between 0 and 1' };
    }
    const parsed = Number(body.discountRate);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
      return { error: 'discountRate must be between 0 and 1' };
    }
    discountRate = parsed;
  }

  let horizonYears = 7;
  if (body.horizonYears !== undefined && body.horizonYears !== '') {
    if (typeof body.horizonYears === 'boolean' || typeof body.horizonYears === 'object') {
      return { error: 'horizonYears must be an integer between 1 and 50' };
    }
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
    const body = requireObjectBody(req);
    const budget = parseNonNegativeNumber(body.budget, 'budget', {
      required: true,
      allowEmpty: true,
      message: 'Valid non-negative budget is required',
    });
    const params = parseOptimizationParams(body);
    if (params.error) {
      return res.status(400).json({ error: params.error });
    }

    const requestedPeriod = parsePeriodParam(body.period);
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
    const body = requireObjectBody(req, { allowEmpty: true });
    const params = parseOptimizationParams(body);
    if (params.error) {
      return res.status(400).json({ error: params.error });
    }

    const requestedPeriod = parsePeriodParam(body.period);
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
    const body = requireObjectBody(req, { allowEmpty: true });
    const {
      period,
      electricityReductionPct = 0,
      dieselReductionPct = 0,
      materialSubstitutionPct = 0,
      solarGenerationKwh = 0,
    } = body;

    const cleanElecPct = parseNonNegativeNumber(electricityReductionPct, 'electricityReductionPct', { allowEmpty: true }) ?? 0;
    const cleanDieselPct = parseNonNegativeNumber(dieselReductionPct, 'dieselReductionPct', { allowEmpty: true }) ?? 0;
    const cleanMatPct = parseNonNegativeNumber(materialSubstitutionPct, 'materialSubstitutionPct', { allowEmpty: true }) ?? 0;
    const cleanSolarKwh = parseNonNegativeNumber(solarGenerationKwh, 'solarGenerationKwh', { allowEmpty: true }) ?? 0;

    const requestedPeriod = parsePeriodParam(period);
    const targetPeriod = requestedPeriod || (await getLatestPeriod(req.organizationId));
    const m = await buildPeriodMetrics(req.organizationId, targetPeriod);
    const factors = await getActiveRecommendationFactors(targetPeriod, m.region, m.ledgerFactors);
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
      electricityReductionPct: cleanElecPct,
      dieselReductionPct: cleanDieselPct,
      materialSubstitutionPct: cleanMatPct,
      solarGenerationKwh: cleanSolarKwh,
      factors,
    });

    res.json(simResult);
  } catch (err) {
    next(err);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const recommendationId = parseObjectIdParam(req.params.id, 'recommendationId');
    const rec = await Recommendation.findOne({ _id: recommendationId, organizationId: req.organizationId }).lean();
    if (!rec) return res.status(404).json({ error: 'Recommendation not found' });
    res.json(rec);
  } catch (err) {
    next(err);
  }
});

router.patch('/:id/status', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const recommendationId = parseObjectIdParam(req.params.id, 'recommendationId');
    const body = requireObjectBody(req);
    const { status, actualInvestment, notes } = body;
    const allowed = ['suggested', 'accepted', 'in_progress', 'implemented', 'dismissed'];
    if (typeof status !== 'string' || !allowed.includes(status)) {
      return res.status(400).json({ error: `Invalid status. Allowed: ${allowed.join(', ')}` });
    }
    const cleanActualInvestment = parseNonNegativeNumber(actualInvestment, 'actualInvestment', {
      required: false,
      allowEmpty: true,
    });
    const cleanNotes = parseOptionalString(notes, 'notes', { allowNull: true });

    const existingRec = await Recommendation.findOne({
      _id: recommendationId,
      organizationId: req.organizationId,
    }).lean();
    if (!existingRec) return res.status(404).json({ error: 'Recommendation not found' });

    const rec = await Recommendation.findOneAndUpdate(
      { _id: recommendationId, organizationId: req.organizationId },
      { status },
      { new: true }
    );
    if (!rec) return res.status(404).json({ error: 'Recommendation not found' });

    let investment = null;
    try {
      if (['accepted', 'in_progress', 'implemented'].includes(status)) {
        const invStatus =
          status === 'accepted' ? 'planned' : status === 'in_progress' ? 'in_progress' : 'completed';
        const existingInv = await Investment.findOne({
          organizationId: req.organizationId,
          recommendationId: rec._id,
        }).lean();
        const resolvedActual =
          cleanActualInvestment !== undefined
            ? cleanActualInvestment
            : existingInv?.actualInvestment ?? 0;
        const resolvedNotes =
          cleanNotes !== undefined ? (cleanNotes ?? '') : existingInv?.notes ?? '';
        investment = await Investment.findOneAndUpdate(
          { organizationId: req.organizationId, recommendationId: rec._id },
          {
            $set: {
              organizationId: req.organizationId,
              recommendationId: rec._id,
              title: rec.title,
              status: invStatus,
              estimatedInvestment: rec.estimatedInvestment,
              actualInvestment: resolvedActual,
              expectedAnnualSavings: rec.annualCostSavings,
              expectedAnnualReductionKg: rec.annualEmissionReduction,
              implementationDate: status === 'implemented' ? existingInv?.implementationDate || new Date() : null,
              notes: resolvedNotes,
            },
          },
          { upsert: true, new: true }
        );
      } else if (status === 'dismissed') {
        investment = await Investment.findOneAndUpdate(
          { organizationId: req.organizationId, recommendationId: rec._id },
          { $set: { status: 'cancelled' } },
          { new: true }
        );
      }
    } catch (invErr) {
      await Recommendation.findOneAndUpdate(
        { _id: req.params.id, organizationId: req.organizationId },
        { $set: { status: existingRec.status } }
      ).catch(() => {});
      throw invErr;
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
