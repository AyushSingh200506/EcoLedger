const Activity = require('../models/Activity');
const Calculation = require('../models/Calculation');
const EmissionFactor = require('../models/EmissionFactor');
const Organization = require('../models/Organization');
const { PERIOD_REGEX } = require('../utils/validation');
const {
  callCarbonCalculate,
  PythonServiceUnavailableError,
} = require('./pythonClient');

function getPeriodProductionInfo(org, period) {
  if (!org || !period) {
    return { unitsProduced: 0, productionSource: 'none' };
  }
  const entry = (org.monthlyProduction || []).find((m) => m.period === period);
  if (entry && entry.unitsProduced !== undefined && entry.unitsProduced !== null && Number(entry.unitsProduced) >= 0) {
    return { unitsProduced: Number(entry.unitsProduced), productionSource: 'reported' };
  }
  const capacity = Number(org.production?.monthlyCapacity || 0);
  if (capacity > 0) {
    return { unitsProduced: capacity, productionSource: 'capacity_assumed' };
  }
  return { unitsProduced: 0, productionSource: 'none' };
}

function getPeriodUnitsProduced(org, period) {
  return getPeriodProductionInfo(org, period).unitsProduced;
}

async function getLatestCalculatedPeriod(organizationId) {
  const calcs = await Calculation.find({ organizationId, status: 'calculated' })
    .sort({ reportingPeriod: -1 })
    .limit(1)
    .select('reportingPeriod')
    .lean();
  if (calcs[0]?.reportingPeriod) {
    return calcs[0].reportingPeriod;
  }
  return null;
}

async function getLatestPeriod(organizationId) {
  const calcPeriod = await getLatestCalculatedPeriod(organizationId);
  if (calcPeriod) return calcPeriod;
  const docs = await Activity.find({ organizationId, verificationStatus: { $ne: 'pending' } })
    .sort({ reportingPeriodKey: -1 })
    .limit(1)
    .select('reportingPeriodKey')
    .lean();
  return docs[0]?.reportingPeriodKey || null;
}

function serializeFactors(activeFactors) {
  return activeFactors.map((f) => ({
    factorId: String(f._id),
    code: f.code,
    activityType: f.activityType,
    category: f.category,
    subType: f.subType,
    name: f.name,
    region: f.region,
    value: f.value,
    unit: f.unit,
    expectedActivityUnit: f.expectedActivityUnit,
    scope: f.scope,
    dataQuality: f.dataQuality,
    sourceName: f.source?.name || null,
    sourceUrl: f.source?.url || null,
    sourceReference: f.source?.reference || null,
    sourceStatus: f.sourceStatus || f.verificationStatus || 'TODO_VERIFY',
    verificationStatus: f.verificationStatus || f.sourceStatus || 'TODO_VERIFY',
    validFrom: f.validFrom ? new Date(f.validFrom).toISOString() : null,
    validTo: f.validTo ? new Date(f.validTo).toISOString() : null,
    reportingYear: f.reportingYear,
    version: f.version,
  }));
}

function getPeriodBoundsUtc(reportingPeriod) {
  const normalized = typeof reportingPeriod === 'string' ? reportingPeriod.trim() : '';
  if (!normalized || !PERIOD_REGEX.test(normalized)) {
    return { start: null, end: null, year: null };
  }
  const [yStr, mStr] = normalized.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  const lastDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return {
    start: new Date(Date.UTC(year, month - 1, 1, 0, 0, 0)),
    end: new Date(Date.UTC(year, month - 1, lastDay, 23, 59, 59)),
    year,
  };
}

function isFactorValidForPeriod(factor, bounds) {
  const vf = factor.validFrom ? new Date(factor.validFrom) : null;
  const vt = factor.validTo ? new Date(factor.validTo) : null;
  if ((vf && !Number.isNaN(vf.getTime())) || (vt && !Number.isNaN(vt.getTime()))) {
    if (!bounds.start || !bounds.end) return true;
    if (vf && vf > bounds.end) return false;
    if (vt && vt < bounds.start) return false;
    return true;
  }
  if (bounds.year != null && factor.reportingYear != null) {
    return Number(factor.reportingYear) === bounds.year;
  }
  return true;
}

