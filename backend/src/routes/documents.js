const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const multer = require('multer');

const Activity = require('../models/Activity');
const Document = require('../models/Document');
const { authenticate, requireRole } = require('../middleware/auth');
const { logAudit } = require('../services/auditService');
const { runCalculations } = require('../services/calculationService');
const { callOcrProcess, PythonServiceUnavailableError } = require('../services/pythonClient');
const { parsePeriodParam } = require('../utils/validation');

const router = express.Router();
router.use(authenticate);

const UPLOADS_DIR = path.join(__dirname, '..', '..', 'uploads');
if (!fs.existsSync(UPLOADS_DIR)) {
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
}

const ALLOWED_UPLOAD_TYPES = {
  '.pdf': ['application/pdf'],
  '.png': ['image/png'],
  '.jpg': ['image/jpeg', 'image/pjpeg'],
  '.jpeg': ['image/jpeg', 'image/pjpeg'],
  '.csv': ['text/csv', 'application/csv', 'application/vnd.ms-excel'],
};

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOADS_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const safeExt = Object.prototype.hasOwnProperty.call(ALLOWED_UPLOAD_TYPES, ext) ? ext : '';
    cb(null, `${crypto.randomBytes(16).toString('hex')}${safeExt}`);
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 10 * 1024 * 1024 }, // 10 MB limit
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase();
    const mime = String(file.mimetype || '').toLowerCase();
    const allowedMimes = ALLOWED_UPLOAD_TYPES[ext];
    if (allowedMimes && allowedMimes.includes(mime)) {
      cb(null, true);
    } else {
      const err = new Error('Unsupported file type. Upload PDF, PNG, JPG, JPEG, or CSV with matching MIME type.');
      err.status = 400;
      cb(err);
    }
  },
});

router.post('/upload', requireRole('owner', 'manager'), upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }

    const fileBuf = fs.readFileSync(req.file.path);
    const fileHash = crypto.createHash('sha256').update(fileBuf).digest('hex');

    // Duplicate invoice detection within same organization
    const existingDuplicate = await Document.findOne({
      organizationId: req.organizationId,
      'file.fileHash': fileHash,
    }).lean();

    const doc = await Document.create({
      organizationId: req.organizationId,
      documentType: req.body.documentType || 'other',
      file: {
        originalName: req.file.originalname,
        storageKey: req.file.filename,
        mimeType: req.file.mimetype,
        sizeBytes: req.file.size,
        fileHash,
      },
      isDuplicate: Boolean(existingDuplicate),
      duplicateOfDocumentId: existingDuplicate ? existingDuplicate._id : null,
      processingStatus: 'uploaded',
      verificationStatus: 'pending',
      uploadedBy: req.user._id,
    });

    await logAudit({
      organizationId: req.organizationId,
      userId: req.user._id,
      action: 'DOCUMENT_UPLOADED',
      entityType: 'Document',
      entityId: doc._id,
      details: { originalName: req.file.originalname, isDuplicate: doc.isDuplicate },
    });

    res.status(201).json(doc);
  } catch (err) {
    next(err);
  }
});

router.get('/', async (req, res, next) => {
  try {
    const docs = await Document.find({ organizationId: req.organizationId })
      .sort({ createdAt: -1 })
      .lean();
    res.json(docs);
  } catch (err) {
    next(err);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const doc = await Document.findOne({ _id: req.params.id, organizationId: req.organizationId }).lean();
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    res.json(doc);
  } catch (err) {
    next(err);
  }
});

router.post('/:id/process', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const doc = await Document.findOne({ _id: req.params.id, organizationId: req.organizationId });
    if (!doc) return res.status(404).json({ error: 'Document not found' });

    doc.processingStatus = 'processing';
    await doc.save();

    const fullPath = path.join(UPLOADS_DIR, doc.file.storageKey);
    if (!fs.existsSync(fullPath)) {
      doc.processingStatus = 'failed';
      doc.errorMessage = 'Uploaded file missing from storage';
      await doc.save();
      return res.status(404).json({ error: doc.errorMessage });
    }

    try {
      const result = await callOcrProcess(fullPath, doc.file.originalName, doc.file.mimeType);
      doc.processingStatus = 'completed';
      doc.extractionEngine = result.engine;
      doc.rawText = result.rawText || '';
      doc.extractedData = result.extractedData;
      doc.documentType = result.extractedData?.documentType || doc.documentType;
      doc.errorMessage = null;
      await doc.save();
      res.json(doc);
    } catch (err) {
      doc.processingStatus = 'failed';
      doc.errorMessage = err.message;
      await doc.save();
      if (err instanceof PythonServiceUnavailableError || err.status === 503) {
        return res.status(503).json({ error: err.message });
      }
      res.status(502).json({ error: 'Document extraction service failed', detail: doc.errorMessage, document: doc });
    }
  } catch (err) {
    next(err);
  }
});

router.get('/:id/status', async (req, res, next) => {
  try {
    const doc = await Document.findOne({ _id: req.params.id, organizationId: req.organizationId })
      .select('processingStatus verificationStatus extractedData isDuplicate errorMessage')
      .lean();
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    res.json(doc);
  } catch (err) {
    next(err);
  }
});

