const fs = require('fs');
const express = require('express');

const Report = require('../models/Report');
const { authenticate, requireRole } = require('../middleware/auth');
const { logAudit } = require('../services/auditService');
const { generateCarbonReportPdf } = require('../services/reportService');

const router = express.Router();
router.use(authenticate);

router.post('/generate', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const period = req.body.period || '2026-11';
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

router.get('/', async (req, res, next) => {
  try {
    const reports = await Report.find({ organizationId: req.organizationId })
      .sort({ generatedAt: -1 })
      .lean();
    res.json(reports);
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
    res.setHeader('Content-Disposition', `attachment; filename="EcoLedger-Report-${report.reportingPeriod}.pdf"`);
    fs.createReadStream(report.filePath).pipe(res);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