const UNIT_ALIASES = {
  kwh: 'kWh',
  mwh: 'MWh',
  l: 'litre',
  litre: 'litre',
  litres: 'litre',
  liter: 'litre',
  liters: 'litre',
  kl: 'kL',
  kg: 'kg',
  kilogram: 'kg',
  kilograms: 'kg',
  g: 'g',
  gram: 'g',
  grams: 'g',
  tonne: 'tonne',
  tonnes: 'tonne',
  mt: 'tonne',
  ton: 'tonne',
  tons: 'tonne',
  m3: 'm3',
  cubic_meter: 'm3',
  scm: 'm3',
};

function normalizeUnit(rawUnit) {
  if (typeof rawUnit !== 'string') return '';
  const cleaned = rawUnit.trim().toLowerCase().replace(/\s+/g, '_');
  return UNIT_ALIASES[cleaned] || rawUnit.trim();
}

function convertActivityQuantity(quantity, fromUnit, toUnit) {
  const q = Number(quantity);
  const from = normalizeUnit(String(fromUnit || '')).toLowerCase();
  const to = normalizeUnit(String(toUnit || '')).toLowerCase();
  if (!from || !to) return null;
  if (from === to) return q;
  if (from === 'mwh' && to === 'kwh') return q * 1000;
  if (from === 'kwh' && to === 'mwh') return q / 1000;
  if (from === 'kl' && to === 'litre') return q * 1000;
  if (from === 'litre' && to === 'kl') return q / 1000;
  if (from === 'tonne' && to === 'kg') return q * 1000;
  if (from === 'kg' && to === 'tonne') return q / 1000;
  if (from === 'g' && to === 'kg') return q / 1000;
  if (from === 'kg' && to === 'g') return q * 1000;
  return null;
}

