const express = require('express');

const Activity = require('../models/Activity');
const Document = require('../models/Document');
const Calculation = require('../models/Calculation');
const EmissionFactor = require('../models/EmissionFactor');
const { authenticate, requireRole } = require('../middleware/auth');
const { logAudit } = require('../services/auditService');
const { runCalculations, convertActivityQuantity } = require('../services/calculationService');
const {
  coerceFilterString,
  normalizeInvoiceNumber,
  parsePeriodParam,
  parseObjectIdParam,
  requireObjectBody,
  parseOptionalString,
  parseNonNegativeNumber,
  parseOptionalBoolean,
} = require('../utils/validation');

const router = express.Router();
router.use(authenticate);

function recoveryRequired(res, activityId, operation) {
  return res.status(503).json({
    error: 'Activity processing could not be safely completed. Review the activity before retrying.',
    recoveryRequired: true,
    activityId: String(activityId),
    operation,
  });
}

function sameCalculationSnapshot(before, after) {
  return JSON.stringify(before || null) === JSON.stringify(after || null);
}

router.post('/', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const body = requireObjectBody(req);
    const allowDuplicate = parseOptionalBoolean(body.allowDuplicate, 'allowDuplicate', false);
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
    } = body;

    if (typeof activityType !== 'string' || !activityType.trim()) {
      return res.status(400).json({ error: 'activityType is required and must be a string' });
    }
    if (typeof unit !== 'string' || !unit.trim()) {
      return res.status(400).json({ error: 'unit is required and must be a string' });
    }
    parseOptionalString(category, 'category', { allowNull: true });
    parseOptionalString(subType, 'subType', { allowNull: true });
    parseOptionalString(fuelType, 'fuelType', { allowNull: true });
    parseOptionalString(materialType, 'materialType', { allowNull: true });
    parseOptionalString(supplierName, 'supplierName', { allowNull: true });
    parseOptionalString(invoiceNumber, 'invoiceNumber', { allowNull: true });
    parseOptionalString(notes, 'notes', { allowNull: true });

    const numericQuantity = parseNonNegativeNumber(quantity, 'Quantity', {
      required: true,
      allowEmpty: false,
      message: 'Quantity must be a non-negative number',
    });
    const validPeriod = parsePeriodParam(reportingPeriodKey, {
      required: true,
      fieldName: 'reportingPeriodKey',
    });

    const numericCost = parseNonNegativeNumber(costAmount, 'Cost amount', {
      required: false,
      allowEmpty: true,
      message: 'Cost amount cannot be negative',
    });

    const resolvedSub = String(
      subType || fuelType || materialType || (activityType === 'electricity' ? 'grid' : '')
    ).trim().toLowerCase();
    if (resolvedSub && unit) {
      const factor = await EmissionFactor.findOne({ activityType, subType: resolvedSub, status: 'active' })
        .sort({ version: -1 })
        .select('expectedActivityUnit')
        .lean();
      if (factor?.expectedActivityUnit && convertActivityQuantity(1, unit, factor.expectedActivityUnit) === null) {
        return res.status(400).json({ error: 'Incompatible unit for this activity subtype.' });
      }
    }

    const trimmedInvNo = typeof invoiceNumber === 'string' ? invoiceNumber.trim() : '';
    const normalizedInvNo = normalizeInvoiceNumber(trimmedInvNo);
    if (normalizedInvNo && !allowDuplicate) {
      const existingInv = await Activity.findOne({
        organizationId: req.organizationId,
        reportingPeriodKey: validPeriod,
        activityType,
        normalizedInvoiceNumber: normalizedInvNo,
        allowDuplicate: false,
      }).lean();
      if (existingInv) {
        return res.status(409).json({
          error: `Duplicate invoice number '${trimmedInvNo}' already exists for ${activityType} in ${validPeriod}.`,
        });
      }
    }

    const resolvedFuelCategory =
      String(fuelType || subType || '').trim().toLowerCase() === 'petrol'
        ? 'mobile_combustion'
        : 'stationary_combustion';

    let activity;
    try {
      activity = await Activity.create({
        organizationId: req.organizationId,
        activityType,
        category:
          category ||
          (activityType === 'electricity'
            ? 'purchased_electricity'
            : activityType === 'fuel'
            ? resolvedFuelCategory
            : 'purchased_goods'),
        subType,
        fuelType,
        materialType,
        supplierName,
        invoiceNumber: trimmedInvNo || null,
        normalizedInvoiceNumber: normalizedInvNo,
        allowDuplicate,
        quantity: numericQuantity,
        unit: unit.trim(),
        reportingPeriodKey: validPeriod,
        cost: { amount: numericCost ?? 0, currency: 'INR' },
        sourceType: 'manual',
        verificationStatus: 'verified',
        notes: notes || '',
        createdBy: req.user._id,
      });
    } catch (createErr) {
      if (createErr?.code === 11000) {
        return res.status(409).json({
          error: `Duplicate invoice number '${trimmedInvNo}' already exists for ${activityType} in ${validPeriod}.`,
        });
      }
      throw createErr;
    }

    let summary;
    try {
      summary = await runCalculations({
        organizationId: req.organizationId,
        period: validPeriod,
        recalculate: false,
        markPendingOnOutage: true,
      });
    } catch (calcErr) {
      // A negative read cannot rule out an in-flight calculation write.
      // Retain the owning activity so a late write cannot become an orphan.
      return recoveryRequired(res, activity._id, 'create');
    }

    const calc = await Calculation.findOne({ organizationId: req.organizationId, activityId: activity._id }).lean();

    const auditPersisted = await logAudit({
      organizationId: req.organizationId,
      userId: req.user._id,
      action: 'ACTIVITY_CREATED',
      entityType: 'Activity',
      entityId: activity._id,
    });

    res.status(201).json({
      activity,
      calculation: calc,
      summary,
      ...(auditPersisted ? {} : { auditPending: true, warning: 'Activity created, but audit log persistence failed.' }),
    });
  } catch (err) {
    next(err);
  }
});

