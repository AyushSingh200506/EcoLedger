const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const express = require('express');
const multer = require('multer');
const { Types } = require('mongoose');

const { LocalModel } = require('../config/localModel');
const Activity = require('../models/Activity');
const Calculation = require('../models/Calculation');
const AuditLog = require('../models/AuditLog');
const Document = require('../models/Document');
const User = require('../models/User');
const { authenticate, requireRole } = require('../middleware/auth');
const { logAudit } = require('../services/auditService');
const { runCalculations } = require('../services/calculationService');
const { callOcrProcess, PythonServiceUnavailableError, UNAVAILABLE_MESSAGE } = require('../services/pythonClient');
const {
  parsePeriodParam,
  parseObjectIdParam,
  requireObjectBody,
  parseOptionalString,
  parseNonNegativeNumber,
  parseOptionalBoolean,
} = require('../utils/validation');

const router = express.Router();
router.use(authenticate);

const DEFAULT_UPLOADS_DIR = path.join(__dirname, '..', '..', 'uploads');

function getUploadsDir() {
  const dir = process.env.UPLOAD_DIR ? path.resolve(process.env.UPLOAD_DIR) : DEFAULT_UPLOADS_DIR;
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }
  return dir;
}

function resolveSafeUploadPath(storageKey) {
  const uploadsDir = getUploadsDir();
  const safeKey = path.basename(String(storageKey || ''));
  if (!safeKey || safeKey !== String(storageKey || '').trim()) {
    return null;
  }
  const fullPath = path.resolve(uploadsDir, safeKey);
  if (!fullPath.startsWith(uploadsDir + path.sep) && fullPath !== uploadsDir) {
    return null;
  }
  return fullPath;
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

function retryConfirmationPayload(activity, doc) {
  return {
    activityType: activity.activityType,
    subType: activity.subType || null,
    fuelType: activity.fuelType || null,
    materialType: activity.materialType || null,
    supplierName: activity.supplierName || null,
    invoiceNumber: activity.invoiceNumber || null,
    quantity: activity.quantity,
    unit: activity.unit,
    reportingPeriodKey: activity.reportingPeriodKey,
    amount: Number(activity.cost?.amount ?? 0),
    ...(activity.allowDuplicate || doc?.isDuplicate ? { allowDuplicate: true } : {}),
  };
}

// Older failures and OCR warnings can contain exception text. Filter the response
// without rewriting saved evidence or discarding ordinary human rejection reasons.
function publicDocument(doc, rejectionReason, linkedActivity) {
  const data = typeof doc.toObject === 'function' ? doc.toObject() : { ...doc };
  const linkedId = evidenceId(data.linkedActivityId);
  const hasPendingLink = Boolean(
    linkedActivity &&
    linkedActivity.verificationStatus === 'pending' &&
    (!linkedActivity.documentId || evidenceId(linkedActivity.documentId) === evidenceId(data._id))
  );
  const isMissingLinkedActivity = data.verificationStatus === 'verified' && Boolean(linkedId) && linkedActivity === null;
  const isMismatchedVerifiedActivity = data.verificationStatus === 'verified' && Boolean(linkedId) &&
    Boolean(linkedActivity && (
      linkedActivity.verificationStatus !== 'verified' ||
      (linkedActivity.documentId && evidenceId(linkedActivity.documentId) !== evidenceId(data._id))
    ));
  const confirmationIncomplete =
    isMissingLinkedActivity ||
    isMismatchedVerifiedActivity ||
    (data.verificationStatus === 'pending' && hasPendingLink);

  // Never present a confirmation as complete until both Document and Activity are verified.
  if (confirmationIncomplete) {
    data.verificationStatus = 'pending';
    data.linkedActivityId = null;
    data.confirmationIncomplete = true;
    data.confirmationStatus = 'incomplete';
    if (linkedActivity && linkedActivity.verificationStatus === 'pending') {
      data.pendingConfirmation = retryConfirmationPayload(linkedActivity, data);
    }
  } else if (data.verificationStatus === 'pending' && data.linkedActivityId) {
    // A pending link reserves an activity ID until confirmation completes.
    data.linkedActivityId = null;
  }
  delete data.rawText;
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
  const linkedIds = [...new Set(docs.map(doc => evidenceId(doc.linkedActivityId)).filter(Boolean))];
  let activitiesById = new Map();
  if (orgId && linkedIds.length > 0) {
    const linkedActivities = await Activity.find({
      organizationId: orgId,
      _id: { $in: linkedIds },
    })
      .select('_id documentId activityType subType fuelType materialType supplierName invoiceNumber quantity unit reportingPeriodKey cost verificationStatus allowDuplicate')
      .lean();
    activitiesById = new Map(linkedActivities.map(act => [evidenceId(act._id), act]));
  }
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
  return docs.map((doc) => {
    const linkedId = evidenceId(doc.linkedActivityId);
    const linkedActivity = linkedId ? (activitiesById.get(linkedId) || null) : undefined;
    return publicDocument(doc, reasons.get(evidenceId(doc._id)), linkedActivity);
  });
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, getUploadsDir()),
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

function hasValidMagicBytes(ext, buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  if (ext === '.pdf') {
    return buf.subarray(0, 5).toString('ascii') === '%PDF-';
  }
  if (ext === '.png') {
    return buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 &&
      buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a;
  }
  if (ext === '.jpg' || ext === '.jpeg') {
    return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  }
  if (ext === '.csv') {
    if (buf.includes(0) || buf.subarray(0, 5).toString('ascii') === '%PDF-') {
      return false;
    }
    const head = buf.subarray(0, 512).toString('utf8').trimStart().toLowerCase();
    if (/^<(?:!doctype|html|svg|script|\?xml)\b/.test(head)) {
      return false;
    }
    return true;
  }
  return false;
}

function cleanupTempUpload(file) {
  if (file?.path && fs.existsSync(file.path)) {
    try {
      fs.unlinkSync(file.path);
    } catch {
      // Best-effort cleanup
    }
  }
}

router.post('/upload', requireRole('owner', 'manager'), upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded' });
    }
    if (req.body?.documentType !== undefined && req.body?.documentType !== null && typeof req.body.documentType !== 'string') {
      cleanupTempUpload(req.file);
      return res.status(400).json({ error: 'documentType must be a string' });
    }

    const ext = path.extname(req.file.originalname || '').toLowerCase();
    const fileBuf = fs.readFileSync(req.file.path);
    if (!hasValidMagicBytes(ext, fileBuf)) {
      cleanupTempUpload(req.file);
      return res.status(400).json({ error: 'Uploaded file contents do not match the declared file type.' });
    }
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
    cleanupTempUpload(req.file);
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
    const documentId = parseObjectIdParam(req.params.id, 'documentId');
    const doc = await Document.findOne({ _id: documentId, organizationId: req.organizationId }).lean();
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    const [result] = await publicDocuments([doc], req.organizationId);
    res.json(result);
  } catch (err) {
    next(err);
  }
});