function localCalculateActivity(activity, activeFactors, region = 'India') {
  const qty = Number(activity.quantity);
  const periodKey = typeof activity.reportingPeriodKey === 'string' ? activity.reportingPeriodKey.trim() : '';
  if (!PERIOD_REGEX.test(periodKey)) {
    return {
      activityId: String(activity._id),
      status: 'rejected_invalid_input',
      errorMessage: 'reportingPeriodKey must be in YYYY-MM format (month 01-12)',
      activityQuantity: qty,
      activityUnit: activity.unit,
      emissionsValue: 0,
      emissionsUnit: 'kgCO2e',
      reportingPeriod: activity.reportingPeriodKey,
    };
  }
  if (Number.isNaN(qty) || qty < 0) {
    return {
      activityId: String(activity._id),
      status: 'rejected_invalid_input',
      errorMessage: 'Quantity cannot be negative',
      activityQuantity: qty,
      activityUnit: activity.unit,
      emissionsValue: 0,
      emissionsUnit: 'kgCO2e',
      reportingPeriod: activity.reportingPeriodKey,
    };
  }

  const sub = (
    activity.subType ||
    activity.fuelType ||
    activity.materialType ||
    (activity.activityType === 'electricity' ? 'grid' : '')
  )
    .trim()
    .toLowerCase();

  if ((activity.activityType === 'fuel' || activity.activityType === 'purchased_material') && !sub) {
    return {
      activityId: String(activity._id),
      status: 'incomplete_missing_factor',
      errorMessage: 'sub-type required',
      activityQuantity: qty,
      activityUnit: activity.unit,
      emissionsValue: 0,
      emissionsUnit: 'kgCO2e',
      reportingPeriod: activity.reportingPeriodKey,
    };
  }

  const candidates = activeFactors.filter(
    (f) => f.activityType === activity.activityType && String(f.subType || '').toLowerCase() === sub
  );
  if (candidates.length === 0) {
    return {
      activityId: String(activity._id),
      status: 'incomplete_missing_factor',
      errorMessage: `No matching emission factor for ${activity.activityType}:${sub}`,
      activityQuantity: qty,
      activityUnit: activity.unit,
      emissionsValue: 0,
      emissionsUnit: 'kgCO2e',
      reportingPeriod: activity.reportingPeriodKey,
    };
  }

  const bounds = getPeriodBoundsUtc(activity.reportingPeriodKey);
  const targetRegion = String(region || 'India').trim().toLowerCase();
  const scoreRegion = (f) => {
    const fRegion = String(f.region || '').trim().toLowerCase();
    if (fRegion === targetRegion) return 2;
    if (fRegion === 'global') return 1;
    return 0;
  };
  const codeKey = (f) => String(f.code || f.name || '').trim().toUpperCase();
  const sortCandidates = (list) =>
    [...list].sort((a, b) => {
      const rDiff = scoreRegion(b) - scoreRegion(a);
      if (rDiff !== 0) return rDiff;
      const yDiff = Number(b.reportingYear || 0) - Number(a.reportingYear || 0);
      if (yDiff !== 0) return yDiff;
      const vDiff = Number(b.version || 1) - Number(a.version || 1);
      if (vDiff !== 0) return vDiff;
      return codeKey(b).localeCompare(codeKey(a));
    });

  const covering = candidates.filter((f) => isFactorValidForPeriod(f, bounds));
  let chosen = null;
  let ambiguousCodes = [];
  let yearMismatch = false;
  if (covering.length > 0) {
    const sorted = sortCandidates(covering);
    chosen = sorted[0];
    const tied = sorted.filter(
      (f) =>
        scoreRegion(f) === scoreRegion(chosen) &&
        Number(f.reportingYear || 0) === Number(chosen.reportingYear || 0) &&
        Number(f.version || 1) === Number(chosen.version || 1)
    );
    if (tied.length > 1) {
      ambiguousCodes = [...new Set(tied.map((f) => f.code || f.name))].sort();
    }
  } else {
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
      const sorted = [...earlier].sort((a, b) => {
        const rDiff = scoreRegion(b) - scoreRegion(a);
        if (rDiff !== 0) return rDiff;
        const ta = new Date(a.validTo || a.validFrom || 0).getTime() || 0;
        const tb = new Date(b.validTo || b.validFrom || 0).getTime() || 0;
        if (tb !== ta) return tb - ta;
        const yDiff = Number(b.reportingYear || 0) - Number(a.reportingYear || 0);
        if (yDiff !== 0) return yDiff;
        const vDiff = Number(b.version || 1) - Number(a.version || 1);
        if (vDiff !== 0) return vDiff;
        return codeKey(b).localeCompare(codeKey(a));
      });
      chosen = sorted[0];
      const topTs = new Date(chosen.validTo || chosen.validFrom || 0).getTime() || 0;
      const tied = sorted.filter(
        (f) =>
          scoreRegion(f) === scoreRegion(chosen) &&
          (new Date(f.validTo || f.validFrom || 0).getTime() || 0) === topTs &&
          Number(f.reportingYear || 0) === Number(chosen.reportingYear || 0) &&
          Number(f.version || 1) === Number(chosen.version || 1)
      );
      if (tied.length > 1) {
        ambiguousCodes = [...new Set(tied.map((f) => f.code || f.name))].sort();
      }
    } else {
      const sorted = [...candidates].sort((a, b) => {
        const rDiff = scoreRegion(b) - scoreRegion(a);
        if (rDiff !== 0) return rDiff;
        const ta = a.validFrom ? new Date(a.validFrom).getTime() : Infinity;
        const tb = b.validFrom ? new Date(b.validFrom).getTime() : Infinity;
        if (ta !== tb) return ta - tb;
        const yDiff = Number(a.reportingYear || 0) - Number(b.reportingYear || 0);
        if (yDiff !== 0) return yDiff;
        const vDiff = Number(b.version || 1) - Number(a.version || 1);
        if (vDiff !== 0) return vDiff;
        return codeKey(b).localeCompare(codeKey(a));
      });
      chosen = sorted[0];
      const topTs = chosen.validFrom ? new Date(chosen.validFrom).getTime() : Infinity;
      const tied = sorted.filter(
        (f) =>
          scoreRegion(f) === scoreRegion(chosen) &&
          (f.validFrom ? new Date(f.validFrom).getTime() : Infinity) === topTs &&
          Number(f.reportingYear || 0) === Number(chosen.reportingYear || 0) &&
          Number(f.version || 1) === Number(chosen.version || 1)
      );
      if (tied.length > 1) {
        ambiguousCodes = [...new Set(tied.map((f) => f.code || f.name))].sort();
      }
    }
    yearMismatch = true;
  }

  const normQty = convertActivityQuantity(qty, activity.unit, chosen.expectedActivityUnit);
  if (normQty === null) {
    return {
      activityId: String(activity._id),
      status: 'rejected_invalid_input',
      errorMessage: `Incompatible unit '${activity.unit}' for expected '${chosen.expectedActivityUnit}'`,
      activityQuantity: qty,
      activityUnit: activity.unit,
      emissionsValue: 0,
      emissionsUnit: 'kgCO2e',
      reportingPeriod: activity.reportingPeriodKey,
    };
  }

  const roundedNormQty = Number(normQty.toFixed(4));
  const emissionsValue = Number((normQty * Number(chosen.value)).toFixed(4));
  const efStatus = chosen.verificationStatus || chosen.sourceStatus || 'TODO_VERIFY';
  const isUnverified = String(efStatus).toLowerCase() !== 'verified';
  const regionMismatch =
    ['electricity', 'fuel'].includes(chosen.activityType) &&
    Boolean(chosen.region) &&
    ![targetRegion, 'global'].includes(String(chosen.region).trim().toLowerCase());
  const warnings = [];
  if (yearMismatch) warnings.push('factor year mismatch');
  if (regionMismatch) {
    warnings.push(`factor geography differs from reporting region (${chosen.region} vs ${region || 'India'})`);
  }
  if (ambiguousCodes.length > 1) {
    warnings.push(
      `ambiguous multiple active factors matched (${ambiguousCodes.join(', ')}); selected ${chosen.code || chosen.name} deterministically`
    );
  }
  return {
    activityId: String(activity._id),
    status: 'calculated',
    scope: chosen.scope,
    activityQuantity: qty,
    activityUnit: normalizeUnit(activity.unit) || activity.unit,
    normalizedQuantity: roundedNormQty,
    normalizedUnit: chosen.expectedActivityUnit,
    emissionFactor: {
      factorId: chosen._id,
      code: chosen.code,
      name: chosen.name,
      region: chosen.region || null,
      value: chosen.value,
      unit: chosen.unit,
      version: chosen.version,
      reportingYear: chosen.reportingYear,
      sourceName: chosen.source?.name || null,
      sourceUrl: chosen.source?.url || null,
      sourceReference: chosen.source?.reference || null,
      sourceStatus: efStatus,
      verificationStatus: efStatus,
      unverified: isUnverified,
      geographicProxy: regionMismatch,
      ambiguousSelection: ambiguousCodes.length > 1,
      ambiguousCodes,
      dataQuality: chosen.dataQuality || null,
    },
    emissionsValue,
    emissionsUnit: 'kgCO2e',
    calculationMethod: chosen.scope === 3 ? 'quantity_based_estimate' : 'activity_based',
    dataQuality:
      yearMismatch ||
      (regionMismatch && chosen.activityType === 'electricity') ||
      isUnverified ||
      chosen.scope === 3 ||
      chosen.dataQuality === 'estimated'
        ? 'estimated'
        : chosen.dataQuality || 'activity_based',
    warning: warnings.join('; ') || null,
    reportingPeriod: activity.reportingPeriodKey,
  };
}

