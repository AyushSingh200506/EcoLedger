const AuditLog = require('../models/AuditLog');

async function logAudit({ organizationId, userId, action, entityType, entityId = null, details = {} }) {
  try {
    await AuditLog.create({
      organizationId,
      userId,
      action,
      entityType,
      entityId,
      details,
    });
  } catch (err) {
    console.error('[AuditLog] Failed to write audit entry:', err.message);
  }
}

module.exports = { logAudit };
