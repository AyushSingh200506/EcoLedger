const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');

const PassportLink = require('../models/PassportLink');
const Report = require('../models/Report');
const { authenticate, requireRole } = require('../middleware/auth');
const { logAudit } = require('../services/auditService');
const { hashShareToken, findPassportLinkByToken } = require('../services/passportToken');
const { getLatestPeriod } = require('../services/calculationService');
const {
  buildPassportData,
  generateCarbonReportPdf,
  resolveReportPdf,
  NOT_VERIFIED_NOTICE,
  ROADMAP_DISCLAIMER,
} = require('../services/reportService');
const {
  parsePeriodParam,
  parseObjectIdParam,
  parseShareTokenParam,
  parseOptionalBooleanQuery,
  requireObjectBody,
} = require('../utils/validation');

const router = express.Router();
router.use(authenticate);

const SHARE_LINK_TTL_DAYS = 30;
const SHARE_LINK_TTL_MS = SHARE_LINK_TTL_DAYS * 24 * 60 * 60 * 1000;

function serializePublicReport(report) {
  if (!report) return report;
  const obj = typeof report.toObject === 'function' ? report.toObject() : { ...report };
  delete obj.filePath;
  delete obj.pdfData;
  return obj;
}

function toIsoTimestamp(value) {
  if (!value) return null;
  const dt = value instanceof Date ? value : new Date(value);
  return Number.isFinite(dt.getTime()) ? dt.toISOString() : null;
}

router.post('/generate', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const body = requireObjectBody(req, { allowEmpty: true });
    const requestedPeriod = parsePeriodParam(body.period);
    const period = requestedPeriod || (await getLatestPeriod(req.organizationId));
    if (!period) {
      return res.status(400).json({ error: 'No reporting period provided and no verified activities found' });
    }
    const report = await generateCarbonReportPdf({
      organizationId: req.organizationId,
      userId: req.user._id,
      period,
    });

    await logAudit({
      organizationId: req.organizationId,
      userId: req.user._id,
      action: 'REPORT_GENERATED',
      entityType: 'Report',
      entityId: report._id,
      details: { period },
    });

    res.status(201).json(serializePublicReport(report));
  } catch (err) {
    if (err.code === 'REPORT_PUBLICATION_RECOVERY_REQUIRED') {
      return res.status(503).json({
        error: 'Report publication needs recovery. Review the report before retrying.',
        recoveryRequired: true, reportId: err.reportId,
      });
    }
    next(err);
  }
});

