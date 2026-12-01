'use strict';

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const multer = require('multer');
const { z } = require('zod');
const { asyncHandler } = require('../lib/asyncHandler');
const { getPool, checkRlsStatus } = require('../db/init');
const { requireAdminSession } = require('../middleware/requireAdminSession');
const { requireCsrf } = require('../middleware/requireCsrf');
const { timingSafeEqual } = require('../lib/auth');
const adminSecurity = require('../lib/adminSecurity');
const throttle = require('../lib/loginThrottle');
const { getRateLimitKey } = require('../lib/clientIp');
const { logEvent } = require('../lib/activityEvents');
const { invalidatePublicCaches } = require('../lib/publicCache');
const { generateRecoveryKey } = require('../lib/backup/crypto');
const { createExport, ENV_NAMES } = require('../lib/backup/export');
const { verifyBackup } = require('../lib/backup/read');
const { restoreBackup } = require('../lib/backup/restore');
const { listTables, selectTables, encryptedColumns, OPTIONAL_TABLES } = require('../lib/backup/schema');
const { timedFetch } = require('../lib/http');

const router = express.Router();
router.use(requireAdminSession);

const MAX_UPLOAD = (Number(process.env.BACKUP_MAX_UPLOAD_MB) > 0 ? Number(process.env.BACKUP_MAX_UPLOAD_MB) : 100) * 1024 * 1024;
const upload = multer({
  storage: multer.diskStorage({ destination: os.tmpdir(), filename: (_r, _f, cb) => cb(null, `hc-restore-${crypto.randomBytes(8).toString('hex')}.zip`) }),
  limits: { fileSize: MAX_UPLOAD, files: 1, fields: 5 }
});

const audit = (title, detail) => logEvent(getPool(), { eventType: 'backup_action', title, detail: detail || null });
const removeFile = (f) => { if (f) fs.unlink(f.path, () => {}); };

// Creating or rotating the recovery key needs the admin password again (and the
// two-step code when that is switched on). Wrong attempts are throttled like logins.
async function reauth(req) {
  const key = `backup:${getRateLimitKey(req)}`;
  if (throttle.isLockedOut(key)) return 'Too many attempts, try again later';
  await throttle.applySlowModeDelay();
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const ok = timingSafeEqual(password, (process.env.ADMIN_PASSWORD || '').trim());
  let good = ok;
  if (ok && await adminSecurity.isTwoStepActive(getPool())) {
    const r = await adminSecurity.verifyLoginCode(getPool(), req.body.code, { allowRecovery: false });
    good = r.ok;
  }
  if (!good) { throttle.recordFailure(key); return 'Your password or code was not right'; }
  throttle.clearFailures(key);
  return null;
}

router.get('/status', asyncHandler(async (req, res) => {
  const db = getPool();
  const cfg = (await db.query('SELECT * FROM backup_config WHERE id = 1')).rows[0];
  const tokens = (await db.query('SELECT id, label, created_at, last_used_at, revoked_at FROM backup_api_tokens ORDER BY id DESC')).rows;
  const setup = (await db.query('SELECT status FROM setup_state WHERE id = 1')).rows[0];
  const tables = selectTables(await listTables(db));
  res.json({
    setupState: setup ? setup.status : 'fresh',
    keyCreated: Boolean(cfg.recovery_public_key), keyId: cfg.recovery_key_id, keyCreatedAt: cfg.recovery_key_created_at,
    lastExportAt: cfg.last_export_at, lastExportStatus: cfg.last_export_status, alertAfterDays: cfg.alert_after_days,
    tokens: tokens.map((t) => ({ id: t.id, label: t.label, createdAt: t.created_at, lastUsedAt: t.last_used_at, revoked: Boolean(t.revoked_at) })),
    optionalGroups: OPTIONAL_TABLES, tableCount: tables.length, encryptedColumns: await encryptedColumns(db),
    envNames: ENV_NAMES, baseUrl: res.locals && res.locals.baseUrl
  });
}));

