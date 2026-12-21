const express = require('express');

const Activity = require('../models/Activity');
const Calculation = require('../models/Calculation');
const EmissionFactor = require('../models/EmissionFactor');
const { authenticate, requireRole } = require('../middleware/auth');
const { logAudit } = require('../services/auditService');
const { runCalculations } = require('../services/calculationService');
const { coerceFilterString, parsePeriodParam } = require('../utils/validation');

const router = express.Router();
router.use(authenticate);

router.post('/', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const {
      activityType,
      category,
      subType,
      fuelType,
      materialType,
      supplierName,
      invoiceNumber,
      quantity,
      unit,
      reportingPeriodKey,
      costAmount,
      notes,
    } = req.body;

    if (quantity === undefined || quantity === null || Number(quantity) < 0) {
      return res.status(400).json({ error: 'Quantity must be a non-negative number' });
    }
    const validPeriod = parsePeriodParam(reportingPeriodKey, {
      required: true,
      fieldName: 'reportingPeriodKey',
    });

    const activity = await Activity.create({
      organizationId: req.organizationId,
      activityType,
      category:
        category ||
        (activityType === 'electricity'
          ? 'purchased_electricity'
          : activityType === 'fuel'
          ? 'stationary_combustion'
          : 'purchased_goods'),
      subType,
      fuelType,
      materialType,
      supplierName,
      invoiceNumber,
      quantity: Number(quantity),
      unit,
      reportingPeriodKey: validPeriod,
      cost: { amount: Number(costAmount) || 0, currency: 'INR' },
      sourceType: 'manual',
      verificationStatus: 'verified',
      notes: notes || '',
      createdBy: req.user._id,
    });

    const summary = await runCalculations({
      organizationId: req.organizationId,
      period: validPeriod,
      recalculate: false,
      markPendingOnOutage: true,
    });

    const calc = await Calculation.findOne({ organizationId: req.organizationId, activityId: activity._id }).lean();

    await logAudit({
      organizationId: req.organizationId,
      userId: req.user._id,
      action: 'ACTIVITY_CREATED',
      entityType: 'Activity',
      entityId: activity._id,
    });

    res.status(201).json({ activity, calculation: calc, summary });
  } catch (err) {
    if (err.status === 400 || err.name === 'ValidationError' || err.message.includes('required')) {
      return res.status(400).json({ error: err.message });
    }
    next(err);
  }
});

router.get('/', async (req, res, next) => {
  try {
    const period = parsePeriodParam(req.query.period);
    const activityType = coerceFilterString(req.query.activityType, 'activityType', [
      'electricity',
      'fuel',
      'purchased_material',
    ]);
    const scope = coerceFilterString(req.query.scope, 'scope', ['1', '2', '3']);

    const query = { organizationId: req.organizationId };
    if (period) query.reportingPeriodKey = String(period);
    if (activityType) query.activityType = String(activityType);

    const activities = await Activity.find(query).sort({ reportingPeriodKey: -1, createdAt: -1 }).lean();
    const calcs = await Calculation.find({
      organizationId: req.organizationId,
      activityId: { $in: activities.map((a) => a._id) },
    }).lean();
    const calcMap = new Map(calcs.map((c) => [String(c.activityId), c]));
    const needsFactorLookup = calcs.some(
      (c) =>
        c.status === 'calculated' &&
        c.emissionFactor &&
        (!c.emissionFactor.sourceName ||
          !c.emissionFactor.verificationStatus ||
          !c.emissionFactor.sourceStatus)
    );
    let factorById = new Map();
    if (needsFactorLookup) {
      const allFactors = await EmissionFactor.find({}).lean();
      factorById = new Map(allFactors.map((f) => [String(f._id), f]));
    }

    let enriched = activities.map((act) => {
      const calc = calcMap.get(String(act._id)) || null;
      const ef = calc?.emissionFactor;
      if (
        calc &&
        ef &&
        ef.factorId &&
        (!ef.sourceName || !ef.verificationStatus || !ef.sourceStatus)
      ) {
        const f = factorById.get(String(ef.factorId));
        if (f) {
          const efStatus = ef.verificationStatus || ef.sourceStatus || f.verificationStatus || f.sourceStatus || 'verified';
          calc.emissionFactor = {
            ...ef,
            sourceName: ef.sourceName || f.source?.name || null,
            sourceUrl: ef.sourceUrl || f.source?.url || null,
            sourceReference: ef.sourceReference || f.source?.reference || null,
            sourceStatus: efStatus,
            verificationStatus: efStatus,
            unverified: efStatus === 'TODO_VERIFY',
          };
        }
      } else if (calc && ef) {
        const efStatus = ef.verificationStatus || ef.sourceStatus || 'verified';
        calc.emissionFactor = {
          ...ef,
          sourceStatus: efStatus,
          verificationStatus: efStatus,
          unverified: efStatus === 'TODO_VERIFY',
        };
      }
      return { ...act, calculation: calc };
    });

    if (scope) {
      const targetScope = Number(scope);
      enriched = enriched.filter((item) => item.calculation?.scope === targetScope);
    }

    res.json(enriched);
  } catch (err) {
    if (err.status === 400 || err.name === 'ValidationError' || err.message.includes('required')) {
      return res.status(400).json({ error: err.message });
    }
    next(err);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const activity = await Activity.findOne({ _id: req.params.id, organizationId: req.organizationId }).lean();
    if (!activity) return res.status(404).json({ error: 'Activity not found' });
    const calculation = await Calculation.findOne({
      organizationId: req.organizationId,
      activityId: activity._id,
    }).lean();
    res.json({ ...activity, calculation });
  } catch (err) {
    if (err.status === 400 || err.name === 'ValidationError' || err.message.includes('required')) {
      return res.status(400).json({ error: err.message });
    }
    next(err);
  }
});

