const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const PDFDocument = require('pdfkit');

const Calculation = require('../models/Calculation');
const EmissionFactor = require('../models/EmissionFactor');
const Organization = require('../models/Organization');
const Recommendation = require('../models/Recommendation');
const Report = require('../models/Report');
const { getLatestPeriod, getSummaryForPeriod } = require('./calculationService');

const REPORTS_DIR = path.join(__dirname, '..', '..', 'generated_reports');
if (!fs.existsSync(REPORTS_DIR)) {
  fs.mkdirSync(REPORTS_DIR, { recursive: true });
}

const NOT_VERIFIED_NOTICE = 'Self-reported estimate. Not third-party verified.';
const ROADMAP_DISCLAIMER = 'Roadmap figures are estimates with ranges; they are not commitments.';

function formatSingularUnit(unit) {
  const raw = String(unit || 'unit').trim();
  if (!raw) return 'unit';
  const low = raw.toLowerCase();
  const known = {
    pieces: 'piece',
    units: 'unit',
    tonnes: 'tonne',
    boxes: 'box',
    batches: 'batch',
    sheets: 'sheet',
    items: 'item',
    kg: 'kg',
  };
  if (known[low]) return known[low];
  if (low.length > 2 && low.endsWith('s') && !low.endsWith('ss')) {
    return raw.slice(0, -1);
  }
  return raw;
}

function formatIntensityBasis(productionSource) {
  if (productionSource === 'reported') return 'actual production';
  if (productionSource === 'capacity_assumed') return 'based on rated capacity (assumed)';
  return 'no production figure reported';
}

function formatRangeLine(rangeObj, unitSuffix = '', divisor = 1, decimals = 0) {
  if (!rangeObj || rangeObj.p10 === undefined || rangeObj.p90 === undefined) return '';
  const fmt = (v) => {
    if (v === 'never') return 'never';
    const num = Number(v) / divisor;
    return decimals > 0 ? num.toFixed(decimals) : Math.round(num).toLocaleString();
  };
  return `P10-P90: ${fmt(rangeObj.p10)} to ${fmt(rangeObj.p90)}${unitSuffix}`;
}

