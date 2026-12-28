const fs = require('fs');
const path = require('path');
const { randomBytes } = require('crypto');
const bcrypt = require('bcryptjs');

const Activity = require('../models/Activity');
const EmissionFactor = require('../models/EmissionFactor');
const Organization = require('../models/Organization');
const User = require('../models/User');
const { isDemoModeEnabled } = require('../config/secrets');
const { recalculatePeriod, recalculatePendingCalculations } = require('./calculationService');

function factorRecoveryError(code, cause) {
  const err = new Error(`Emission factor replacement needs recovery for ${code}`, { cause });
  err.code = 'FACTOR_REPLACEMENT_RECOVERY_REQUIRED';
  return err;
}

async function replaceActiveFactor(active, candidatePayload) {
  // Reserve the identity before writing so an acknowledged-lost insert can be found.
  const candidate = { ...candidatePayload, _id: randomBytes(12).toString('hex') };
  let superseded;
  try {
    superseded = await EmissionFactor.findOneAndUpdate(
      { _id: active._id, code: active.code, status: 'active' },
      { $set: { status: 'superseded' } }
    );
  } catch (err) {
    throw factorRecoveryError(active.code, err);
  }
  if (!superseded) throw factorRecoveryError(active.code, new Error('Active version changed'));

  try {
    await EmissionFactor.create(candidate);
  } catch (createError) {
    let successor;
    try {
      successor = await EmissionFactor.findOne({
        _id: candidate._id, code: candidate.code, version: candidate.version,
      }).lean();
      if (successor) return;
      const otherActive = await EmissionFactor.findOne({ code: active.code, status: 'active' }).lean();
      if (otherActive) throw new Error('Another active version exists');
      const restored = await EmissionFactor.findOneAndUpdate(
        { _id: active._id, code: active.code, status: 'superseded' },
        { $set: { status: 'active' } }
      );
      if (!restored) throw new Error('Previous version could not be restored');
    } catch (recoveryError) {
      throw factorRecoveryError(active.code, new AggregateError([createError, recoveryError], 'Factor recovery failed'));
    }
    throw createError;
  }
}

