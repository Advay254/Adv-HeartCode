'use strict';

// A malformed cookie value (for example "%E0%A4%A") makes decodeURIComponent
// throw. Never let that reach a request handler: return null instead.
function safeDecode(value) {
  if (typeof value !== 'string') return null;
  try {
    return decodeURIComponent(value);
  } catch (_err) {
    return null;
  }
}

/** Reads one cookie from a request. Returns null if absent or malformed. */
function readCookie(req, name) {
  const header = req && req.headers && req.headers.cookie;
  if (!header || typeof header !== 'string') return null;
  const parts = header.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return safeDecode(part.slice(idx + 1).trim());
  }
  return null;
}

module.exports = { safeDecode, readCookie };