async function buildPassportData({ organizationId, period }) {
  const org = await Organization.findById(organizationId).lean();
  if (!org) throw new Error('Organization not found');

  const targetPeriod = period || (await getLatestPeriod(organizationId));
  if (!targetPeriod) {
    throw new Error('No reporting period specified and no verified activities found');
  }

  const summary = await getSummaryForPeriod(organizationId, targetPeriod);
  const calcs = await Calculation.find({ organizationId, reportingPeriod: targetPeriod })
    .populate('activityId')
    .lean();
  const allFactors = await EmissionFactor.find({}).lean();
  const factorById = new Map(allFactors.map((f) => [String(f._id), f]));

  const enrichedCalcs = calcs.map((c) => {
    const ef = c.emissionFactor || {};
    const f = ef.factorId ? factorById.get(String(ef.factorId)) : null;
    if (f) {
      const efStatus =
        ef.verificationStatus || ef.sourceStatus || f.verificationStatus || f.sourceStatus || 'verified';
      return {
        ...c,
        emissionFactor: {
          ...ef,
          sourceName: ef.sourceName || f.source?.name || null,
          sourceUrl: ef.sourceUrl || f.source?.url || null,
          sourceReference: ef.sourceReference || f.source?.reference || null,
          sourceStatus: efStatus,
          verificationStatus: efStatus,
        },
      };
    }
    return c;
  });

  const recommendations = await Recommendation.find({
    organizationId,
    reportingPeriod: targetPeriod,
    status: { $ne: 'dismissed' },
  })
    .sort({ priorityScore: -1 })
    .limit(5)
    .lean();

  const calculatedCalcs = enrichedCalcs.filter((c) => c.status === 'calculated');
  const calcCount = calculatedCalcs.length;
  const confirmedInvoiceCount = calculatedCalcs.filter(
    (c) => (c.activityId || {}).sourceType === 'document'
  ).length;
  const manualEntryCount = calcCount - confirmedInvoiceCount;
  const estimatedCount = calculatedCalcs.filter((c) => c.dataQuality === 'estimated').length;
  const sharePct = (count) => (calcCount > 0 ? Number(((count / calcCount) * 100).toFixed(1)) : 0);

  const activityRows = enrichedCalcs.map((c) => {
    const act = c.activityId || {};
    const ef = c.emissionFactor || {};
    const rawDate = act.createdAt ? new Date(act.createdAt).toISOString().slice(0, 10) : targetPeriod;
    const categoryLabel = `${act.category || act.activityType || 'activity'} (${act.subType || act.activityType || 'n/a'})`;
    const efStatus = ef.verificationStatus || ef.sourceStatus || 'verified';
    const isUnverified = c.status === 'calculated' && efStatus === 'TODO_VERIFY';
    const isMarked =
      c.status === 'calculated' &&
      (isUnverified || c.dataQuality === 'estimated' || Boolean(c.warning));
    return {
      date: rawDate,
      category: categoryLabel,
      status: c.status,
      scope: c.scope,
      quantity: c.activityQuantity,
      unit: c.activityUnit,
      factorCode: ef.code || null,
      factorValue: ef.value ?? null,
      factorUnit: ef.unit || '',
      factorSourceName: ef.sourceName || 'Unspecified source',
      factorVersion: ef.version || 1,
      sourceStatus: efStatus,
      verificationStatus: efStatus,
      dataQuality: c.dataQuality || 'activity_based',
      warning: c.warning || null,
      errorMessage: c.errorMessage || null,
      emissionsKg: c.status === 'calculated' ? c.emissions?.value || 0 : 0,
      unverifiedFactor: isUnverified,
      markedIllustrative: isMarked,
    };
  });

  const factorSnapshots = [];
  const seenFactorKeys = new Set();
  for (const row of activityRows) {
    if (row.status !== 'calculated') continue;
    const key = `${row.factorCode || row.category}:v${row.factorVersion}`;
    if (seenFactorKeys.has(key)) continue;
    seenFactorKeys.add(key);
    factorSnapshots.push({
      code: row.factorCode || row.category,
      version: row.factorVersion,
      value: row.factorValue,
      unit: row.factorUnit,
      sourceName: row.factorSourceName,
      sourceStatus: row.sourceStatus,
    });
  }

  let roadmapAssumptionsStatus = 'unverified';
  if (recommendations.length > 0) {
    const statuses = recommendations.map((r) => r.assumptionsStatus || 'unverified');
    if (statuses.every((s) => s === 'sourced')) roadmapAssumptionsStatus = 'sourced';
    else if (statuses.every((s) => s === 'unverified')) roadmapAssumptionsStatus = 'unverified';
    else roadmapAssumptionsStatus = 'partly_unverified';
  }

  const hasIllustrativeFactor = activityRows.some((r) => r.markedIllustrative);
  const todoVerifyFactors = [
    ...new Set(
      activityRows
        .filter((r) => r.status === 'calculated' && r.sourceStatus === 'TODO_VERIFY')
        .map((r) => `${r.factorCode || r.category} (${r.factorSourceName})`)
    ),
  ];

  const singularUnit = formatSingularUnit(summary.productionUnit);
  const intensityBasis = formatIntensityBasis(summary.productionSource);

  const disclosures = [];
  if (summary.scope3 === 0) {
    disclosures.push(
      'Scope 3 Disclosure: No Scope 3 purchased material records were verified for this period; Scope 3 is reported as 0 kg CO2e (incomplete).'
    );
  } else {
    disclosures.push(
      'Scope 3 Disclosure: Purchased goods emissions are quantity-based estimates using secondary industry-average emission factors.'
    );
  }
  if (factorSnapshots.length > 0) {
    const snapText = factorSnapshots
      .map((f) => `${f.code} v${f.version} (${f.value} ${f.unit}, ${f.sourceName})`)
      .join('; ');
    disclosures.push(`Factor Snapshot: ${snapText}.`);
  }
  if (hasIllustrativeFactor) {
    disclosures.push(
      `Illustrative / Unverified Factor Warning: Marked rows (*) use TODO_VERIFY or estimated factors${todoVerifyFactors.length > 0 ? `: ${todoVerifyFactors.join(', ')}` : ''}.`
    );
  }
  if (summary.incompleteCount > 0 || summary.rejectedCount > 0) {
    disclosures.push(
      `Excluded Records: ${summary.rejectedCount} rejected and ${summary.incompleteCount} incomplete record(s) were excluded from reported totals rather than defaulted to zero.`
    );
  }
  for (const rec of summary.excludedRecords || []) {
    disclosures.push(`Excluded Record - ${rec.label} (${rec.status}): ${rec.message}`);
  }
  if (summary.productionSource && summary.productionSource !== 'reported') {
    disclosures.push(
      summary.productionSource === 'capacity_assumed'
        ? 'Production Disclosure: Monthly production was not reported for this period; carbon intensity is based on rated capacity (assumed).'
        : 'Production Disclosure: No monthly production or rated capacity figure was available for this period.'
    );
  }
  if (enrichedCalcs.some((c) => c.warning)) {
    disclosures.push(
      'Factor Validity Notice: One or more activities used a fallback factor outside its validity period (factor year mismatch; marked estimated).'
    );
  }
  disclosures.push(
    `Roadmap Assumptions Status: ${roadmapAssumptionsStatus}. ${ROADMAP_DISCLAIMER}`
  );
  disclosures.push('Scope 2 Methodology: Location-based grid emission accounting applied per GHG Protocol.');

  const roadmapItems = recommendations.map((rec) => ({
    id: String(rec._id),
    code: rec.code,
    title: rec.title,
    status: rec.status,
    priorityScore: rec.priorityScore,
    estimatedInvestment: rec.estimatedInvestment,
    annualCostSavings: rec.annualCostSavings,
    annualEmissionReduction: rec.annualEmissionReduction,
    paybackMonths: rec.paybackMonths,
    assumptionsStatus: rec.assumptionsStatus || 'unverified',
    ranges: rec.ranges || null,
    probabilityPaybackUnderCap: rec.probabilityPaybackUnderCap ?? null,
  }));

  const coveredCategories = [
    ...new Set(activityRows.filter((r) => r.status === 'calculated').map((r) => r.category)),
  ];

  const dataQuality = {
    calculatedCount: calcCount,
    confirmedInvoiceCount,
    confirmedInvoiceSharePct: sharePct(confirmedInvoiceCount),
    manualEntryCount,
    manualEntrySharePct: sharePct(manualEntryCount),
    estimatedCount,
    estimatedSharePct: sharePct(estimatedCount),
    rejectedCount: summary.rejectedCount || 0,
    incompleteCount: summary.incompleteCount || 0,
    excludedRecords: summary.excludedRecords || [],
  };

  return {
    org,
    targetPeriod,
    summary,
    singularUnit,
    intensityBasis,
    activityRows,
    factorSnapshots,
    hasIllustrativeFactor,
    dataQuality,
    roadmapItems,
    roadmapAssumptionsStatus,
    coveredCategories,
    disclosures,
  };
}