router.post('/:id/process', requireRole('owner', 'manager'), async (req, res, next) => {
  try {
    const documentId = parseObjectIdParam(req.params.id, 'documentId');
    requireObjectBody(req, { allowEmpty: true });
    const scope = { _id: documentId, organizationId: req.organizationId };
    const doc = await Document.findOneAndUpdate(
      { ...scope, verificationStatus: 'pending', linkedActivityId: null,
        processingStatus: { $in: ['uploaded', 'completed', 'failed'] } },
      { $set: { processingStatus: 'processing' } },
      { new: true, upsert: false }
    );
    if (!doc) {
      if (!await Document.findOne(scope)) return res.status(404).json({ error: 'Document not found' });
      return res.status(409).json({ error: 'Document cannot be processed in its current state' });
    }
    const claim = { ...scope, verificationStatus: 'pending', linkedActivityId: null, processingStatus: 'processing' };
    const finish = async fields => {
      const updated = await Document.findOneAndUpdate(claim, { $set: fields }, { new: true, upsert: false });
      if (!updated) throw Object.assign(new Error('Document state changed'), { status: 409 });
      return updated;
    };

    const fullPath = resolveSafeUploadPath(doc.file?.storageKey);
    if (!fullPath || !fs.existsSync(fullPath)) {
      await finish({ processingStatus: 'failed', errorMessage: FILE_MISSING });
      return res.status(404).json({ error: FILE_MISSING });
    }

    let result;
    try {
      result = await callOcrProcess(fullPath, doc.file.originalName, doc.file.mimeType);
    } catch (err) {
      const unavailable = err instanceof PythonServiceUnavailableError;
      const errorMessage = unavailable ? UNAVAILABLE_MESSAGE : EXTRACTION_FAILED;
      const failed = await finish({ processingStatus: 'failed', errorMessage });
      if (unavailable || err?.status === 503) {
        return res.status(503).json({ error: errorMessage });
      }
      return res.status(502).json({ error: EXTRACTION_FAILED, detail: errorMessage, document: publicDocument(failed) });
    }
    const completed = await finish({
      processingStatus: 'completed',
      extractionEngine: result.engine,
      rawText: result.rawText || '',
      extractedData: result.extractedData,
      documentType: result.extractedData?.documentType || doc.documentType,
      errorMessage: null,
    });
    res.json(publicDocument(completed));
  } catch (err) {
    next(err);
  }
});

