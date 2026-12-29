const fs = require('fs');
const path = require('path');
const mongoose = require('mongoose');
const PDFDocument = require('pdfkit');

const Calculation = require('../models/Calculation');
const Document = require('../models/Document');
const EmissionFactor = require('../models/EmissionFactor');
const Organization = require('../models/Organization');
const Recommendation = require('../models/Recommendation');
const Report = require('../models/Report');
const { getLatestPeriod, getSummaryForPeriod } = require('./calculationService');

function publicationRecoveryRequired(reportId, cause) {
  const error = new Error('Report publication needs recovery. Review the report before retrying.', { cause });
  error.code = 'REPORT_PUBLICATION_RECOVERY_REQUIRED';
  error.reportId = reportId;
  return error;
}

function removeUnpublishedPdf(filePath, reportId) {
  try {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch {
    console.error('[Reports] Candidate cleanup failed', reportId);
  }
}

async function restorePublicationPredecessors({ organizationId, targetPeriod, prevActiveRows, reportId, fence }) {
  if (!prevActiveRows.length) return;
  const prevActiveIds = prevActiveRows.map(row => row._id);
  const owned = {
    _id: { $in: prevActiveIds }, organizationId, reportingPeriod: targetPeriod,
    status: 'superseded', supersededByReportId: reportId,
  };
  if (fence) {
    // An unacknowledged supersede may still be in flight. Advance the
    // predecessor revision if it is still active, invalidating its filter.
    const previous = prevActiveRows[0];
    const version = previous.__v;
    await Report.findOneAndUpdate({
      _id: previous._id, organizationId, reportingPeriod: targetPeriod, status: 'active',
      __v: version ?? { $exists: false },
    }, { $set: { __v: (version ?? -1) + 1 } });
  }
  // Never overwrite another publication's active report or supersession.
  const active = await Report.findOne({ organizationId, reportingPeriod: targetPeriod, status: 'active' }).lean();
  if (active) return;
  try {
    await Report.updateMany(owned, {
      $set: { status: 'active', supersededAt: null, supersededByReportId: null },
    });
  } catch (error) {
    // A restoration acknowledgement can also be lost.
    const restored = await Report.findOne({
      _id: { $in: prevActiveIds }, organizationId, reportingPeriod: targetPeriod, status: 'active',
    }).lean();
    if (!restored) throw error;
  }
  const remaining = await Report.findOne(owned).lean();
  if (remaining) {
    const current = await Report.findOne({ organizationId, reportingPeriod: targetPeriod, status: 'active' }).lean();
    if (!current) throw new Error('Owned predecessor remains superseded');
  }
}

const DEFAULT_REPORTS_DIR = path.join(__dirname, '..', '..', 'generated_reports');

function getReportsDir() {
  const dir = process.env.REPORT_DIR ? path.resolve(process.env.REPORT_DIR) : DEFAULT_REPORTS_DIR;
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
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

async function buildPassportData({ organizationId, period, skipAutoRetry = false }) {
  const org = await Organization.findById(organizationId).lean();
  if (!org) throw new Error('Organization not found');

  const targetPeriod = period || (await getLatestPeriod(organizationId));
  if (!targetPeriod) {
    throw new Error('No reporting period specified and no verified activities found');
  }

  const summary = await getSummaryForPeriod(organizationId, targetPeriod, { skipAutoRetry });
  const calcs = await Calculation.find({ organizationId, reportingPeriod: targetPeriod })
    .populate('activityId')
    .lean();
  const allFactors = await EmissionFactor.find({}).sort({ version: -1 }).lean();
  const factorById = new Map(allFactors.map((f) => [String(f._id), f]));
  const factorByCode = new Map();
  for (const f of allFactors) {
    if (f.code && (!factorByCode.has(f.code) || f.status === 'active')) {
      factorByCode.set(f.code, f);
    }
  }

  const enrichedCalcs = calcs.map((c) => {
    const ef = c.emissionFactor || {};
    const f = (ef.factorId ? factorById.get(String(ef.factorId)) : null) || (ef.code ? factorByCode.get(ef.code) : null);
    if (f) {
      const efStatus =
        ef.verificationStatus || ef.sourceStatus || f.verificationStatus || f.sourceStatus || 'TODO_VERIFY';
      return {
        ...c,
        emissionFactor: {
          ...ef,
          region: ef.region || f.region || null,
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

  const docIds = [
    ...new Set(
      enrichedCalcs
        .map((c) => c.activityId?.documentId)
        .filter(Boolean)
        .map((id) => String(id))
    ),
  ];
  const linkedDocs = docIds.length > 0
    ? await Document.find({ organizationId, _id: { $in: docIds } }).lean()
    : [];
  const docById = new Map(linkedDocs.map((d) => [String(d._id), d]));

  const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  const formatPeriodLabel = (periodKey) => {
    const m = String(periodKey || '').match(/^(\d{4})-(\d{2})$/);
    if (!m) return String(periodKey || '');
    const monthIdx = Number(m[2]) - 1;
    if (monthIdx < 0 || monthIdx > 11) return String(periodKey || '');
    return `${MONTHS_SHORT[monthIdx]} ${m[1]}`;
  };

  const formatInvoiceDateDisplay = (isoDate) => {
    const m = String(isoDate || '').match(/^(\d{4})-(\d{2})-(\d{2})$/);
    if (!m) return String(isoDate || '');
    const monthIdx = Number(m[2]) - 1;
    if (monthIdx < 0 || monthIdx > 11) return String(isoDate || '');
    return `${m[3]} ${MONTHS_SHORT[monthIdx]} ${m[1]}`;
  };

  const extractIsoDate = (act, docRec) => {
    const rawCandidate =
      docRec?.extractedData?.date ||
      act.activityDate ||
      act.reportingPeriod?.startDate ||
      null;
    if (!rawCandidate) return null;
    const str = String(rawCandidate).trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(str)) {
      return str.slice(0, 10);
    }
    const parsed = new Date(str);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed.toISOString().slice(0, 10);
    }
    return null;
  };

  const resolveActivityDate = (act, docRec, rowPeriod) => {
    const periodLabel = formatPeriodLabel(rowPeriod);
    const invoiceDateIso = extractIsoDate(act, docRec);
    if (!invoiceDateIso) {
      return {
        period: rowPeriod,
        periodLabel,
        date: periodLabel,
        invoiceDate: null,
        dateNote: null,
        dateMismatch: false,
      };
    }

    const invoiceMonth = invoiceDateIso.slice(0, 7);
    if (invoiceMonth !== rowPeriod) {
      return {
        period: rowPeriod,
        periodLabel,
        date: periodLabel,
        invoiceDate: invoiceDateIso,
        dateNote: `invoice dated ${formatPeriodLabel(invoiceMonth)}, booked to ${periodLabel}`,
        dateMismatch: true,
      };
    }

    return {
      period: rowPeriod,
      periodLabel,
      date: periodLabel,
      invoiceDate: invoiceDateIso,
      dateNote: `invoice date ${formatInvoiceDateDisplay(invoiceDateIso)}`,
      dateMismatch: false,
    };
  };

  const formatShortActivity = (act) => {
    const raw = (act.subType || act.fuelType || act.materialType || act.activityType || 'activity').toLowerCase();
    const map = {
      grid: 'Grid electricity',
      diesel: 'Diesel',
      petrol: 'Petrol',
      lpg: 'LPG',
      natural_gas: 'Natural gas',
      steel: 'Virgin steel',
      recycled_steel: 'Recycled steel',
      plastic: 'Industrial plastics',
      packaging: 'Packaging',
      aluminum: 'Primary aluminum',
      copper: 'Copper',
    };
    return map[raw] || raw.replace(/_/g, ' ').replace(/\b\w/g, (m) => m.toUpperCase());
  };

  const orgCountry = org?.address?.country || 'India';
  const orgCountryLow = String(orgCountry).trim().toLowerCase();

  const activityRows = enrichedCalcs.map((c) => {
    const act = c.activityId || {};
    const docRec = act.documentId ? docById.get(String(act.documentId)) : null;
    const ef = c.emissionFactor || {};
    const rowPeriod = act.reportingPeriodKey || c.reportingPeriod || targetPeriod;
    const resolvedDate = resolveActivityDate(act, docRec, rowPeriod);
    const categoryLabel = `${act.category || act.activityType || 'activity'} (${act.subType || act.activityType || 'n/a'})`;
    const efStatus = ef.verificationStatus || ef.sourceStatus || 'TODO_VERIFY';
    const isUnverified = c.status === 'calculated' && String(efStatus).toLowerCase() !== 'verified';
    const isGeographicProxy =
      c.status === 'calculated' &&
      (['electricity', 'fuel'].includes(act.activityType) && ef.region
        ? !['global', orgCountryLow].includes(String(ef.region).trim().toLowerCase())
        : Boolean(ef.geographicProxy));
    const isMarked =
      c.status === 'calculated' &&
      (isUnverified || c.dataQuality === 'estimated' || Boolean(c.warning) || isGeographicProxy);
    return {
      period: resolvedDate.period,
      periodLabel: resolvedDate.periodLabel,
      date: resolvedDate.date,
      invoiceDate: resolvedDate.invoiceDate,
      dateNote: resolvedDate.dateNote,
      dateMismatch: resolvedDate.dateMismatch,
      category: categoryLabel,
      shortActivity: formatShortActivity(act),
      supplierName: act.supplierName || docRec?.extractedData?.supplierName || null,
      status: c.status,
      scope: c.scope,
      quantity: c.activityQuantity,
      unit: c.activityUnit,
      normalizedQuantity: c.normalizedQuantity ?? c.activityQuantity,
      normalizedUnit: c.normalizedUnit || c.activityUnit,
      factorCode: ef.code || null,
      factorName: ef.name || null,
      factorRegion: ef.region || null,
      geographicProxy: isGeographicProxy,
      ambiguousSelection: Boolean(ef.ambiguousSelection),
      factorValue: ef.value ?? null,
      factorUnit: ef.unit || '',
      factorSourceName: ef.sourceName || 'Unspecified source',
      factorSourceUrl: ef.sourceUrl || null,
      factorSourceReference: ef.sourceReference || null,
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
      region: row.factorRegion,
      geographicProxy: row.geographicProxy,
      version: row.factorVersion,
      value: row.factorValue,
      unit: row.factorUnit,
      sourceName: row.factorSourceName,
      sourceUrl: row.factorSourceUrl,
      sourceReference: row.factorSourceReference,
      sourceStatus: row.sourceStatus,
      verificationStatus: row.verificationStatus,
      unverified: row.unverifiedFactor,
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
        .filter((r) => r.status === 'calculated' && String(r.sourceStatus).toLowerCase() !== 'verified')
        .map((r) => `${r.factorCode || r.category} (${r.factorSourceName})`)
    ),
  ];
  const ukSecondaryFactors = [
    ...new Set(
      activityRows
        .filter(
          (r) =>
            r.status === 'calculated' &&
            r.geographicProxy &&
            String(r.factorRegion || '').trim().toLowerCase() === 'uk'
        )
        .map((r) => `${r.factorCode || r.category} (${r.factorSourceName})`)
    ),
  ];
  const geographicProxyFactors = [];
  const seenProxyKeys = new Set();
  for (const r of activityRows) {
    if (r.status !== 'calculated' || !r.geographicProxy) continue;
    const key = `${r.factorCode || r.category}:${r.factorRegion}`;
    if (seenProxyKeys.has(key)) continue;
    seenProxyKeys.add(key);
    geographicProxyFactors.push({
      code: r.factorCode || r.category,
      activity: r.shortActivity || r.category,
      factorRegion: r.factorRegion,
      reportingRegion: orgCountry,
      sourceName: r.factorSourceName,
    });
  }

  const evidenceDocuments = enrichedCalcs
    .filter((c) => c.status === 'calculated')
    .map((c) => {
      const act = c.activityId || {};
      const docRec = act.documentId ? docById.get(String(act.documentId)) : null;
      const evStatus = docRec?.verificationStatus || act.verificationStatus || 'verified';
      return {
        activityId: act._id ? String(act._id) : String(c.activityId || ''),
        category: `${act.activityType || 'activity'}:${act.subType || act.fuelType || act.materialType || 'default'}`,
        sourceType: act.sourceType || 'manual',
        documentId: docRec ? String(docRec._id) : (act.documentId ? String(act.documentId) : null),
        originalName: docRec?.file?.originalName || null,
        documentType: docRec?.documentType || null,
        extractionEngine: docRec?.extractionEngine || null,
        verificationStatus: evStatus,
        verificationLabel: evStatus === 'verified' ? 'confirmed by user' : evStatus,
        invoiceNumber: act.invoiceNumber || docRec?.extractedData?.invoiceNumber || null,
        supplierName: act.supplierName || docRec?.extractedData?.supplierName || null,
      };
    });

  const singularUnit = formatSingularUnit(summary.productionUnit);
  const intensityBasis = formatIntensityBasis(summary.productionSource);

  const disclosures = [];
  const hasScope3Calculated = calculatedCalcs.some((c) => c.scope === 3);
  if (!hasScope3Calculated) {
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
  if (ukSecondaryFactors.length > 0) {
    const ukLabels = [...new Set(geographicProxyFactors
      .filter((g) => String(g.factorRegion || '').trim().toLowerCase() === 'uk')
      .map((g) => g.activity))];
    disclosures.push(
      `UK Secondary Factor Warning: ${ukLabels.join(', ')} ${ukLabels.length === 1 ? 'uses' : 'use'} a UK DESNZ 2026 secondary factor as a geographic proxy for ${orgCountry} (${ukSecondaryFactors.join(', ')}).`
    );
  }
  const nonUkProxies = geographicProxyFactors.filter(
    (g) => String(g.factorRegion || '').trim().toLowerCase() !== 'uk'
  );
  if (nonUkProxies.length > 0) {
    disclosures.push(
      `Geographic Proxy Warning: Secondary regional factors were applied (${nonUkProxies.map((g) => `${g.code} [${g.factorRegion}]`).join(', ')}) instead of ${orgCountry}-specific factors.`
    );
  }
  if (activityRows.some((r) => r.ambiguousSelection)) {
    disclosures.push(
      'Factor Selection Notice: Multiple active factors tied for an activity; a deterministic selection was applied.'
    );
  }
  if (todoVerifyFactors.length > 0) {
    disclosures.push(
      `Illustrative / Unverified Factor Warning: Unverified factor - source pending or estimated: ${todoVerifyFactors.join(', ')}.`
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
    pendingCount: summary.pendingCount || 0,
    rejectedCount: summary.rejectedCount || 0,
    incompleteCount: summary.incompleteCount || 0,
    excludedRecords: summary.excludedRecords || [],
  };

  return {
    org,
    reportingRegion: orgCountry,
    targetPeriod,
    summary,
    singularUnit,
    intensityBasis,
    activityRows,
    factorSnapshots,
    hasIllustrativeFactor,
    hasUnverifiedFactors: activityRows.some((r) => r.unverifiedFactor),
    hasGeographicProxies: geographicProxyFactors.length > 0,
    ukSecondaryFactors,
    geographicProxyFactors,
    evidenceDocuments,
    dataQuality,
    roadmapItems,
    roadmapAssumptionsStatus,
    coveredCategories,
    disclosures,
  };
}

function isValidPdfBuffer(buf) {
  return Buffer.isBuffer(buf) && buf.length > 5 && buf.subarray(0, 5).toString('latin1') === '%PDF-';
}

function readValidPdfFile(candidatePath) {
  try {
    if (!candidatePath) return null;
    const resolved = path.resolve(String(candidatePath));
    const stat = fs.statSync(resolved);
    if (!stat.isFile() || stat.size <= 5) return null;
    const buf = fs.readFileSync(resolved);
    return isValidPdfBuffer(buf) ? { filePath: resolved, buffer: buf } : null;
  } catch {
    return null;
  }
}

function resolveSafeReportDirPath(rawFilePath) {
  if (!rawFilePath || typeof rawFilePath !== 'string') return null;
  const winBase = path.win32.basename(rawFilePath);
  const posixBase = path.posix.basename(rawFilePath);
  const base = winBase.length <= posixBase.length ? winBase : posixBase;
  if (!base || base === '.' || base === '..') return null;
  const dir = path.resolve(getReportsDir());
  const resolved = path.resolve(dir, base);
  if (!resolved.startsWith(dir + path.sep)) return null;
  return resolved;
}

async function renderPassportPdfBuffer({
  reportId,
  generatedDate,
  org,
  locationLabel,
  reportingRegion,
  targetPeriod,
  summary,
  singularUnit,
  intensityBasis,
  activityRows,
  hasIllustrativeFactor,
  evidenceDocuments,
  dataQuality,
  roadmapItems,
  roadmapAssumptionsStatus,
  coveredCategories,
  disclosures,
}) {
  // Build grouped factor source references [A], [B], ... dynamically from actual calculated records
  const factorSourceGroups = [];
  const groupBySourceKey = new Map();
  const refByFactorKey = new Map();
  const toRefLetter = (idx) => {
    if (idx < 26) return String.fromCharCode(65 + idx);
    return String.fromCharCode(65 + Math.floor(idx / 26) - 1) + String.fromCharCode(65 + (idx % 26));
  };

  for (const row of activityRows) {
    if (row.status !== 'calculated') continue;
    const fKey = `${row.factorCode || row.category}:v${row.factorVersion}`;
    if (refByFactorKey.has(fKey)) continue;
    const sourceKey = `${row.factorSourceName}||${row.sourceStatus}||${row.factorRegion || ''}`;
    let grp = groupBySourceKey.get(sourceKey);
    if (!grp) {
      const ref = toRefLetter(factorSourceGroups.length);
      grp = {
        ref,
        sourceName: row.factorSourceName,
        sourceStatus: row.sourceStatus,
        region: row.factorRegion,
        geographicProxy: row.geographicProxy,
        unverified: row.unverifiedFactor,
        items: [],
      };
      groupBySourceKey.set(sourceKey, grp);
      factorSourceGroups.push(grp);
    }
    grp.items.push({
      code: row.factorCode || row.category,
      version: row.factorVersion,
      name: row.shortActivity || row.category,
      value: row.factorValue,
      unit: row.factorUnit,
    });
    refByFactorKey.set(fKey, grp.ref);
  }

  // Dynamic Read-this-first caveats (only list caveats that actually apply to this passport)
  const readThisFirstNotes = [];
  const ukUsedRows = activityRows.filter(
    (r) =>
      r.status === 'calculated' &&
      r.geographicProxy &&
      String(r.factorRegion || '').trim().toLowerCase() === 'uk'
  );
  if (ukUsedRows.length > 0) {
    const ukLabels = [...new Set(ukUsedRows.map((r) => r.shortActivity || r.category))];
    const ukVerb = ukLabels.length === 1 ? 'uses' : 'use';
    const targetRegionLabel =
      String(reportingRegion || 'India').trim().toLowerCase() === 'india'
        ? 'an India-specific'
        : `a ${reportingRegion}-specific`;
    readThisFirstNotes.push(
      `UK Secondary Factor Warning: ${ukLabels.join(', ')} ${ukVerb} a UK (DESNZ 2026) secondary factor as a geographic proxy, not ${targetRegionLabel} one.`
    );
  }
  const otherProxyRows = activityRows.filter(
    (r) =>
      r.status === 'calculated' &&
      r.geographicProxy &&
      String(r.factorRegion || '').trim().toLowerCase() !== 'uk'
  );
  if (otherProxyRows.length > 0) {
    const byRegion = new Map();
    for (const r of otherProxyRows) {
      const reg = r.factorRegion || 'Other';
      if (!byRegion.has(reg)) byRegion.set(reg, new Set());
      byRegion.get(reg).add(r.shortActivity || r.category);
    }
    for (const [reg, labels] of byRegion.entries()) {
      const list = [...labels];
      const verb = list.length === 1 ? 'uses' : 'use';
      readThisFirstNotes.push(
        `Geographic Proxy Warning: ${list.join(', ')} ${verb} a ${reg} factor rather than a ${reportingRegion}-specific one.`
      );
    }
  }
  const unverifiedUsedRows = activityRows.filter((r) => r.status === 'calculated' && r.unverifiedFactor);
  if (unverifiedUsedRows.length > 0) {
    const unverifiedLabels = [...new Set(unverifiedUsedRows.map((r) => r.shortActivity || r.category))];
    const unvVerb = unverifiedLabels.length === 1 ? 'uses' : 'use';
    readThisFirstNotes.push(
      `${unverifiedLabels.join(', ')} ${unvVerb} reference values whose sources are still pending verification.`
    );
  }
  if (summary.productionSource === 'capacity_assumed') {
    readThisFirstNotes.push(
      `* Carbon intensity uses rated capacity (${summary.unitsProduced.toLocaleString()} ${summary.productionUnit}) because actual monthly production was not reported.`
    );
  } else if (summary.productionSource === 'none') {
    readThisFirstNotes.push('No monthly production or rated capacity figure was reported; carbon intensity is not available.');
  }
  if (disclosures.some((d) => d.includes('factor year mismatch'))) {
    readThisFirstNotes.push('One or more records used a fallback factor outside its validity period (factor year mismatch; marked estimated).');
  }
  if (dataQuality.rejectedCount > 0 || dataQuality.incompleteCount > 0) {
    readThisFirstNotes.push(
      `Excluded Records: Rejected = ${dataQuality.rejectedCount} | Incomplete (Missing Factor) = ${dataQuality.incompleteCount}. Excluded records are never counted as zero.`
    );
  }
  readThisFirstNotes.push('This is a self-reported estimate. Not third-party verified.');

  return new Promise((resolve, reject) => {
    const M = 40;
    const W = 515;
    const PH = 842;
    const C = {
      ink: '#0f172a',
      body: '#334155',
      mute: '#64748b',
      line: '#e2e8f0',
      soft: '#f8fafc',
      green: '#064e3b',
      teal: '#0f766e',
      mint: '#d1fae5',
      amber: '#b45309',
      amberBg: '#fef3c7',
      amberLine: '#fcd34d',
      s1: '#f59e0b',
      s2: '#3b82f6',
      s3: '#10b981',
    };

    const doc = new PDFDocument({ margin: M, size: 'A4', bufferPages: true });
    const chunks = [];
    doc.on('data', (chunk) => {
      chunks.push(chunk);
    });
    doc.on('error', (pdfErr) => reject(pdfErr));
    doc.on('end', () => {
      const buffer = Buffer.concat(chunks);
      if (!isValidPdfBuffer(buffer)) {
        reject(new Error('Generated PDF artifact failed validation'));
        return;
      }
      resolve(buffer);
    });

    const reset = () => {
      doc.x = doc.page.margins.left;
    };
    const need = (h) => {
      if (doc.y + h > PH - 60) {
        doc.addPage();
        doc.y = M;
        reset();
        return true;
      }
      return false;
    };
    const pill = (text, x, y, fg, bg, w) => {
      doc.font('Helvetica-Bold').fontSize(7);
      const tw = w || doc.widthOfString(text) + 12;
      doc.roundedRect(x, y, tw, 12, 6).fill(bg);
      doc.fillColor(fg).text(text, x, y + 3, { width: tw, align: 'center', lineBreak: false });
      reset();
      return tw;
    };
    const h2 = (t) => {
      need(40);
      doc.moveDown(0.3);
      reset();
      doc.font('Helvetica-Bold').fontSize(12).fillColor(C.green).text(t, M, doc.y, { width: W });
      const lineY = doc.y + 3;
      doc.moveTo(M, lineY).lineTo(M + 28, lineY).lineWidth(2).strokeColor(C.s3).stroke();
      doc.y = lineY + 8;
      reset();
    };

    // ---------- Header band ----------
    doc.rect(0, 0, 595, 112).fill(C.green);
    doc.fillColor('#a7f3d0').font('Helvetica-Bold').fontSize(8).text('ECOLEDGER  ·  SUPPLIER CARBON PASSPORT', M, 28, { characterSpacing: 1, lineBreak: false });
    const orgFontSize = org.name.length > 34 ? 17 : 22;
    doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(orgFontSize).text(org.name, M, 44, { width: W });
    const subParts = [
      org.production?.productName || org.industry,
      locationLabel ?? [org.address?.city, org.address?.state, org.address?.country].filter(Boolean).join(', '),
      `${org.companySize || 'small'} MSME`,
    ].filter(Boolean);
    doc.fillColor('#d1fae5').font('Helvetica').fontSize(9).text(subParts.join('  ·  '), M, 74, { width: W });
    doc.fillColor('#d1fae5').fontSize(9).text(
      `Reporting period ${targetPeriod}   ·   Generated ${generatedDate}   ·   Report ID ${reportId}`,
      M,
      90,
      { width: W }
    );
    pill('SELF-REPORTED ESTIMATE · NOT THIRD-PARTY VERIFIED', 595 - M - 232, 26, C.amber, C.amberBg, 232);

    // ---------- KPI cards ----------
    let y = 128;
    const cw = (W - 3 * 10) / 4;
    const unverifiedCount = activityRows.filter((r) => r.status === 'calculated' && r.unverifiedFactor).length;
    const kpiCards = [
      ['TOTAL EMISSIONS', summary.total.toLocaleString(), `kg CO2e (${(summary.total / 1000).toFixed(2)} tonnes)`],
      ['SCOPE 1 + 2', Number((summary.scope1 + summary.scope2).toFixed(2)).toLocaleString(), 'kg CO2e (direct fuel + power)'],
      [
        'CARBON INTENSITY',
        summary.carbonIntensity !== null ? String(summary.carbonIntensity) : 'N/A',
        summary.carbonIntensity !== null
          ? `kg CO2e per ${singularUnit} (${intensityBasis})`
          : intensityBasis,
      ],
      [
        'DATA QUALITY',
        `${dataQuality.confirmedInvoiceCount} ${dataQuality.confirmedInvoiceCount === 1 ? 'invoice' : 'invoices'}`,
        `${dataQuality.manualEntryCount} manual · ${unverifiedCount} unverified`,
      ],
    ];
    kpiCards.forEach((c, i) => {
      const x = M + i * (cw + 10);
      doc.roundedRect(x, y, cw, 70, 6).lineWidth(0.8).fillAndStroke(C.soft, C.line);
      doc.fillColor(C.mute).font('Helvetica-Bold').fontSize(6.5).text(c[0], x + 10, y + 9, { width: cw - 20, characterSpacing: 0.4 });
      const valFont = i === 3 ? 15 : (String(c[1]).length > 9 ? 15 : 19);
      doc.fillColor(C.ink).font('Helvetica-Bold').fontSize(valFont).text(c[1], x + 10, y + 24, { width: cw - 20, lineBreak: false });
      doc.fillColor(C.mute).font('Helvetica').fontSize(7).text(c[2], x + 10, y + 48, { width: cw - 20 });
    });
    reset();

    // ---------- Scope bar ----------
    y += 86;
    doc.fillColor(C.ink).font('Helvetica-Bold').fontSize(9).text('Where the emissions come from', M, y);
    y += 15;
    const scopeParts = [
      ['Scope 1  Direct fuel', summary.scope1, summary.scopeShares?.scope1Pct ?? (summary.total > 0 ? Number(((summary.scope1 / summary.total) * 100).toFixed(2)) : 0), C.s1],
      ['Scope 2  Grid electricity', summary.scope2, summary.scopeShares?.scope2Pct ?? (summary.total > 0 ? Number(((summary.scope2 / summary.total) * 100).toFixed(2)) : 0), C.s2],
      ['Scope 3  Purchased materials', summary.scope3, summary.scopeShares?.scope3Pct ?? (summary.total > 0 ? Number(((summary.scope3 / summary.total) * 100).toFixed(2)) : 0), C.s3],
    ];
    if (summary.total > 0) {
      let bx = M;
      scopeParts.forEach((p) => {
        const pw = (W * p[2]) / 100;
        if (pw <= 0) return;
        doc.rect(bx, y, pw, 16).fill(p[3]);
        if (pw >= 30) {
          doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(7.5).text(`${Number(p[2]).toFixed(2)}%`, bx, y + 4.5, { width: pw, align: 'center', lineBreak: false });
        }
        bx += pw;
      });
    } else {
      doc.rect(M, y, W, 16).fill(C.line);
    }
    y += 22;
    scopeParts.forEach((p, i) => {
      const lx = M + i * (W / 3);
      doc.rect(lx, y + 2, 7, 7).fill(p[3]);
      doc.fillColor(C.body).font('Helvetica-Bold').fontSize(7.5).text(p[0], lx + 12, y, { lineBreak: false });
      doc.fillColor(C.mute).font('Helvetica').text(`${p[1].toLocaleString()} kg`, lx + 12, y + 10, { lineBreak: false });
    });
    reset();
    y += 28;

    // ---------- Read this first ----------
    doc.font('Helvetica').fontSize(8);
    let notesCursorY = 23;
    const measuredNotes = readThisFirstNotes.map((n) => {
      const h = doc.heightOfString(`•  ${n}`, { width: W - 24 });
      const top = notesCursorY;
      notesCursorY += h + 3;
      return { text: `•  ${n}`, top };
    });
    const boxH = Math.max(40, notesCursorY + 8);
    doc.y = y;
    need(boxH + 14);
    const boxY = doc.y;
    doc.roundedRect(M, boxY, W, boxH, 6).lineWidth(0.8).fillAndStroke(C.amberBg, C.amberLine);
    doc.fillColor(C.amber).font('Helvetica-Bold').fontSize(8.5).text('Read this first', M + 12, boxY + 9, { width: W - 24 });
    doc.fillColor('#78350f').font('Helvetica').fontSize(8);
    measuredNotes.forEach((item) => {
      doc.text(item.text, M + 12, boxY + item.top, { width: W - 24 });
    });
    doc.y = boxY + boxH + 12;
    reset();

    // ---------- Ledger ----------
    h2('Activity ledger');
    const cols = [86, 102, 58, 72, 26, 94, 77]; // sum = 515
    const hdr = ['Period', 'Activity', 'Quantity', 'Factor', 'Ref', 'Factor status', 'CO2e (kg)'];

    const drawLedgerHeader = () => {
      need(24);
      const ry = doc.y;
      doc.rect(M, ry, W, 20).fill(C.green);
      let x = M;
      hdr.forEach((c, k) => {
        doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(7.5).text(c, x + 5, ry + 6, {
          width: cols[k] - 10,
          align: k === 6 ? 'right' : 'left',
          lineBreak: false,
        });
        x += cols[k];
      });
      doc.y = ry + 20;
      doc.x = M;
    };

    const drawLedgerRow = (r, i) => {
      const isCalc = r.status === 'calculated';
      const fKey = `${r.factorCode || r.category}:v${r.factorVersion}`;
      const refCode = isCalc ? `[${refByFactorKey.get(fKey) || '-'}]` : '-';
      const cleanUnit = r.factorUnit ? r.factorUnit.replace(/^kgCO2e\//i, '/') : '';
      const factorText = isCalc ? `${r.factorValue} ${cleanUnit}`.trim() : r.status;
      const co2Text = isCalc ? `${Number(r.emissionsKg).toLocaleString()}${r.markedIllustrative ? '*' : ''}` : 'Excluded';
      const subText = isCalc
        ? `Scope ${r.scope || '-'}${r.supplierName ? ` · ${r.supplierName}` : ''}`
        : (r.errorMessage || 'Excluded');

      doc.font('Helvetica').fontSize(6.5);
      const subH = doc.heightOfString(subText, { width: cols[1] - 10 });
      doc.font('Helvetica').fontSize(6);
      const noteH = r.dateNote ? doc.heightOfString(r.dateNote, { width: cols[0] - 8 }) : 0;
      const rowH = Math.max(28, 18 + Math.max(subH, noteH) + 4);
      if (need(rowH + 4)) {
        drawLedgerHeader();
      }
      const ry = doc.y;
      if (i % 2 === 1) doc.rect(M, ry, W, rowH).fill(C.soft);

      let x = M;
      // Col 0: Period + optional invoice date note
      doc.fillColor(C.body).font('Helvetica').fontSize(8).text(r.periodLabel || r.date, x + 5, ry + (r.dateNote ? 6 : 10), {
        width: cols[0] - 8,
        lineBreak: false,
      });
      if (r.dateNote) {
        doc.fillColor(r.dateMismatch ? C.amber : C.mute).font('Helvetica').fontSize(6).text(r.dateNote, x + 5, ry + 17, {
          width: cols[0] - 8,
        });
      }
      x += cols[0];

      // Col 1: Activity + scope/supplier
      doc.fillColor(C.ink).font('Helvetica-Bold').fontSize(8.5).text(r.shortActivity || r.category, x + 5, ry + 6, {
        width: cols[1] - 10,
        lineBreak: false,
      });
      doc.fillColor(C.mute).font('Helvetica').fontSize(6.5).text(subText, x + 5, ry + 17, { width: cols[1] - 10 });
      x += cols[1];

      // Col 2: Quantity
      doc.fillColor(C.body).font('Helvetica').fontSize(8).text(`${Number(r.quantity).toLocaleString()} ${r.unit}`, x + 5, ry + 10, {
        width: cols[2] - 10,
        lineBreak: false,
      });
      x += cols[2];

      // Col 3: Factor
      doc.fillColor(C.body).font('Helvetica').fontSize(8).text(factorText, x + 5, ry + 10, {
        width: cols[3] - 10,
        lineBreak: false,
      });
      x += cols[3];

      // Col 4: Ref
      doc.fillColor(C.body).font('Helvetica').fontSize(8).text(refCode, x + 5, ry + 10, {
        width: cols[4] - 8,
        lineBreak: false,
      });
      x += cols[4];

      // Col 5: Factor status pill
      if (!isCalc) {
        pill('Excluded', x + 5, ry + 8, C.amber, C.amberBg);
      } else if (r.unverifiedFactor || String(r.sourceStatus).toLowerCase() !== 'verified') {
        pill('Unverified', x + 5, ry + 8, C.amber, C.amberBg);
      } else if (r.geographicProxy) {
        pill(`Checked (${r.factorRegion})`, x + 5, ry + 8, '#065f46', C.mint);
      } else {
        pill('Source checked', x + 5, ry + 8, '#065f46', C.mint);
      }
      x += cols[5];

      // Col 6: CO2e
      doc.fillColor(C.ink).font('Helvetica-Bold').fontSize(9).text(co2Text, x + 5, ry + 10, {
        width: cols[6] - 10,
        align: 'right',
        lineBreak: false,
      });

      doc.y = ry + rowH;
      doc.x = M;
      doc.moveTo(M, doc.y).lineTo(M + W, doc.y).lineWidth(0.4).strokeColor(C.line).stroke();
    };

    drawLedgerHeader();
    if (activityRows.length === 0) {
      doc.fillColor(C.mute).font('Helvetica').fontSize(8.5).text('No activity records found for this period.', M, doc.y + 6, { width: W });
      doc.y += 22;
      reset();
    } else {
      activityRows.forEach((r, i) => drawLedgerRow(r, i));
    }

    // Total row
    need(26);
    const ty = doc.y;
    doc.rect(M, ty, W, 22).fill(C.mint);
    doc.fillColor(C.green).font('Helvetica-Bold').fontSize(9).text('Total', M + 6, ty + 7, { lineBreak: false });
    doc.text(`${summary.total.toLocaleString()} kg CO2e`, M + W - 170, ty + 7, { width: 164, align: 'right', lineBreak: false });
    doc.y = ty + 26;
    reset();

    const footnoteText =
      (hasIllustrativeFactor
        ? '* Indicates Unverified factor - source pending, a geographic proxy, an estimated result, or a factor validity warning.   '
        : '') +
      `Ref letters point to the factor sources table below.   Excluded Records: Rejected = ${dataQuality.rejectedCount} | Incomplete = ${dataQuality.incompleteCount}. Excluded records are never counted as zero.`;
    doc.fillColor(C.mute).font('Helvetica').fontSize(7).text(footnoteText, M, doc.y, { width: W });
    doc.moveDown(0.5);
    reset();

    // ---------- Factor sources (keep whole table on one page) ----------
    const fc = [26, 152, 64, 203, 70]; // sum = 515
    const fh = ['Ref', 'Factor', 'Value', 'Source', 'Status'];
    const preparedFactorRows = factorSourceGroups.map((grp) => {
      const nameList = grp.items.map((it) => it.name).join(', ');
      const idVerList = grp.items.map((it) => `${it.code} v${it.version}`).join(', ');
      const valList = [...new Set(grp.items.map((it) => `${it.value} ${it.unit}`))].join(' / ');
      const sourceText = grp.geographicProxy
        ? grp.region === 'UK'
          ? (/UK secondary/i.test(grp.sourceName) ? grp.sourceName : `${grp.sourceName} (UK secondary factor)`)
          : `${grp.sourceName} (${grp.region} proxy factor)`
        : grp.sourceName;

      doc.font('Helvetica-Bold').fontSize(7.5);
      const hName = doc.heightOfString(nameList, { width: fc[1] - 10 });
      doc.font('Helvetica').fontSize(6.5);
      const hId = doc.heightOfString(idVerList, { width: fc[1] - 10 });
      doc.font('Helvetica').fontSize(7.5);
      const hVal = doc.heightOfString(valList, { width: fc[2] - 10 });
      const hSrc = doc.heightOfString(sourceText, { width: fc[3] - 10 });
      const hh = Math.max(26, hName + hId + 12, hVal + 12, hSrc + 12);
      return { grp, nameList, idVerList, valList, sourceText, hName, hh };
    });

    const totalFactorH =
      44 +
      18 +
      (preparedFactorRows.length === 0
        ? 22
        : preparedFactorRows.reduce((sum, r) => sum + r.hh + 1, 0));
    if (totalFactorH <= PH - 60 - M && doc.y + totalFactorH > PH - 60) {
      doc.addPage();
      doc.y = M;
      reset();
    }

    h2('Emission factor sources');
    const drawFactorHeader = () => {
      need(20);
      const ry = doc.y;
      doc.rect(M, ry, W, 18).fill(C.teal);
      let x = M;
      fh.forEach((c, k) => {
        doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(7.5).text(c, x + 5, ry + 5, { width: fc[k] - 10, lineBreak: false });
        x += fc[k];
      });
      doc.y = ry + 18;
      reset();
    };
    drawFactorHeader();

    if (preparedFactorRows.length === 0) {
      doc.fillColor(C.mute).font('Helvetica').fontSize(8).text('No active emission factor sources applied in this period.', M, doc.y + 6, { width: W });
      doc.y += 20;
      reset();
    } else {
      preparedFactorRows.forEach((row, i) => {
        const { grp, nameList, idVerList, valList, sourceText, hName, hh } = row;
        if (need(hh + 2)) {
          drawFactorHeader();
        }
        const ry = doc.y;
        if (i % 2 === 1) doc.rect(M, ry, W, hh).fill(C.soft);
        let x = M;
        doc.fillColor(C.ink).font('Helvetica-Bold').fontSize(7.5).text(`[${grp.ref}]`, x + 5, ry + 6, { width: fc[0] - 8 });
        x += fc[0];
        doc.fillColor(C.ink).font('Helvetica-Bold').fontSize(7.5).text(nameList, x + 5, ry + 5, { width: fc[1] - 10 });
        doc.fillColor(C.mute).font('Helvetica').fontSize(6.5).text(idVerList, x + 5, ry + 5 + hName + 1, { width: fc[1] - 10 });
        x += fc[1];
        doc.fillColor(C.body).font('Helvetica').fontSize(7.5).text(valList, x + 5, ry + 6, { width: fc[2] - 10 });
        x += fc[2];
        doc.fillColor(C.body).font('Helvetica').fontSize(7.5).text(sourceText, x + 5, ry + 6, { width: fc[3] - 10 });
        x += fc[3];
        if (grp.unverified || String(grp.sourceStatus).toLowerCase() !== 'verified') {
          pill('Unverified', x + 5, ry + 6, C.amber, C.amberBg);
        } else if (grp.geographicProxy) {
          pill(`Checked (${grp.region})`, x + 5, ry + 6, '#065f46', C.mint);
        } else {
          pill('Checked', x + 5, ry + 6, '#065f46', C.mint);
        }
        doc.y = ry + hh;
        doc.x = M;
        doc.moveTo(M, doc.y).lineTo(M + W, doc.y).lineWidth(0.4).strokeColor(C.line).stroke();
      });
    }
    doc.moveDown(0.5);
    reset();

    // ---------- Supporting evidence ----------
    const rawDocEvidence = evidenceDocuments.filter((ev) => ev.sourceType === 'document' || ev.invoiceNumber);
    const seenEvidenceKeys = new Set();
    const docEvidence = rawDocEvidence.filter((ev) => {
      const key = ev.documentId || `${ev.invoiceNumber || ''}:${ev.originalName || ev.category}`;
      if (seenEvidenceKeys.has(key)) return false;
      seenEvidenceKeys.add(key);
      return true;
    });
    if (docEvidence.length > 0 || dataQuality.excludedRecords.length > 0) {
      h2('Supporting invoices & excluded records');
      if (docEvidence.length > 0) {
        doc.font('Helvetica-Bold').fontSize(8).fillColor(C.ink).text('Supporting Evidence:', M, doc.y, { width: W });
        doc.moveDown(0.2);
        doc.font('Helvetica').fontSize(8).fillColor(C.body);
        for (const ev of docEvidence) {
          need(16);
          const evLabel = ev.verificationLabel || (ev.verificationStatus === 'verified' ? 'confirmed by user' : ev.verificationStatus);
          const parts = [
            ev.invoiceNumber || null,
            ev.supplierName || null,
            ev.originalName || ev.category,
          ].filter(Boolean);
          doc.text(`${parts.join(' · ')} · `, M, doc.y, { continued: true, width: W });
          doc.fillColor(C.teal).text(evLabel);
          doc.fillColor(C.body);
          reset();
        }
      }
      if (dataQuality.excludedRecords.length > 0) {
        doc.moveDown(0.2);
        doc.font('Helvetica').fontSize(7.5).fillColor(C.amber);
        for (const rec of dataQuality.excludedRecords) {
          need(16);
          doc.text(`•  Excluded: ${rec.label} [${rec.status}] — ${rec.message}`, M, doc.y, { width: W });
          reset();
        }
      }
      doc.moveDown(0.5);
      reset();
    }

    // ---------- Roadmap ----------
    const roadmapColumns = [195, 65, 70, 80, 105]; // sum = 515
    const measureRoadmapRow = (rec) => {
      const paybackRange = rec.ranges?.paybackMonths
        ? `P10-P90: ${rec.ranges.paybackMonths.p10}-${rec.ranges.paybackMonths.p90} mo`
        : null;
      const payback = rec.paybackMonths == null ? 'No payback' : `${rec.paybackMonths} mo`;
      const cells = [
        `${rec.title} [${rec.status}]`,
        Number(rec.estimatedInvestment).toLocaleString(),
        Number(rec.annualCostSavings).toLocaleString(),
        `${Number(rec.annualEmissionReduction).toLocaleString()} kg`,
        paybackRange ? `${payback}\n${paybackRange}` : payback,
      ];
      const heights = cells.map((c, k) => {
        doc.font(k === 0 ? 'Helvetica-Bold' : 'Helvetica').fontSize(k === 0 ? 7.5 : 8);
        return doc.heightOfString(c, { width: roadmapColumns[k] - 10, align: k ? 'right' : 'left' });
      });
      return { cells, height: Math.max(20, Math.max(...heights) + 12) };
    };
    const roadmapAssumptions = `Assumptions Status: ${roadmapAssumptionsStatus}. ${ROADMAP_DISCLAIMER} Ranges (P10-P90) reflect assumption uncertainty, not measured outcomes.`;
    if (roadmapItems.length > 0) {
      const firstRow = measureRoadmapRow(roadmapItems[0]);
      doc.font('Helvetica').fontSize(7.5);
      const assumptionsHeight = doc.heightOfString(roadmapAssumptions, { width: W });
      // Reserve the heading, assumptions, table header and first row as one block.
      need(48 + assumptionsHeight + 8 + 20 + firstRow.height + 4);
    }
    h2(`Decarbonization ideas (roadmap for ${targetPeriod}, not commitments)`);
    doc.fillColor(C.mute).font('Helvetica').fontSize(7.5).text(
      roadmapAssumptions,
      M,
      doc.y,
      { width: W }
    );
    doc.moveDown(0.4);
    reset();

    if (roadmapItems.length === 0) {
      doc.fillColor(C.body).font('Helvetica').fontSize(8).text('No reduction recommendations generated for this reporting period.', M, doc.y, { width: W });
      doc.moveDown(0.5);
      reset();
    } else {
      const rc = roadmapColumns;
      const rh = ['Action (status)', 'Cost (INR)', 'Saves / yr', 'CO2 cut / yr', 'Payback'];
      const drawRoadmapHeader = () => {
        need(20);
        const ry = doc.y;
        doc.rect(M, ry, W, 18).fill(C.teal);
        let x = M;
        rh.forEach((c, k) => {
          doc.fillColor('#ffffff').font('Helvetica-Bold').fontSize(7.5).text(c, x + 5, ry + 5, {
            width: rc[k] - 10,
            align: k ? 'right' : 'left',
            lineBreak: false,
          });
          x += rc[k];
        });
        doc.y = ry + 18;
        reset();
      };
      drawRoadmapHeader();

      roadmapItems.forEach((rec, i) => {
        // Measure with the same fonts and widths used below, including padding.
        const { cells, height: hh } = measureRoadmapRow(rec);
        if (need(hh + 2)) {
          drawRoadmapHeader();
        }
        const ry = doc.y;
        if (i % 2 === 1) doc.rect(M, ry, W, hh).fill(C.soft);
        let x = M;
        cells.forEach((c, k) => {
          doc.fillColor(k === 0 ? C.ink : C.body)
            .font(k === 0 ? 'Helvetica-Bold' : 'Helvetica')
            .fontSize(k === 0 ? 7.5 : 8)
            .text(c, x + 5, ry + 6, { width: rc[k] - 10, align: k ? 'right' : 'left' });
          x += rc[k];
        });
        doc.y = ry + hh;
        doc.x = M;
        doc.moveTo(M, doc.y).lineTo(M + W, doc.y).lineWidth(0.4).strokeColor(C.line).stroke();
      });
      doc.moveDown(0.5);
      reset();
    }

    // ---------- Methodology & disclosures ----------
    h2('Method and disclosures');
    doc.font('Helvetica').fontSize(8).fillColor(C.body);
    const scope3Disclosure =
      disclosures.find((d) => d.startsWith('Scope 3 Disclosure:')) ||
      'Scope 3 Disclosure: Purchased goods emissions are quantity-based estimates using secondary industry-average emission factors.';
    const scope2Disclosure =
      disclosures.find((d) => d.startsWith('Scope 2 Methodology:')) ||
      'Scope 2 Methodology: Location-based grid emission accounting applied per GHG Protocol.';
    const productionDisclosure =
      disclosures.find((d) => d.startsWith('Production Disclosure:')) ||
      `Production Disclosure: Carbon intensity is based on ${summary.unitsProduced.toLocaleString()} ${summary.productionUnit} (${intensityBasis}).`;

    const methodLines = [
      'Formula: E = AD x EF (normalized Activity Data multiplied by Emission Factor).',
      `Scope & Out-of-Scope Boundary: This passport covers only records confirmed by the user (${coveredCategories.length > 0 ? coveredCategories.join(', ') : 'none'}). Out of scope unless recorded: freight, commuting, business travel, capital goods, waste, and sold-product use/end-of-life.`,
      scope3Disclosure,
      scope2Disclosure,
      productionDisclosure,
    ];
    for (const line of methodLines) {
      doc.font('Helvetica').fontSize(7.5);
      const lh = doc.heightOfString(`•  ${line}`, { width: W });
      need(lh + 4);
      doc.text(`•  ${line}`, M, doc.y, { width: W });
      doc.moveDown(0.2);
      reset();
    }

    // ---------- Footer on every page ----------
    const pageRange = doc.bufferedPageRange();
    for (let i = pageRange.start; i < pageRange.start + pageRange.count; i++) {
      doc.switchToPage(i);
      const prevBottom = doc.page.margins.bottom;
      doc.page.margins.bottom = 0;
      doc.moveTo(M, PH - 42).lineTo(M + W, PH - 42).lineWidth(0.5).strokeColor(C.line).stroke();
      doc.fontSize(7).font('Helvetica').fillColor(C.mute).text(
        `Supplier Carbon Passport · Report ID: ${reportId} · ${NOT_VERIFIED_NOTICE}`,
        M,
        PH - 34,
        { width: W - 64, lineBreak: false }
      );
      doc.text(`Page ${i - pageRange.start + 1} of ${pageRange.count}`, M + W - 64, PH - 34, {
        width: 64,
        align: 'right',
        lineBreak: false,
      });
      doc.page.margins.bottom = prevBottom;
    }

    doc.end();
  });
}

async function generateCarbonReportPdf({ organizationId, userId, period }) {
  const data = await buildPassportData({ organizationId, period });
  const {
    org,
    reportingRegion,
    targetPeriod,
    summary,
    singularUnit,
    intensityBasis,
    activityRows,
    factorSnapshots,
    hasIllustrativeFactor,
    hasUnverifiedFactors,
    hasGeographicProxies,
    ukSecondaryFactors,
    geographicProxyFactors,
    evidenceDocuments,
    dataQuality,
    roadmapItems,
    roadmapAssumptionsStatus,
    coveredCategories,
    disclosures,
  } = data;

  if (
    !dataQuality ||
    (dataQuality.calculatedCount === 0 &&
      (dataQuality.rejectedCount || 0) === 0 &&
      (dataQuality.incompleteCount || 0) === 0)
  ) {
    const err = new Error('Cannot publish an active Supplier Carbon Passport without at least one calculated activity');
    err.status = 409;
    throw err;
  }

  const reportId = new mongoose.Types.ObjectId().toString();
  const generatedAt = new Date();
  const generatedDate = generatedAt.toISOString().slice(0, 10);
  const filename = `supplier-carbon-passport-${org.name.toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${targetPeriod}-${reportId}.pdf`;
  const filePath = path.join(getReportsDir(), filename);

  const pdfBuffer = await renderPassportPdfBuffer({
    reportId,
    generatedDate,
    org,
    reportingRegion,
    targetPeriod,
    summary,
    singularUnit,
    intensityBasis,
    activityRows,
    hasIllustrativeFactor,
    evidenceDocuments,
    dataQuality,
    roadmapItems,
    roadmapAssumptionsStatus,
    coveredCategories,
    disclosures,
  });

  try {
    await new Promise((resolve, reject) => {
      const stream = fs.createWriteStream(filePath);
      stream.on('finish', resolve);
      stream.on('error', reject);
      stream.end(pdfBuffer);
    });
    if (fs.existsSync(filePath)) {
      const writtenStat = fs.statSync(filePath);
      if (!writtenStat.isFile() || writtenStat.size <= 5) {
        throw new Error('Written PDF artifact failed size check');
      }
    }
  } catch (writeErr) {
    removeUnpublishedPdf(filePath, reportId);
    const storageErr = new Error('Failed to persist Supplier Carbon Passport PDF artifact to storage.', { cause: writeErr });
    storageErr.status = 500;
    throw storageErr;
  }

  const pdfData = pdfBuffer.toString('base64');

  const passportData = {
    reportId,
    title: 'Supplier Carbon Passport',
    notice: NOT_VERIFIED_NOTICE,
    organizationName: org.name,
    industry: org.industry,
    companySize: org.companySize,
    reportingRegion,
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
    hasUnverifiedFactors,
    hasGeographicProxies,
    ukSecondaryFactors,
    geographicProxyFactors,
    evidenceDocuments,
    activityRows,
    dataQuality,
    roadmap: {
      assumptionsStatus: roadmapAssumptionsStatus,
      disclaimer: ROADMAP_DISCLAIMER,
      items: roadmapItems,
    },
    disclosures,
  };

  const prevActiveRows = await Report.find({
    organizationId,
    reportingPeriod: targetPeriod,
    status: 'active',
  })
    .select('_id __v')
    .lean();
  if (prevActiveRows.length > 1) {
    throw publicationRecoveryRequired(reportId, new Error('Multiple active predecessors'));
  }
  const previous = prevActiveRows[0];
  if (previous) {
    let result;
    try {
      result = await Report.updateMany({
        _id: previous._id, organizationId, reportingPeriod: targetPeriod, status: 'active',
        __v: previous.__v ?? { $exists: false },
      }, { $set: { status: 'superseded', supersededAt: generatedAt,
        supersededByReportId: reportId, __v: (previous.__v ?? -1) + 1 } });
    } catch (error) {
      try {
        await restorePublicationPredecessors({ organizationId, targetPeriod, prevActiveRows, reportId, fence: true });
      } catch (recoveryError) {
        throw publicationRecoveryRequired(reportId, new AggregateError([error, recoveryError]));
      }
      // No replacement creation was attempted.
      removeUnpublishedPdf(filePath, reportId);
      throw publicationRecoveryRequired(reportId, error);
    }
    if (result.modifiedCount !== 1) {
      removeUnpublishedPdf(filePath, reportId);
      throw Object.assign(new Error('Report publication changed concurrently'), { status: 409 });
    }
  }

  let report;
  try {
    report = await Report.create({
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
      pdfData,
      filePath,
      fileUrl: `/api/v1/reports/${reportId}/download`,
      generatedBy: userId,
      generatedAt,
    });
  } catch (createErr) {
    // A rejected write can still have committed. Reconcile by the ID and
    // ownership assigned to this candidate before touching its PDF.
    let candidate;
    try {
      candidate = await Report.findOne({ _id: reportId, organizationId, reportingPeriod: targetPeriod }).lean();
    } catch {
      console.error('[Reports] Publication outcome unavailable; candidate retained', reportId);
      throw publicationRecoveryRequired(reportId, createErr);
    }
    if (candidate) {
      if (candidate.filePath !== filePath) {
        console.error('[Reports] Candidate ownership mismatch; file retained', reportId);
        throw publicationRecoveryRequired(reportId, createErr);
      }
      return candidate;
    }
    // Only a definite rejection permits cleanup. A missing read following a
    // transport error cannot rule out a write still in flight.
    const definitelyRejected = createErr?.code === 11000 || createErr?.name === 'ValidationError';
    if (!definitelyRejected) {
      console.error('[Reports] Publication outcome uncertain; candidate retained', reportId);
    } else {
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch {
        console.error('[Reports] Candidate cleanup failed', reportId);
      }
    }
    try {
      await restorePublicationPredecessors({ organizationId, targetPeriod, prevActiveRows, reportId });
    } catch (recoveryError) {
      throw publicationRecoveryRequired(reportId, new AggregateError([createErr, recoveryError]));
    }
    if (!definitelyRejected) throw publicationRecoveryRequired(reportId, createErr);
    throw createErr;
  }

  return report;
}

async function resolveReportPdf(report) {
  if (!report) return null;

  const directFile = readValidPdfFile(report.filePath);
  if (directFile) return directFile;

  let reportsDirPath = null;
  try {
    reportsDirPath = resolveSafeReportDirPath(report.filePath);
    const fallbackFile = readValidPdfFile(reportsDirPath);
    if (fallbackFile) return fallbackFile;
  } catch {
    // Non-writable or misconfigured REPORT_DIR should not block DB recovery
  }

  if (typeof report.pdfData === 'string' && report.pdfData.trim()) {
    const decoded = Buffer.from(report.pdfData, 'base64');
    if (isValidPdfBuffer(decoded)) {
      if (reportsDirPath) {
        try {
          fs.writeFileSync(reportsDirPath, decoded);
        } catch {
          // Best-effort cache restore
        }
      }
      return { filePath: reportsDirPath || null, buffer: decoded };
    }
  }

  const pd = report.passportData;
  if (pd && pd.summary && Array.isArray(pd.activityRows)) {
    const resolvedDate =
      pd.generatedDate ||
      (report.generatedAt ? new Date(report.generatedAt).toISOString().slice(0, 10) : new Date().toISOString().slice(0, 10));
    const total = Number(pd.summary.total ?? report.totalEmissions ?? 0);
    const scope1 = Number(pd.summary.scope1 ?? report.scope1Emissions ?? 0);
    const scope2 = Number(pd.summary.scope2 ?? report.scope2Emissions ?? 0);
    const scope3 = Number(pd.summary.scope3 ?? report.scope3Emissions ?? 0);
    const summary = {
      ...pd.summary,
      total,
      scope1,
      scope2,
      scope3,
      scopeShares: pd.summary.scopeShares || {
        scope1Pct: total > 0 ? Number(((scope1 / total) * 100).toFixed(2)) : 0,
        scope2Pct: total > 0 ? Number(((scope2 / total) * 100).toFixed(2)) : 0,
        scope3Pct: total > 0 ? Number(((scope3 / total) * 100).toFixed(2)) : 0,
      },
      unitsProduced: Number(pd.summary.unitsProduced ?? report.productionUnits ?? 0),
      productionUnit: pd.summary.productionUnit || report.productionUnit || 'unit',
      productionSource: pd.summary.productionSource || report.productionSource || 'none',
      carbonIntensity: pd.summary.carbonIntensity ?? report.carbonIntensity ?? null,
    };

    const rendered = await renderPassportPdfBuffer({
      reportId: pd.reportId || String(report._id),
      generatedDate: resolvedDate,
      org: {
        name: pd.organizationName || report.title || 'Organization',
        industry: pd.industry || 'manufacturing',
        companySize: pd.companySize || 'small',
        production: { productName: pd.productName || 'Manufactured Goods' },
        address: {},
      },
      locationLabel: pd.location || '',
      reportingRegion: pd.reportingRegion || 'India',
      targetPeriod: pd.reportingPeriod || report.reportingPeriod,
      summary,
      singularUnit: summary.singularUnit || formatSingularUnit(summary.productionUnit),
      intensityBasis: summary.intensityBasis || formatIntensityBasis(summary.productionSource),
      activityRows: pd.activityRows,
      hasIllustrativeFactor: Boolean(pd.hasIllustrativeFactor),
      evidenceDocuments: Array.isArray(pd.evidenceDocuments) ? pd.evidenceDocuments : [],
      dataQuality: {
        confirmedInvoiceCount: Number(pd.dataQuality?.confirmedInvoiceCount || 0),
        manualEntryCount: Number(pd.dataQuality?.manualEntryCount || 0),
        rejectedCount: Number(pd.dataQuality?.rejectedCount || 0),
        incompleteCount: Number(pd.dataQuality?.incompleteCount || 0),
        excludedRecords: Array.isArray(pd.dataQuality?.excludedRecords) ? pd.dataQuality.excludedRecords : [],
      },
      roadmapItems: Array.isArray(pd.roadmap?.items) ? pd.roadmap.items : [],
      roadmapAssumptionsStatus: pd.roadmap?.assumptionsStatus || 'unverified',
      coveredCategories: Array.isArray(pd.coveredCategories) ? pd.coveredCategories : [],
      disclosures: Array.isArray(pd.disclosures) ? pd.disclosures : Array.isArray(report.disclosures) ? report.disclosures : [],
    });

    if (reportsDirPath) {
      try {
        fs.writeFileSync(reportsDirPath, rendered);
      } catch {
        // Best-effort cache restore
      }
    }
    return { filePath: reportsDirPath || null, buffer: rendered };
  }

  return null;
}

module.exports = {
  generateCarbonReportPdf,
  buildPassportData,
  resolveReportPdf,
  renderPassportPdfBuffer,
  formatSingularUnit,
  NOT_VERIFIED_NOTICE,
  ROADMAP_DISCLAIMER,
};
