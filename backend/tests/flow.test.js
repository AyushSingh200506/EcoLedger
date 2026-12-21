const fs = require('fs');
const http = require('node:http');
const path = require('path');
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

process.env.NODE_ENV = 'test';
process.env.USE_IN_MEMORY_DB = 'true';
process.env.DISABLE_DB_PERSIST = 'true';
process.env.DEMO_MODE = 'true';
process.env.DISABLE_RATE_LIMIT = 'true';
process.env.INTERNAL_SERVICE_SECRET = 'test-flow-internal-secret-32-chars!!';

const app = require('../src/app');
const { connectDB, disconnectDB } = require('../src/config/db');
const { seedEmissionFactors } = require('../src/services/seedService');
const Activity = require('../src/models/Activity');
const Calculation = require('../src/models/Calculation');
const Organization = require('../src/models/Organization');
const Recommendation = require('../src/models/Recommendation');

function startPythonStub() {
  const seenOptimizePayloads = [];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      if (req.headers['x-internal-secret'] !== process.env.INTERNAL_SERVICE_SECRET) {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ detail: 'Forbidden' }));
        return;
      }

      const raw = Buffer.concat(chunks);
      res.writeHead(200, { 'Content-Type': 'application/json' });

      if (req.url === '/internal/ocr/process') {
        const bodyStr = raw.toString('latin1');
        if (bodyStr.includes('electricity_bill_nov2026.pdf')) {
          res.end(
            JSON.stringify({
              engine: 'pdfplumber',
              rawText: 'HPSEB INDUSTRIAL ELECTRICITY BILL Units Consumed: 5200 kWh Total Amount Payable: Rs. 43,680',
              extractedData: {
                documentType: 'electricity_bill',
                activityType: 'electricity',
                category: 'purchased_electricity',
                subType: 'grid',
                supplierName: 'HPSEB',
                invoiceNumber: 'HPSEB-IND-2026-8841',
                billingMonth: '2026-11',
                quantity: 5200,
                unit: 'kWh',
                amount: 43680,
                confidence: 0.92,
                extractionMethod: 'deterministic_parser',
                warnings: [],
              },
            })
          );
          return;
        }
        if (bodyStr.includes('diesel_invoice_nov2026.pdf')) {
          res.end(
            JSON.stringify({
              engine: 'pdfplumber',
              rawText: 'HPCL INDUSTRIAL FUEL TAX INVOICE High Speed Diesel Quantity: 200 Litres Total Amount: Rs. 18,000',
              extractedData: {
                documentType: 'fuel_invoice',
                activityType: 'fuel',
                category: 'stationary_combustion',
                subType: 'diesel',
                fuelType: 'diesel',
                supplierName: 'HPCL Commercial Fuel Depot',
                invoiceNumber: 'INV-1024',
                billingMonth: '2026-11',
                quantity: 200,
                unit: 'litre',
                amount: 18000,
                confidence: 0.92,
                extractionMethod: 'deterministic_parser',
                warnings: [],
              },
            })
          );
          return;
        }
        if (bodyStr.includes('steel_invoice_nov2026.pdf')) {
          res.end(
            JSON.stringify({
              engine: 'pdfplumber',
              rawText: 'RAW MATERIAL TAX INVOICE Cold Rolled Carbon Steel Sheets Net Weight Quantity: 1500 kg Total Amount: Rs. 1,02,000',
              extractedData: {
                documentType: 'material_invoice',
                activityType: 'purchased_material',
                category: 'purchased_goods',
                subType: 'steel',
                materialType: 'steel',
                supplierName: 'XYZ Steel Traders Pvt. Ltd.',
                invoiceNumber: 'STL-2026-449',
                billingMonth: '2026-11',
                quantity: 1500,
                unit: 'kg',
                amount: 102000,
                confidence: 0.92,
                extractionMethod: 'deterministic_parser',
                warnings: [],
              },
            })
          );
          return;
        }
        res.end(JSON.stringify({ engine: 'unknown', rawText: '', extractedData: { documentType: 'other', warnings: [] } }));
        return;
      }

      const payload = JSON.parse(raw.toString('utf-8'));

      if (req.url === '/internal/carbon/calculate') {
        const factors = payload.emissionFactors || [];
        const results = (payload.activities || []).map((act) => {
          const sub =
            act.subType || act.fuelType || act.materialType || (act.activityType === 'electricity' ? 'grid' : null);
          const ef = factors.find(
            (f) => f.activityType === act.activityType && f.subType === sub
          );
          if (!ef) {
            return {
              activityId: act.activityId,
              status: 'incomplete_missing_factor',
              scope: null,
              normalizedQuantity: null,
              normalizedUnit: null,
              emissionsKg: 0,
              errorMessage: sub ? 'No matching emission factor found' : 'sub-type required',
            };
          }
          let normQty = Number(act.quantity);
          const u = String(act.unit || '').toLowerCase();
          if (u === 'mwh' || u === 'kl' || u === 'tonne' || u === 'tonnes') {
            normQty *= 1000;
          } else if (u === 'g') {
            normQty /= 1000;
          }
          const emissionsVal = Number((normQty * Number(ef.value)).toFixed(2));
          return {
            activityId: act.activityId,
            status: 'calculated',
            scope: ef.scope,
            activityQuantity: act.quantity,
            activityUnit: act.unit,
            normalizedQuantity: normQty,
            normalizedUnit: ef.expectedActivityUnit,
            reportingPeriod: act.reportingPeriod,
            emissionFactor: {
              factorId: ef.factorId,
              code: ef.code,
              name: ef.name,
              value: ef.value,
              unit: ef.unit,
              version: ef.version,
              reportingYear: ef.reportingYear,
              sourceName: ef.sourceName || null,
              sourceUrl: ef.sourceUrl || null,
              sourceReference: ef.sourceReference || null,
              sourceStatus: ef.sourceStatus || 'verified',
              dataQuality: ef.dataQuality || null,
            },
            emissionsValue: emissionsVal,
            emissionsUnit: 'kgCO2e',
            calculationMethod: ef.scope === 3 ? 'quantity_based_estimate' : 'activity_based',
            dataQuality: ef.dataQuality || (ef.scope === 3 ? 'estimated' : 'activity_based'),
          };
        });
        res.end(JSON.stringify({ results, summary: {} }));
        return;
      }

      if (req.url === '/internal/recommendations/optimize') {
        seenOptimizePayloads.push(payload);
        const actions = (payload.actions || []).filter((a) => Number(a.estimatedInvestment) <= Number(payload.budget));
        const chosen = actions.slice(0, 1);
        res.end(
          JSON.stringify({
            budget: payload.budget,
            mode: payload.mode || 'max_co2',
            exact: true,
            totalInvestment: chosen.reduce((s, a) => s + a.estimatedInvestment, 0),
            totalAnnualEmissionReductionKg: chosen.reduce((s, a) => s + a.annualEmissionReduction, 0),
            totalAnnualSavingsInr: chosen.reduce((s, a) => s + a.annualCostSavings, 0),
            selectedIds: chosen.map((a) => a.id),
            selectedActions: chosen.map((a) => ({ id: a.id, title: a.title })),
          })
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });
  });

  return { server, seenOptimizePayloads };
}

