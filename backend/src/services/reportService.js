const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');

const Calculation = require('../models/Calculation');
const Organization = require('../models/Organization');
const Recommendation = require('../models/Recommendation');
const Report = require('../models/Report');
const { getSummaryForPeriod } = require('./calculationService');

const REPORTS_DIR = path.join(__dirname, '..', '..', 'generated_reports');
if (!fs.existsSync(REPORTS_DIR)) {
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
}

async function generateCarbonReportPdf({ organizationId, userId, period }) {
  const org = await Organization.findById(organizationId).lean();
  if (!org) throw new Error('Organization not found');

  const summary = await getSummaryForPeriod(organizationId, period);
  const calcs = await Calculation.find({ organizationId, reportingPeriod: period })
    .populate('activityId')
    .lean();
  const recommendations = await Recommendation.find({
    organizationId,
    status: { $ne: 'dismissed' },
  })
    .sort({ priorityScore: -1 })
    .limit(5)
    .lean();

  // Build transparent disclosures
  const disclosures = [];
  if (summary.scope3 === 0) {
    disclosures.push('Scope 3 Disclosure: No Scope 3 purchased material records were verified for this period; Scope 3 is reported as 0 kgCO2e (incomplete).');
  } else {
    disclosures.push('Scope 3 Disclosure: Purchased goods emissions are quantity-based estimates using secondary industry-average emission factors.');
  }
  if (summary.incompleteCount > 0) {
    disclosures.push(`Incomplete Records: ${summary.incompleteCount} activity record(s) lacked a matching emission factor and were excluded rather than defaulted to zero.`);
  }
  disclosures.push('Scope 2 Methodology: Location-based grid emission accounting applied per GHG Protocol.');

  const filename = `ecoledger-report-${org.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${period}-${Date.now()}.pdf`;
  const filePath = path.join(REPORTS_DIR, filename);

  await new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 48, size: 'A4' });
    const stream = fs.createWriteStream(filePath);
    doc.pipe(stream);

    // Header
    doc.fillColor('#064e3b').fontSize(20).font('Helvetica-Bold').text('EcoLedger Carbon Footprint Report');
    doc.moveDown(0.3);
    doc.fillColor('#475569').fontSize(10).font('Helvetica').text(`Generated on ${new Date().toISOString().slice(0, 10)} | Reporting Period: ${period}`);
    doc.moveTo(48, doc.y + 8).lineTo(547, doc.y + 8).strokeColor('#cbd5e1').stroke();
    doc.moveDown(1.2);

    // Company Info
    doc.fillColor('#0f172a').fontSize(13).font('Helvetica-Bold').text('1. Organization Overview');
    doc.moveDown(0.4);
    doc.fontSize(10).font('Helvetica').fillColor('#334155');
    doc.text(`Company Name: ${org.name}`);
    doc.text(`Industry: ${org.industry} (${org.companySize} MSME)`);
    doc.text(`Location: ${[org.address?.city, org.address?.state, org.address?.country].filter(Boolean).join(', ')}`);
    doc.text(`Primary Product: ${org.production?.productName || 'Manufactured Goods'} (${summary.unitsProduced} ${summary.productionUnit} produced)`);
    doc.moveDown(1);

    // Summary KPIs
    doc.fillColor('#0f172a').fontSize(13).font('Helvetica-Bold').text('2. Greenhouse Gas Inventory Summary');
    doc.moveDown(0.4);
    doc.fontSize(10).font('Helvetica').fillColor('#1e293b');
    doc.text(`Total GHG Emissions: ${summary.total.toLocaleString()} kg CO2e (${(summary.total / 1000).toFixed(2)} tonnes CO2e)`);
    doc.text(`Scope 1 (Direct Fuel Combustion): ${summary.scope1.toLocaleString()} kg CO2e (${summary.scopeShares.scope1Pct}%)`);
    doc.text(`Scope 2 (Purchased Grid Electricity): ${summary.scope2.toLocaleString()} kg CO2e (${summary.scopeShares.scope2Pct}%)`);
    doc.text(`Scope 3 (Purchased Materials - Estimated): ${summary.scope3.toLocaleString()} kg CO2e (${summary.scopeShares.scope3Pct}%)`);
    if (summary.carbonIntensity !== null) {
      doc.text(`Carbon Intensity: ${summary.carbonIntensity} kg CO2e per ${summary.productionUnit}`);
    }
    doc.moveDown(1);

    // Emission Factors & Activity Ledger
    doc.fillColor('#0f172a').fontSize(13).font('Helvetica-Bold').text('3. Activity & Emission Factor Snapshot');
    doc.moveDown(0.4);
    doc.fontSize(9).font('Helvetica').fillColor('#334155');
    if (calcs.length === 0) {
      doc.text('No calculated activities recorded for this period.');
    } else {
      for (const c of calcs) {
        const act = c.activityId || {};
        const ef = c.emissionFactor || {};
        const name = (act.subType || act.activityType || 'Activity').toUpperCase();
        if (c.status === 'calculated') {
          doc.text(
            `• [Scope ${c.scope}] ${name}: ${c.activityQuantity} ${c.activityUnit} × ${ef.value} ${ef.unit} (v${ef.version || 1}) = ${c.emissions?.value} kg CO2e [${c.dataQuality}]`
          );
        } else {
          doc.text(`• [INCOMPLETE] ${name}: ${c.activityQuantity} ${c.activityUnit} (${c.errorMessage || 'Missing factor'})`);
        }
      }
    }
    doc.moveDown(1);

    // Reduction Plan
    doc.fillColor('#0f172a').fontSize(13).font('Helvetica-Bold').text('4. Prioritized Decarbonization Roadmap');
    doc.moveDown(0.4);
    doc.fontSize(9.5).font('Helvetica').fillColor('#334155');
    if (recommendations.length === 0) {
      doc.text('No reduction recommendations generated yet.');
    } else {
      for (const rec of recommendations) {
        doc.font('Helvetica-Bold').text(`• ${rec.title} (Priority Score: ${rec.priorityScore}/100)`);
        doc.font('Helvetica').text(
          `  Investment: INR ${rec.estimatedInvestment.toLocaleString()} | Annual Savings: INR ${rec.annualCostSavings.toLocaleString()} | CO2 Reduction: ${rec.annualEmissionReduction.toLocaleString()} kg/yr | Payback: ${rec.paybackMonths} months`
        );
        doc.moveDown(0.3);
      }
    }
    doc.moveDown(0.7);

    // Methodology & Disclosures
    doc.fillColor('#0f172a').fontSize(13).font('Helvetica-Bold').text('5. Methodology & Transparency Disclosures');
    doc.moveDown(0.4);
    doc.fontSize(9).font('Helvetica').fillColor('#475569');
    for (const d of disclosures) {
      doc.text(`• ${d}`);
    }

    doc.end();
    stream.on('finish', resolve);
    stream.on('error', reject);
  });

  const report = await Report.create({
    organizationId,
    reportingPeriod: period,
    title: `${org.name} — Carbon Footprint Report (${period})`,
    totalEmissions: summary.total,
    scope1Emissions: summary.scope1,
    scope2Emissions: summary.scope2,
    scope3Emissions: summary.scope3,
    carbonIntensity: summary.carbonIntensity,
    productionUnits: summary.unitsProduced,
    unit: 'kgCO2e',
    disclosures,
    filePath,
    fileUrl: `/api/v1/reports/__ID__/download`,
    generatedBy: userId,
  });

  report.fileUrl = `/api/v1/reports/${report._id}/download`;
  await report.save();
  return report;
}

module.exports = { generateCarbonReportPdf };
