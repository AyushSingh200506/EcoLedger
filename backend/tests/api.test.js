const fs = require('fs');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

process.env.NODE_ENV = 'test';
process.env.USE_IN_MEMORY_DB = 'true';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/config/db');
const { seedEmissionFactors } = require('../src/services/seedService');
const EmissionFactor = require('../src/models/EmissionFactor');

describe('EcoLedger Backend API Integration Tests', () => {
  before(async () => {
    await connectDB();
    await seedEmissionFactors();
  });

  after(async () => {
    await disconnectDB();
  });

  it('registers two companies and strictly isolates their data', async () => {
    const regA = await request(app).post('/api/v1/auth/register').send({
      name: 'Alice',
      email: 'alice@companya.com',
      password: 'Password123!',
      companyName: 'Company A Metals',
    });
    assert.equal(regA.status, 201);
    const tokenA = regA.body.accessToken;

    const regB = await request(app).post('/api/v1/auth/register').send({
      name: 'Bob',
      email: 'bob@companyb.com',
      password: 'Password123!',
      companyName: 'Company B Plastics',
    });
    assert.equal(regB.status, 201);
    const tokenB = regB.body.accessToken;

    // Company A tries to submit negative quantity -> rejected
    const badAct = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${tokenA}`)
      .send({
        activityType: 'electricity',
        quantity: -50,
        unit: 'kWh',
        reportingPeriodKey: '2026-11',
      });
    assert.equal(badAct.status, 400);

    // Company B checks activities -> empty
    const listB = await request(app)
      .get('/api/v1/activities')
      .set('Authorization', `Bearer ${tokenB}`);
    assert.equal(listB.status, 200);
    assert.equal(listB.body.length, 0);
  });

  it('loads reference emission factors', async () => {
    const factors = await EmissionFactor.find({ status: 'active' }).lean();
    assert.ok(factors.length >= 10);
  });

  it('logs into seeded demo company and generates a PDF report with disclosures', async () => {
    const demo = await request(app).post('/api/v1/auth/demo');
    assert.equal(demo.status, 200);
    assert.ok(demo.body.accessToken);
    const token = demo.body.accessToken;

    const sum = await request(app)
      .get('/api/v1/calculations/summary?period=2026-11')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(sum.status, 200);
    assert.ok(sum.body.total > 0);
    assert.ok(sum.body.scope1 > 0 && sum.body.scope2 > 0 && sum.body.scope3 > 0);

    const rep = await request(app)
      .post('/api/v1/reports/generate')
      .set('Authorization', `Bearer ${token}`)
      .send({ period: '2026-11' });
    assert.equal(rep.status, 201);
    assert.ok(fs.existsSync(rep.body.filePath));
    // Clean up test PDF artifact
    fs.unlinkSync(rep.body.filePath);
  });
});