function ensureSpace(doc, neededHeight) {
  if (doc.y + neededHeight > doc.page.height - 64) {
    doc.addPage();
  }
}

function drawActivityTable(doc, rows) {
  const startX = 48;
  const colWidths = [56, 98, 66, 62, 152, 65]; // total = 499pt
  const headers = ['Date', 'Category', 'Qty & Unit', 'Factor', 'Source & Version', 'CO2e (kg)'];

  const drawHeader = () => {
    ensureSpace(doc, 28);
    const y = doc.y;
    doc.rect(startX, y, 499, 18).fill('#064e3b');
    doc.fillColor('#ffffff').fontSize(8).font('Helvetica-Bold');
    let x = startX;
    for (let i = 0; i < headers.length; i++) {
      doc.text(headers[i], x + 3, y + 5, { width: colWidths[i] - 6, align: i === 5 ? 'right' : 'left' });
      x += colWidths[i];
    }
    doc.y = y + 20;
  };

  drawHeader();

  if (rows.length === 0) {
    doc.fillColor('#475569').fontSize(8.5).font('Helvetica').text('No activity records found for this period.', startX, doc.y + 4);
    doc.moveDown(0.8);
    return;
  }

  for (let idx = 0; idx < rows.length; idx++) {
    const r = rows[idx];
    const mark = r.markedIllustrative ? ' *' : '';
    const unverifiedTag = r.unverifiedFactor || r.sourceStatus === 'TODO_VERIFY' ? ' [Unverified factor]' : '';
    const factorCell = r.status === 'calculated' ? `${r.factorValue} ${r.factorUnit}` : r.status;
    const sourceCell =
      r.status === 'calculated'
        ? `${r.factorSourceName} (v${r.factorVersion})${unverifiedTag}${mark}`
        : r.errorMessage || 'Excluded';
    const co2Cell = r.status === 'calculated' ? `${Number(r.emissionsKg).toLocaleString()}${mark}` : 'Excluded';

    doc.fontSize(7.5).font('Helvetica');
    const sourceH = doc.heightOfString(sourceCell, { width: colWidths[4] - 6 });
    const catH = doc.heightOfString(r.category, { width: colWidths[1] - 6 });
    const rowH = Math.max(18, sourceH + 6, catH + 6);

    if (doc.y + rowH > doc.page.height - 64) {
      doc.addPage();
      drawHeader();
    }

    const rowY = doc.y;
    if (idx % 2 === 1) {
      doc.rect(startX, rowY, 499, rowH).fill('#f8fafc');
    }
    doc.fillColor('#1e293b').fontSize(7.5).font('Helvetica');
    const cells = [
      r.date,
      r.category,
      `${r.quantity} ${r.unit}`,
      factorCell,
      sourceCell,
      co2Cell,
    ];
    let x = startX;
    for (let i = 0; i < cells.length; i++) {
      doc.text(String(cells[i]), x + 3, rowY + 3, {
        width: colWidths[i] - 6,
        align: i === 5 ? 'right' : 'left',
      });
      x += colWidths[i];
    }
    doc.y = rowY + rowH;
    doc.moveTo(startX, doc.y).lineTo(startX + 499, doc.y).strokeColor('#e2e8f0').lineWidth(0.5).stroke();
  }
}