router.patch('/:id/reject', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const doc = await Document.findOne({ _id: req.params.id, organizationId: req.organizationId });
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    if (doc.verificationStatus === 'verified' || doc.linkedActivityId) {
      return res.status(409).json({ error: 'Already verified document cannot be marked rejected' });
    }

    const reason = typeof req.body?.reason === 'string' && req.body.reason.trim()
      ? req.body.reason.trim()
      : 'Rejected during human review';
    doc.verificationStatus = 'rejected';
    doc.errorMessage = reason;
    await doc.save();

    await logAudit({
      organizationId: req.organizationId,
      userId: req.user._id,
      action: 'DOCUMENT_REJECTED',
      entityType: 'Document',
      entityId: doc._id,
      details: { reason },
    });

    res.json(doc);
  } catch (err) {
    next(err);
  }
});

// Human-in-the-loop verification: confirm extracted fields and save as a verified Activity
router.patch('/:id/confirm', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const doc = await Document.findOne({ _id: req.params.id, organizationId: req.organizationId });
    if (!doc) return res.status(404).json({ error: 'Document not found' });

    if (doc.verificationStatus === 'rejected') {
      return res.status(400).json({ error: 'Rejected document cannot be confirmed. Upload a corrected file.' });
    }
    if (doc.verificationStatus === 'verified' || doc.linkedActivityId) {
      return res.status(409).json({ error: 'This document has already been confirmed to an activity.' });
    }
    if (doc.processingStatus === 'failed') {
      return res.status(400).json({ error: 'Failed extraction cannot be confirmed without reprocessing.' });
    }

    const {
      activityType,
      subType,
      fuelType,
      materialType,
      quantity,
      unit,
      reportingPeriodKey,
      amount,
      supplierName,
      invoiceNumber,
      allowDuplicate,
    } = req.body;

    if (doc.isDuplicate && !allowDuplicate) {
      return res.status(409).json({
        error: 'This invoice matches an existing uploaded document. Pass allowDuplicate=true if you intentionally want to record it again.',
      });
    }

    const numericQty = Number(quantity);
    if (quantity === undefined || quantity === null || quantity === '' || !Number.isFinite(numericQty) || numericQty < 0) {
      return res.status(400).json({ error: 'Valid non-negative quantity is required' });
    }

    const rawPeriod = reportingPeriodKey || doc.extractedData?.billingMonth || new Date().toISOString().slice(0, 7);
    const period = parsePeriodParam(rawPeriod, { required: true, fieldName: 'reportingPeriodKey' });
    const resolvedActivityType = activityType || doc.extractedData?.activityType || 'electricity';
    const resolvedInvoiceNo = String(invoiceNumber || doc.extractedData?.invoiceNumber || '').trim();
    if (resolvedInvoiceNo && !allowDuplicate) {
      const existingInv = await Activity.findOne({
        organizationId: req.organizationId,
        reportingPeriodKey: period,
        activityType: resolvedActivityType,
        invoiceNumber: resolvedInvoiceNo,
      }).lean();
      if (existingInv) {
        return res.status(409).json({
          error: `An activity for invoice '${resolvedInvoiceNo}' already exists in ${period}. Pass allowDuplicate=true to override.`,
        });
      }
    }

    const activity = await Activity.create({
      organizationId: req.organizationId,
      activityType: resolvedActivityType,
      category:
        resolvedActivityType === 'fuel'
          ? 'stationary_combustion'
          : resolvedActivityType === 'purchased_material'
          ? 'purchased_goods'
          : 'purchased_electricity',
      subType: subType || fuelType || materialType || doc.extractedData?.subType || (resolvedActivityType === 'electricity' ? 'grid' : ''),
      fuelType: fuelType || doc.extractedData?.fuelType || null,
      materialType: materialType || doc.extractedData?.materialType || null,
      supplierName: supplierName || doc.extractedData?.supplierName || null,
      invoiceNumber: resolvedInvoiceNo || null,
      quantity: numericQty,
      unit: unit || doc.extractedData?.unit || 'kWh',
      reportingPeriodKey: period,
      cost: { amount: Number(amount ?? doc.extractedData?.amount ?? 0), currency: 'INR' },
      sourceType: 'document',
      documentId: doc._id,
      verificationStatus: 'verified',
      createdBy: req.user._id,
    });

    doc.verificationStatus = 'verified';
    doc.linkedActivityId = activity._id;
    doc.extractedData = {
      ...(doc.extractedData || {}),
      activityType: activity.activityType,
      subType: activity.subType,
      quantity: activity.quantity,
      unit: activity.unit,
      amount: activity.cost.amount,
      billingMonth: period,
    };
    await doc.save();

    // Trigger carbon calculation for the affected period
    const summary = await runCalculations({
      organizationId: req.organizationId,
      period,
      recalculate: false,
      markPendingOnOutage: true,
    });

    await logAudit({
      organizationId: req.organizationId,
      userId: req.user._id,
      action: 'DOCUMENT_CONFIRMED_TO_ACTIVITY',
      entityType: 'Activity',
      entityId: activity._id,
      details: { documentId: doc._id, period },
    });

    res.json({ document: doc, activity, summary });
  } catch (err) {
    if (err.status === 400 || err.name === 'ValidationError' || err.message.includes('required')) {
      return res.status(400).json({ error: err.message });
    }
    next(err);
  }
});

module.exports = router;