async function makeKey(req, res, rotate) {
  const bad = await reauth(req);
  if (bad) return res.status(bad.startsWith('Too many') ? 429 : 401).json({ error: bad });
  const db = getPool();
  const cfg = (await db.query('SELECT recovery_public_key FROM backup_config WHERE id = 1')).rows[0];
  if (cfg.recovery_public_key && !rotate) return res.status(409).json({ error: 'A recovery key already exists. Use "Rotate recovery key" to make a new one.' });
  if (!cfg.recovery_public_key && rotate) return res.status(409).json({ error: 'There is no recovery key to rotate yet.' });
  const k = generateRecoveryKey();
  await db.query('UPDATE backup_config SET recovery_public_key=$1, recovery_key_id=$2, recovery_key_created_at=NOW(), updated_at=NOW() WHERE id=1', [k.publicKey, k.keyId]);
  await audit(rotate ? 'Recovery key rotated' : 'Recovery key created', `Key id ${k.keyId}`);
  res.set('Cache-Control', 'no-store');
  return res.json({ keyId: k.keyId, recoveryKey: k.recoveryKeyText });
}
router.post('/key', requireCsrf, asyncHandler((req, res) => makeKey(req, res, false)));
router.post('/key/rotate', requireCsrf, asyncHandler((req, res) => makeKey(req, res, true)));

// Download now. A GET so the browser saves it as a normal file download.
router.get('/download', asyncHandler(async (req, res) => {
  const db = getPool();
  const cfg = (await db.query('SELECT recovery_public_key FROM backup_config WHERE id = 1')).rows[0];
  if (!cfg.recovery_public_key) return res.status(409).json({ error: 'Create a recovery key first.' });
  const optional = String(req.query.optional || '').split(',').filter((t) => OPTIONAL_TABLES.includes(t));
  const ex = createExport({ recoveryPublicKey: cfg.recovery_public_key, includeOptional: optional });
  res.set({ 'Content-Type': 'application/zip', 'Content-Disposition': `attachment; filename="${ex.filename}"`, 'Cache-Control': 'no-store' });
  ex.stream.on('error', (err) => { console.error('[BACKUP] Export failed:', err.message); res.destroy(err); });
  ex.stream.pipe(res);
  ex.done.then(async () => {
    await db.query("UPDATE backup_config SET last_export_at = NOW(), last_export_status = 'ok' WHERE id = 1");
    await audit('Backup downloaded', ex.filename);
  }).catch(async (err) => {
    await db.query("UPDATE backup_config SET last_export_status = $1 WHERE id = 1", [`failed: ${String(err.message).slice(0, 120)}`]).catch(() => {});
    await audit('Backup failed', String(err.message).slice(0, 200));
  });
}));

router.post('/tokens', requireCsrf, asyncHandler(async (req, res) => {
  const p = z.object({ label: z.string().trim().min(1).max(60) }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: 'Give the token a short label' });
  const token = crypto.randomBytes(32).toString('hex');
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const r = await getPool().query('INSERT INTO backup_api_tokens (label, token_hash) VALUES ($1, $2) RETURNING id', [p.data.label, hash]);
  await audit('Backup token created', p.data.label);
  res.set('Cache-Control', 'no-store');
  res.json({ id: r.rows[0].id, token });
}));
router.delete('/tokens/:id', requireCsrf, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid token' });
  await getPool().query('UPDATE backup_api_tokens SET revoked_at = NOW() WHERE id = $1 AND revoked_at IS NULL', [id]);
  await audit('Backup token revoked', `Token ${id}`);
  res.json({ ok: true });
}));

router.post('/alert-days', requireCsrf, asyncHandler(async (req, res) => {
  const p = z.object({ days: z.number().int().min(1).max(90) }).safeParse(req.body);
  if (!p.success) return res.status(400).json({ error: 'Choose between 1 and 90 days' });
  await getPool().query('UPDATE backup_config SET alert_after_days = $1, updated_at = NOW() WHERE id = 1', [p.data.days]);
  res.json({ ok: true });
}));

// Upload routes share one guard against guessing recovery keys.
function guarded(handler) {
  return asyncHandler(async (req, res) => {
    const key = `backup:${getRateLimitKey(req)}`;
    if (throttle.isLockedOut(key)) { removeFile(req.file); return res.status(429).json({ error: 'Too many attempts, try again later' }); }
    await throttle.applySlowModeDelay();
    try {
      await handler(req, res, key);
    } finally { removeFile(req.file); }
  });
}
const uploadOne = (req, res, next) => upload.single('backup')(req, res, (err) => {
  if (!err) return next();
  return res.status(err.code === 'LIMIT_FILE_SIZE' ? 413 : 400).json({ error: err.code === 'LIMIT_FILE_SIZE' ? `That file is larger than the ${MAX_UPLOAD / 1024 / 1024} MB limit.` : 'The upload failed.' });
});

