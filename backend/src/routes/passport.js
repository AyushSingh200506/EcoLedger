const express = require('express');

const PassportLink = require('../models/PassportLink');
const Report = require('../models/Report');
const { parseShareTokenParam } = require('../utils/validation');
const { findPassportLinkByToken } = require('../services/passportToken');

const router = express.Router();

function redactPublicPassportData(passportData) {
  const safeActivityRows = Array.isArray(passportData.activityRows)
    ? passportData.activityRows.map(({ supplierName, ...row }) => row)
    : passportData.activityRows;
  const safeEvidenceDocuments = Array.isArray(passportData.evidenceDocuments)
    ? passportData.evidenceDocuments.map(
        ({ originalName, invoiceNumber, supplierName, ...ev }) => ev
      )
    : passportData.evidenceDocuments;

  return {
    ...passportData,
    activityRows: safeActivityRows,
    evidenceDocuments: safeEvidenceDocuments,
  };
}

router.get('/:token', async (req, res, next) => {
  try {
    const rawToken = parseShareTokenParam(req.params.token, 'token');
    const link = await findPassportLinkByToken(PassportLink, rawToken, {}, { lean: true });
    if (!link) {
      return res.status(404).json({ error: 'Passport share link not found' });
    }
    if (link.revokedAt) {
      return res.status(410).json({ error: 'Passport share link has been revoked' });
    }
    if (!(link.expiresAt instanceof Date) ||
        !Number.isFinite(link.expiresAt.getTime()) ||
        link.expiresAt.getTime() <= Date.now()) {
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
    if (report.status === 'superseded') {
      return res.status(410).json({ error: 'Passport share link refers to a superseded report' });
    }

    res.json({
      ...redactPublicPassportData(report.passportData),
      createdAt: link.createdAt ? new Date(link.createdAt).toISOString() : null,
      expiresAt: link.expiresAt.toISOString(),
      validDays: 30,
      readOnly: true,
    });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
