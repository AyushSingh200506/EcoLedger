// Fictional, bundled static demo dataset and client-side read-only responder.
// No backend API calls, authentication, or real-user data are used.

export const sampleCompany = 'Cedar Forge Precision Works';
export const samplePeriods = ['2026-03', '2026-04', '2026-05'];
export const defaultDemoPeriod = '2026-05';

export const demoUser = {
  _id: 'demo-user-01',
  name: 'Aarav Mehta',
  email: 'demo@cedarforge.example',
  role: 'owner',
  organizationId: 'demo-org-01',
};

export const demoOrganization = {
  _id: 'demo-org-01',
  name: sampleCompany,
  address: {
    city: 'Pune',
    state: 'Maharashtra',
    country: 'India',
  },
  production: {
    productName: 'Precision Machined Flanges',
    unit: 'pieces',
    monthlyCapacity: 5000,
  },
  electricityProvider: 'MSEDCL Industrial Grid',
};

export const demoMembers = [
  { _id: 'demo-user-01', name: 'Aarav Mehta', email: 'demo@cedarforge.example', role: 'owner' },
  { _id: 'demo-user-02', name: 'Priya Nair', email: 'operations@cedarforge.example', role: 'manager' },
  { _id: 'demo-user-03', name: 'Karan Deshmukh', email: 'audit@cedarforge.example', role: 'viewer' },
];

export const demoFactors = [
  {
    _id: 'df-grid',
    code: 'IN_GRID_ELECTRICITY_2026',
    name: 'India Grid Electricity (Location-Based)',
    scope: 2,
    region: 'India',
    value: 0.675,
    unit: 'kgCO2e/kWh',
    dataQuality: 'measured',
    sourceStatus: 'VERIFIED',
    source: {
      name: 'CEA CO2 Baseline Database v21.0',
      reference: 'Table 4.1 (Grid Weighted Average Emission Factor)',
    },
    version: 1,
  },
  {
    _id: 'df-diesel',
    code: 'IN_DIESEL_COMBUSTION_2026',
    name: 'Diesel (DG Set · UK Secondary Proxy)',
    scope: 1,
    region: 'UK',
    value: 2.51,
    unit: 'kgCO2e/litre',
    dataQuality: 'estimated',
    sourceStatus: 'TODO_VERIFY',
    source: {
      name: 'UK DESNZ GHG Conversion Factors (Secondary)',
      reference: 'Liquid Fuels · Diesel (average biofuel blend)',
    },
    version: 1,
  },
  {
    _id: 'df-lpg',
    code: 'IN_LPG_COMBUSTION_2026',
    name: 'LPG (Furnace / Process Heating)',
    scope: 1,
    region: 'Global',
    value: 2.98,
    unit: 'kgCO2e/kg',
    dataQuality: 'estimated',
    sourceStatus: 'TODO_VERIFY',
    source: {
      name: 'EPA / IPCC Secondary Reference (Pending)',
      reference: 'Stationary Combustion · Source verification pending',
    },
    version: 1,
  },
  {
    _id: 'df-steel',
    code: 'MAT_STEEL_VIRGIN_2026',
    name: 'Virgin Steel (BF-BOF Global Avg)',
    scope: 3,
    region: 'Global',
    value: 1.9,
    unit: 'kgCO2e/kg',
    dataQuality: 'estimated',
    sourceStatus: 'TODO_VERIFY',
    source: {
      name: 'Industry Global Average (Pending)',
      reference: 'Crude steel BF-BOF secondary reference',
    },
    version: 1,
  },
  {
    _id: 'df-recycled-steel',
    code: 'MAT_STEEL_RECYCLED_2026',
    name: 'Recycled Steel (EAF)',
    scope: 3,
    region: 'Global',
    value: 0.5,
    unit: 'kgCO2e/kg',
    dataQuality: 'estimated',
    sourceStatus: 'TODO_VERIFY',
    source: {
      name: 'Industry EAF Reference (Pending)',
      reference: 'Electric Arc Furnace scrap route estimate',
    },
    version: 1,
  },
];

const FACTOR_BY_CODE = Object.fromEntries(demoFactors.map((f) => [f.code, f]));

const PERIOD_PRODUCTION = {
  '2026-03': 4400,
  '2026-04': 4700,
  '2026-05': 5000,
};

