'use strict';

const express = require('express');
const { z } = require('zod');
const { asyncHandler } = require('../lib/asyncHandler');
const { getPool } = require('../db/init');
const { requireAdminSession } = require('../middleware/requireAdminSession');
const { requireCsrf } = require('../middleware/requireCsrf');
const { PATTERNS, fromRow } = require('../lib/tracking');
const { logEvent } = require('../lib/activityEvents');

const router = express.Router();
router.use(requireAdminSession);

const optional = (re, msg) => z.string().trim().max(60).refine((v) => v === '' || re.test(v), msg);

const schema = z.object({
  metaEnabled: z.boolean(),
  metaPixelId: optional(PATTERNS.metaPixelId, 'The Meta pixel id is digits only, for example 123456789012345'),
  tiktokEnabled: z.boolean(),
  tiktokPixelId: optional(PATTERNS.tiktokPixelId, 'The TikTok pixel id is letters and numbers, for example C1ABCDEF2GHIJ3KLM'),
  googleEnabled: z.boolean(),
  googleAdsId: optional(PATTERNS.googleAdsId, 'The Google Ads id looks like AW-123456789'),
  googlePurchaseLabel: optional(PATTERNS.googlePurchaseLabel, 'The purchase label is letters, numbers, hyphens and underscores'),
  googleGa4Id: optional(PATTERNS.googleGa4Id, 'The Google Analytics 4 id looks like G-ABC123XYZ'),
  consentMode: z.enum(['opt_in', 'notice_only']),
  honorPrivacySignals: z.boolean()
}).strict();

router.get('/', asyncHandler(async (req, res) => {
  const r = await getPool().query('SELECT * FROM tracking_config WHERE id = 1');
  res.json(fromRow(r.rows[0]));
}));

router.put('/', requireCsrf, asyncHandler(async (req, res) => {
  const parsed = schema.safeParse(req.body);
  if (!parsed.success) return res.status(400).json({ error: parsed.error.issues[0].message });
  const d = parsed.data;
  // Turning a platform on needs its id, so nothing is switched on by accident.
  if (d.metaEnabled && !d.metaPixelId) return res.status(400).json({ error: 'Add the Meta pixel id before switching Meta on' });
  if (d.tiktokEnabled && !d.tiktokPixelId) return res.status(400).json({ error: 'Add the TikTok pixel id before switching TikTok on' });
  if (d.googleEnabled && !d.googleAdsId && !d.googleGa4Id) return res.status(400).json({ error: 'Add a Google Ads id or a Google Analytics 4 id before switching Google on' });

  const db = getPool();
  const before = fromRow((await db.query('SELECT * FROM tracking_config WHERE id = 1')).rows[0]);
  // A change in which platforms are on means earlier consent no longer covers
  // what is loaded, so visitors are asked again (consent_version goes up).
  const platformsChanged = before.metaEnabled !== d.metaEnabled || before.tiktokEnabled !== d.tiktokEnabled || before.googleEnabled !== d.googleEnabled;
  const r = await db.query(
    `UPDATE tracking_config SET meta_enabled=$1, meta_pixel_id=$2, tiktok_enabled=$3, tiktok_pixel_id=$4, google_enabled=$5,
       google_ads_id=$6, google_purchase_label=$7, google_ga4_id=$8, consent_mode=$9, honor_privacy_signals=$10,
       consent_version = consent_version + $11, updated_at = NOW() WHERE id = 1 RETURNING *`,
    [d.metaEnabled, d.metaPixelId, d.tiktokEnabled, d.tiktokPixelId, d.googleEnabled, d.googleAdsId, d.googlePurchaseLabel, d.googleGa4Id, d.consentMode, d.honorPrivacySignals, platformsChanged ? 1 : 0]
  );
  await logEvent(db, { eventType: 'tracking_config_changed', title: 'Tracking pixel settings changed' });
  res.json(fromRow(r.rows[0]));
}));

module.exports = router;
