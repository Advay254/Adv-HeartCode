'use strict';

// Micro cache for anonymous public HTML (landing page, /explore, category
// pages, SEO pages, blog). Everything is in memory and bounded.
//
//  - Fresh for FRESH_MS (60 s). A hit is served without touching the database.
//  - After that, the page is rendered again. If that render fails, or takes
//    longer than SLOW_MS, the last good copy is served instead (up to
//    MAX_STALE_MS old), so a slow or unavailable database does not take the
//    public site down.
//  - Keyed by path plus the visitor's resolved country and currency, because
//    prices differ per country.
//  - Never used for: non-GET requests, any query string (tokens, tracking
//    parameters and the ?ref= visit counter live there), requests with an
//    Authorization header, or responses that are not a 200 HTML page.
//  - Cleared automatically whenever an admin saves anything (server.js), via
//    invalidatePublicCaches().
//
// Bounds: MAX_ENTRIES pages and MAX_BYTES of HTML in total. When either is
// exceeded the least recently used page is dropped. Per page, MAX_PAGE_BYTES.

const crypto = require('crypto');

const FRESH_MS = Number(process.env.PUBLIC_CACHE_FRESH_MS) || 60 * 1000;
const SLOW_MS = Number(process.env.PUBLIC_CACHE_SLOW_MS) || 3000;
const MAX_STALE_MS = 60 * 60 * 1000;
const MAX_ENTRIES = Number(process.env.PUBLIC_CACHE_MAX_ENTRIES) || 300;
const MAX_BYTES = Number(process.env.PUBLIC_CACHE_MAX_BYTES) || 24 * 1024 * 1024;
const MAX_PAGE_BYTES = 1024 * 1024;

const store = new Map(); // key -> { body, etag, at, bytes }
let totalBytes = 0;
let generation = 0;
const invalidators = [];

function registerInvalidator(fn) {
  invalidators.push(fn);
}

function dropOldest() {
  while (store.size > MAX_ENTRIES || totalBytes > MAX_BYTES) {
    const oldestKey = store.keys().next().value;
    if (oldestKey === undefined) break;
    totalBytes -= store.get(oldestKey).bytes;
    store.delete(oldestKey);
  }
}

function put(key, body) {
  const bytes = Buffer.byteLength(body);
  if (bytes > MAX_PAGE_BYTES) return;
  const old = store.get(key);
  if (old) { totalBytes -= old.bytes; store.delete(key); }
  const etag = 'W/"' + crypto.createHash('sha1').update(body).digest('base64url').slice(0, 20) + '"';
  store.set(key, { body, etag, at: Date.now(), bytes });
  totalBytes += bytes;
  dropOldest();
}

function touch(key, entry) {
  // Move to the most recently used end of the Map.
  store.delete(key);
  store.set(key, entry);
}

/** Drops every cached page and refreshes the in-memory content caches. */
async function invalidatePublicCaches(reason) {
  generation += 1;
  store.clear();
  totalBytes = 0;
  try {
    await Promise.all(invalidators.map((fn) => Promise.resolve().then(fn).catch((err) => {
      console.error('[PUBLIC CACHE] An invalidator failed:', err.message);
    })));
  } finally {
    // A render that started during the refresh must not survive it.
    generation += 1;
    store.clear();
    totalBytes = 0;
  }
  if (reason) console.log(`[PUBLIC CACHE] Cleared (${reason}).`);
}

function getStats() {
  return { entries: store.size, bytes: totalBytes, freshMs: FRESH_MS, maxEntries: MAX_ENTRIES, maxBytes: MAX_BYTES };
}

function eligible(req) {
  if (req.method !== 'GET') return false;
  if (req.originalUrl.includes('?')) return false;
  if (req.headers.authorization) return false;
  return true;
}

function cacheHeaders(res, opts) {
  // Price-dependent pages vary by visitor country, so a shared cache (such as
  // Cloudflare) must not store one copy for everyone unless the owner has
  // set a cache key that includes the country and turned this on.
  const shared = opts.priceDependent
    ? (process.env.CDN_CACHE_PRICE_PAGES === 'true' ? 'public, max-age=0, s-maxage=60, stale-while-revalidate=300' : 'private, max-age=0, must-revalidate')
    : 'public, max-age=0, s-maxage=60, stale-while-revalidate=300';
  res.set('Cache-Control', shared);
}

function sendEntry(req, res, entry, state, opts) {
  res.set('X-Cache', state);
  res.set('ETag', entry.etag);
  cacheHeaders(res, opts);
  if (req.headers['if-none-match'] === entry.etag) return res.status(304).end();
  res.status(200).type('html');
  return res.end(entry.body);
}

/**
 * Wraps a route handler. `keyFn(req)` returns the variable part of the key
 * (for example the visitor's country and currency); it may be async.
 */
function cached(handler, { keyFn, priceDependent = false } = {}) {
  const opts = { priceDependent };
  return async function cachedRoute(req, res, next) {
    if (!eligible(req)) return handler(req, res, next);

    let key;
    try {
      const variant = keyFn ? await keyFn(req) : '';
      key = `${req.path}|${variant}`;
    } catch (err) {
      return handler(req, res, next);
    }

    const entry = store.get(key);
    const now = Date.now();
    if (entry && now - entry.at < FRESH_MS) {
      touch(key, entry);
      return sendEntry(req, res, entry, 'HIT', opts);
    }
    const stale = entry && now - entry.at < MAX_STALE_MS ? entry : null;

    const startedGeneration = generation;
    const originalSend = res.send.bind(res);
    let answeredFromStale = false;
    let timer = null;

    function serveStale(state) {
      if (!stale || res.headersSent || answeredFromStale) return false;
      answeredFromStale = true;
      sendEntry(req, res, stale, state, opts);
      return true;
    }

    res.send = function patchedSend(body) {
      if (timer) clearTimeout(timer);
      // res.render() calls send() before Express has set the type, so an unset
      // type on a string body is the HTML page case.
      const contentType = String(res.get('Content-Type') || '');
      const isHtml = !contentType || contentType.includes('html');
      if (res.statusCode === 200 && typeof body === 'string' && isHtml && startedGeneration === generation) {
        put(key, body);
      }
      if (answeredFromStale) return res; // already answered; only refresh the cache
      res.send = originalSend;
      res.set('X-Cache', 'MISS');
      cacheHeaders(res, opts);
      return originalSend(body);
    };

    if (stale) {
      timer = setTimeout(() => { serveStale('STALE'); }, SLOW_MS);
      if (timer.unref) timer.unref();
    }

    const wrappedNext = (err) => {
      if (timer) clearTimeout(timer);
      res.send = originalSend;
      if (err && serveStale('STALE-ERROR')) return undefined;
      return next(err);
    };

    try {
      await handler(req, res, wrappedNext);
    } catch (err) {
      wrappedNext(err);
    }
    return undefined;
  };
}

module.exports = { cached, invalidatePublicCaches, registerInvalidator, getStats };