async function upsertCalculationResults(organizationId, results) {
  for (const item of results || []) {
    let persisted = false;
    for (let attempt = 0; attempt < 8 && !persisted; attempt += 1) {
    const existing = await Calculation.findOne({ organizationId, activityId: item.activityId }).lean();
    const revisions = Array.isArray(existing?.revisions) ? [...existing.revisions] : [];
    if (existing && existing.status === 'calculated' && existing.emissionFactor?.code) {
      revisions.push({
        emissionFactor: existing.emissionFactor,
        emissions: existing.emissions,
        calculationMethod: existing.calculationMethod,
        dataQuality: existing.dataQuality,
        calculatedAt: existing.calculatedAt,
        activityQuantity: existing.activityQuantity,
        activityUnit: existing.activityUnit,
        normalizedQuantity: existing.normalizedQuantity,
        normalizedUnit: existing.normalizedUnit,
        reportingPeriod: existing.reportingPeriod,
        scope: existing.scope,
        warning: existing.warning,
      });
    }

    try {
    const saved = await Calculation.findOneAndUpdate(
      { organizationId, activityId: item.activityId,
        ...(existing ? { _id: existing._id, __v: existing.__v ?? { $exists: false } } : {}) },
      {
        organizationId,
        activityId: item.activityId,
        status: item.status,
        errorMessage: item.errorMessage || null,
        warning: item.warning || null,
        scope: item.scope ?? null,
        activityQuantity: item.activityQuantity,
        activityUnit: item.activityUnit,
        normalizedQuantity: item.normalizedQuantity ?? null,
        normalizedUnit: item.normalizedUnit ?? null,
        emissionFactor: item.emissionFactor || {},
        emissions: {
          value: item.emissionsValue || 0,
          unit: item.emissionsUnit || 'kgCO2e',
        },
        calculationMethod: item.calculationMethod || 'activity_based',
        dataQuality: item.dataQuality || 'activity_based',
        revisions,
        reportingPeriod: item.reportingPeriod,
        calculatedAt: new Date(),
        __v: (existing?.__v ?? -1) + 1,
      },
      { upsert: !existing, new: true }
    );
    persisted = Boolean(saved);
    } catch (err) {
      if (err.code !== 11000) throw err;
    }
    }
    if (!persisted) throw Object.assign(new Error('Calculation changed concurrently'), { status: 409 });
  }
}

