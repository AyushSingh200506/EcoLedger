const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const multer = require('multer');
const { Types } = require('mongoose');

const { LocalModel } = require('../config/localModel');
const Activity = require('../models/Activity');
const AuditLog = require('../models/AuditLog');
const Document = require('../models/Document');
const User = require('../models/User');
const { authenticate, requireRole } = require('../middleware/auth');
const { logAudit } = require('../services/auditService');
const { runCalculations } = require('../services/calculationService');
const { callOcrProcess, PythonServiceUnavailableError, UNAVAILABLE_MESSAGE } = require('../services/pythonClient');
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

const EXTRACTION_FAILED = 'Document extraction service failed';
const FILE_MISSING = 'Uploaded file missing from storage';
const SAFE_PROCESSING_ERRORS = new Set([EXTRACTION_FAILED, FILE_MISSING, UNAVAILABLE_MESSAGE]);
const REVIEW_REQUIRED = 'Some information could not be extracted. Please verify manually.';
const REVIEW_WARNINGS = new Set([
  'Invoice date not found; please verify date or billing month manually.',
  'Computed electricity consumption from Current minus Previous meter reading; please verify.',
  'Could not identify the document type; choose it manually',
  'Could not confidently detect quantity; please enter manually.',
]);

// Older failures and OCR warnings can contain exception text. Filter the response
// without rewriting saved evidence or discarding ordinary human rejection reasons.
function publicDocument(doc, rejectionReason) {
  const data = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  const humanRejection = data.verificationStatus === 'rejected' &&
    typeof rejectionReason === 'string' && data.errorMessage === rejectionReason;
  if (data.errorMessage && !humanRejection && !SAFE_PROCESSING_ERRORS.has(data.errorMessage)) {
    data.errorMessage = EXTRACTION_FAILED;
  }
  const rawWarnings = data.extractedData?.warnings;
  if (rawWarnings != null) {
    const warnings = Array.isArray(rawWarnings)
      ? rawWarnings.map(warning => REVIEW_WARNINGS.has(warning) ? warning : REVIEW_REQUIRED)
      : [REVIEW_REQUIRED];
    data.extractedData = { ...data.extractedData, warnings };
  }
  return data;
}

// Local queries coerce values to strings, so recheck identities without coercion.
function evidenceId(value) {
  if (value instanceof Types.ObjectId) return value.toHexString();
  return typeof value === 'string' && /^[a-f0-9]{24}$/.test(value) ? value : null;
}

function evidenceTime(value) {
  if (value instanceof Date) return value.getTime();
  if (typeof value !== 'string') return NaN;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value ? date.getTime() : NaN;
}

// Resolve chronology before comparing reasons. Neither query order nor random
// local IDs can break a tie between conflicting reviews.
function latestRejection(entries, orgId, docId, now) {
  let latest;
  let conflict = false;
  for (const entry of entries) {
    if (evidenceId(entry.organizationId) !== orgId || evidenceId(entry.entityId) !== docId ||
        entry.action !== 'DOCUMENT_REJECTED' || entry.entityType !== 'Document') return null;

    let time;
    if (AuditLog instanceof LocalModel) {
      const created = evidenceTime(entry.createdAt);
      time = entry.timestamp === undefined ? created : evidenceTime(entry.timestamp);
      if (entry.createdAt !== undefined && (!Number.isFinite(created) || created !== time)) return null;
    } else {
      time = evidenceTime(entry.timestamp);
    }
    if (!Number.isFinite(time) || time > now + 30000) return null;
    const reviewer = evidenceId(entry.userId);
    const reason = entry.details?.reason;
    if (!latest || time > latest.time) {
      latest = { time, reviewer, reason };
      conflict = false;
    } else if (time === latest.time && (reviewer !== latest.reviewer || reason !== latest.reason)) {
      conflict = true;
    }
  }
  return conflict ? null : latest;
}