function makeActivity({
  id,
  period,
  activityType,
  subType,
  fuelType = null,
  materialType = null,
  quantity,
  unit,
  costAmount,
  supplierName,
  sourceType,
  factorCode,
  warning = null,
}) {
  const f = FACTOR_BY_CODE[factorCode];
  const emissions = Math.round(quantity * f.value * 100) / 100;
  const unverified = f.sourceStatus === 'TODO_VERIFY';
  return {
    _id: id,
    activityType,
    subType,
    fuelType,
    materialType,
    quantity,
    unit,
    cost: { amount: costAmount, currency: 'INR' },
    supplierName,
    reportingPeriodKey: period,
    sourceType,
    calculation: {
      status: 'calculated',
      scope: f.scope,
      emissions: { value: emissions, unit: 'kgCO2e' },
      emissionFactor: {
        code: f.code,
        name: f.name,
        value: f.value,
        unit: f.unit,
        version: f.version,
        sourceName: f.source.name,
        sourceStatus: f.sourceStatus,
        verificationStatus: f.sourceStatus,
        unverified,
        region: f.region,
      },
      dataQuality: f.dataQuality,
      warning,
    },
  };
}

export const demoActivitiesByPeriod = {
  '2026-03': [
    makeActivity({
      id: 'demo-act-0301',
      period: '2026-03',
      activityType: 'electricity',
      subType: 'grid',
      quantity: 4200,
      unit: 'kWh',
      costAmount: 38640,
      supplierName: 'MSEDCL Industrial Feeder 4',
      sourceType: 'document',
      factorCode: 'IN_GRID_ELECTRICITY_2026',
    }),
    makeActivity({
      id: 'demo-act-0302',
      period: '2026-03',
      activityType: 'fuel',
      subType: 'diesel',
      fuelType: 'diesel',
      quantity: 360,
      unit: 'litre',
      costAmount: 33480,
      supplierName: 'Sahyadri Fuel Station',
      sourceType: 'document',
      factorCode: 'IN_DIESEL_COMBUSTION_2026',
      warning: 'UK secondary factor used as geographic proxy for India',
    }),
    makeActivity({
      id: 'demo-act-0303',
      period: '2026-03',
      activityType: 'purchased_material',
      subType: 'steel',
      materialType: 'steel',
      quantity: 1400,
      unit: 'kg',
      costAmount: 89600,
      supplierName: 'Deccan Alloys & Forgings',
      sourceType: 'manual',
      factorCode: 'MAT_STEEL_VIRGIN_2026',
    }),
  ],
  '2026-04': [
    makeActivity({
      id: 'demo-act-0401',
      period: '2026-04',
      activityType: 'electricity',
      subType: 'grid',
      quantity: 4500,
      unit: 'kWh',
      costAmount: 41400,
      supplierName: 'MSEDCL Industrial Feeder 4',
      sourceType: 'document',
      factorCode: 'IN_GRID_ELECTRICITY_2026',
    }),
    makeActivity({
      id: 'demo-act-0402',
      period: '2026-04',
      activityType: 'fuel',
      subType: 'diesel',
      fuelType: 'diesel',
      quantity: 380,
      unit: 'litre',
      costAmount: 35340,
      supplierName: 'Sahyadri Fuel Station',
      sourceType: 'document',
      factorCode: 'IN_DIESEL_COMBUSTION_2026',
      warning: 'UK secondary factor used as geographic proxy for India',
    }),
    makeActivity({
      id: 'demo-act-0403',
      period: '2026-04',
      activityType: 'fuel',
      subType: 'lpg',
      fuelType: 'lpg',
      quantity: 120,
      unit: 'kg',
      costAmount: 10920,
      supplierName: 'Western Industrial Gases',
      sourceType: 'manual',
      factorCode: 'IN_LPG_COMBUSTION_2026',
    }),
    makeActivity({
      id: 'demo-act-0404',
      period: '2026-04',
      activityType: 'purchased_material',
      subType: 'steel',
      materialType: 'steel',
      quantity: 1500,
      unit: 'kg',
      costAmount: 96000,
      supplierName: 'Deccan Alloys & Forgings',
      sourceType: 'document',
      factorCode: 'MAT_STEEL_VIRGIN_2026',
    }),
  ],
  '2026-05': [
    makeActivity({
      id: 'demo-act-0501',
      period: '2026-05',
      activityType: 'electricity',
      subType: 'grid',
      quantity: 4800,
      unit: 'kWh',
      costAmount: 44160,
      supplierName: 'MSEDCL Industrial Feeder 4',
      sourceType: 'document',
      factorCode: 'IN_GRID_ELECTRICITY_2026',
    }),
    makeActivity({
      id: 'demo-act-0502',
      period: '2026-05',
      activityType: 'fuel',
      subType: 'diesel',
      fuelType: 'diesel',
      quantity: 400,
      unit: 'litre',
      costAmount: 37200,
      supplierName: 'Sahyadri Fuel Station',
      sourceType: 'document',
      factorCode: 'IN_DIESEL_COMBUSTION_2026',
      warning: 'UK secondary factor used as geographic proxy for India',
    }),
    makeActivity({
      id: 'demo-act-0503',
      period: '2026-05',
      activityType: 'fuel',
      subType: 'lpg',
      fuelType: 'lpg',
      quantity: 150,
      unit: 'kg',
      costAmount: 13650,
      supplierName: 'Western Industrial Gases',
      sourceType: 'manual',
      factorCode: 'IN_LPG_COMBUSTION_2026',
    }),
    makeActivity({
      id: 'demo-act-0504',
      period: '2026-05',
      activityType: 'purchased_material',
      subType: 'steel',
      materialType: 'steel',
      quantity: 1600,
      unit: 'kg',
      costAmount: 102400,
      supplierName: 'Deccan Alloys & Forgings',
      sourceType: 'document',
      factorCode: 'MAT_STEEL_VIRGIN_2026',
    }),
    makeActivity({
      id: 'demo-act-0505',
      period: '2026-05',
      activityType: 'purchased_material',
      subType: 'recycled_steel',
      materialType: 'recycled_steel',
      quantity: 500,
      unit: 'kg',
      costAmount: 29500,
      supplierName: 'Kalyani Secondary Metals',
      sourceType: 'manual',
      factorCode: 'MAT_STEEL_RECYCLED_2026',
    }),
  ],
};