router.get('/:id/status', async (req, res, next) => {
  try {
    const documentId = parseObjectIdParam(req.params.id, 'documentId');
    const doc = await Document.findOne({ _id: documentId, organizationId: req.organizationId })
      .select('organizationId processingStatus verificationStatus linkedActivityId extractedData isDuplicate errorMessage')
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
    const documentId = parseObjectIdParam(req.params.id, 'documentId');
    const body = requireObjectBody(req, { allowEmpty: true });
    if (body.reason !== undefined && body.reason !== null && typeof body.reason !== 'string') {
      return res.status(400).json({ error: 'reason must be a string' });
    }
    const doc = await Document.findOne({ _id: documentId, organizationId: req.organizationId });
    if (!doc) return res.status(404).json({ error: 'Document not found' });
    if (doc.verificationStatus === 'verified' || doc.linkedActivityId) {
      return res.status(409).json({ error: 'Already verified document cannot be marked rejected' });
    }
    if (doc.processingStatus === 'processing') {
      return res.status(409).json({ error: 'Document is currently processing' });
    }

    const reason = typeof body.reason === 'string' && body.reason.trim()
      ? body.reason.trim()
      : 'Rejected during human review';
    const rejected = await Document.findOneAndUpdate(
      { _id: doc._id, organizationId: req.organizationId, linkedActivityId: null,
        verificationStatus: { $in: ['pending', 'rejected'] },
        processingStatus: { $in: ['uploaded', 'completed', 'failed'] } },
      { $set: { verificationStatus: 'rejected', errorMessage: reason } },
      { new: true, upsert: false }
    );
    if (!rejected) return res.status(409).json({ error: 'Document state changed' });

    await logAudit({
      organizationId: req.organizationId,
      userId: req.user._id,
      action: 'DOCUMENT_REJECTED',
      entityType: 'Document',
      entityId: doc._id,
      details: { reason },
    });

    res.json(publicDocument(rejected, reason));
  } catch (err) {
    next(err);
  }
});

// Human-in-the-loop verification: confirm extracted fields and save as a verified Activity
// Coordinate local confirmation attempts within one process.
const confirmingDocuments = new Set();

async function normalizedActivity(input) {
  if (Activity instanceof LocalModel) {
    if (Activity.validatorFn) Activity.validatorFn(input);
    return input;
  }
  const candidate = new Activity(input);
  await candidate.validate();
  return candidate.toObject();
}

const confirmationFields = ['activityType', 'category', 'subType', 'fuelType', 'materialType',
  'supplierName', 'invoiceNumber', 'normalizedInvoiceNumber', 'quantity', 'unit',
  'reportingPeriodKey', 'sourceType', 'allowDuplicate'];

function sameConfirmation(activity, expected) {
  return confirmationFields.every((key) => {
    if (key === 'allowDuplicate') {
      return Boolean(activity[key]) === Boolean(expected[key]);
    }
    return (activity[key] ?? null) === (expected[key] ?? null);
  }) &&
    Number(activity.cost?.amount ?? 0) === Number(expected.cost?.amount ?? 0) &&
    (activity.cost?.currency || 'INR') === (expected.cost?.currency || 'INR');
}

