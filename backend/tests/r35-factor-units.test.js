const { test } = require('node:test');
const assert = require('node:assert/strict');
process.env.NODE_ENV = 'test';
process.env.USE_IN_MEMORY_DB = 'true';
const Activity = require('../src/models/Activity');
const EmissionFactor = require('../src/models/EmissionFactor');
const { convertActivityQuantity, localCalculateActivity } = require('../src/services/calculationService');

test('fuel mass remains valid and converts to the factor unit', async () => {
  const activity = await Activity.create({ organizationId: 'org', activityType: 'fuel',
    fuelType: 'lpg', quantity: 500, unit: 'g', reportingPeriodKey: '2026-11' });
  assert.equal(activity.unit, 'g');
  assert.equal(convertActivityQuantity(500, 'g', 'kg'), 0.5);
  assert.equal(convertActivityQuantity(2, 'tonne', 'kg'), 2000);
  assert.equal(convertActivityQuantity(2, 'tonne', 'litre'), null);
});

test('missing factor verification is not promoted to verified', async () => {
  const factor = await EmissionFactor.create({ value: 1 });
  assert.equal(factor.verificationStatus, 'TODO_VERIFY');
  const result = localCalculateActivity({ _id: 'a', activityType: 'fuel', fuelType: 'lpg',
    quantity: 500, unit: 'g', reportingPeriodKey: '2026-11' }, [{
    activityType: 'fuel', subType: 'lpg', region: 'India', value: 3,
    expectedActivityUnit: 'kg', scope: 1, reportingYear: 2026,
  }], 'India');
  assert.equal(result.emissionsValue, 1.5);
  assert.equal(result.emissionFactor.unverified, true);
  assert.equal(result.dataQuality, 'estimated');

  const gridMismatch = localCalculateActivity({ _id: 'g', activityType: 'electricity', subType: 'grid',
    quantity: 100, unit: 'kWh', reportingPeriodKey: '2026-11' }, [{
    activityType: 'electricity', subType: 'grid', region: 'Canada', value: 0.2,
    expectedActivityUnit: 'kWh', scope: 2, reportingYear: 2026, verificationStatus: 'verified',
  }], 'India');
  assert.equal(gridMismatch.dataQuality, 'estimated');
  assert.match(gridMismatch.warning, /geography/);
});