export const demoDocuments = [
  {
    _id: 'demo-doc-01',
    file: { originalName: 'msedcl-bill-may-2026.pdf' },
    documentType: 'electricity_bill',
    extractedData: { quantity: 4800, unit: 'kWh', amount: 44160, confidence: 0.94, extractionMethod: 'deterministic_pdf' },
    processingStatus: 'completed',
    verificationStatus: 'verified',
    isDuplicate: false,
  },
  {
    _id: 'demo-doc-02',
    file: { originalName: 'diesel-dg-invoice-may.pdf' },
    documentType: 'fuel_invoice',
    extractedData: { quantity: 400, unit: 'litre', amount: 37200, confidence: 0.89, extractionMethod: 'deterministic_pdf' },
    processingStatus: 'completed',
    verificationStatus: 'verified',
    isDuplicate: false,
  },
  {
    _id: 'demo-doc-03',
    file: { originalName: 'deccan-steel-lot-412.pdf' },
    documentType: 'raw_material_invoice',
    extractedData: { quantity: 1600, unit: 'kg', amount: 102400, confidence: 0.86, extractionMethod: 'ocr_text' },
    processingStatus: 'completed',
    verificationStatus: 'verified',
    isDuplicate: false,
  },
  {
    _id: 'demo-doc-04',
    file: { originalName: 'draft-packaging-slip.png' },
    documentType: 'raw_material_invoice',
    extractedData: { quantity: 180, unit: 'kg', amount: 8100, confidence: 0.72, extractionMethod: 'ocr_image' },
    processingStatus: 'completed',
    verificationStatus: 'pending_review',
    isDuplicate: false,
  },
];

