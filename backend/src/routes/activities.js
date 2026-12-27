const express = require('express');

const Activity = require('../models/Activity');
const Document = require('../models/Document');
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
    if (Object.hasOwn(req.body || {}, 'allowDuplicate') && typeof req.body.allowDuplicate !== 'boolean') {
      return res.status(400).json({ error: 'allowDuplicate must be a boolean' });
    }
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
    } = req.body || {};

    if (quantity === undefined || quantity === null || quantity === '' || !Number.isFinite(Number(quantity)) || Number(quantity) < 0) {
      return res.status(400).json({ error: 'Quantity must be a non-negative number' });
    }
    const validPeriod = parsePeriodParam(reportingPeriodKey, {
      required: true,
      fieldName: 'reportingPeriodKey',
    });

    const trimmedInvNo = typeof invoiceNumber === 'string' ? invoiceNumber.trim() : '';
    if (trimmedInvNo && req.body?.allowDuplicate !== true) {
      const existingInv = await Activity.findOne({
        organizationId: req.organizationId,
        reportingPeriodKey: validPeriod,
        activityType,
        invoiceNumber: trimmedInvNo,
      }).lean();
      if (existingInv) {
        return res.status(409).json({
          error: `Duplicate invoice number '${trimmedInvNo}' already exists for ${activityType} in ${validPeriod}.`,
        });
      }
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
      invoiceNumber: trimmedInvNo || null,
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
    next(err);
  }
});

function enrichCalculationFactor(calc, factorById) {
  if (!calc || !calc.emissionFactor) return calc;
  const ef = calc.emissionFactor;
  const f = ef.factorId ? factorById.get(String(ef.factorId)) : null;
  const efStatus =
    ef.verificationStatus || ef.sourceStatus || f?.verificationStatus || f?.sourceStatus || 'verified';
  return {
    ...calc,
    emissionFactor: {
      ...ef,
      region: ef.region || f?.region || null,
      sourceName: ef.sourceName || f?.source?.name || null,
      sourceUrl: ef.sourceUrl || f?.source?.url || null,
      sourceReference: ef.sourceReference || f?.source?.reference || null,
      sourceStatus: efStatus,
      verificationStatus: efStatus,
      unverified: efStatus === 'TODO_VERIFY' || calc.dataQuality === 'estimated',
    },
  };
}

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
          !c.emissionFactor.sourceStatus ||
          !c.emissionFactor.region)
    );
    let factorById = new Map();
    if (needsFactorLookup) {
      const allFactors = await EmissionFactor.find({}).lean();
      factorById = new Map(allFactors.map((f) => [String(f._id), f]));
    }

    let enriched = activities.map((act) => {
      const calc = enrichCalculationFactor(calcMap.get(String(act._id)) || null, factorById);
      return { ...act, calculation: calc };
    });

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
    const rawCalc = await Calculation.findOne({
      organizationId: req.organizationId,
      activityId: activity._id,
    }).lean();
    let factorById = new Map();
    if (rawCalc?.emissionFactor?.factorId) {
      const f = await EmissionFactor.findById(rawCalc.emissionFactor.factorId).lean();
      if (f) factorById.set(String(f._id), f);
    }
    const calculation = enrichCalculationFactor(rawCalc, factorById);
    res.json({ ...activity, calculation });
  } catch (err) {
    next(err);
  }
});

router.put('/:id', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const activity = await Activity.findOne({ _id: req.params.id, organizationId: req.organizationId });
    if (!activity) return res.status(404).json({ error: 'Activity not found' });

    if (activity.verificationStatus === 'pending') {
      const reservation = await Document.findOne({
        organizationId: req.organizationId, linkedActivityId: activity._id,
      });
      if (reservation) {
        return res.status(409).json({ error: 'Activity is reserved for document confirmation and cannot be updated' });
      }
    }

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
    next(err);
  }
});

router.delete('/:id', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const scope = { _id: req.params.id, organizationId: req.organizationId };
    const existing = await Activity.findOne(scope);
    if (!existing) return res.status(404).json({ error: 'Activity not found' });

    const isLinkedActivity = (act, linkedDoc) =>
      Boolean(linkedDoc) || Boolean(act?.documentId) || act?.sourceType === 'document';

    // A pending or verified document can link to this activity via linkedActivityId, documentId, or sourceType.
    const linked = await Document.findOne({ organizationId: req.organizationId, linkedActivityId: existing._id })
      .select('_id')
      .lean();
    if (isLinkedActivity(existing, linked)) {
      return res.status(409).json({ error: 'Activity is linked to a document and cannot be deleted' });
    }

    const activity = await Activity.findOneAndDelete({
      ...scope,
      documentId: null,
      sourceType: { $ne: 'document' },
    });
    if (!activity) {
      const current = await Activity.findOne(scope).select('documentId sourceType').lean();
      if (!current) return res.status(404).json({ error: 'Activity not found' });
      const concurrentDoc = await Document.findOne({
        organizationId: req.organizationId,
        linkedActivityId: existing._id,
      })
        .select('_id')
        .lean();
      if (isLinkedActivity(current, concurrentDoc)) {
        return res.status(409).json({ error: 'Activity is linked to a document and cannot be deleted' });
      }
      return res.status(409).json({ error: 'Activity state changed and cannot be deleted' });
    }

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
