const express = require('express');

const Activity = require('../models/Activity');
const Investment = require('../models/Investment');
const Organization = require('../models/Organization');
const Recommendation = require('../models/Recommendation');
const { authenticate, requireRole } = require('../middleware/auth');
const { logAudit } = require('../services/auditService');
const { getPeriodUnitsProduced, getSummaryForPeriod } = require('../services/calculationService');
const {
  callRecommendationsOptimize,
  callRecommendationsScore,
  callRecommendationsSimulate,
} = require('../services/pythonClient');

const router = express.Router();
router.use(authenticate);

async function buildPeriodMetrics(organizationId, period) {
  const targetPeriod = period || '2026-11';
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

router.post('/generate', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const period = req.body.period || '2026-11';
    const m = await buildPeriodMetrics(req.organizationId, period);

    const scored = await callRecommendationsScore({
      monthlyElectricityKwh: m.elecKwh,
      monthlyElectricityCostInr: m.elecCost,
      monthlyDieselLitres: m.dieselL,
      monthlyDieselCostInr: m.dieselCost,
      monthlySteelKg: m.steelKg,
      monthlyPlasticKg: m.plasticKg,
      totalMonthlyEmissionsKg: m.summary.total,
      unitsProducedMonthly: m.unitsProduced,
    });

    // Keep accepted/implemented statuses if recommendation code already exists
    const existing = await Recommendation.find({ organizationId: req.organizationId }).lean();
    const statusByCode = new Map(existing.map((e) => [e.code, e.status]));

    await Recommendation.deleteMany({
      organizationId: req.organizationId,
      status: { $in: ['suggested', 'dismissed'] },
    });

    const created = [];
    for (const item of scored) {
      const prevStatus = statusByCode.get(item.code);
      if (prevStatus && ['accepted', 'in_progress', 'implemented'].includes(prevStatus)) {
        const updated = await Recommendation.findOneAndUpdate(
          { organizationId: req.organizationId, code: item.code },
          {
            ...item,
            reportingPeriod: period,
          },
          { new: true }
        );
        created.push(updated);
      } else {
        const doc = await Recommendation.create({
          organizationId: req.organizationId,
          ...item,
          status: 'suggested',
          reportingPeriod: period,
        });
        created.push(doc);
      }
    }

    res.json(created.sort((a, b) => b.priorityScore - a.priorityScore));
  } catch (err) {
    next(err);
  }
});

router.get('/', async (req, res, next) => {
  try {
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

router.post('/optimize', async (req, res, next) => {
  try {
    const budget = Number(req.body.budget);
    if (Number.isNaN(budget) || budget < 0) {
      return res.status(400).json({ error: 'Valid non-negative budget is required' });
    }

    const recs = await Recommendation.find({
      organizationId: req.organizationId,
      status: { $ne: 'dismissed' },
    }).lean();

    const opt = await callRecommendationsOptimize({
      budget,
      actions: recs.map((r) => ({
        id: String(r._id),
        title: r.title,
        estimatedInvestment: r.estimatedInvestment,
        annualEmissionReduction: r.annualEmissionReduction,
        annualCostSavings: r.annualCostSavings,
        priorityScore: r.priorityScore,
      })),
    });

    res.json(opt);
  } catch (err) {
    next(err);
  }
});

router.post('/simulate', async (req, res, next) => {
  try {
    const {
      period = '2026-11',
      electricityReductionPct = 0,
      dieselReductionPct = 0,
      materialSubstitutionPct = 0,
      solarGenerationKwh = 0,
    } = req.body;

    const m = await buildPeriodMetrics(req.organizationId, period);
    const simResult = await callRecommendationsSimulate({
      baselineScope1Kg: m.summary.scope1,
      baselineScope2Kg: m.summary.scope2,
      baselineScope3Kg: m.summary.scope3,
      monthlyElectricityKwh: m.elecKwh,
      monthlyElectricityCostInr: m.elecCost,
      monthlyDieselLitres: m.dieselL,
      monthlyDieselCostInr: m.dieselCost,
      monthlyMaterialCostInr: m.materialCost,
      unitsProducedMonthly: m.unitsProduced,
      electricityReductionPct: Number(electricityReductionPct),
      dieselReductionPct: Number(dieselReductionPct),
      materialSubstitutionPct: Number(materialSubstitutionPct),
      solarGenerationKwh: Number(solarGenerationKwh),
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