async function recalculatePeriod(organizationId, period, opts = {}) {
  const {
    recalculate = false,
    fallbackToLocal = true,
    markPendingOnOutage = false,
    activityIds = null,
  } = opts;

  const org = await Organization.findById(organizationId).lean();
  if (!org) {
    throw new Error('Organization not found');
  }

  const query = { organizationId, verificationStatus: { $ne: 'pending' } };
  if (period) {
    query.reportingPeriodKey = period;
  }
  if (Array.isArray(activityIds) && activityIds.length > 0) {
    query._id = { $in: activityIds };
  }

  const activities = await Activity.find(query).lean();
  const activeFactors = await EmissionFactor.find({ status: 'active' }).lean();

  let targetActivities = activities;
  if (!recalculate && activities.length > 0) {
    const existingCalcs = await Calculation.find({
      organizationId,
      activityId: { $in: activities.map((a) => a._id) },
    })
      .select('activityId status')
      .lean();
    const settledIds = new Set(
      existingCalcs
        .filter((c) => c.status !== 'pending_calculation')
        .map((c) => String(c.activityId))
    );
    targetActivities = activities.filter((a) => !settledIds.has(String(a._id)));
  }

  if (targetActivities.length > 0) {
    const region = org.address?.country || 'India';
    const pyPayload = {
      region,
      unitsProduced: getPeriodUnitsProduced(org, period),
      activities: targetActivities.map((a) => ({
        activityId: String(a._id),
        activityType: a.activityType,
        category: a.category,
        subType: a.subType || null,
        fuelType: a.fuelType || null,
        materialType: a.materialType || null,
        quantity: a.quantity,
        unit: a.unit,
        reportingPeriod: a.reportingPeriodKey,
        costAmount: a.cost?.amount || 0,
      })),
      emissionFactors: serializeFactors(activeFactors),
    };

    try {
      const pyRes = await callCarbonCalculate(pyPayload);
      await upsertCalculationResults(organizationId, pyRes.results || []);
    } catch (err) {
      const isUnavailable = err instanceof PythonServiceUnavailableError || err?.status === 503;
      if (!isUnavailable) throw err;

      if (fallbackToLocal) {
        const localResults = targetActivities.map((a) =>
          localCalculateActivity(a, activeFactors, region)
        );
        await upsertCalculationResults(organizationId, localResults);
      } else if (markPendingOnOutage) {
        const pendingResults = targetActivities.map((a) => ({
          activityId: String(a._id),
          status: 'pending_calculation',
          errorMessage: 'Pending calculation: Python service unavailable',
          scope: null,
          activityQuantity: a.quantity,
          activityUnit: a.unit,
          emissionsValue: 0,
          emissionsUnit: 'kgCO2e',
          reportingPeriod: a.reportingPeriodKey,
        }));
        await upsertCalculationResults(organizationId, pendingResults);
      } else {
        throw err;
      }
    }
  }

  return getSummaryForPeriod(organizationId, period, { skipAutoRetry: true });
}