async function rejectionReasons(rejected, orgId) {
  const candidates = new Map();
  const now = Date.now();
  for (const doc of rejected) {
    const id = evidenceId(doc._id);
    let entries;
    if (AuditLog instanceof LocalModel) {
      entries = AuditLog.findRejectionEvidence(orgId, id);
    } else {
      // Read raw BSON so Mongoose cannot cast malformed identities into valid ones.
      const identities = value => [value, new Types.ObjectId(value)];
      entries = await AuditLog.collection.find({
        organizationId: { $in: identities(orgId) },
        entityId: { $in: identities(id) },
        action: 'DOCUMENT_REJECTED',
        entityType: 'Document',
      }, { projection: {
        organizationId: 1, entityId: 1, userId: 1, action: 1, entityType: 1, timestamp: 1, details: 1,
      } }).limit(101).toArray();
    }
    // Overflow makes the entire document ambiguous, regardless of query order.
    if (entries.length > 100) continue;
    const latest = latestRejection(entries, orgId, id, now);
    if (latest?.reviewer && latest.reason === doc.errorMessage) candidates.set(id, latest);
  }
  if (!candidates.size) return new Map();

  // The audit records the actor and tenant at rejection. Current membership can
  // rule out inconsistent evidence, but cannot prove historical membership.
  const reviewerIds = new Set([...candidates.values()].map(entry => entry.reviewer));
  const users = await User.find({ organizationId: orgId, _id: { $in: [...reviewerIds] } })
    .select('organizationId role createdAt').lean();
  const reviewers = new Map();
  for (const user of users) {
    if (evidenceId(user.organizationId) === orgId && ['owner', 'manager'].includes(user.role)) {
      reviewers.set(evidenceId(user._id), evidenceTime(user.createdAt));
    }
  }
  const reasons = new Map();
  for (const [id, { reviewer, time, reason }] of candidates) {
    if (reviewers.get(reviewer) <= time) reasons.set(id, reason);
  }
  return reasons;
}

async function publicDocuments(docs, organizationId) {
  const orgId = evidenceId(organizationId);
  const rejected = docs.filter(doc => doc.verificationStatus === 'rejected' &&
    typeof doc.errorMessage === 'string' && doc.errorMessage.trim() &&
    evidenceId(doc._id) && evidenceId(doc.organizationId) === orgId);
  let reasons = new Map();
  if (orgId && rejected.length) {
    try {
      reasons = await rejectionReasons(rejected, orgId);
    } catch {
      // Unavailable audit evidence must never expose an unverified message.
      console.warn('[Documents] Rejection reason verification unavailable');
    }
  }
  return docs.map(doc => publicDocument(doc, reasons.get(evidenceId(doc._id))));
}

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
      const err = new Error('Unsupported file type');
      err.code = 'UNSUPPORTED_UPLOAD_TYPE';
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
    res.json(await publicDocuments(docs, req.organizationId));
  } catch (err) {
    next(err);
  }
});

router.get('/:id', async (req, res, next) => {
  try {
    const doc = await Document.findOne({ _id: req.params.id, organizationId: req.organizationId }).lean();
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    const [result] = await publicDocuments([doc], req.organizationId);
    res.json(result);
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
      doc.errorMessage = FILE_MISSING;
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
      res.json(publicDocument(doc));
    } catch (err) {
      const unavailable = err instanceof PythonServiceUnavailableError;
      doc.processingStatus = 'failed';
      doc.errorMessage = unavailable ? UNAVAILABLE_MESSAGE : EXTRACTION_FAILED;
      await doc.save();
      if (unavailable || err?.status === 503) {
        return res.status(503).json({ error: doc.errorMessage });
      }
      res.status(502).json({ error: EXTRACTION_FAILED, detail: doc.errorMessage, document: publicDocument(doc) });
    }
  } catch (err) {
    next(err);
  }
});

router.get('/:id/status', async (req, res, next) => {
  try {
    const doc = await Document.findOne({ _id: req.params.id, organizationId: req.organizationId })
      .select('organizationId processingStatus verificationStatus extractedData isDuplicate errorMessage')
      .lean();
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    const [result] = await publicDocuments([doc], req.organizationId);
    delete result.organizationId;
    res.json(result);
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

    res.json(publicDocument(doc, reason));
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

    res.json({ document: publicDocument(doc), activity, summary });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
