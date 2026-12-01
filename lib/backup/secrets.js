'use strict';

// Secrets are stored encrypted with this host's ENCRYPTION_KEY. A backup must
// open on a host with a DIFFERENT key, so on export every secret is decrypted
// (it then lives only inside the encrypted backup data) and on import it is
// encrypted again with the new host's key.
//
// A field counts as a secret when its name ends in "_encrypted": a plain column
// (key_encrypted, secret_key_live_encrypted, api_token_encrypted ...) or a key
// inside a JSON column (config.api_key_encrypted, config.password_encrypted,
// config.url_encrypted, config.token_encrypted ...). The rule is by name, so a
// future encrypted column is covered without editing this file.

const { encrypt, decrypt } = require('../crypto');

const SUFFIX = /_encrypted$/;

function walk(value, fn, stats) {
  if (Array.isArray(value)) return value.map((v) => walk(v, fn, stats));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SUFFIX.test(k) && typeof v === 'string' && v !== '' ? fn(v, stats) : walk(v, fn, stats);
    }
    return out;
  }
  return value;
}

function unseal(row, stats) {
  return walk(row, (v, s) => {
    try { s.unsealed += 1; return decrypt(v); } catch (_e) { s.undecryptable += 1; return ''; }
  }, stats);
}
function reseal(row, stats) {
  return walk(row, (v, s) => { s.resealed += 1; return encrypt(v); }, stats);
}

module.exports = { unseal, reseal };
