const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');

const Activity = require('../models/Activity');
const EmissionFactor = require('../models/EmissionFactor');
const Organization = require('../models/Organization');
const User = require('../models/User');
const { isDemoModeEnabled } = require('../config/secrets');
const { recalculatePeriod, recalculatePendingCalculations } = require('./calculationService');

async function seedEmissionFactors(customFactors = null) {
  let factors = customFactors;
  if (!factors) {
    const seedPath = path.join(__dirname, '..', '..', '..', 'seed', 'emission-factors.json');
    const raw = fs.readFileSync(seedPath, 'utf-8');
    factors = JSON.parse(raw);
  }

  let insertedCount = 0;
  let updatedCount = 0;

  for (const seedItem of factors) {
    const active = await EmissionFactor.findOne({ code: seedItem.code, status: 'active' })
      .sort({ version: -1 })
      .lean();

    if (!active) {
      const latestAny = await EmissionFactor.findOne({ code: seedItem.code })
        .sort({ version: -1 })
        .lean();
      const nextVersion = latestAny
        ? Math.max(Number(latestAny.version || 1) + 1, Number(seedItem.version || 1))
        : Number(seedItem.version || 1);

      const { _id, ...rest } = seedItem;
      await EmissionFactor.create({
        ...rest,
        version: nextVersion,
        status: 'active',
      });
      insertedCount += 1;
      console.log(`[Seed] Inserted emission factor ${seedItem.code} v${nextVersion}`);
      continue;
    }

    const changes = [];
    if (Number(active.value) !== Number(seedItem.value)) {
      changes.push(`value ${active.value} -> ${seedItem.value}`);
    }
    const activeSource = active.source || {};
    const seedSource = seedItem.source || {};
    if (
      (activeSource.name || '') !== (seedSource.name || '') ||
      (activeSource.url || null) !== (seedSource.url || null) ||
      (activeSource.reference || null) !== (seedSource.reference || null) ||
      (active.sourceStatus || 'verified') !== (seedItem.sourceStatus || 'verified') ||
      (active.verificationStatus || active.sourceStatus || 'verified') !==
        (seedItem.verificationStatus || seedItem.sourceStatus || 'verified') ||
      (active.dataQuality || 'activity_based') !== (seedItem.dataQuality || 'activity_based')
    ) {
      changes.push(`source/quality (${activeSource.name || 'none'} -> ${seedSource.name || 'none'})`);
    }
    if (Number(active.version || 1) !== Number(seedItem.version || 1)) {
      changes.push(`seedVersion ${active.version} -> ${seedItem.version}`);
    }
    if (Number(active.reportingYear || 0) !== Number(seedItem.reportingYear || 0)) {
      changes.push(`reportingYear ${active.reportingYear} -> ${seedItem.reportingYear}`);
    }
    if ((active.region || '') !== (seedItem.region || '')) {
      changes.push(`region ${active.region || 'none'} -> ${seedItem.region || 'none'}`);
    }
    if ((active.name || '') !== (seedItem.name || '')) {
      changes.push(`name ${active.name || 'none'} -> ${seedItem.name || 'none'}`);
    }

    if (changes.length > 0) {
      const nextVersion = Number(active.version || 1) + 1;
      await EmissionFactor.findByIdAndUpdate(active._id, { status: 'superseded' });
      const { _id, ...rest } = seedItem;
      await EmissionFactor.create({
        ...rest,
        version: nextVersion,
        status: 'active',
      });
      updatedCount += 1;
      console.log(
        `[Seed] Superseded ${seedItem.code} v${active.version} -> created v${nextVersion} (${changes.join('; ')})`
      );
    }
  }

  if (insertedCount > 0 || updatedCount > 0) {
    console.log(`[Seed] Emission factors synced: ${insertedCount} inserted, ${updatedCount} versioned`);
  }
}

const DEMO_EMAIL = 'owner@abcmanufacturing.com';
const DEMO_PERIODS = ['2026-09', '2026-10', '2026-11'];

async function seedDemoCompany() {
  const demoEmail = DEMO_EMAIL;
  const existing = await User.findOne({ email: demoEmail });
  if (existing) {
    for (const period of DEMO_PERIODS) {
      await recalculatePeriod(existing.organizationId, period, {
        recalculate: false,
        fallbackToLocal: true,
      });
    }
    return existing;
  }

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

    // November 2026 (Plastic + Packaging seeded; Electricity, Diesel, Steel completed via sample invoices)
    { activityType: 'purchased_material', category: 'purchased_goods', subType: 'plastic', materialType: 'plastic', quantity: 500, unit: 'kg', reportingPeriodKey: '2026-11', cost: { amount: 60000, currency: 'INR' }, supplierName: 'Apex Polymers' },
    { activityType: 'purchased_material', category: 'purchased_goods', subType: 'packaging', materialType: 'packaging', quantity: 250, unit: 'kg', reportingPeriodKey: '2026-11', cost: { amount: 12500, currency: 'INR' }, supplierName: 'Shivalik Packaging' },
  ];

  await Activity.insertMany(
    seedActivities.map((a) => ({
      ...a,
      organizationId: org._id,
      sourceType: 'manual',
      verificationStatus: 'verified',
      createdBy: owner._id,
    }))
  );

  for (const period of DEMO_PERIODS) {
    await recalculatePeriod(org._id, period, {
      recalculate: false,
      fallbackToLocal: true,
    });
  }

  console.log('[Seed] Created demo MSME: ABC Manufacturing Pvt. Ltd. (owner@abcmanufacturing.com / Demo@1234)');
  return owner;
}

async function seedDatabase() {
  await seedEmissionFactors();
  if (isDemoModeEnabled()) {
    await seedDemoCompany();
  }
  await recalculatePendingCalculations({ fallbackToLocal: true });
}

module.exports = { seedDatabase, seedEmissionFactors, seedDemoCompany, DEMO_EMAIL };
