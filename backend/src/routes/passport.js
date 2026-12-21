const express = require('express');

const PassportLink = require('../models/PassportLink');
const Report = require('../models/Report');

const router = express.Router();

router.get('/:token', async (req, res, next) => {
  try {
    const link = await PassportLink.findOne({ token: req.params.token }).lean();
    if (!link) {
      return res.status(404).json({ error: 'Passport share link not found' });
    }
    if (link.revokedAt) {
      return res.status(410).json({ error: 'Passport share link has been revoked' });
    }
    if (new Date(link.expiresAt) < new Date()) {
      return res.status(410).json({ error: 'Passport share link has expired' });
    }

    const report = await Report.findOne({
      _id: link.reportId,
      organizationId: link.organizationId,
      reportingPeriod: link.reportingPeriod,
    }).lean();

    if (!report || !report.passportData) {
      return res.status(404).json({ error: 'Passport report data not found' });
    }

    res.json({
      ...report.passportData,
      expiresAt: link.expiresAt,
      readOnly: true,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
