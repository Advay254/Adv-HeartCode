'use strict';

// POST /api/backup/export, for automation such as n8n. Bearer token, no
// session. The response is the same ENCRYPTED zip as the admin download: a
// stolen token yields nothing readable without the recovery key.

const express = require('express');
const crypto = require('crypto');
const { asyncHandler } = require('../lib/asyncHandler');
const { getPool } = require('../db/init');
const { createRateLimiter } = require('../lib/rateLimit');
const throttle = require('../lib/loginThrottle');
const { getRealClientIp } = require('../lib/clientIp');
const { logEvent } = require('../lib/activityEvents');
const { createExport } = require('../lib/backup/export');

const router = express.Router();
// 6 exports per hour per token and per address.
const perToken = createRateLimiter({ max: 6, windowMs: 60 * 60 * 1000 });
const perIp = createRateLimiter({ max: 6, windowMs: 60 * 60 * 1000 });

router.post('/export', asyncHandler(async (req, res) => {
  const ip = getRealClientIp(req);
  const lockKey = `backup-token:${ip}`;
  if (throttle.isLockedOut(lockKey)) { res.set('Retry-After', '900'); return res.status(429).json({ error: 'Too many attempts' }); }

  const header = String(req.headers.authorization || '');
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const hash = token ? crypto.createHash('sha256').update(token).digest('hex') : '';
  const row = hash ? (await getPool().query('SELECT id FROM backup_api_tokens WHERE token_hash = $1 AND revoked_at IS NULL', [hash])).rows[0] : null;
  if (!row) {
    throttle.recordFailure(lockKey);
    return res.status(401).json({ error: 'Unauthorized' }); // generic: no detail
  }
  throttle.clearFailures(lockKey);
  if (!perIp.tryConsume(ip) || !perToken.tryConsume(`t${row.id}`)) {
    res.set('Retry-After', '3600');
    return res.status(429).json({ error: 'Too many exports. Try again later.' });
  }

  const db = getPool();
  const cfg = (await db.query('SELECT recovery_public_key FROM backup_config WHERE id = 1')).rows[0];
  if (!cfg.recovery_public_key) return res.status(409).json({ error: 'No recovery key has been created yet' });
  const ex = createExport({ recoveryPublicKey: cfg.recovery_public_key, includeOptional: [] });
  res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${ex.filename}"`, 'Cache-Control': 'no-store' });
  ex.stream.on('error', (err) => { console.error('[BACKUP] API export failed:', err.message); res.destroy(err); });
  ex.stream.pipe(res);
  ex.done.then(async () => {
    await db.query('UPDATE backup_api_tokens SET last_used_at = NOW() WHERE id = $1', [row.id]);
    await db.query("UPDATE backup_config SET last_export_at = NOW(), last_export_status = 'ok' WHERE id = 1");
    await logEvent(db, { eventType: 'backup_action', title: 'Backup exported through the API', detail: `Token ${row.id}` });
  }).catch(async (err) => {
    await db.query('UPDATE backup_config SET last_export_status = $1 WHERE id = 1', [`failed: ${String(err.message).slice(0, 120)}`]).catch(() => {});
  });
}));

module.exports = router;
