const Activity = require('../models/Activity');
const Calculation = require('../models/Calculation');
const EmissionFactor = require('../models/EmissionFactor');
const Organization = require('../models/Organization');
const { callCarbonCalculate } = require('./pythonClient');

function getPeriodUnitsProduced(org, period) {
  if (!org) return 0;
  const entry = (org.monthlyProduction || []).find((m) => m.period === period);
  if (entry && entry.unitsProduced > 0) return entry.unitsProduced;
  return org.production?.monthlyCapacity || 0;
}

async function runCalculations({ organizationId, period, recalculate = false }) {
  const org = await Organization.findById(organizationId);
  if (!org) {
    throw new Error('Organization not found');
  }

  const query = { organizationId, verificationStatus: 'verified' };
  if (period) {
    query.reportingPeriodKey = period;
  }

  const activities = await Activity.find(query).lean();
  const activeFactors = await EmissionFactor.find({ status: 'active' }).lean();

  let targetActivities = activities;
  if (!recalculate) {
    const existingCalcs = await Calculation.find({
      organizationId,
      activityId: { $in: activities.map((a) => a._id) },
      status: 'calculated',
    }).select('activityId').lean();
    const doneIds = new Set(existingCalcs.map((c) => String(c.activityId)));
    targetActivities = activities.filter((a) => !doneIds.has(String(a._id)));
  }

  if (targetActivities.length > 0) {
    const pyPayload = {
      region: org.address?.country || 'India',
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
      emissionFactors: activeFactors.map((f) => ({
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
        reportingYear: f.reportingYear,
        version: f.version,
      })),
    };

    const pyRes = await callCarbonCalculate(pyPayload);

    for (const item of pyRes.results || []) {
      await Calculation.findOneAndUpdate(
        { organizationId, activityId: item.activityId },
        {
          organizationId,
          activityId: item.activityId,
          status: item.status,
          errorMessage: item.errorMessage || null,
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
          reportingPeriod: item.reportingPeriod,
          calculatedAt: new Date(),
        },
        { upsert: true, new: true }
      );
    }
  }

  return getSummaryForPeriod(organizationId, period);
}

async function getSummaryForPeriod(organizationId, period) {
  const org = await Organization.findById(organizationId).lean();
  const match = { organizationId };
  if (period) match.reportingPeriod = period;

  const calcs = await Calculation.find(match).populate('activityId').lean();

  let scope1 = 0;
  let scope2 = 0;
  let scope3 = 0;
  let incompleteCount = 0;
  const hotspotMap = new Map();
  const byMaterial = new Map();
  const byFuel = new Map();

  for (const c of calcs) {
    if (c.status === 'incomplete_missing_factor') {
      incompleteCount += 1;
      continue;
    }
    if (c.status !== 'calculated') continue;

    const val = c.emissions?.value || 0;
    if (c.scope === 1) scope1 += val;
    else if (c.scope === 2) scope2 += val;
    else if (c.scope === 3) scope3 += val;

    const act = c.activityId || {};
    const sub = act.subType || act.fuelType || act.materialType || act.activityType || 'other';
    const label = sub.replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
    const key = `${c.scope}:${act.activityType}:${sub}`;

    if (!hotspotMap.has(key)) {
      hotspotMap.set(key, {
        label,
        activityType: act.activityType || 'other',
        scope: c.scope,
        emissionsKg: 0,
        dataQuality: c.dataQuality,
      });
    }
    hotspotMap.get(key).emissionsKg += val;

    if (act.activityType === 'purchased_material') {
      byMaterial.set(label, (byMaterial.get(label) || 0) + val);
    } else if (act.activityType === 'fuel') {
      byFuel.set(label, (byFuel.get(label) || 0) + val);
    }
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

  const targetPeriod = period || calcs[0]?.reportingPeriod || '2026-11';
  const unitsProduced = getPeriodUnitsProduced(org, targetPeriod);
  const carbonIntensity = unitsProduced > 0 ? Number((total / unitsProduced).toFixed(4)) : null;

  return {
    period: period || 'all',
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
    productionUnit: org?.production?.unit || 'pieces',
    carbonIntensity,
    incompleteCount,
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
  getSummaryForPeriod,
  getPeriodUnitsProduced,
};