const RECOMMENDATION_TEMPLATES = [
  {
    id: 'rec-leaks',
    title: 'Seal Compressed-Air Distribution Leaks',
    problemIdentified: 'Base-load grid power remains elevated during idle shift transitions',
    description: 'Ultrasonic leak audit and replacement of worn pneumatic couplers across CNC bay lines.',
    priorityScore: 88,
    estimatedInvestment: 20000,
    annualCostSavings: 55000,
    annualEmissionReduction: 3600,
    paybackMonths: 5,
    roiPct: 275,
    status: 'accepted',
    assumptionsStatus: 'estimated',
    ranges: {
      capex: { p10: 17000, p90: 24000 },
      annualSaving: { p10: 44000, p90: 66000 },
      annualCo2: { p10: 2900, p90: 4300 },
      paybackMonths: { p10: 4, p90: 7 },
    },
    assumptionDetails: [
      { parameter: 'Leak reduction share', low: 10, likely: 15, high: 20, unit: '% air loss', sourceDisplay: 'MSME energy audit heuristic (unverified)' },
    ],
  },
  {
    id: 'rec-steel',
    title: 'Increase Recycled EAF Steel Share to 40%',
    problemIdentified: 'Scope 3 virgin BF-BOF steel contributes 38% of monthly emissions',
    description: 'Shift non-critical flange blanks from virgin BF-BOF billet stock to certified EAF recycled billets.',
    priorityScore: 84,
    estimatedInvestment: 35000,
    annualCostSavings: 42000,
    annualEmissionReduction: 8960,
    paybackMonths: 10,
    roiPct: 120,
    status: 'suggested',
    assumptionsStatus: 'estimated',
    group: 'materials',
    ranges: {
      capex: { p10: 28000, p90: 45000 },
      annualSaving: { p10: 30000, p90: 54000 },
      annualCo2: { p10: 7200, p90: 10800 },
      paybackMonths: { p10: 8, p90: 16 },
    },
    assumptionDetails: [
      { parameter: 'Virgin vs EAF EF delta', low: 1.1, likely: 1.4, high: 1.7, unit: 'kgCO2e/kg', sourceDisplay: 'Secondary factor difference (TODO_VERIFY)' },
    ],
  },
  {
    id: 'rec-vfd',
    title: 'Install VFD Controllers on Air Compressors',
    problemIdentified: 'Grid electricity accounts for over 40% of facility emissions',
    description: 'Retrofit variable-frequency drives on two 25 HP screw compressors to match machining load.',
    priorityScore: 76,
    estimatedInvestment: 45000,
    annualCostSavings: 38000,
    annualEmissionReduction: 2850,
    paybackMonths: 14,
    roiPct: 84,
    status: 'suggested',
    assumptionsStatus: 'estimated',
    ranges: {
      capex: { p10: 40000, p90: 52000 },
      annualSaving: { p10: 31000, p90: 45000 },
      annualCo2: { p10: 2300, p90: 3400 },
      paybackMonths: { p10: 11, p90: 19 },
    },
    assumptionDetails: [
      { parameter: 'Part-load kWh reduction', low: 14, likely: 19, high: 24, unit: '%', sourceDisplay: 'Manufacturer retrofit benchmark (unverified)' },
    ],
  },
  {
    id: 'rec-solar',
    title: 'Deploy 20 kWp Captive Rooftop Solar',
    problemIdentified: 'Daytime machining shifts draw peak grid power at 0.675 kgCO2e/kWh',
    description: 'Install net-metered rooftop PV array over Shed A to offset daytime feeder draw and DG runtime.',
    priorityScore: 74,
    estimatedInvestment: 150000,
    annualCostSavings: 72000,
    annualEmissionReduction: 14200,
    paybackMonths: 25,
    roiPct: 48,
    status: 'suggested',
    assumptionsStatus: 'estimated',
    ranges: {
      capex: { p10: 135000, p90: 170000 },
      annualSaving: { p10: 61000, p90: 84000 },
      annualCo2: { p10: 12100, p90: 16200 },
      paybackMonths: { p10: 21, p90: 31 },
    },
    assumptionDetails: [
      { parameter: 'Annual solar yield (Pune)', low: 1300, likely: 1450, high: 1580, unit: 'kWh/kWp/yr', sourceDisplay: 'CEA regional irradiance estimate (unverified)' },
    ],
  },
];

export const demoInvestments = [
  {
    _id: 'demo-inv-01',
    title: 'Seal Compressed-Air Distribution Leaks',
    actualInvestment: 20000,
    expectedAnnualSavings: 55000,
    status: 'accepted',
  },
];

function activityLabel(act) {
  return (act.subType || act.activityType || '').replace(/_/g, ' ');
}

export function getDemoSummary(period) {
  const activities = demoActivitiesByPeriod[period] || [];
  let scope1 = 0;
  let scope2 = 0;
  let scope3 = 0;
  const unverifiedActivities = [];
  const geographicProxyActivities = [];
  const seenProxyCodes = new Set();

  for (const act of activities) {
    const val = act.calculation?.emissions?.value || 0;
    const sc = act.calculation?.scope;
    if (sc === 1) scope1 += val;
    else if (sc === 2) scope2 += val;
    else if (sc === 3) scope3 += val;

    const ef = act.calculation?.emissionFactor;
    if (ef?.unverified || ef?.sourceStatus === 'TODO_VERIFY') {
      unverifiedActivities.push({
        label: `${activityLabel(act)} (${act.quantity} ${act.unit})`,
        factorCode: ef.code,
        verificationStatus: ef.sourceStatus,
        emissionsKg: val,
      });
    }
    if (ef?.region && ef.region !== 'India' && ef.region !== 'Global' && !seenProxyCodes.has(ef.code)) {
      seenProxyCodes.add(ef.code);
      geographicProxyActivities.push({
        code: ef.code,
        factorCode: ef.code,
        activity: activityLabel(act),
        label: ef.name,
        factorRegion: ef.region,
        reportingRegion: 'India',
      });
    }
  }

  const total = Math.round((scope1 + scope2 + scope3) * 100) / 100;
  scope1 = Math.round(scope1 * 100) / 100;
  scope2 = Math.round(scope2 * 100) / 100;
  scope3 = Math.round(scope3 * 100) / 100;
  const unitsProduced = PERIOD_PRODUCTION[period] ?? 0;
  const carbonIntensity = unitsProduced > 0 && total > 0 ? Number((total / unitsProduced).toFixed(2)) : null;

  const hotspots = [...activities]
    .sort((a, b) => (b.calculation?.emissions?.value || 0) - (a.calculation?.emissions?.value || 0))
    .map((act) => {
      const emissionsKg = act.calculation?.emissions?.value || 0;
      return {
        label: `${activityLabel(act)} · ${act.supplierName || ''}`.trim(),
        scope: act.calculation?.scope,
        dataQuality: act.calculation?.dataQuality,
        emissionsKg,
        sharePct: total > 0 ? Math.round((emissionsKg / total) * 1000) / 10 : 0,
        unverified: Boolean(act.calculation?.emissionFactor?.unverified),
        verificationStatus: act.calculation?.emissionFactor?.sourceStatus,
      };
    });

  return {
    total,
    totalEmissionsKg: total,
    scope1,
    scope2,
    scope3,
    carbonIntensity,
    unitsProduced,
    productionUnit: demoOrganization.production.unit,
    productionSource: unitsProduced > 0 ? 'reported' : 'none',
    excludedRecords: [],
    incompleteCount: 0,
    rejectedCount: 0,
    hasUnverifiedFactors: unverifiedActivities.length > 0,
    unverifiedCount: unverifiedActivities.length,
    unverifiedActivities,
    hasGeographicProxies: geographicProxyActivities.length > 0,
    geographicProxyActivities,
    hotspots,
  };
}

