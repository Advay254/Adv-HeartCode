'use strict';

// Content-hash version for first-party CSS and JS, so those files can be
// cached for a year: a changed file gets a new ?v= value and therefore a new
// URL. The hash is recomputed only when the file's modified time changes.
// Bound: one entry per asset path that a template asks for (a few dozen).

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const cache = new Map(); // url path -> { mtimeMs, hash }
const MAX_ENTRIES = 200;

function assetUrl(urlPath) {
  try {
    if (typeof urlPath !== 'string' || !urlPath.startsWith('/') || urlPath.includes('..')) return urlPath;
    const file = path.join(PUBLIC_DIR, urlPath);
    if (!file.startsWith(PUBLIC_DIR)) return urlPath;
    const stat = fs.statSync(file);
    const hit = cache.get(urlPath);
    if (hit && hit.mtimeMs === stat.mtimeMs) return `${urlPath}?v=${hit.hash}`;
    const hash = crypto.createHash('sha1').update(fs.readFileSync(file)).digest('hex').slice(0, 10);
    if (cache.size >= MAX_ENTRIES) cache.clear();
    cache.set(urlPath, { mtimeMs: stat.mtimeMs, hash });
    return `${urlPath}?v=${hash}`;
  } catch (_err) {
    return urlPath; // missing file: plain URL, never an error page
  }
}

module.exports = { assetUrl };