async function seedEmissionFactors(customFactors = null) {
  if (process.env.NODE_ENV !== 'test') throw new Error('Use the explicit versioned factor deployment command.');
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

    const normDate = (d) => (d ? new Date(d).toISOString() : null);
    const changes = [];
    if (Number(active.value) !== Number(seedItem.value)) {
      changes.push(`value ${active.value} -> ${seedItem.value}`);
    }
    if (
      (active.unit || '') !== (seedItem.unit || '') ||
      (active.expectedActivityUnit || '') !== (seedItem.expectedActivityUnit || '')
    ) {
      changes.push(
        `unit ${active.unit || 'none'}/${active.expectedActivityUnit || 'none'} -> ${seedItem.unit || 'none'}/${seedItem.expectedActivityUnit || 'none'}`
      );
    }
    const activeSource = active.source || {};
    const seedSource = seedItem.source || {};
    if (
      (activeSource.name || '') !== (seedSource.name || '') ||
      (activeSource.url || null) !== (seedSource.url || null) ||
      (activeSource.reference || null) !== (seedSource.reference || null)
    ) {
      changes.push(`source (${activeSource.name || 'none'} -> ${seedSource.name || 'none'})`);
    }
    if ((active.region || '') !== (seedItem.region || '')) {
      changes.push(`region ${active.region || 'none'} -> ${seedItem.region || 'none'}`);
    }
    if ((active.verificationStatus || active.sourceStatus || 'TODO_VERIFY') !== (seedItem.verificationStatus || seedItem.sourceStatus || 'TODO_VERIFY')) {
      changes.push(`verificationStatus ${active.verificationStatus} -> ${seedItem.verificationStatus || seedItem.sourceStatus}`);
    }
    if ((active.sourceStatus || active.verificationStatus || 'TODO_VERIFY') !== (seedItem.sourceStatus || seedItem.verificationStatus || 'TODO_VERIFY')) {
      changes.push(`sourceStatus ${active.sourceStatus} -> ${seedItem.sourceStatus || seedItem.verificationStatus}`);
    }
    if ((active.dataQuality || 'activity_based') !== (seedItem.dataQuality || 'activity_based')) {
      changes.push(`dataQuality ${active.dataQuality} -> ${seedItem.dataQuality}`);
    }
    if (normDate(active.validFrom) !== normDate(seedItem.validFrom)) {
      changes.push(`validFrom ${normDate(active.validFrom)} -> ${normDate(seedItem.validFrom)}`);
    }
    if (normDate(active.validTo) !== normDate(seedItem.validTo)) {
      changes.push(`validTo ${normDate(active.validTo)} -> ${normDate(seedItem.validTo)}`);
    }
    if (Number(active.scope) !== Number(seedItem.scope)) {
      changes.push(`scope ${active.scope} -> ${seedItem.scope}`);
    }
    if (String(active.subType || '').toLowerCase() !== String(seedItem.subType || '').toLowerCase()) {
      changes.push(`subType ${active.subType} -> ${seedItem.subType}`);
    }

    if (changes.length > 0) {
      const nextVersion = Number(active.version || 1) + 1;
      const { _id, ...rest } = seedItem;
      const candidatePayload = {
        ...rest,
        version: nextVersion,
        status: 'active',
      };
      if (typeof EmissionFactor.validatorFn === 'function') {
        EmissionFactor.validatorFn({ ...candidatePayload });
      } else {
        await new EmissionFactor(candidatePayload).validate();
      }
      await replaceActiveFactor(active, candidatePayload);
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

const { DEMO_EMAIL, recordTestDemo } = require('./demoIdentity');
const DEMO_PERIODS = ['2026-09', '2026-10', '2026-11'];

async function seedDemoCompany({ session = null, skipCalculations = false } = {}) {
  if (!['development', 'test'].includes(process.env.NODE_ENV)) throw new Error('Demo initialization is development-only.');
  if (process.env.NODE_ENV === 'development' && (!session || !skipCalculations)) {
    throw new Error('Use the explicit transactional demo command.');
  }
  const inSession = query => session ? query.session(session) : query;
  const demoEmail = DEMO_EMAIL;
  const existing = await inSession(User.findOne({ email: demoEmail }));
  if (existing) {
    for (const period of skipCalculations ? [] : DEMO_PERIODS) {
      await recalculatePeriod(existing.organizationId, period, {
        recalculate: false,
        fallbackToLocal: true,
      });
    }
    return existing;
  }

  const orgData = {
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
  };
  const org = session ? (await Organization.create([orgData], { session }))[0] : await Organization.create(orgData);

  const passwordHash = await bcrypt.hash('Demo@1234', 10);
  const ownerData = {
    name: 'Ayush Singh',
    email: demoEmail,
    passwordHash,
    role: 'owner',
    organizationId: org._id,
    isVerified: true,
  };
  const owner = session ? (await User.create([ownerData], { session }))[0] : await User.create(ownerData);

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
    })), session ? { session } : {}
  );

  for (const period of skipCalculations ? [] : DEMO_PERIODS) {
    await recalculatePeriod(org._id, period, {
      recalculate: false,
      fallbackToLocal: true,
    });
  }

  if (process.env.NODE_ENV === 'test' && !session) await recordTestDemo(owner);
  return owner;
}

async function seedDatabase() {
  if (process.env.NODE_ENV !== 'test') throw new Error('Use explicit business-data initialization commands.');
  await seedEmissionFactors();
  if (isDemoModeEnabled()) {
    await seedDemoCompany();
  }
  await recalculatePendingCalculations({ fallbackToLocal: true });
}

module.exports = { seedDatabase, seedEmissionFactors, seedDemoCompany, DEMO_EMAIL };
