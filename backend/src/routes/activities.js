const express = require('express');

const Activity = require('../models/Activity');
const Calculation = require('../models/Calculation');
const { authenticate, requireRole } = require('../middleware/auth');
const { logAudit } = require('../services/auditService');
const { runCalculations } = require('../services/calculationService');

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
    if (!reportingPeriodKey || !/^\d{4}-\d{2}$/.test(reportingPeriodKey)) {
      return res.status(400).json({ error: 'reportingPeriodKey must be in YYYY-MM format' });
    }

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
      reportingPeriodKey,
      cost: { amount: Number(costAmount) || 0, currency: 'INR' },
      sourceType: 'manual',
      verificationStatus: 'verified',
      notes: notes || '',
      createdBy: req.user._id,
    });

    const summary = await runCalculations({
      organizationId: req.organizationId,
      period: reportingPeriodKey,
      recalculate: false,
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
    if (err.name === 'ValidationError' || err.message.includes('required')) {
      return res.status(400).json({ error: err.message });
    }
    next(err);
  }
});

router.get('/', async (req, res, next) => {
  try {
    const { period, activityType, scope } = req.query;
    const query = { organizationId: req.organizationId };
    if (period) query.reportingPeriodKey = period;
    if (activityType) query.activityType = activityType;

    const activities = await Activity.find(query).sort({ reportingPeriodKey: -1, createdAt: -1 }).lean();
    const calcs = await Calculation.find({
      organizationId: req.organizationId,
      activityId: { $in: activities.map((a) => a._id) },
    }).lean();
    const calcMap = new Map(calcs.map((c) => [String(c.activityId), c]));

    let enriched = activities.map((act) => ({
      ...act,
      calculation: calcMap.get(String(act._id)) || null,
    }));

    if (scope) {
      const targetScope = Number(scope);
      enriched = enriched.filter((item) => item.calculation?.scope === targetScope);
    }

    res.json(enriched);
  } catch (err) {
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
    if (reportingPeriodKey) activity.reportingPeriodKey = reportingPeriodKey;

    await activity.save();

    // Force recalculation for updated activity
    await Calculation.deleteOne({ organizationId: req.organizationId, activityId: activity._id });
    const summary = await runCalculations({
      organizationId: req.organizationId,
      period: activity.reportingPeriodKey,
      recalculate: false,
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
    next(err);
  }
});

module.exports = router;
