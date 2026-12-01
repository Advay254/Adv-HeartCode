'use strict';

// The optional site password is only a basic deterrent for casual visitors: the
// page content is still sent to the browser and the check runs there. It is not
// real access control. What this module changes is how the password is stored
// in the page: a salted, slow PBKDF2 value instead of a bare SHA-256, so the
// value shipped in the page cannot be reversed with a quick dictionary run.
//
// Stored form: pbkdf2$sha256$<iterations>$<salt hex>$<derived key hex>
// The gate script in lib/finalizeDeployment.js understands this form and still
// understands the older plain SHA-256 hex form, so a payment that was started
// before an upgrade still completes.

const crypto = require('crypto');
const { promisify } = require('util');

const pbkdf2 = promisify(crypto.pbkdf2);
const ITERATIONS = 210000;

async function hashSitePassword(password) {
  const salt = crypto.randomBytes(16);
  const key = await pbkdf2(String(password), salt, ITERATIONS, 32, 'sha256');
  return `pbkdf2$sha256$${ITERATIONS}$${salt.toString('hex')}$${key.toString('hex')}`;
}

module.exports = { hashSitePassword, ITERATIONS };
