const crypto = require('crypto');

const MAX_SECURITY_EVENTS = 100;
const securityEvents = [];

/**
 * Records a security-relevant event into a bounded in-memory ring buffer.
 * Secrets (raw PINs, tokens, passphrases) must never be passed into `detail`.
 */
function recordSecurityEvent(type, { ip = '', detail = '' } = {}) {
  const entry = {
    id: crypto.randomBytes(6).toString('hex'),
    timestamp: new Date().toISOString(),
    type: String(type || 'unknown'),
    ip: String(ip || ''),
    detail: String(detail || '').slice(0, 240),
  };

  securityEvents.push(entry);
  if (securityEvents.length > MAX_SECURITY_EVENTS) {
    securityEvents.splice(0, securityEvents.length - MAX_SECURITY_EVENTS);
  }
  return entry;
}

/**
 * Returns most recent security events (newest first).
 */
function getSecurityEvents(limit = 50) {
  const safeLimit = Math.max(
    1,
    Math.min(MAX_SECURITY_EVENTS, Number(limit) || 50),
  );
  return securityEvents.slice(-safeLimit).reverse();
}

/**
 * Clears recorded events (primarily for deterministic unit tests).
 */
function clearSecurityEvents() {
  securityEvents.length = 0;
}

module.exports = {
  MAX_SECURITY_EVENTS,
  recordSecurityEvent,
  getSecurityEvents,
  clearSecurityEvents,
};
