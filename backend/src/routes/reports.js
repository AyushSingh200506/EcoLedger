const crypto = require('crypto');
const fs = require('fs');
const express = require('express');

const PassportLink = require('../models/PassportLink');
const Report = require('../models/Report');
const { authenticate, requireRole } = require('../middleware/auth');
const { logAudit } = require('../services/auditService');
const { getLatestPeriod } = require('../services/calculationService');
const { buildPassportData, generateCarbonReportPdf, NOT_VERIFIED_NOTICE, ROADMAP_DISCLAIMER } = require('../services/reportService');
const { parsePeriodParam } = require('../utils/validation');

const router = express.Router();
router.use(authenticate);

router.post('/generate', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const requestedPeriod = parsePeriodParam(req.body.period);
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

    res.status(201).json(report);
  } catch (err) {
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
    const data = await buildPassportData({
      organizationId: req.organizationId,
      period,
    });
    res.json({
      title: 'Supplier Carbon Passport',
      notice: NOT_VERIFIED_NOTICE,
      organizationName: data.org.name,
      industry: data.org.industry,
      companySize: data.org.companySize,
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
      ukSecondaryFactors: data.ukSecondaryFactors,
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
    const includeSuperseded = req.query.includeSuperseded === 'true';
    const filter = includeSuperseded
      ? { organizationId: req.organizationId }
      : { organizationId: req.organizationId, status: { $ne: 'superseded' } };

    const rawReports = await Report.find(filter)
      .sort({ generatedAt: -1, createdAt: -1 })
      .lean();

    const normalized = rawReports
      .map((r) => ({
        ...r,
        status: r.status || 'active',
        generatedAt: r.generatedAt || r.createdAt || null,
      }))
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
    const report = await Report.findOne({ _id: req.params.id, organizationId: req.organizationId }).lean();
    if (!report) return res.status(404).json({ error: 'Report not found' });
    res.json(report);
  } catch (err) {
    next(err);
  }
});

router.get('/:id/download', async (req, res, next) => {
  try {
    const report = await Report.findOne({ _id: req.params.id, organizationId: req.organizationId }).lean();
    if (!report) return res.status(404).json({ error: 'Report not found' });
    if (!fs.existsSync(report.filePath)) {
      return res.status(404).json({ error: 'Report PDF file not found on disk' });
    }
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `attachment; filename="Supplier-Carbon-Passport-${report.reportingPeriod}.pdf"`);
    fs.createReadStream(report.filePath).pipe(res);
  } catch (err) {
    next(err);
  }
});

router.post('/:id/share', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const report = await Report.findOne({ _id: req.params.id, organizationId: req.organizationId }).lean();
    if (!report) return res.status(404).json({ error: 'Report not found' });

    const token = crypto.randomBytes(24).toString('hex');
    const expiresAt = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    const link = await PassportLink.create({
      token,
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
      token: link.token,
      reportId: report._id,
      reportingPeriod: report.reportingPeriod,
      expiresAt: link.expiresAt,
      sharePath: `/passport/${link.token}`,
    });
  } catch (err) {
    next(err);
  }
});

router.get('/:id/shares', async (req, res, next) => {
  try {
    const report = await Report.findOne({ _id: req.params.id, organizationId: req.organizationId }).lean();
    if (!report) return res.status(404).json({ error: 'Report not found' });

    const links = await PassportLink.find({
      reportId: report._id,
      organizationId: req.organizationId,
    })
      .sort({ createdAt: -1 })
      .lean();
    res.json(links);
  } catch (err) {
    next(err);
  }
});

router.delete('/:id/share/:token', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const link = await PassportLink.findOne({
      reportId: req.params.id,
      organizationId: req.organizationId,
      token: req.params.token,
    });
    if (!link) return res.status(404).json({ error: 'Share link not found' });

    link.revokedAt = new Date();
    await link.save();

    await logAudit({
      organizationId: req.organizationId,
      userId: req.user._id,
      action: 'PASSPORT_SHARE_REVOKED',
      entityType: 'PassportLink',
      entityId: link._id,
      details: { reportId: req.params.id },
    });

    res.json({ message: 'Share link revoked', token: link.token, revokedAt: link.revokedAt });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