router.put('/:id', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const activity = await Activity.findOne({ _id: req.params.id, organizationId: req.organizationId });
    if (!activity) return res.status(404).json({ error: 'Activity not found' });

    const { quantity, unit, costAmount, supplierName, notes, reportingPeriodKey } = req.body;
    if (quantity !== undefined) {
      if (Number(quantity) < 0) return res.status(400).json({ error: 'Quantity cannot be negative' });
      activity.quantity = Number(quantity);
    }
    if (unit) activity.unit = unit;
    if (costAmount !== undefined) activity.cost.amount = Number(costAmount);
    if (supplierName !== undefined) activity.supplierName = supplierName;
    if (notes !== undefined) activity.notes = notes;
    if (reportingPeriodKey !== undefined) {
      activity.reportingPeriodKey = parsePeriodParam(reportingPeriodKey, {
        required: true,
        fieldName: 'reportingPeriodKey',
      });
    }

    await activity.save();

    // Force recalculation for updated activity
    await Calculation.deleteOne({ organizationId: req.organizationId, activityId: activity._id });
    const summary = await runCalculations({
      organizationId: req.organizationId,
      period: activity.reportingPeriodKey,
      recalculate: false,
      markPendingOnOutage: true,
    });
    const calculation = await Calculation.findOne({
      organizationId: req.organizationId,
      activityId: activity._id,
    }).lean();

    await logAudit({
      organizationId: req.organizationId,
      userId: req.user._id,
      action: 'ACTIVITY_UPDATED',
      entityType: 'Activity',
      entityId: activity._id,
    });

    res.json({ activity, calculation, summary });
  } catch (err) {
    if (err.status === 400 || err.name === 'ValidationError' || err.message.includes('required')) {
      return res.status(400).json({ error: err.message });
    }
    next(err);
  }
});

router.delete('/:id', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const activity = await Activity.findOneAndDelete({
      _id: req.params.id,
      organizationId: req.organizationId,
    });
    if (!activity) return res.status(404).json({ error: 'Activity not found' });

    await Calculation.deleteOne({ organizationId: req.organizationId, activityId: activity._id });
    await logAudit({
      organizationId: req.organizationId,
      userId: req.user._id,
      action: 'ACTIVITY_DELETED',
      entityType: 'Activity',
      entityId: activity._id,
    });

    res.json({ message: 'Activity deleted' });
  } catch (err) {
    if (err.status === 400 || err.name === 'ValidationError' || err.message.includes('required')) {
      return res.status(400).json({ error: err.message });
    }
    next(err);
  }
});

module.exports = router;