router.post('/verify', requireCsrf, uploadOne, guarded(async (req, res, key) => {
  if (!req.file) return res.status(400).json({ error: 'Choose the backup file first' });
  try {
    const result = await verifyBackup(req.file.path, req.body.recoveryKey);
    throttle.clearFailures(key);
    await audit('Backup verified', 'Verification passed');
    return res.json(result);
  } catch (e) {
    throttle.recordFailure(key);
    await audit('Backup verification failed', null);
    return res.status(400).json({ error: e.message });
  }
}));

router.post('/restore', requireCsrf, uploadOne, guarded(async (req, res, key) => {
  if (!req.file) return res.status(400).json({ error: 'Choose the backup file first' });
  if (req.body.confirm !== 'RESTORE') return res.status(400).json({ error: 'Type RESTORE exactly to confirm' });
  try {
    const result = await restoreBackup(req.file.path, req.body.recoveryKey);
    throttle.clearFailures(key);
    await invalidatePublicCaches('restore');
    await audit('Restore completed', `${result.tablesRestored} tables`);
    return res.json({ ...result, envNames: ENV_NAMES });
  } catch (e) {
    throttle.recordFailure(key);
    await audit('Restore failed', String(e.message).slice(0, 200));
    return res.status(400).json({ error: e.message });
  }
}));

router.post('/setup', requireCsrf, asyncHandler(async (req, res) => {
  if (req.body.choice !== 'fresh') return res.status(400).json({ error: 'Unknown choice' });
  const r = await getPool().query("UPDATE setup_state SET status = 'fresh', completed_at = NOW() WHERE id = 1 AND status = 'pending'");
  res.json({ ok: true, changed: r.rowCount > 0 });
}));

router.post('/health', requireCsrf, asyncHandler(async (req, res) => {
  const out = [];
  const check = async (name, fn) => {
    try { out.push({ name, ok: true, detail: await fn() }); } catch (e) { out.push({ name, ok: false, detail: String(e.message).slice(0, 160) }); }
  };
  await check('Paystack key', async () => {
    const { getActivePaystackKeys } = require('../lib/paystack');
    const k = await getActivePaystackKeys();
    if (!k) throw new Error('No Paystack key is configured');
    const r = await timedFetch('https://api.paystack.co/balance', { headers: { Authorization: `Bearer ${k.secretKey}` } }, { timeoutMs: 10000, label: 'Paystack' });
    if (!r.ok) throw new Error(`Paystack answered ${r.status}`);
    return 'Key decrypts and Paystack accepts it';
  });
  await check('AI provider key', async () => {
    const { getActiveProviderConfig } = require('../lib/ai-provider');
    const c = await getActiveProviderConfig();
    if (!c || !c.keys || !c.keys.length) throw new Error('No AI provider key is configured');
    const r = await timedFetch(`${c.baseUrl.replace(/\/+$/, '')}/models`, { headers: { Authorization: `Bearer ${c.keys[0].apiKey || c.keys[0]}` } }, { timeoutMs: 10000, label: 'The AI provider' });
    if (!r.ok) throw new Error(`The provider answered ${r.status}`);
    return 'Key decrypts and the provider accepts it';
  });
  await check('Email provider', async () => {
    const { getActiveEmailProvider } = require('../lib/emailProvider');
    const p = await getActiveEmailProvider();
    if (!p) throw new Error('No email provider is configured');
    return 'Provider settings decrypt (send a test email from the Email Providers page)';
  });
  await check('ClarityHeart hosting', async () => {
    const { getHostingConfig } = require('../lib/clarityheart');
    const c = await getHostingConfig();
    if (!c || !c.baseUrl) throw new Error('Hosting is not configured');
    const r = await timedFetch(c.baseUrl, { method: 'GET' }, { timeoutMs: 10000, label: 'ClarityHeart' });
    return `Reachable (answered ${r.status})`;
  });
  await check('Row Level Security', async () => {
    const s = await checkRlsStatus(getPool());
    if (!s.checked) throw new Error(s.error || 'Could not check');
    if (s.tablesWithoutRls.length) throw new Error(`${s.tablesWithoutRls.length} table(s) have RLS off`);
    return 'Enabled on every table';
  });
  res.json({ checks: out });
}));

module.exports = router;