async function runCalculations({
  organizationId,
  period,
  recalculate = false,
  fallbackToLocal = false,
  markPendingOnOutage = false,
  activityIds = null,
}) {
  return recalculatePeriod(organizationId, period, {
    recalculate,
    fallbackToLocal,
    markPendingOnOutage,
    activityIds,
  });
}

async function recalculatePendingCalculations({ fallbackToLocal = true } = {}) {
  if (process.env.NODE_ENV !== 'test') throw new Error('Use the explicit calculation recovery command.');
  const verifiedActivities = await Activity.find({ verificationStatus: { $ne: 'pending' } }).lean();
  if (verifiedActivities.length === 0) {
    return { processedActivities: 0, periodsRecalculated: 0 };
  }

  const allCalcs = await Calculation.find({}).select('activityId status').lean();
  const settledIds = new Set(
    allCalcs.filter((c) => c.status !== 'pending_calculation').map((c) => String(c.activityId))
  );

  const pending = verifiedActivities.filter((a) => !settledIds.has(String(a._id)));
  if (pending.length === 0) {
    return { processedActivities: 0, periodsRecalculated: 0 };
  }

  const pairs = new Map();
  for (const act of pending) {
    const key = `${act.organizationId}:${act.reportingPeriodKey}`;
    if (!pairs.has(key)) {
      pairs.set(key, { orgId: act.organizationId, period: act.reportingPeriodKey });
    }
  }

  for (const { orgId, period } of pairs.values()) {
    await recalculatePeriod(orgId, period, {
      recalculate: false,
      fallbackToLocal,
      markPendingOnOutage: !fallbackToLocal,
    });
  }

  return { processedActivities: pending.length, periodsRecalculated: pairs.size };
}