async function confirmationIntent(doc, organizationId, input, actorId, allowCreate) {
  const id = crypto.createHash('sha256')
    .update(JSON.stringify(['document-confirmation-intent-v1', String(organizationId),
      String(doc._id), String(doc.linkedActivityId)]))
    .digest('hex').slice(0, 24);
  const scope = { _id: id, organizationId, action: 'DOCUMENT_CONFIRMATION_RESERVED',
    entityType: 'Activity', entityId: doc.linkedActivityId, 'details.documentId': doc._id };
  let intent = await AuditLog.findOne(scope);
  if (!intent && allowCreate) {
    const values = Object.fromEntries(confirmationFields.map(key => [key, input[key] ?? null]));
    values.cost = { amount: input.cost.amount, currency: input.cost.currency };
    try {
      intent = await AuditLog.create({ _id: id, organizationId, userId: actorId,
        action: scope.action, entityType: scope.entityType, entityId: doc.linkedActivityId,
        details: { documentId: doc._id, values } });
    } catch (err) {
      // Another worker or a lost acknowledgement may have inserted the intent.
      intent = await AuditLog.findOne(scope);
      if (!intent) throw err;
    }
  }
  return intent;
}

async function ensureConfirmationAudit(activity, doc, organizationId, period, intent) {
  const scope = { organizationId, action: 'DOCUMENT_CONFIRMED_TO_ACTIVITY',
    entityType: 'Activity', entityId: activity._id, 'details.documentId': doc._id };
  // Older confirmations may already have an audit entry with a different ID.
  if (await AuditLog.findOne(scope)) return;
  let actorId = activity.createdBy;
  if (!actorId) {
    const orgId = evidenceId(organizationId);
    const candidate = evidenceId(intent?.userId);
    if (!orgId || !candidate || evidenceId(intent.organizationId) !== orgId ||
        intent.action !== 'DOCUMENT_CONFIRMATION_RESERVED' || intent.entityType !== 'Activity' ||
        evidenceId(intent.entityId) !== evidenceId(activity._id) ||
        evidenceId(intent.details?.documentId) !== evidenceId(doc._id)) {
      throw new Error('Confirmation actor is unavailable');
    }
    const actor = await User.findOne({ _id: candidate, organizationId }).select('_id organizationId').lean();
    if (!actor || evidenceId(actor._id) !== candidate || evidenceId(actor.organizationId) !== orgId) {
      throw new Error('Confirmation actor is unavailable');
    }
    actorId = candidate;
  }
  try {
    // The Activity ID is unique in the audit collection for this operation.
    await AuditLog.create({
      _id: activity._id, organizationId, userId: actorId,
      action: scope.action, entityType: scope.entityType, entityId: activity._id,
      details: { documentId: doc._id, period },
    });
  } catch (err) {
    // An insert may have succeeded even when its acknowledgement was lost.
    if (!await AuditLog.findOne(scope)) throw err;
  }
}

