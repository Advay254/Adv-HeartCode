'use strict';

// Advertising and analytics pixels (Meta, TikTok, Google). Only PUBLIC
// identifiers are stored (a pixel id is visible in any page's source anyway);
// there are no secrets here. The browser side is public/tracking.js, which
// loads nothing until the visitor agrees (unless the admin chose notice-only
// mode), and never loads when the browser sends Global Privacy Control or Do
// Not Track and "honour privacy signals" is on.

const { getPool } = require('../db/init');
const { registerInvalidator } = require('./publicCache');

const PATTERNS = {
  metaPixelId: /^\d{6,20}$/,
  tiktokPixelId: /^[A-Za-z0-9]{8,30}$/,
  googleAdsId: /^AW-\d{6,15}$/,
  googlePurchaseLabel: /^[A-Za-z0-9_-]{6,40}$/,
  googleGa4Id: /^G-[A-Za-z0-9]{6,15}$/
};

const EMPTY = {
  metaEnabled: false, metaPixelId: '', tiktokEnabled: false, tiktokPixelId: '',
  googleEnabled: false, googleAdsId: '', googlePurchaseLabel: '', googleGa4Id: '',
  consentMode: 'opt_in', honorPrivacySignals: true, consentVersion: 1
};

let cache = null;
let cachedAt = 0;
const TTL_MS = 60 * 1000;
registerInvalidator(() => { cache = null; cachedAt = 0; });

function fromRow(r) {
  return {
    metaEnabled: r.meta_enabled, metaPixelId: r.meta_pixel_id,
    tiktokEnabled: r.tiktok_enabled, tiktokPixelId: r.tiktok_pixel_id,
    googleEnabled: r.google_enabled, googleAdsId: r.google_ads_id,
    googlePurchaseLabel: r.google_purchase_label, googleGa4Id: r.google_ga4_id,
    consentMode: r.consent_mode, honorPrivacySignals: r.honor_privacy_signals,
    consentVersion: r.consent_version
  };
}

async function getTrackingConfig() {
  if (cache && Date.now() - cachedAt < TTL_MS) return cache;
  try {
    const r = await getPool().query('SELECT * FROM tracking_config WHERE id = 1');
    cache = r.rowCount ? fromRow(r.rows[0]) : { ...EMPTY };
    cachedAt = Date.now();
  } catch (err) {
    console.error('[TRACKING] Could not load the tracking settings (pixels stay off):', err.message);
    return cache || { ...EMPTY };
  }
  return cache;
}

/**
 * What the browser is given: only enabled platforms with valid ids. Returns
 * null when nothing is enabled, so pages without pixels carry no extra code.
 */
function publicConfig(cfg) {
  const out = { mode: cfg.consentMode, honor: cfg.honorPrivacySignals, version: cfg.consentVersion };
  let any = false;
  if (cfg.metaEnabled && PATTERNS.metaPixelId.test(cfg.metaPixelId)) { out.meta = cfg.metaPixelId; any = true; }
  if (cfg.tiktokEnabled && PATTERNS.tiktokPixelId.test(cfg.tiktokPixelId)) { out.tiktok = cfg.tiktokPixelId; any = true; }
  if (cfg.googleEnabled) {
    const g = {};
    if (PATTERNS.googleAdsId.test(cfg.googleAdsId)) { g.ads = cfg.googleAdsId; if (PATTERNS.googlePurchaseLabel.test(cfg.googlePurchaseLabel)) g.label = cfg.googlePurchaseLabel; }
    if (PATTERNS.googleGa4Id.test(cfg.googleGa4Id)) g.ga4 = cfg.googleGa4Id;
    if (g.ads || g.ga4) { out.google = g; any = true; }
  }
  return any ? out : null;
}

module.exports = { PATTERNS, EMPTY, getTrackingConfig, publicConfig, fromRow };