export function getDemoTrends() {
  return samplePeriods.map((period) => {
    const s = getDemoSummary(period);
    return {
      period,
      scope1: s.scope1,
      scope2: s.scope2,
      scope3: s.scope3,
      totalEmissionsKg: s.total,
      carbonIntensity: s.carbonIntensity,
    };
  });
}

export function getDemoBreakdown(period) {
  const activities = demoActivitiesByPeriod[period] || [];
  const byFuel = activities
    .filter((a) => a.activityType === 'fuel' || a.activityType === 'electricity')
    .map((a) => ({
      name: activityLabel(a),
      emissionsKg: a.calculation?.emissions?.value || 0,
    }));
  const byMaterial = activities
    .filter((a) => a.activityType === 'purchased_material')
    .map((a) => ({
      name: activityLabel(a),
      emissionsKg: a.calculation?.emissions?.value || 0,
    }));
  return { byFuel, byMaterial };
}

export function getDemoIntensity(period) {
  const s = getDemoSummary(period);
  return {
    carbonIntensityKgPerUnit: s.carbonIntensity,
    totalEmissionsKg: s.total,
    unitsProduced: s.unitsProduced,
    productionUnit: s.productionUnit,
    productionSource: s.productionSource,
  };
}

export function getDemoRecommendations(period) {
  const activities = demoActivitiesByPeriod[period] || [];
  if (activities.length === 0) return [];
  return RECOMMENDATION_TEMPLATES.map((rec, idx) => ({
    ...rec,
    _id: `${rec.id}-${period}-${idx}`,
    reportingPeriod: period,
  }));
}

function calcNpv(rec, horizonYears = 7, discountRate = 0.1) {
  let factor = 0;
  for (let y = 1; y <= horizonYears; y += 1) {
    factor += 1 / (1 + discountRate) ** y;
  }
  return Math.round(rec.annualCostSavings * factor - rec.estimatedInvestment);
}

export function simulateDemoPortfolio({ period, budget = 100000, mode = 'max_co2', maxPaybackMonths = 48 }) {
  const recs = getDemoRecommendations(period).filter((r) => r.status !== 'dismissed');
  const eligible = recs.filter(
    (r) => maxPaybackMonths === null || maxPaybackMonths === undefined || r.paybackMonths <= maxPaybackMonths
  );
  const horizonYears = 7;
  const discountRate = 0.1;
  const annuityFactor = 4.87;

  let best = { chosen: [], objective: -Infinity, cost: 0, co2: 0, savings: 0, npv: 0 };
  for (let mask = 0; mask < (1 << eligible.length); mask += 1) {
    const chosen = eligible.filter((_, i) => mask & (1 << i));
    const cost = chosen.reduce((s, r) => s + r.estimatedInvestment, 0);
    if (cost > budget) continue;
    const co2 = chosen.reduce((s, r) => s + r.annualEmissionReduction, 0);
    const savings = chosen.reduce((s, r) => s + r.annualCostSavings, 0);
    const npv = chosen.reduce((s, r) => s + calcNpv(r, horizonYears, discountRate), 0);
    const objective = mode === 'max_npv' ? npv : co2;
    if (objective > best.objective || (objective === best.objective && co2 > best.co2)) {
      best = { chosen, objective, cost, co2, savings, npv };
    }
  }

  const totalLifetimeCo2Tonnes = (best.co2 * horizonYears) / 1000;
  const selectedActions = best.chosen.map((r) => ({
    id: r.id,
    title: r.title,
    group: r.group,
    estimatedInvestment: r.estimatedInvestment,
    marginalCo2Kg: r.annualEmissionReduction,
    marginalNpvInr: calcNpv(r, horizonYears, discountRate),
  }));

  return {
    exact: true,
    totalInvestment: best.cost,
    remainingBudget: Math.max(0, budget - best.cost),
    totalAnnualEmissionReductionKg: best.co2,
    totalAnnualCostSavingsInr: best.savings,
    portfolioPaybackMonths: best.savings > 0 ? Math.round((best.cost / best.savings) * 12) : null,
    npv: best.npv,
    costPerTonneCo2: totalLifetimeCo2Tonnes > 0 ? best.cost / totalLifetimeCo2Tonnes : null,
    selectedActions,
    assumptions: {
      mode,
      maxPaybackMonths: maxPaybackMonths ?? null,
      discountRate,
      horizonYears,
      annuityFactor,
    },
  };
}