router.patch('/:id/confirm', requireRole('owner', 'manager'), async (req, res, next) => {
  let lock;
  try {
    const documentId = parseObjectIdParam(req.params.id, 'documentId');
    const body = requireObjectBody(req);
    if (Object.hasOwn(body, 'allowDuplicate')) {
      parseOptionalBoolean(body.allowDuplicate, 'allowDuplicate');
    }
    const scope = { _id: documentId, organizationId: req.organizationId };
    let doc = await Document.findOne(scope);
    if (!doc) return res.status(404).json({ error: 'Document not found' });

    const key = String(req.organizationId) + ':' + String(doc._id);
    if (confirmingDocuments.has(key)) return res.status(409).json({ error: 'Document confirmation is in progress' });
    confirmingDocuments.add(key);
    lock = key;

    if (doc.verificationStatus === 'rejected') {
      return res.status(400).json({ error: 'Rejected document cannot be confirmed. Upload a corrected file.' });
    }
    if (doc.processingStatus === 'failed') {
      return res.status(400).json({ error: 'Failed extraction cannot be confirmed without reprocessing.' });
    }
    if (doc.processingStatus === 'processing') {
      return res.status(409).json({ error: 'Document is currently processing' });
    }
    if (doc.verificationStatus === 'verified' && !doc.linkedActivityId) {
      return res.status(409).json({ error: 'Verified document has no linked activity' });
    }
    if (doc.isDuplicate && req.body?.allowDuplicate !== true) {
      return res.status(409).json({
        error: 'This invoice matches an existing uploaded document. Pass allowDuplicate=true to override to record it anyway.',
      });
    }
    if (doc.processingStatus === 'uploaded') {
      return res.status(400).json({ error: 'Document must be processed before confirmation.' });
    }

    const { activityType, category, subType, fuelType, materialType, quantity, unit,
      reportingPeriodKey, amount, supplierName, invoiceNumber, allowDuplicate } = body;
    parseOptionalString(activityType, 'activityType', { allowNull: true });
    parseOptionalString(category, 'category', { allowNull: true });
    parseOptionalString(subType, 'subType', { allowNull: true });
    parseOptionalString(fuelType, 'fuelType', { allowNull: true });
    parseOptionalString(materialType, 'materialType', { allowNull: true });
    parseOptionalString(supplierName, 'supplierName', { allowNull: true });
    parseOptionalString(invoiceNumber, 'invoiceNumber', { allowNull: true });
    parseOptionalString(unit, 'unit', { allowNull: true });
    if (reportingPeriodKey !== undefined && reportingPeriodKey !== null && typeof reportingPeriodKey !== 'string') {
      return res.status(400).json({ error: 'reportingPeriodKey must be a string in YYYY-MM format' });
    }
    const numericQty = parseNonNegativeNumber(quantity, 'quantity', {
      required: true,
      allowEmpty: false,
      message: 'Valid non-negative quantity is required',
    });
    const period = parsePeriodParam(reportingPeriodKey || doc.extractedData?.billingMonth ||
      new Date().toISOString().slice(0, 7), { required: true, fieldName: 'reportingPeriodKey' });
    const resolvedActivityType = activityType || doc.extractedData?.activityType || 'electricity';
    const resolvedInvoiceNo = String(invoiceNumber || doc.extractedData?.invoiceNumber || '').trim();
    const costAmount =
      amount !== undefined && amount !== null && amount !== ''
        ? parseNonNegativeNumber(amount, 'amount', {
            required: true,
            allowEmpty: false,
            message: 'Valid non-negative amount is required',
          })
        : parseNonNegativeNumber(doc.extractedData?.amount ?? 0, 'amount', {
            required: true,
            allowEmpty: false,
            message: 'Valid non-negative amount is required',
          });
    const input = await normalizedActivity({
      organizationId: req.organizationId,
      activityType: resolvedActivityType,
      category: category || doc.extractedData?.category || null,
      subType: subType || fuelType || materialType || doc.extractedData?.subType || (resolvedActivityType === 'electricity' ? 'grid' : ''),
      fuelType: fuelType || doc.extractedData?.fuelType || null,
      materialType: materialType || doc.extractedData?.materialType || null,
      supplierName: supplierName || doc.extractedData?.supplierName || null,
      invoiceNumber: resolvedInvoiceNo || null,
      quantity: numericQty,
      unit: unit || doc.extractedData?.unit || 'kWh',
      reportingPeriodKey: period,
      cost: { amount: costAmount, currency: 'INR' },
      sourceType: 'document', documentId: doc._id,
      allowDuplicate: allowDuplicate === true,
      verificationStatus: 'pending', createdBy: req.user._id,
    });

    if (input.normalizedInvoiceNumber && allowDuplicate !== true && !doc.linkedActivityId) {
      const existingInv = await Activity.findOne({
        organizationId: req.organizationId,
        reportingPeriodKey: period,
        activityType: resolvedActivityType,
        normalizedInvoiceNumber: input.normalizedInvoiceNumber,
        allowDuplicate: false,
      }).lean();
      if (existingInv) {
        return res.status(409).json({
          error: 'An activity for invoice ' + resolvedInvoiceNo + ' already exists in ' + period + '. Pass allowDuplicate=true to override.',
        });
      }
    }

    if (!doc.linkedActivityId) {
      const previousEvidence = JSON.stringify(doc.extractedData ?? null);
      const reservedId = crypto.randomBytes(12).toString('hex');
      const reserved = await Document.findOneAndUpdate(
        { ...scope, verificationStatus: 'pending', linkedActivityId: null,
          processingStatus: 'completed' },
        { $set: { linkedActivityId: reservedId } }, { new: true, upsert: false }
      );
      if (!reserved) return res.status(409).json({ error: 'Document state changed' });
      doc = reserved;
      if (JSON.stringify(doc.extractedData ?? null) !== previousEvidence) {
        return res.status(409).json({ error: 'Document evidence changed. Review it before confirming.' });
      }
    }

    const activityScope = { _id: doc.linkedActivityId, organizationId: req.organizationId, documentId: doc._id };
    let activity = await Activity.findOne(activityScope);
    if (activity && (activity.sourceType !== 'document' || !sameConfirmation(activity, input) ||
        !['pending', 'verified'].includes(activity.verificationStatus))) {
      return res.status(409).json({ error: 'Reserved activity conflicts with the submitted confirmation' });
    }
    // Persist the reviewed values before verification so a missing activity can
    // be restored without treating a new submission as the original intent.
    const intent = await confirmationIntent(doc, req.organizationId, input,
      activity?.createdBy || req.user._id, Boolean(activity?.createdBy) || doc.verificationStatus !== 'verified');
    const values = intent?.details?.values;
    if (!intent?.userId || !values || !confirmationFields.every(key => Object.hasOwn(values, key)) ||
        !values.cost || !sameConfirmation(values, input)) {
      return res.status(409).json({ error: 'Confirmation intent is unavailable or conflicts with the submitted confirmation' });
    }
    if (!activity) {
      try {
        activity = await Activity.create({ ...input, createdBy: intent.userId, _id: doc.linkedActivityId });
      } catch (err) {
        // A failed acknowledgement may follow a successful insert.
        activity = await Activity.findOne(activityScope);
        if (!activity) {
          if (err?.code === 11000) {
            await Document.findOneAndUpdate(
              {
                _id: doc._id,
                organizationId: req.organizationId,
                verificationStatus: 'pending',
                linkedActivityId: doc.linkedActivityId,
              },
              { $set: { linkedActivityId: null } },
              { new: true }
            ).catch(() => {});
            return res.status(409).json({
              error: 'An activity for invoice ' + resolvedInvoiceNo + ' already exists in ' + period + '. Pass allowDuplicate=true to override.',
            });
          }
          throw err;
        }
      }
    }
    if (activity.sourceType !== 'document' || !sameConfirmation(activity, input) ||
        !['pending', 'verified'].includes(activity.verificationStatus)) {
      return res.status(409).json({ error: 'Reserved activity conflicts with the submitted confirmation' });
    }

    let verified = doc;
    if (doc.verificationStatus !== 'verified') {
      verified = await Document.findOneAndUpdate(
        { ...scope, verificationStatus: 'pending', linkedActivityId: doc.linkedActivityId,
          processingStatus: 'completed' },
        { $set: { verificationStatus: 'verified' } }, { new: true, upsert: false }
      );
      if (!verified) throw Object.assign(new Error('Document state changed'), { status: 409 });
    }

    // Keep the ledger entry pending until the document verification is durable.
    if (activity.verificationStatus === 'pending') {
      // Promote only the values that were checked against the submitted intent.
      const expected = Object.fromEntries(['activityType', 'category', 'subType', 'fuelType',
        'materialType', 'supplierName', 'invoiceNumber', 'quantity', 'unit',
        'reportingPeriodKey', 'sourceType'].map(field => [field, input[field] ?? null]));
      const promoted = await Activity.findOneAndUpdate(
        { ...activityScope, ...expected, 'cost.amount': input.cost.amount,
          'cost.currency': input.cost.currency, verificationStatus: 'pending' },
        { $set: { verificationStatus: 'verified' } }, { new: true, upsert: false }
      );
      activity = promoted || await Activity.findOne({ ...activityScope, verificationStatus: 'verified' });
      if (!activity || !sameConfirmation(activity, input)) {
        return res.status(409).json({ error: 'Reserved activity state changed' });
      }
    }

    await ensureConfirmationAudit(activity, verified, req.organizationId, period, intent);
    const summary = await runCalculations({
      organizationId: req.organizationId, period, recalculate: false, markPendingOnOutage: true,
    });
    const calculation = await Calculation.findOne({ organizationId: req.organizationId, activityId: activity._id }).lean();
    res.json({ document: publicDocument(verified, undefined, activity), activity, calculation, summary });
  } catch (err) {
    next(err);
  } finally {
    if (lock) confirmingDocuments.delete(lock);
  }
});

module.exports = router;
