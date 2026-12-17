const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');

const Activity = require('../models/Activity');
const Calculation = require('../models/Calculation');
const EmissionFactor = require('../models/EmissionFactor');
const Organization = require('../models/Organization');
const Recommendation = require('../models/Recommendation');
const User = require('../models/User');

async function seedEmissionFactors() {
  const count = await EmissionFactor.countDocuments();
  if (count > 0) return;

  const seedPath = path.join(__dirname, '..', '..', '..', 'seed', 'emission-factors.json');
  const raw = fs.readFileSync(seedPath, 'utf-8');
  const factors = JSON.parse(raw);
  await EmissionFactor.insertMany(factors);
  console.log(`[Seed] Inserted ${factors.length} reference emission factors`);
}

async function seedDemoCompany() {
  const demoEmail = 'owner@abcmanufacturing.com';
  const existing = await User.findOne({ email: demoEmail });
  if (existing) return existing;

  const org = await Organization.create({
    name: 'ABC Manufacturing Pvt. Ltd.',
    industry: 'manufacturing',
    address: {
      city: 'Hamirpur',
      state: 'Himachal Pradesh',
      country: 'India',
    },
    companySize: 'small',
    reportingCurrency: 'INR',
    production: {
      productName: 'Precision Auto Metal Components',
      unit: 'pieces',
      monthlyCapacity: 5000,
    },
    monthlyProduction: [
      { period: '2026-09', unitsProduced: 4600 },
      { period: '2026-10', unitsProduced: 4850 },
      { period: '2026-11', unitsProduced: 5000 },
    ],
    electricityProvider: 'HPSEB State Grid',
  });

  const passwordHash = await bcrypt.hash('Demo@1234', 10);
  const owner = await User.create({
    name: 'Ayush Singh',
    email: demoEmail,
    passwordHash,
    role: 'owner',
    organizationId: org._id,
    isVerified: true,
  });

  const factors = await EmissionFactor.find({ status: 'active' }).lean();
  const factorBySub = new Map(factors.map((f) => [`${f.activityType}:${f.subType}`, f]));

  const seedActivities = [
    // September 2026
    { activityType: 'electricity', category: 'purchased_electricity', subType: 'grid', quantity: 4600, unit: 'kWh', reportingPeriodKey: '2026-09', cost: { amount: 38640, currency: 'INR' }, supplierName: 'HPSEB State Grid' },
    { activityType: 'fuel', category: 'stationary_combustion', subType: 'diesel', fuelType: 'diesel', quantity: 420, unit: 'litre', reportingPeriodKey: '2026-09', cost: { amount: 37800, currency: 'INR' }, supplierName: 'HPCL Fuel Depot' },
    { activityType: 'purchased_material', category: 'purchased_goods', subType: 'steel', materialType: 'steel', quantity: 1800, unit: 'kg', reportingPeriodKey: '2026-09', cost: { amount: 122400, currency: 'INR' }, supplierName: 'XYZ Steel Traders' },
    { activityType: 'purchased_material', category: 'purchased_goods', subType: 'plastic', materialType: 'plastic', quantity: 450, unit: 'kg', reportingPeriodKey: '2026-09', cost: { amount: 54000, currency: 'INR' }, supplierName: 'Apex Polymers' },

    // October 2026
    { activityType: 'electricity', category: 'purchased_electricity', subType: 'grid', quantity: 4850, unit: 'kWh', reportingPeriodKey: '2026-10', cost: { amount: 40740, currency: 'INR' }, supplierName: 'HPSEB State Grid' },
    { activityType: 'fuel', category: 'stationary_combustion', subType: 'diesel', fuelType: 'diesel', quantity: 460, unit: 'litre', reportingPeriodKey: '2026-10', cost: { amount: 41400, currency: 'INR' }, supplierName: 'HPCL Fuel Depot' },
    { activityType: 'purchased_material', category: 'purchased_goods', subType: 'steel', materialType: 'steel', quantity: 1950, unit: 'kg', reportingPeriodKey: '2026-10', cost: { amount: 132600, currency: 'INR' }, supplierName: 'XYZ Steel Traders' },
    { activityType: 'purchased_material', category: 'purchased_goods', subType: 'plastic', materialType: 'plastic', quantity: 480, unit: 'kg', reportingPeriodKey: '2026-10', cost: { amount: 57600, currency: 'INR' }, supplierName: 'Apex Polymers' },

    // November 2026 (Primary showcase period from blueprint)
    { activityType: 'electricity', category: 'purchased_electricity', subType: 'grid', quantity: 5000, unit: 'kWh', reportingPeriodKey: '2026-11', cost: { amount: 42000, currency: 'INR' }, supplierName: 'HPSEB State Grid' },
    { activityType: 'fuel', category: 'stationary_combustion', subType: 'diesel', fuelType: 'diesel', quantity: 500, unit: 'litre', reportingPeriodKey: '2026-11', cost: { amount: 45000, currency: 'INR' }, supplierName: 'HPCL Fuel Depot' },
    { activityType: 'purchased_material', category: 'purchased_goods', subType: 'steel', materialType: 'steel', quantity: 2000, unit: 'kg', reportingPeriodKey: '2026-11', cost: { amount: 136000, currency: 'INR' }, supplierName: 'XYZ Steel Traders' },
    { activityType: 'purchased_material', category: 'purchased_goods', subType: 'plastic', materialType: 'plastic', quantity: 500, unit: 'kg', reportingPeriodKey: '2026-11', cost: { amount: 60000, currency: 'INR' }, supplierName: 'Apex Polymers' },
    { activityType: 'purchased_material', category: 'purchased_goods', subType: 'packaging', materialType: 'packaging', quantity: 250, unit: 'kg', reportingPeriodKey: '2026-11', cost: { amount: 12500, currency: 'INR' }, supplierName: 'Shivalik Packaging' },
  ];

  const createdActivities = await Activity.insertMany(
    seedActivities.map((a) => ({
      ...a,
      organizationId: org._id,
      sourceType: 'manual',
      verificationStatus: 'verified',
      createdBy: owner._id,
    }))
  );

  // Pre-seed Calculation records directly so demo works even before first manual recalculate
  const calcDocs = createdActivities.map((act) => {
    const ef = factorBySub.get(`${act.activityType}:${act.subType}`);
    const emissionsVal = ef ? Number((act.quantity * ef.value).toFixed(2)) : 0;
    return {
      organizationId: org._id,
      activityId: act._id,
      status: ef ? 'calculated' : 'incomplete_missing_factor',
      scope: ef ? ef.scope : null,
      activityQuantity: act.quantity,
      activityUnit: act.unit,
      normalizedQuantity: act.quantity,
      normalizedUnit: ef?.expectedActivityUnit || act.unit,
      emissionFactor: ef
        ? {
            factorId: ef._id,
            code: ef.code,
            name: ef.name,
            value: ef.value,
            unit: ef.unit,
            version: ef.version,
            reportingYear: ef.reportingYear,
          }
        : {},
      emissions: { value: emissionsVal, unit: 'kgCO2e' },
      calculationMethod: ef?.scope === 3 ? 'quantity_based_estimate' : 'activity_based',
      dataQuality: ef?.scope === 3 ? 'estimated' : 'activity_based',
      reportingPeriod: act.reportingPeriodKey,
    };
  });
  await Calculation.insertMany(calcDocs);

  // Pre-seed initial prioritized recommendations for Nov 2026
  await Recommendation.insertMany([
    {
      organizationId: org._id,
      code: 'MACHINE_VFD_OPT',
      title: 'Install Variable Frequency Drives (VFDs) & optimize machine idle time',
      category: 'process_optimization',
      problemIdentified: 'High Scope 2 electricity demand (5,000 kWh/mo) driven by motor/compressor loads.',
      description: 'Retrofit VFDs on main air compressors and CNC/lathe motors, and enforce automatic idle shutdown policies.',
      estimatedInvestment: 90000,
      annualCostSavings: 60480,
      annualEmissionReduction: 5155.2,
      paybackMonths: 17.9,
      roiPct: 67.2,
      financialScore: 84.0,
      carbonScore: 68.5,
      feasibilityScore: 84.0,
      priorityScore: 77.8,
      status: 'suggested',
      reportingPeriod: '2026-11',
    },
    {
      organizationId: org._id,
      code: 'LED_RETROFIT',
      title: 'Replace conventional factory lighting with industrial LEDs',
      category: 'energy_efficiency',
      problemIdentified: 'Grid electricity is 5,000 kWh/month with conventional lighting baseload.',
      description: 'Upgrade shop-floor high-bay and assembly fixtures to motion-controlled industrial LEDs.',
      estimatedInvestment: 40000,
      annualCostSavings: 37800,
      annualEmissionReduction: 3222.0,
      paybackMonths: 12.7,
      roiPct: 94.5,
      financialScore: 95.0,
      carbonScore: 43.0,
      feasibilityScore: 95.0,
      priorityScore: 74.2,
      status: 'suggested',
      reportingPeriod: '2026-11',
    },
    {
      organizationId: org._id,
      code: 'RECYCLED_STEEL_SOURCING',
      title: 'Source 40% EAF recycled steel from certified regional suppliers',
      category: 'sustainable_procurement',
      problemIdentified: 'Purchased virgin steel (2,000 kg/mo) is the #1 Scope 3 upstream emission driver.',
      description: 'Qualify Electric Arc Furnace (EAF) recycled steel vendors with EPD certificates to cut embedded material carbon.',
      estimatedInvestment: 30000,
      annualCostSavings: 24000,
      annualEmissionReduction: 11520.0,
      paybackMonths: 15.0,
      roiPct: 80.0,
      financialScore: 80.0,
      carbonScore: 76.0,
      feasibilityScore: 74.0,
      priorityScore: 77.2,
      status: 'suggested',
      reportingPeriod: '2026-11',
    },
    {
      organizationId: org._id,
      code: 'ROOFTOP_SOLAR',
      title: 'Install 15 kWp captive rooftop solar PV system',
      category: 'renewable_energy',
      problemIdentified: 'Grid dependency accounts for 3,580 kg CO2e/month in Scope 2.',
      description: 'Deploy a 15 kWp net-metered rooftop solar array to offset daytime manufacturing electricity consumption.',
      estimatedInvestment: 720000,
      annualCostSavings: 176400,
      annualEmissionReduction: 15036.0,
      paybackMonths: 49.0,
      roiPct: 24.5,
      financialScore: 30.0,
      carbonScore: 100.0,
      feasibilityScore: 62.0,
      priorityScore: 64.4,
      status: 'suggested',
      reportingPeriod: '2026-11',
    },
    {
      organizationId: org._id,
      code: 'DIESEL_GEN_REDUCTION',
      title: 'Reduce diesel generator usage via inverter battery & load scheduling',
      category: 'fuel_switching',
      problemIdentified: 'Stationary diesel combustion consumes 500 L/month (1,340 kg CO2e/mo).',
      description: 'Shift critical outage loads to LFP battery backup and tune DG sets to avoid part-load fuel waste.',
      estimatedInvestment: 80000,
      annualCostSavings: 162000,
      annualEmissionReduction: 4824.0,
      paybackMonths: 5.9,
      roiPct: 202.5,
      financialScore: 100.0,
      carbonScore: 45.0,
      feasibilityScore: 78.0,
      priorityScore: 73.6,
      status: 'suggested',
      reportingPeriod: '2026-11',
    },
  ]);

  console.log('[Seed] Created demo MSME: ABC Manufacturing Pvt. Ltd. (owner@abcmanufacturing.com / Demo@1234)');
  return owner;
}

async function seedDatabase() {
  await seedEmissionFactors();
  await seedDemoCompany();
}

module.exports = { seedDatabase, seedEmissionFactors, seedDemoCompany };