router.get('/preview', async (req, res, next) => {
  try {
    const requestedPeriod = parsePeriodParam(req.query.period);
    const period = requestedPeriod || (await getLatestPeriod(req.organizationId));
    if (!period) {
      return res.status(404).json({ error: 'No reporting period provided and no verified activities found' });
    }
    const canWrite = ['owner', 'manager'].includes(req.user?.role);
    const data = await buildPassportData({
      organizationId: req.organizationId,
      period,
      skipAutoRetry: !canWrite,
    });
    res.json({
      title: 'Supplier Carbon Passport',
      notice: NOT_VERIFIED_NOTICE,
      organizationName: data.org.name,
      industry: data.org.industry,
      companySize: data.org.companySize,
      reportingRegion: data.reportingRegion,
      reportingPeriod: data.targetPeriod,
      summary: {
        ...data.summary,
        singularUnit: data.singularUnit,
        intensityBasis: data.intensityBasis,
      },
      coveredCategories: data.coveredCategories,
      factorSnapshots: data.factorSnapshots,
      hasIllustrativeFactor: data.hasIllustrativeFactor,
      hasUnverifiedFactors: data.hasUnverifiedFactors,
      hasGeographicProxies: data.hasGeographicProxies,
      ukSecondaryFactors: data.ukSecondaryFactors,
      geographicProxyFactors: data.geographicProxyFactors,
      evidenceDocuments: data.evidenceDocuments,
      activityRows: data.activityRows,
      dataQuality: data.dataQuality,
      roadmap: {
        assumptionsStatus: data.roadmapAssumptionsStatus,
        disclaimer: ROADMAP_DISCLAIMER,
        items: data.roadmapItems,
      },
      disclosures: data.disclosures,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/', async (req, res, next) => {
  try {
    const includeSuperseded =
      parseOptionalBooleanQuery(req.query.includeSuperseded, 'includeSuperseded') === true;
    const filter = includeSuperseded
      ? { organizationId: req.organizationId }
      : { organizationId: req.organizationId, status: { $ne: 'superseded' } };

    const rawReports = await Report.find(filter)
      .sort({ generatedAt: -1, createdAt: -1 })
      .lean();

    const normalized = rawReports
      .map((r) => {
        const publicReport = serializePublicReport(r);
        return {
          ...publicReport,
          status: publicReport.status || 'active',
          generatedAt: publicReport.generatedAt || publicReport.createdAt || null,
        };
      })
      .sort((a, b) => {
        const ta = a.generatedAt ? new Date(a.generatedAt).getTime() : 0;
        const tb = b.generatedAt ? new Date(b.generatedAt).getTime() : 0;
        return tb - ta;
      });

    if (includeSuperseded) {
      return res.json(normalized);
    }

    // Keep at most one current passport per reportingPeriod
    const seenPeriods = new Set();
    const current = [];
    for (const r of normalized) {
      if (seenPeriods.has(r.reportingPeriod)) continue;
      seenPeriods.add(r.reportingPeriod);
      current.push(r);
    }
    res.json(current);
  } catch (err) {
    next(err);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const reportId = parseObjectIdParam(req.params.id, 'reportId');
    const report = await Report.findOne({ _id: reportId, organizationId: req.organizationId }).lean();
    if (!report) return res.status(404).json({ error: 'Report not found' });
    res.json(serializePublicReport(report));
  } catch (err) {
    next(err);
  }
});

router.get('/:id/download', async (req, res, next) => {
  try {
    const reportId = parseObjectIdParam(req.params.id, 'reportId');
    const report = await Report.findOne({ _id: reportId, organizationId: req.organizationId }).lean();
    if (!report) return res.status(404).json({ error: 'Report not found' });

    const resolved = await resolveReportPdf(report);
    if (!resolved) {
      return res.status(404).json({ error: 'Report PDF file not found on disk' });
    }

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Disposition', `attachment; filename="Supplier-Carbon-Passport-${report.reportingPeriod}.pdf"`);
    if (resolved.buffer) {
      res.setHeader('Content-Length', resolved.buffer.length);
      return res.send(resolved.buffer);
    }

    const readStream = fs.createReadStream(resolved.filePath);
    readStream.on('error', (streamErr) => {
      if (!res.headersSent) next(streamErr);
      else res.destroy(streamErr);
    });
    readStream.pipe(res);
  } catch (err) {
    next(err);
  }
});

router.post('/:id/share', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const reportId = parseObjectIdParam(req.params.id, 'reportId');
    requireObjectBody(req, { allowEmpty: true });
    const report = await Report.findOne({ _id: reportId, organizationId: req.organizationId }).lean();
    if (!report) return res.status(404).json({ error: 'Report not found' });
    if (report.status === 'superseded') {
      return res.status(409).json({ error: 'Cannot create a share link for a superseded report' });
    }

    const rawToken = crypto.randomBytes(24).toString('hex');
    const createdAt = new Date();
    const expiresAt = new Date(createdAt.getTime() + SHARE_LINK_TTL_MS);
    const link = await PassportLink.create({
      token: hashShareToken(rawToken),
      organizationId: req.organizationId,
      reportId: report._id,
      reportingPeriod: report.reportingPeriod,
      expiresAt,
      createdBy: req.user._id,
    });

    await logAudit({
      organizationId: req.organizationId,
      userId: req.user._id,
      action: 'PASSPORT_SHARE_CREATED',
      entityType: 'PassportLink',
      entityId: link._id,
      details: { reportId: report._id, reportingPeriod: report.reportingPeriod, expiresAt },
    });

    res.status(201).json({
      id: String(link._id),
      token: rawToken,
      reportId: report._id,
      reportingPeriod: report.reportingPeriod,
      createdAt: toIsoTimestamp(link.createdAt || createdAt),
      expiresAt: toIsoTimestamp(link.expiresAt || expiresAt),
      validDays: SHARE_LINK_TTL_DAYS,
      sharePath: `/passport/${rawToken}`,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/:id/shares', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const reportId = parseObjectIdParam(req.params.id, 'reportId');
    const report = await Report.findOne({ _id: reportId, organizationId: req.organizationId }).lean();
    if (!report) return res.status(404).json({ error: 'Report not found' });

    const links = await PassportLink.find({
      reportId: report._id,
      organizationId: req.organizationId,
    })
      .select('-token')
      .sort({ createdAt: -1 })
      .lean();
    res.json(
      links.map(({ token, ...safeLink }) => ({
        ...safeLink,
        createdAt: toIsoTimestamp(safeLink.createdAt),
        expiresAt: toIsoTimestamp(safeLink.expiresAt),
        revokedAt: toIsoTimestamp(safeLink.revokedAt),
      }))
    );
  } catch (err) {
    next(err);
  }
});

router.delete('/:id/share/:token', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const reportId = parseObjectIdParam(req.params.id, 'reportId');
    const tokenParam = parseShareTokenParam(req.params.token, 'token');
    const baseScope = {
      reportId,
      organizationId: req.organizationId,
    };
    let link = await findPassportLinkByToken(PassportLink, tokenParam, baseScope);
    if (!link && /^[a-f0-9]{24}$/i.test(tokenParam)) {
      link = await PassportLink.findOne({ ...baseScope, _id: tokenParam });
    }
    if (!link) return res.status(404).json({ error: 'Share link not found' });

    link.revokedAt = new Date();
    await link.save();

    await logAudit({
      organizationId: req.organizationId,
      userId: req.user._id,
      action: 'PASSPORT_SHARE_REVOKED',
      entityType: 'PassportLink',
      entityId: link._id,
      details: { reportId },
    });

    res.json({ message: 'Share link revoked', id: link._id, revokedAt: link.revokedAt });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