describe('EcoLedger End-to-End Regression Flow Tests', () => {
  const uploadsToClean = [];
  let pyServer;
  let seenOptimizePayloads;
  let prevPyUrl;

  before(async () => {
    await connectDB();
    await seedEmissionFactors();
    const stub = startPythonStub();
    pyServer = stub.server;
    seenOptimizePayloads = stub.seenOptimizePayloads;
    await new Promise((resolve) => pyServer.listen(0, '127.0.0.1', resolve));
    prevPyUrl = process.env.PYTHON_SERVICE_URL;
    process.env.PYTHON_SERVICE_URL = `http://127.0.0.1:${pyServer.address().port}`;
  });

  after(async () => {
    for (const key of uploadsToClean) {
      const p = path.join(__dirname, '..', 'uploads', key);
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
    if (prevPyUrl === undefined) delete process.env.PYTHON_SERVICE_URL;
    else process.env.PYTHON_SERVICE_URL = prevPyUrl;
    if (pyServer) {
      await new Promise((resolve) => pyServer.close(resolve));
    }
    await disconnectDB();
  });

  it('full invoice flow: demo 1785 kg -> upload/process/confirm 3 sample PDFs -> 8602.31 kg -> duplicate blocked with 409', async () => {
    const demo = await request(app).post('/api/v1/auth/demo');
    assert.equal(demo.status, 200);
    const token = demo.body.accessToken;

    const initial = await request(app)
      .get('/api/v1/calculations/summary?period=2026-11')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(initial.status, 200);
    assert.equal(initial.body.total, 1785);

    const sampleDir = path.join(__dirname, '..', '..', 'seed', 'sample_invoices');
    const files = [
      'electricity_bill_nov2026.pdf',
      'diesel_invoice_nov2026.pdf',
      'steel_invoice_nov2026.pdf',
    ];

    for (const filename of files) {
      const filePath = path.join(sampleDir, filename);
      const upRes = await request(app)
        .post('/api/v1/documents/upload')
        .set('Authorization', `Bearer ${token}`)
        .attach('file', filePath);
      assert.equal(upRes.status, 201);
      assert.equal(upRes.body.isDuplicate, false);
      uploadsToClean.push(upRes.body.file.storageKey);

      const procRes = await request(app)
        .post(`/api/v1/documents/${upRes.body._id}/process`)
        .set('Authorization', `Bearer ${token}`);
      assert.equal(procRes.status, 200);
      assert.equal(procRes.body.processingStatus, 'completed');

      const ex = procRes.body.extractedData;
      const confRes = await request(app)
        .patch(`/api/v1/documents/${upRes.body._id}/confirm`)
        .set('Authorization', `Bearer ${token}`)
        .send({
          activityType: ex.activityType,
          subType: ex.subType,
          fuelType: ex.fuelType,
          materialType: ex.materialType,
          quantity: ex.quantity,
          unit: ex.unit,
          reportingPeriodKey: ex.billingMonth,
          amount: ex.amount,
          supplierName: ex.supplierName,
          invoiceNumber: ex.invoiceNumber,
        });
      assert.equal(confRes.status, 200);
    }

    const completed = await request(app)
      .get('/api/v1/calculations/summary?period=2026-11')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(completed.status, 200);
    // With Prompt 2 authoritative CEA v22.0 (0.675) and UK DESNZ/DEFRA 2026 (2.66155):
    // plastic 1550 + packaging 235 + electricity 3510 + diesel 532.31 + steel 2775 = 8602.31 kg CO2e
    assert.equal(completed.body.scope1, 532.31);
    assert.equal(completed.body.scope2, 3510);
    assert.equal(completed.body.scope3, 4560);
    assert.equal(completed.body.total, 8602.31);

    const hotspotMap = new Map(completed.body.hotspots.map((h) => [h.label, h.emissionsKg]));
    assert.equal(hotspotMap.get('Grid'), 3510);
    assert.equal(hotspotMap.get('Diesel'), 532.31);
    assert.equal(hotspotMap.get('Steel'), 2775);
    assert.equal(hotspotMap.get('Plastic'), 1550);
    assert.equal(hotspotMap.get('Packaging'), 235);

    // Re-uploading the same diesel invoice triggers isDuplicate and 409 on confirm
    const dupUp = await request(app)
      .post('/api/v1/documents/upload')
      .set('Authorization', `Bearer ${token}`)
      .attach('file', path.join(sampleDir, 'diesel_invoice_nov2026.pdf'));
    assert.equal(dupUp.status, 201);
    assert.equal(dupUp.body.isDuplicate, true);
    uploadsToClean.push(dupUp.body.file.storageKey);

    const dupConf = await request(app)
      .patch(`/api/v1/documents/${dupUp.body._id}/confirm`)
      .set('Authorization', `Bearer ${token}`)
      .send({
        activityType: 'fuel',
        subType: 'diesel',
        fuelType: 'diesel',
        quantity: 200,
        unit: 'litre',
        reportingPeriodKey: '2026-11',
      });
    assert.equal(dupConf.status, 409);
  });

  it('silent-drop regression: rejects incompatible diesel kWh entry and surfaces rejectedCount in summary', async () => {
    const reg = await request(app).post('/api/v1/auth/register').send({
      name: 'Drop Checker',
      email: 'dropcheck@example.com',
      password: 'Password123!',
      companyName: 'Drop Check Pvt Ltd',
    });
    assert.equal(reg.status, 201);
    const token = reg.body.accessToken;
    const orgId = reg.body.organization._id;
    const userId = reg.body.user.id;

    // Entry-time rejection on incompatible unit
    const badCreate = await request(app)
      .post('/api/v1/activities')
      .set('Authorization', `Bearer ${token}`)
      .send({
        activityType: 'fuel',
        subType: 'diesel',
        fuelType: 'diesel',
        quantity: 100,
        unit: 'kWh',
        reportingPeriodKey: '2026-11',
      });
    assert.equal(badCreate.status, 400);

    // Persisted rejected calculation surfaces via summary
    const act = await Activity.create({
      organizationId: orgId,
      activityType: 'fuel',
      category: 'stationary_combustion',
      subType: 'diesel',
      fuelType: 'diesel',
      quantity: 100,
      unit: 'litre',
      reportingPeriodKey: '2026-11',
      createdBy: userId,
    });
    await Calculation.create({
      organizationId: orgId,
      activityId: act._id,
      status: 'rejected_invalid_input',
      errorMessage: "Incompatible unit 'kWh' for fuel.",
      activityQuantity: 100,
      activityUnit: 'kWh',
      emissions: { value: 0, unit: 'kgCO2e' },
      reportingPeriod: '2026-11',
    });

    const summary = await request(app)
      .get('/api/v1/calculations/summary?period=2026-11')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(summary.status, 200);
    assert.equal(summary.body.rejectedCount, 1);
    assert.equal(summary.body.excludedRecords.length, 1);
    assert.equal(summary.body.excludedRecords[0].status, 'rejected_invalid_input');
  });

  it('all-period intensity regression: divides total emissions across two periods by summed units', async () => {
    const reg = await request(app).post('/api/v1/auth/register').send({
      name: 'Multi Period',
      email: 'multiperiod@example.com',
      password: 'Password123!',
      companyName: 'Multi Period Ltd',
    });
    assert.equal(reg.status, 201);
    const token = reg.body.accessToken;
    const orgId = reg.body.organization._id;
    const userId = reg.body.user.id;

    await Organization.findByIdAndUpdate(orgId, {
      monthlyProduction: [
        { period: '2026-09', unitsProduced: 1000 },
        { period: '2026-10', unitsProduced: 3000 },
      ],
    });

    const a1 = await Activity.create({
      organizationId: orgId,
      activityType: 'electricity',
      category: 'purchased_electricity',
      subType: 'grid',
      quantity: 2000,
      unit: 'kWh',
      reportingPeriodKey: '2026-09',
      createdBy: userId,
    });
    const a2 = await Activity.create({
      organizationId: orgId,
      activityType: 'electricity',
      category: 'purchased_electricity',
      subType: 'grid',
      quantity: 4000,
      unit: 'kWh',
      reportingPeriodKey: '2026-10',
      createdBy: userId,
    });
    await Calculation.insertMany([
      {
        organizationId: orgId,
        activityId: a1._id,
        status: 'calculated',
        scope: 2,
        activityQuantity: 2000,
        activityUnit: 'kWh',
        emissions: { value: 2000, unit: 'kgCO2e' },
        reportingPeriod: '2026-09',
      },
      {
        organizationId: orgId,
        activityId: a2._id,
        status: 'calculated',
        scope: 2,
        activityQuantity: 4000,
        activityUnit: 'kWh',
        emissions: { value: 6000, unit: 'kgCO2e' },
        reportingPeriod: '2026-10',
      },
    ]);

    const summary = await request(app)
      .get('/api/v1/calculations/summary')
      .set('Authorization', `Bearer ${token}`);
    assert.equal(summary.status, 200);
    assert.equal(summary.body.total, 8000);
    assert.equal(summary.body.unitsProduced, 4000);
    assert.equal(summary.body.productionSource, 'reported');
    assert.equal(summary.body.carbonIntensity, 2);
  });

  it('lifecycle regression: implemented and dismissed actions and older periods are excluded from /optimize', async () => {
    const reg = await request(app).post('/api/v1/auth/register').send({
      name: 'Lifecycle Tester',
      email: 'lifecycle@example.com',
      password: 'Password123!',
      companyName: 'Lifecycle Pvt Ltd',
    });
    assert.equal(reg.status, 201);
    const token = reg.body.accessToken;
    const orgId = reg.body.organization._id;

    const oldRec = await Recommendation.create({
      organizationId: orgId,
      code: 'OLD_ACTION',
      title: 'Old Oct Measure',
      category: 'energy_efficiency',
      estimatedInvestment: 10000,
      annualCostSavings: 8000,
      annualEmissionReduction: 5000,
      paybackMonths: 15,
      priorityScore: 95,
      status: 'suggested',
      reportingPeriod: '2026-10',
    });
    const implRec = await Recommendation.create({
      organizationId: orgId,
      code: 'IMPL_ACTION',
      title: 'Already Implemented',
      category: 'energy_efficiency',
      estimatedInvestment: 15000,
      annualCostSavings: 10000,
      annualEmissionReduction: 4000,
      paybackMonths: 18,
      priorityScore: 92,
      status: 'suggested',
      reportingPeriod: '2026-11',
    });
    const dismRec = await Recommendation.create({
      organizationId: orgId,
      code: 'DISM_ACTION',
      title: 'Dismissed Measure',
      category: 'energy_efficiency',
      estimatedInvestment: 12000,
      annualCostSavings: 9000,
      annualEmissionReduction: 3500,
      paybackMonths: 16,
      priorityScore: 90,
      status: 'suggested',
      reportingPeriod: '2026-11',
    });
    const activeRec = await Recommendation.create({
      organizationId: orgId,
      code: 'ACTIVE_ACTION',
      title: 'Eligible Nov Measure',
      category: 'energy_efficiency',
      estimatedInvestment: 20000,
      annualCostSavings: 12000,
      annualEmissionReduction: 2000,
      paybackMonths: 20,
      priorityScore: 80,
      status: 'suggested',
      reportingPeriod: '2026-11',
    });

    await request(app)
      .patch(`/api/v1/recommendations/${implRec._id}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'implemented' });
    await request(app)
      .patch(`/api/v1/recommendations/${dismRec._id}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'dismissed' });

    const beforeCount = seenOptimizePayloads.length;
    const optRes = await request(app)
      .post('/api/v1/recommendations/optimize')
      .set('Authorization', `Bearer ${token}`)
      .send({ budget: 100000 });
    assert.equal(optRes.status, 200);
    assert.equal(seenOptimizePayloads.length, beforeCount + 1);

    const sentIds = seenOptimizePayloads[seenOptimizePayloads.length - 1].actions.map((a) => a.id);
    assert.deepEqual(sentIds, [String(activeRec._id)]);
    assert.ok(!sentIds.includes(String(oldRec._id)));
    assert.ok(!sentIds.includes(String(implRec._id)));
    assert.ok(!sentIds.includes(String(dismRec._id)));
  });
});