export function getDemoFrontier({ period, maxPaybackMonths = 48 }) {
  const recs = getDemoRecommendations(period).filter(
    (r) =>
      r.status !== 'dismissed' &&
      (maxPaybackMonths === null || maxPaybackMonths === undefined || r.paybackMonths <= maxPaybackMonths)
  );
  const bestByCapex = new Map([[0, 0]]);
  for (let mask = 1; mask < (1 << recs.length); mask += 1) {
    const chosen = recs.filter((_, i) => mask & (1 << i));
    const capex = chosen.reduce((s, r) => s + r.estimatedInvestment, 0);
    const co2 = chosen.reduce((s, r) => s + r.annualEmissionReduction, 0);
    const prev = bestByCapex.get(capex) ?? -1;
    if (co2 > prev) bestByCapex.set(capex, co2);
  }
  const points = [];
  let maxCo2 = -1;
  for (const [capex, co2Kg] of [...bestByCapex.entries()].sort((a, b) => a[0] - b[0])) {
    if (co2Kg > maxCo2 || capex === 0) {
      maxCo2 = Math.max(maxCo2, co2Kg);
      points.push({ capex, co2Kg });
    }
  }
  return { points };
}

export function simulateDemoWhatIf({
  period,
  electricityReductionPct = 0,
  dieselReductionPct = 0,
  materialSubstitutionPct = 0,
  solarGenerationKwh = 0,
}) {
  const s = getDemoSummary(period);
  const activities = demoActivitiesByPeriod[period] || [];
  if (activities.length === 0 || s.total <= 0) {
    return {
      baselineTotalKg: 0,
      projectedTotalKg: 0,
      reductionPct: 0,
      annualEmissionReductionKg: 0,
      monthlyCostSavingsInr: 0,
      annualCostSavingsInr: 0,
      baselineIntensity: null,
      projectedIntensity: null,
      usedDefaults: false,
      defaultsUsed: [],
    };
  }

  const elecAct = activities.find((a) => a.activityType === 'electricity');
  const dieselAct = activities.find((a) => a.subType === 'diesel');
  const steelAct = activities.find((a) => a.subType === 'steel');

  const gridEf = FACTOR_BY_CODE.IN_GRID_ELECTRICITY_2026.value;
  const dieselEf = FACTOR_BY_CODE.IN_DIESEL_COMBUSTION_2026.value;
  const virginSteelEf = FACTOR_BY_CODE.MAT_STEEL_VIRGIN_2026.value;
  const recycledSteelEf = FACTOR_BY_CODE.MAT_STEEL_RECYCLED_2026.value;

  const elecKwh = elecAct?.quantity || 0;
  const elecSavingsKwh = elecKwh * (electricityReductionPct / 100) + Math.min(elecKwh, solarGenerationKwh);
  const cappedElecSavingsKwh = Math.min(elecKwh, elecSavingsKwh);
  const elecCo2Cut = cappedElecSavingsKwh * gridEf;
  const elecCostSaved = cappedElecSavingsKwh * 9.2;

  const dieselLitres = dieselAct?.quantity || 0;
  const dieselSavedLitres = dieselLitres * (dieselReductionPct / 100);
  const dieselCo2Cut = dieselSavedLitres * dieselEf;
  const dieselCostSaved = dieselSavedLitres * 93;

  const steelKg = steelAct?.quantity || 0;
  const steelSubKg = steelKg * (materialSubstitutionPct / 100);
  const steelCo2Cut = steelSubKg * Math.max(0, virginSteelEf - recycledSteelEf);
  const steelCostSaved = steelSubKg * 5;

  const monthlyCo2Cut = Math.round((elecCo2Cut + dieselCo2Cut + steelCo2Cut) * 100) / 100;
  const projectedTotalKg = Math.max(0, Math.round((s.total - monthlyCo2Cut) * 100) / 100);
  const reductionPct = s.total > 0 ? Math.round((monthlyCo2Cut / s.total) * 1000) / 10 : 0;
  const monthlyCostSavingsInr = Math.round(elecCostSaved + dieselCostSaved + steelCostSaved);
  const projectedIntensity = s.unitsProduced > 0 ? Number((projectedTotalKg / s.unitsProduced).toFixed(2)) : null;

  return {
    baselineTotalKg: s.total,
    projectedTotalKg,
    reductionPct,
    annualEmissionReductionKg: Math.round(monthlyCo2Cut * 12),
    monthlyCostSavingsInr,
    annualCostSavingsInr: monthlyCostSavingsInr * 12,
    baselineIntensity: s.carbonIntensity,
    projectedIntensity,
    usedDefaults: false,
    defaultsUsed: [],
  };
}