async function generateCarbonReportPdf({ organizationId, userId, period }) {
  const data = await buildPassportData({ organizationId, period });
  const {
    org,
    targetPeriod,
    summary,
    singularUnit,
    intensityBasis,
    activityRows,
    factorSnapshots,
    hasIllustrativeFactor,
    dataQuality,
    roadmapItems,
    roadmapAssumptionsStatus,
    coveredCategories,
    disclosures,
  } = data;

  const reportId = new mongoose.Types.ObjectId().toString();
  const generatedAt = new Date();
  const generatedDate = generatedAt.toISOString().slice(0, 10);
  const filename = `supplier-carbon-passport-${org.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${targetPeriod}-${Date.now()}.pdf`;
  const filePath = path.join(REPORTS_DIR, filename);

  await new Promise((resolve, reject) => {
    const doc = new PDFDocument({ margin: 48, size: 'A4', bufferPages: true });
    const stream = fs.createWriteStream(filePath);
    doc.pipe(stream);

    // Header
    doc.fillColor('#064e3b').fontSize(20).font('Helvetica-Bold').text('Supplier Carbon Passport');
    doc.moveDown(0.25);
    doc.fillColor('#92400e').fontSize(9.5).font('Helvetica-Bold').text(NOT_VERIFIED_NOTICE);
    doc.moveDown(0.25);
    doc.fillColor('#475569').fontSize(9).font('Helvetica').text(
      `Organization: ${org.name} | Period: ${targetPeriod} | Generated: ${generatedDate} | Report ID: ${reportId}`
    );
    doc.text(
      `Industry: ${org.industry} (${org.companySize} MSME) | Location: ${[org.address?.city, org.address?.state, org.address?.country].filter(Boolean).join(', ')}`
    );
    doc.moveTo(48, doc.y + 6).lineTo(547, doc.y + 6).strokeColor('#cbd5e1').stroke();
    doc.moveDown(1.0);

    // 1. Inventory Summary
    doc.fillColor('#0f172a').fontSize(12).font('Helvetica-Bold').text('1. Greenhouse Gas Inventory Summary');
    doc.moveDown(0.35);
    doc.fontSize(9.5).font('Helvetica').fillColor('#1e293b');
    doc.text(`Total GHG Emissions: ${summary.total.toLocaleString()} kg CO2e (${(summary.total / 1000).toFixed(2)} tonnes CO2e)`);
    doc.text(`Scope 1 (Direct Fuel Combustion): ${summary.scope1.toLocaleString()} kg CO2e (${summary.scopeShares.scope1Pct}%)`);
    doc.text(`Scope 2 (Purchased Grid Electricity): ${summary.scope2.toLocaleString()} kg CO2e (${summary.scopeShares.scope2Pct}%)`);
    doc.text(`Scope 3 (Purchased Materials - Estimated): ${summary.scope3.toLocaleString()} kg CO2e (${summary.scopeShares.scope3Pct}%)`);
    doc.text(
      `Production Output: ${summary.unitsProduced.toLocaleString()} ${summary.productionUnit} (${org.production?.productName || 'Manufactured Goods'})`
    );
    if (summary.carbonIntensity !== null) {
      doc.text(
        `Carbon Intensity: ${summary.carbonIntensity} kg CO2e per ${singularUnit} (${intensityBasis})`
      );
    } else {
      doc.text(`Carbon Intensity: Not available (${intensityBasis})`);
    }
    doc.fillColor('#475569').fontSize(8.5).text(
      `Note: Reported totals exclude ${dataQuality.rejectedCount} rejected and ${dataQuality.incompleteCount} incomplete record(s).`
    );
    doc.moveDown(0.9);

    // 2. Methodology & Boundary
    ensureSpace(doc, 80);
    doc.fillColor('#0f172a').fontSize(12).font('Helvetica-Bold').text('2. Methodology & Scope Boundary');
    doc.moveDown(0.35);
    doc.fontSize(9).font('Helvetica').fillColor('#334155');
    const factorVersionsText =
      factorSnapshots.length > 0
        ? factorSnapshots.map((f) => `${f.code} v${f.version}`).join(', ')
        : 'no calculated factor snapshots';
    doc.text(
      `Calculation Formula: Emissions are computed as E = AD x EF (normalized Activity Data multiplied by Emission Factor). Active factor versions applied in this period: ${factorVersionsText}.`
    );
    doc.moveDown(0.25);
    doc.text(
      `Scope & Out-of-Scope Boundary: This passport covers only verified records in the categories recorded (${coveredCategories.length > 0 ? coveredCategories.join(', ') : 'none'}). Out of scope unless explicitly recorded: upstream/downstream freight & distribution, employee commuting, business travel, capital goods, operational waste treatment, and sold-product use or end-of-life.`
    );
    doc.moveDown(0.9);

    // 3. Activity & Emission Factor Table
    ensureSpace(doc, 80);
    doc.fillColor('#0f172a').fontSize(12).font('Helvetica-Bold').text('3. Activity & Emission Factor Ledger');
    doc.moveDown(0.35);
    drawActivityTable(doc, activityRows);
    if (hasIllustrativeFactor) {
      doc.moveDown(0.3);
      doc.fillColor('#92400e').fontSize(8).font('Helvetica').text(
        '* Indicates a factor marked TODO_VERIFY, an estimated secondary factor, or a factor year mismatch fallback.'
      );
    }
    doc.moveDown(0.9);

    // 4. Data Quality & Excluded Records
    ensureSpace(doc, 85);
    doc.fillColor('#0f172a').fontSize(12).font('Helvetica-Bold').text('4. Data Quality & Excluded Records');
    doc.moveDown(0.35);
    doc.fontSize(9).font('Helvetica').fillColor('#334155');
    doc.text(
      `Calculated Records (${dataQuality.calculatedCount}): Confirmed Invoices = ${dataQuality.confirmedInvoiceCount} (${dataQuality.confirmedInvoiceSharePct}%) | Manual Entries = ${dataQuality.manualEntryCount} (${dataQuality.manualEntrySharePct}%) | Estimated Quality = ${dataQuality.estimatedCount} (${dataQuality.estimatedSharePct}%).`
    );
    doc.text(
      `Excluded Records: Rejected = ${dataQuality.rejectedCount} | Incomplete (Missing Factor) = ${dataQuality.incompleteCount}. Totals exclude these records rather than defaulting them to zero.`
    );
    if (dataQuality.excludedRecords.length > 0) {
      for (const rec of dataQuality.excludedRecords) {
        doc.text(`  - ${rec.label} [${rec.status}]: ${rec.message}`);
      }
    }
    doc.moveDown(0.9);

    // 5. Decarbonization Roadmap
    ensureSpace(doc, 85);
    doc.fillColor('#0f172a').fontSize(12).font('Helvetica-Bold').text(`5. Decarbonization Roadmap (${targetPeriod})`);
    doc.moveDown(0.35);
    doc.fontSize(8.5).font('Helvetica').fillColor('#475569').text(
      `Assumptions Status: ${roadmapAssumptionsStatus}. ${ROADMAP_DISCLAIMER}`
    );
    doc.moveDown(0.25);
    doc.fontSize(9).fillColor('#334155');
    if (roadmapItems.length === 0) {
      doc.text('No reduction recommendations generated for this reporting period.');
    } else {
      for (const rec of roadmapItems) {
        ensureSpace(doc, 40);
        doc.font('Helvetica-Bold').text(`- ${rec.title} [${rec.status}] (Score: ${rec.priorityScore}/100, Assumptions: ${rec.assumptionsStatus})`);
        const capRange = rec.ranges?.capex ? ` (${formatRangeLine(rec.ranges.capex, ' INR')})` : '';
        const savRange = rec.ranges?.annualSaving ? ` (${formatRangeLine(rec.ranges.annualSaving, ' INR')})` : '';
        const co2Range = rec.ranges?.annualCo2 ? ` (${formatRangeLine(rec.ranges.annualCo2, ' kg')})` : '';
        const pbRange = rec.ranges?.paybackMonths ? ` (${formatRangeLine(rec.ranges.paybackMonths, ' mo', 1, 1)})` : '';
        doc.font('Helvetica').text(
          `  CAPEX: INR ${rec.estimatedInvestment.toLocaleString()}${capRange} | Savings: INR ${rec.annualCostSavings.toLocaleString()}/yr${savRange} | CO2: ${rec.annualEmissionReduction.toLocaleString()} kg/yr${co2Range} | Payback: ${rec.paybackMonths} mo${pbRange}`
        );
        doc.moveDown(0.25);
      }
      doc.fontSize(8).fillColor('#475569').text('Note: ranges reflect assumption uncertainty, not measured outcomes.');
    }
    doc.moveDown(0.9);

    // 6. Transparency Disclosures
    ensureSpace(doc, 80);
    doc.fillColor('#0f172a').fontSize(12).font('Helvetica-Bold').text('6. Transparency Disclosures');
    doc.moveDown(0.35);
    doc.fontSize(8.5).font('Helvetica').fillColor('#475569');
    for (const d of disclosures) {
      ensureSpace(doc, 22);
      doc.text(`- ${d}`);
    }

    // Footer on every page
    const pageRange = doc.bufferedPageRange();
    for (let i = pageRange.start; i < pageRange.start + pageRange.count; i++) {
      doc.switchToPage(i);
      const prevBottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      doc.fontSize(8).font('Helvetica').fillColor('#64748b').text(
        `Supplier Carbon Passport | Report ID: ${reportId} | ${NOT_VERIFIED_NOTICE} | Page ${i - pageRange.start + 1} of ${pageRange.count}`,
        48,
        doc.page.height - 28,
        { width: 499, align: 'center', lineBreak: false }
      );
      doc.page.margins.bottom = prevBottom;
    }

    doc.end();
    stream.on('finish', resolve);
    stream.on('error', reject);
  });

  const passportData = {
    reportId,
    title: 'Supplier Carbon Passport',
    notice: NOT_VERIFIED_NOTICE,
    organizationName: org.name,
    industry: org.industry,
    companySize: org.companySize,
    location: [org.address?.city, org.address?.state, org.address?.country].filter(Boolean).join(', '),
    productName: org.production?.productName || 'Manufactured Goods',
    reportingPeriod: targetPeriod,
    generatedDate,
    generatedAt: generatedAt.toISOString(),
    summary: {
      total: summary.total,
      scope1: summary.scope1,
      scope2: summary.scope2,
      scope3: summary.scope3,
      scopeShares: summary.scopeShares,
      unitsProduced: summary.unitsProduced,
      productionUnit: summary.productionUnit,
      singularUnit,
      productionSource: summary.productionSource,
      intensityBasis,
      carbonIntensity: summary.carbonIntensity,
    },
    coveredCategories,
    factorSnapshots,
    hasIllustrativeFactor,
    activityRows,
    dataQuality,
    roadmap: {
      assumptionsStatus: roadmapAssumptionsStatus,
      disclaimer: ROADMAP_DISCLAIMER,
      items: roadmapItems,
    },
    disclosures,
  };

  await Report.updateMany(
    { organizationId, reportingPeriod: targetPeriod, status: { $ne: 'superseded' } },
    { status: 'superseded', supersededAt: generatedAt }
  );

  const report = await Report.create({
    _id: reportId,
    organizationId,
    reportingPeriod: targetPeriod,
    title: `${org.name} - Supplier Carbon Passport (${targetPeriod})`,
    status: 'active',
    totalEmissions: summary.total,
    scope1Emissions: summary.scope1,
    scope2Emissions: summary.scope2,
    scope3Emissions: summary.scope3,
    carbonIntensity: summary.carbonIntensity,
    productionUnits: summary.unitsProduced,
    productionSource: summary.productionSource,
    productionUnit: summary.productionUnit,
    unit: 'kgCO2e',
    disclosures,
    passportData,
    filePath,
    fileUrl: `/api/v1/reports/${reportId}/download`,
    generatedBy: userId,
    generatedAt,
  });

  return report;
}

module.exports = {
  generateCarbonReportPdf,
  buildPassportData,
  formatSingularUnit,
  NOT_VERIFIED_NOTICE,
  ROADMAP_DISCLAIMER,
};