function enrichCalculationFactor(calc, factorById) {
  if (!calc || !calc.emissionFactor) return calc;
  const ef = calc.emissionFactor;
  const f = ef.factorId ? factorById.get(String(ef.factorId)) : null;
  const efStatus =
    ef.verificationStatus || ef.sourceStatus || f?.verificationStatus || f?.sourceStatus || 'TODO_VERIFY';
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
      unverified: String(efStatus).toLowerCase() !== 'verified',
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

    const query = {
      organizationId: req.organizationId,
      verificationStatus: { $ne: 'pending' },
    };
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
    const activityId = parseObjectIdParam(req.params.id, 'activityId');
    const activity = await Activity.findOne({
      _id: activityId,
      organizationId: req.organizationId,
      verificationStatus: { $ne: 'pending' },
    }).lean();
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
    const activityId = parseObjectIdParam(req.params.id, 'activityId');
    const body = requireObjectBody(req);
    const activity = await Activity.findOne({ _id: activityId, organizationId: req.organizationId });
    if (!activity) return res.status(404).json({ error: 'Activity not found' });

    if (activity.verificationStatus === 'pending') {
      return res.status(409).json({ error: 'Activity is reserved for document confirmation and cannot be updated' });
    }

    if (Object.hasOwn(body, 'allowDuplicate')) {
      parseOptionalBoolean(body.allowDuplicate, 'allowDuplicate');
    }
    const {
      quantity,
      unit,
      costAmount,
      supplierName,
      notes,
      reportingPeriodKey,
      invoiceNumber,
      allowDuplicate,
    } = body;
    if (Object.hasOwn(body, 'quantity')) {
      parseNonNegativeNumber(quantity, 'Quantity', {
        required: true,
        allowEmpty: false,
        message: 'Quantity cannot be negative',
      });
    }
    if (costAmount !== undefined && costAmount !== null && costAmount !== '') {
      parseNonNegativeNumber(costAmount, 'Cost amount', {
        required: true,
        allowEmpty: false,
        message: 'Cost amount cannot be negative',
      });
    }
    if (Object.hasOwn(body, 'unit')) {
      if (typeof unit !== 'string' || !unit.trim()) {
        return res.status(400).json({ error: 'unit must be a non-empty string' });
      }
    }
    parseOptionalString(supplierName, 'supplierName', { allowNull: true });
    parseOptionalString(notes, 'notes', { allowNull: true });
    parseOptionalString(invoiceNumber, 'invoiceNumber', { allowNull: true });
    if (unit) {
      const sub = String(activity.subType || activity.fuelType || activity.materialType || (activity.activityType === 'electricity' ? 'grid' : '')).trim().toLowerCase();
      if (sub) {
        const factor = await EmissionFactor.findOne({ activityType: activity.activityType, subType: sub, status: 'active' })
          .sort({ version: -1 })
          .select('expectedActivityUnit')
          .lean();
        if (factor?.expectedActivityUnit && convertActivityQuantity(1, unit, factor.expectedActivityUnit) === null) {
          return res.status(400).json({ error: 'Incompatible unit for this activity subtype.' });
        }
      }
    }

    const nextPeriod =
      reportingPeriodKey !== undefined
        ? parsePeriodParam(reportingPeriodKey, {
            required: true,
            fieldName: 'reportingPeriodKey',
          })
        : activity.reportingPeriodKey;
    const nextInvoiceNumber =
      invoiceNumber !== undefined
        ? typeof invoiceNumber === 'string'
          ? invoiceNumber.trim() || null
          : null
        : activity.invoiceNumber;
    const nextNormalizedInv = normalizeInvoiceNumber(nextInvoiceNumber);
    const nextAllowDuplicate =
      allowDuplicate !== undefined ? allowDuplicate === true : activity.allowDuplicate === true;

    if (nextNormalizedInv && !nextAllowDuplicate) {
      const colliding = await Activity.findOne({
        _id: { $ne: activity._id },
        organizationId: req.organizationId,
        reportingPeriodKey: nextPeriod,
        activityType: activity.activityType,
        normalizedInvoiceNumber: nextNormalizedInv,
        allowDuplicate: false,
      }).lean();
      if (colliding) {
        return res.status(409).json({
          error: `Duplicate invoice number '${nextInvoiceNumber}' already exists for ${activity.activityType} in ${nextPeriod}.`,
        });
      }
    }

    const previousCalculation = await Calculation.findOne({ organizationId: req.organizationId, activityId: activity._id }).lean();
    const prevSnapshot = {
      quantity: activity.quantity,
      unit: activity.unit,
      cost: { amount: Number(activity.cost?.amount ?? 0), currency: activity.cost?.currency || 'INR' },
      supplierName: activity.supplierName ?? null,
      notes: activity.notes ?? '',
      reportingPeriodKey: activity.reportingPeriodKey,
      invoiceNumber: activity.invoiceNumber ?? null,
      normalizedInvoiceNumber: activity.normalizedInvoiceNumber ?? null,
      allowDuplicate: activity.allowDuplicate === true,
    };

    if (quantity !== undefined) {
      activity.quantity = Number(quantity);
    }
    if (unit) activity.unit = unit;
    if (costAmount !== undefined) activity.cost.amount = Number(costAmount);
    if (supplierName !== undefined) activity.supplierName = supplierName;
    if (notes !== undefined) activity.notes = notes;
    activity.reportingPeriodKey = nextPeriod;
    activity.invoiceNumber = nextInvoiceNumber;
    activity.normalizedInvoiceNumber = nextNormalizedInv;
    activity.allowDuplicate = nextAllowDuplicate;

    try {
      await activity.save();
    } catch (saveErr) {
      if (saveErr?.code === 11000) {
        return res.status(409).json({
          error: `Duplicate invoice number '${nextInvoiceNumber}' already exists for ${activity.activityType} in ${nextPeriod}.`,
        });
      }
      throw saveErr;
    }

    let summary;
    try {
      summary = await runCalculations({
        organizationId: req.organizationId,
        period: activity.reportingPeriodKey,
        activityIds: [activity._id],
        recalculate: true,
        markPendingOnOutage: true,
      });
    } catch (calcErr) {
      try {
        const currentCalculation = await Calculation.findOne({ organizationId: req.organizationId, activityId: activity._id }).lean();
        // A changed calculation may already have committed. Do not restore
        // old activity values over a potentially newer calculation.
        if (!sameCalculationSnapshot(previousCalculation, currentCalculation)) {
          return recoveryRequired(res, activity._id, 'update');
        }
        const restored = await Activity.findOneAndUpdate(
          { _id: activity._id, organizationId: req.organizationId,
            quantity: activity.quantity, unit: activity.unit, reportingPeriodKey: activity.reportingPeriodKey,
            normalizedInvoiceNumber: activity.normalizedInvoiceNumber ?? null,
            allowDuplicate: activity.allowDuplicate === true },
          { $set: prevSnapshot },
          { new: true }
        );
        if (!restored) return recoveryRequired(res, activity._id, 'update');
      } catch {
        return recoveryRequired(res, activity._id, 'update');
      }
      throw calcErr;
    }
    const calculation = await Calculation.findOne({
      organizationId: req.organizationId,
      activityId: activity._id,
    }).lean();

    const auditPersisted = await logAudit({
      organizationId: req.organizationId,
      userId: req.user._id,
      action: 'ACTIVITY_UPDATED',
      entityType: 'Activity',
      entityId: activity._id,
    });

    res.json({
      activity,
      calculation,
      summary,
      ...(auditPersisted ? {} : { auditPending: true, warning: 'Activity updated, but audit log persistence failed.' }),
    });
  } catch (err) {
    next(err);
  }
});

router.delete('/:id', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const activityId = parseObjectIdParam(req.params.id, 'activityId');
    const scope = { _id: activityId, organizationId: req.organizationId };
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