async function getSummaryForPeriod(organizationId, period, { skipAutoRetry = false, year = null } = {}) {
  const org = await Organization.findById(organizationId).lean();
  const match = { organizationId };
  if (period) match.reportingPeriod = period;

  const rawCalcs = await Calculation.find(match).populate('activityId').lean();
  const calcs = year
    ? rawCalcs.filter((c) => String(c.reportingPeriod || '').startsWith(`${year}-`))
    : rawCalcs;

  const uncomputedActFilter = { organizationId, verificationStatus: { $ne: 'pending' } };
  if (period) uncomputedActFilter.reportingPeriodKey = period;
  const rawVerifiedActs = await Activity.find(uncomputedActFilter).lean();
  const scopedVerifiedActs = year
    ? rawVerifiedActs.filter((a) => String(a.reportingPeriodKey || '').startsWith(`${year}-`))
    : rawVerifiedActs;
  const calcActivityIds = new Set(calcs.map((c) => String(c.activityId?._id || c.activityId || '')));

  const activeFactors = await EmissionFactor.find({}).lean();
  const factorById = new Map(activeFactors.map((f) => [String(f._id), f]));
  const factorByCode = new Map(activeFactors.map((f) => [f.code, f]));

  let scope1 = 0;
  let scope2 = 0;
  let scope3 = 0;
  let incompleteCount = 0;
  let rejectedCount = 0;
  let pendingCount = 0;
  const excludedRecords = [];
  const calculatedPeriods = new Set();
  const hotspotMap = new Map();
  const byMaterial = new Map();
  const byFuel = new Map();
  const unverifiedFactorCodes = new Set();
  const unverifiedActivities = [];
  const orgRegion = org?.address?.country || 'India';
  const orgRegionLow = String(orgRegion).trim().toLowerCase();
  const geographicProxyActivities = [];
  const ambiguousActivities = [];

  for (const c of calcs) {
    const act = typeof c.activityId === 'object' && c.activityId !== null ? c.activityId : {};
    const sub = act.subType || act.fuelType || act.materialType || act.activityType || 'other';
    const label = sub.replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
    const activityId = String(act._id || c.activityId || '');

    if (c.status === 'incomplete_missing_factor') {
      incompleteCount += 1;
      excludedRecords.push({
        activityId,
        label,
        status: c.status,
        message: c.errorMessage || 'Missing matching emission factor',
      });
      continue;
    }
    if (c.status === 'rejected_invalid_input') {
      rejectedCount += 1;
      excludedRecords.push({
        activityId,
        label,
        status: c.status,
        message: c.errorMessage || 'Invalid activity input',
      });
      continue;
    }
    if (c.status === 'pending_calculation') {
      pendingCount += 1;
      excludedRecords.push({
        activityId,
        label,
        status: c.status,
        message: c.errorMessage || 'Pending calculation: Python service unavailable',
      });
      continue;
    }
    if (c.status !== 'calculated') continue;

    if (c.reportingPeriod) {
      calculatedPeriods.add(c.reportingPeriod);
    }

    const val = c.emissions?.value || 0;
    if (c.scope === 1) scope1 += val;
    else if (c.scope === 2) scope2 += val;
    else if (c.scope === 3) scope3 += val;

    const ef = c.emissionFactor || {};
    const linkedFactor =
      (ef.factorId ? factorById.get(String(ef.factorId)) : null) ||
      (ef.code ? factorByCode.get(ef.code) : null);
    const efStatus =
      ef.verificationStatus ||
      ef.sourceStatus ||
      linkedFactor?.verificationStatus ||
      linkedFactor?.sourceStatus ||
      'TODO_VERIFY';
    const factorCode = ef.code || linkedFactor?.code || null;
    const factorName = ef.name || linkedFactor?.name || null;
    const factorRegion = ef.region || linkedFactor?.region || null;
    const factorSourceName = ef.sourceName || linkedFactor?.source?.name || null;
    const factorSourceUrl = ef.sourceUrl || linkedFactor?.source?.url || null;
    const isUnverified = String(efStatus).toLowerCase() !== 'verified';
    const isGeographicProxy =
      ['electricity', 'fuel'].includes(act.activityType) && factorRegion
        ? ![orgRegionLow, 'global'].includes(String(factorRegion).trim().toLowerCase())
        : Boolean(ef.geographicProxy);
    const isAmbiguous =
      Boolean(ef.ambiguousSelection) || /ambiguous multiple active factors/i.test(String(c.warning || ''));
    if (isGeographicProxy) {
      geographicProxyActivities.push({
        activityId,
        label,
        activityType: act.activityType || 'other',
        scope: c.scope,
        factorCode,
        factorName,
        factorRegion,
        reportingRegion: orgRegion,
        emissionsKg: Number(val.toFixed(2)),
      });
    }
    if (isAmbiguous) {
      ambiguousActivities.push({
        activityId,
        label,
        factorCode,
        ambiguousCodes: ef.ambiguousCodes || [],
        warning: c.warning,
      });
    }
    if (isUnverified) {
      if (factorCode) {
        unverifiedFactorCodes.add(factorCode);
      }
      unverifiedActivities.push({
        activityId,
        label,
        activityType: act.activityType || 'other',
        scope: c.scope,
        factorCode,
        factorName,
        factorRegion,
        sourceName: factorSourceName,
        sourceUrl: factorSourceUrl,
        verificationStatus: efStatus,
        emissionsKg: Number(val.toFixed(2)),
      });
    }

    const key = `${c.scope}:${act.activityType}:${sub}`;

    if (!hotspotMap.has(key)) {
      hotspotMap.set(key, {
        label,
        activityType: act.activityType || 'other',
        scope: c.scope,
        emissionsKg: 0,
        dataQuality: c.dataQuality,
        factorCode,
        region: factorRegion,
        geographicProxy: isGeographicProxy,
        sourceName: factorSourceName,
        sourceUrl: factorSourceUrl,
        sourceStatus: efStatus,
        verificationStatus: efStatus,
        unverified: isUnverified,
      });
    } else {
      if (isGeographicProxy) hotspotMap.get(key).geographicProxy = true;
      if (isUnverified) {
        hotspotMap.get(key).unverified = true;
        if (efStatus === 'TODO_VERIFY') {
          hotspotMap.get(key).sourceStatus = 'TODO_VERIFY';
          hotspotMap.get(key).verificationStatus = 'TODO_VERIFY';
        }
      }
    }
    hotspotMap.get(key).emissionsKg += val;

    if (act.activityType === 'purchased_material') {
      byMaterial.set(label, (byMaterial.get(label) || 0) + val);
    } else if (act.activityType === 'fuel') {
      byFuel.set(label, (byFuel.get(label) || 0) + val);
    }
  }

  for (const act of scopedVerifiedActs) {
    if (calcActivityIds.has(String(act._id))) continue;
    const sub = act.subType || act.fuelType || act.materialType || act.activityType || 'other';
    const label = sub.replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
    pendingCount += 1;
    excludedRecords.push({
      activityId: String(act._id),
      label,
      status: 'pending_calculation',
      message: 'Verified activity awaiting calculation',
    });
  }

  scope1 = Number(scope1.toFixed(2));
  scope2 = Number(scope2.toFixed(2));
  scope3 = Number(scope3.toFixed(2));
  const total = Number((scope1 + scope2 + scope3).toFixed(2));

  const pct = (part) => (total > 0 ? Number(((part / total) * 100).toFixed(2)) : 0);

  const hotspots = Array.from(hotspotMap.values())
    .map((h) => ({
      ...h,
      emissionsKg: Number(h.emissionsKg.toFixed(2)),
      sharePct: pct(h.emissionsKg),
    }))
    .sort((a, b) => b.emissionsKg - a.emissionsKg);

  let unitsProduced = 0;
  let productionSource = 'none';
  let carbonIntensity = null;

  if (period) {
    const prodInfo = getPeriodProductionInfo(org, period);
    unitsProduced = prodInfo.unitsProduced;
    productionSource = prodInfo.productionSource;
    carbonIntensity = unitsProduced > 0 ? Number((total / unitsProduced).toFixed(4)) : null;
  } else {
    const periods = Array.from(calculatedPeriods);
    if (periods.length > 0) {
      const periodInfos = periods.map((p) => getPeriodProductionInfo(org, p));
      if (periodInfos.some((info) => info.productionSource === 'none' || info.unitsProduced <= 0)) {
        unitsProduced = 0;
        productionSource = 'none';
        carbonIntensity = null;
      } else {
        unitsProduced = periodInfos.reduce((sum, info) => sum + info.unitsProduced, 0);
        productionSource = periodInfos.every((info) => info.productionSource === 'reported')
          ? 'reported'
          : 'capacity_assumed';
        carbonIntensity = unitsProduced > 0 ? Number((total / unitsProduced).toFixed(4)) : null;
      }
    }
  }

  return {
    period: period || (year ? String(year) : 'all'),
    unit: 'kgCO2e',
    scope1,
    scope2,
    scope3,
    total,
    scopeShares: {
      scope1Pct: pct(scope1),
      scope2Pct: pct(scope2),
      scope3Pct: pct(scope3),
    },
    unitsProduced,
    productionSource,
    productionUnit: org?.production?.unit || 'pieces',
    carbonIntensity,
    incompleteCount,
    rejectedCount,
    pendingCount,
    excludedRecords,
    reportingRegion: orgRegion,
    hasGeographicProxies: geographicProxyActivities.length > 0 || hotspots.some((h) => h.geographicProxy),
    geographicProxyActivities,
    hasAmbiguousFactors: ambiguousActivities.length > 0,
    ambiguousActivities,
    hasUnverifiedFactors:
      unverifiedActivities.length > 0 || unverifiedFactorCodes.size > 0 || hotspots.some((h) => h.unverified),
    unverifiedCount: unverifiedActivities.length,
    unverifiedFactorCodes: Array.from(unverifiedFactorCodes),
    unverifiedActivities,
    hotspots,
    byMaterial: Array.from(byMaterial.entries()).map(([name, value]) => ({
      name,
      emissionsKg: Number(value.toFixed(2)),
    })),
    byFuel: Array.from(byFuel.entries()).map(([name, value]) => ({
      name,
      emissionsKg: Number(value.toFixed(2)),
    })),
    method: 'activity_based',
  };
}

module.exports = {
  runCalculations,
  recalculatePeriod,
  recalculatePendingCalculations,
  getSummaryForPeriod,
  getPeriodUnitsProduced,
  getPeriodProductionInfo,
  getLatestPeriod,
  getLatestCalculatedPeriod,
  getPeriodBoundsUtc,
  isFactorValidForPeriod,
  normalizeUnit,
  convertActivityQuantity,
  localCalculateActivity,
};