function buildFactorSnapshots(activities) {
  const seen = new Set();
  const snapshots = [];
  for (const act of activities) {
    const ef = act.calculation?.emissionFactor;
    if (!ef || seen.has(ef.code)) continue;
    seen.add(ef.code);
    snapshots.push({
      code: ef.code,
      value: ef.value,
      unit: ef.unit,
      sourceName: ef.sourceName,
      version: ef.version,
      region: ef.region,
      verificationStatus: ef.sourceStatus,
      sourceStatus: ef.sourceStatus,
      unverified: ef.unverified,
    });
  }
  return snapshots;
}

export function getDemoReportPreview(period) {
  const activities = demoActivitiesByPeriod[period] || [];
  if (activities.length === 0) return null;
  const s = getDemoSummary(period);
  const recs = getDemoRecommendations(period);
  const factorSnapshots = buildFactorSnapshots(activities);
  const docCount = activities.filter((a) => a.sourceType === 'document').length;
  const manualCount = activities.filter((a) => a.sourceType === 'manual').length;
  const totalCount = Math.max(1, activities.length);
  const ukFactors = factorSnapshots
    .filter((f) => f.region === 'UK')
    .map((f) => `${f.code} (${f.sourceName})`);

  return {
    reportingPeriod: period,
    organizationName: sampleCompany,
    title: `Supplier Carbon Passport — ${period}`,
    notice: 'Self-reported estimate. Not third-party verified.',
    reportingRegion: 'India',
    summary: {
      total: s.total,
      scope1: s.scope1,
      scope2: s.scope2,
      scope3: s.scope3,
      carbonIntensity: s.carbonIntensity,
      singularUnit: 'piece',
      intensityBasis: `Based on ${s.unitsProduced.toLocaleString()} pieces reported`,
    },
    dataQuality: {
      confirmedInvoiceCount: docCount,
      confirmedInvoiceSharePct: Math.round((docCount / totalCount) * 100),
      manualEntryCount: manualCount,
      manualEntrySharePct: Math.round((manualCount / totalCount) * 100),
      estimatedCount: activities.filter((a) => a.calculation?.dataQuality === 'estimated').length,
      rejectedCount: 0,
      incompleteCount: 0,
    },
    roadmap: {
      items: recs.slice(0, 3).map((r) => ({ id: r.id, title: r.title })),
      disclaimer: 'Indicative savings and reductions are modeled estimates, not audited commitments.',
    },
    ukSecondaryFactors: ukFactors,
    geographicProxyFactors: s.geographicProxyActivities,
    factorSnapshots,
    hasUnverifiedFactors: s.hasUnverifiedFactors,
  };
}

export function getDemoReportsList() {
  const preview = getDemoReportPreview(defaultDemoPeriod);
  return [
    {
      _id: `demo-passport-${defaultDemoPeriod}`,
      title: `Supplier Carbon Passport — ${defaultDemoPeriod}`,
      reportingPeriod: defaultDemoPeriod,
      generatedAt: '2026-05-31T18:15:00.000Z',
      totalEmissions: preview.summary.total,
      scope1Emissions: preview.summary.scope1,
      scope2Emissions: preview.summary.scope2,
      scope3Emissions: preview.summary.scope3,
      disclosures: [
        'Scope 2 Methodology: Location-based grid electricity using Central Electricity Authority (CEA) CO2 Baseline Database v21.0.',
        'Scope 3 Disclosure: Covers purchased virgin and recycled steel billets on a cradle-to-gate secondary average basis.',
        'UK Secondary Factor Warning: Diesel combustion uses UK DESNZ 2026 secondary conversion factors as a geographic proxy for India.',
        'Unverified Factor Warning: One or more Scope 1 and Scope 3 emission factors are marked TODO_VERIFY pending primary source documentation.',
        `Factor Snapshot: ${preview.factorSnapshots.map((f) => `${f.code} v${f.version} (${f.value} ${f.unit}, ${f.sourceName})`).join('; ')}.`,
      ],
      passportData: {
        factorSnapshots: preview.factorSnapshots,
      },
    },
  ];
}

function okResponse(config, data) {
  return Promise.resolve({
    data,
    status: 200,
    statusText: 'OK',
    headers: { 'content-type': 'application/json' },
    config,
  });
}

function readOnlyReject(config, message = 'Demo mode is read-only. Changes and exports require a signed-in account.') {
  return Promise.reject({
    message,
    isDemoReadOnly: true,
    config,
    response: {
      status: 403,
      data: { error: message, isDemoReadOnly: true },
    },
  });
}

export function handleDemoApiRequest(config) {
  const method = String(config?.method || 'get').toUpperCase();
  const rawUrl = String(config?.url || '/');
  const parsed = new URL(rawUrl, 'https://demo.ecoledger.local');
  const path = parsed.pathname.replace(/^\/api\/v1/, '');
  const period = parsed.searchParams.get('period') || defaultDemoPeriod;

  if (method === 'GET') {
    if (path === '/calculations/summary') return okResponse(config, getDemoSummary(period));
    if (path === '/calculations/trends') return okResponse(config, getDemoTrends());
    if (path === '/calculations/breakdown') return okResponse(config, getDemoBreakdown(period));
    if (path === '/calculations/intensity') return okResponse(config, getDemoIntensity(period));
    if (path === '/calculations/factors') return okResponse(config, demoFactors);
    if (path === '/activities') {
      const scope = parsed.searchParams.get('scope');
      let list = demoActivitiesByPeriod[period] || [];
      if (scope) list = list.filter((a) => String(a.calculation?.scope) === String(scope));
      return okResponse(config, list);
    }
    if (path === '/documents') return okResponse(config, demoDocuments);
    if (path === '/recommendations') return okResponse(config, getDemoRecommendations(period));
    if (path === '/recommendations/investments/all') return okResponse(config, demoInvestments);
    if (path === '/reports') return okResponse(config, getDemoReportsList());
    if (path === '/reports/preview') return okResponse(config, getDemoReportPreview(period));
    if (/^\/reports\/[^/]+\/shares$/.test(path)) return okResponse(config, []);
    if (/^\/reports\/[^/]+\/download$/.test(path)) {
      return readOnlyReject(config, 'Demo mode is read-only: PDF downloads are available after signing in.');
    }
    if (path === '/organizations/me/members') return okResponse(config, demoMembers);
  }

  let body = config?.data;
  if (typeof body === 'string') {
    try {
      body = JSON.parse(body);
    } catch {
      body = {};
    }
  }
  body = body || {};

  if (method === 'POST') {
    if (path === '/recommendations/simulate') {
      return okResponse(config, simulateDemoWhatIf({ period: body.period || defaultDemoPeriod, ...body }));
    }
    if (path === '/recommendations/optimize') {
      return okResponse(config, simulateDemoPortfolio({ period: body.period || defaultDemoPeriod, ...body }));
    }
    if (path === '/recommendations/frontier') {
      return okResponse(config, getDemoFrontier({ period: body.period || defaultDemoPeriod, ...body }));
    }
  }

  return readOnlyReject(config);
}

// Legacy compatibility exports retained for reference/tests
export const sampleInvoices = Object.entries(demoActivitiesByPeriod).flatMap(([period, list]) =>
  list.map((a) => ({
    id: a._id,
    period,
    label: activityLabel(a),
    scope: a.calculation?.scope,
    unit: a.unit,
    factor: a.calculation?.emissionFactor?.value,
    quantity: a.quantity,
    cost: a.cost?.amount || 0,
    emissions: a.calculation?.emissions?.value || 0,
  }))
);

export const sampleRecommendations = RECOMMENDATION_TEMPLATES.map((r) => ({
  id: r.id,
  title: r.title,
  cost: r.estimatedInvestment,
  savings: r.annualCostSavings,
  reduction: r.annualEmissionReduction / 1000,
}));

export function samplePortfolio(budget) {
  const res = simulateDemoPortfolio({ period: defaultDemoPeriod, budget, mode: 'max_co2', maxPaybackMonths: 48 });
  return {
    actions: res.selectedActions,
    cost: res.totalInvestment,
    reduction: res.totalAnnualEmissionReductionKg / 1000,
  };
}
