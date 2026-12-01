'use strict';

// Confirmation emails that fail right after a deployment are kept here and
// retried. Up to MAX_ATTEMPTS attempts in total over roughly 21 hours, with
// exponential backoff and jitter (the first retry after about 5 minutes). When
// every attempt has failed the admin is notified through the existing channels.
// The /resend-details flow for visitors is separate and unchanged.

const { getPool } = require('../db/init');

const TEMPLATE_DEPLOYMENT = 'deployment_confirmation';
const MAX_ATTEMPTS = 5;
// Delay after attempt N fails (N = 1..4), before jitter.
const BACKOFF_MINUTES = [5, 30, 120, 360, 720];

function delayMs(attempts) {
  const base = BACKOFF_MINUTES[Math.min(attempts - 1, BACKOFF_MINUTES.length - 1)] * 60 * 1000;
  return Math.round(base * (0.8 + Math.random() * 0.4)); // +/- 20 percent jitter
}

/** Records the first failed attempt (attempt 1 already happened). */
async function queueDeploymentEmail(db, { reference, error, payload }) {
  await db.query(
    `INSERT INTO email_outbox (reference, template, attempts, next_attempt_at, last_error, payload)
     VALUES ($1, $2, 1, NOW() + ($3 || ' milliseconds')::interval, $4, $5)
     ON CONFLICT (reference, template) DO NOTHING`,
    [reference, TEMPLATE_DEPLOYMENT, String(delayMs(1)), String(error || '').slice(0, 300), JSON.stringify(payload || {})]
  );
}

/** Sends every email whose retry time has come. Called from a scheduled job. */
async function processEmailOutbox({ notifyAdmin } = {}) {
  const db = getPool();
  // Claim a few due rows by pushing their next time forward, so two runs (or
  // two instances) never send the same email at once.
  const claimed = await db.query(
    `UPDATE email_outbox SET next_attempt_at = NOW() + interval '10 minutes'
      WHERE id IN (
        SELECT id FROM email_outbox
         WHERE sent_at IS NULL AND gave_up_at IS NULL AND next_attempt_at <= NOW()
         ORDER BY next_attempt_at LIMIT 10 FOR UPDATE SKIP LOCKED)
    RETURNING *`
  );
  for (const row of claimed.rows) {
    const { sendDeploymentConfirmationEmail } = require('./deploymentEmail');
    const p = row.payload || {};
    try {
      await sendDeploymentConfirmationEmail({
        websiteTypeId: p.websiteTypeId,
        websiteTypeName: p.websiteTypeName || '',
        clientEmail: p.clientEmail,
        siteUrl: p.siteUrl,
        deployedAt: p.deployedAt ? new Date(p.deployedAt) : new Date(),
        sitePassword: null, // the plaintext password is never stored
        rawFieldValues: p.rawFieldValues,
        aiOutputValues: p.aiOutputValues,
        reviewLink: p.reviewLink || '',
        expiryNote: p.expiryNote || ''
      });
      await db.query('UPDATE email_outbox SET sent_at = NOW(), attempts = attempts + 1, last_error = NULL, payload = NULL WHERE id = $1', [row.id]);
    } catch (err) {
      const attempts = row.attempts + 1;
      if (attempts >= MAX_ATTEMPTS) {
        await db.query(
          'UPDATE email_outbox SET attempts = $2, last_error = $3, gave_up_at = NOW(), payload = NULL WHERE id = $1',
          [row.id, attempts, String(err.message || err).slice(0, 300)]
        );
        if (typeof notifyAdmin === 'function') {
          try {
            await notifyAdmin({
              title: 'Confirmation email could not be sent',
              message: `The confirmation email for deployment ${row.reference} failed ${attempts} times and will not be retried. The site is live. The client can use "Resend my site details".`
            });
          } catch (_e) { /* notifications never break the job */ }
        }
      } else {
        await db.query(
          `UPDATE email_outbox SET attempts = $2, last_error = $3, next_attempt_at = NOW() + ($4 || ' milliseconds')::interval WHERE id = $1`,
          [row.id, attempts, String(err.message || err).slice(0, 300), String(delayMs(attempts))]
        );
      }
    }
  }
  return claimed.rowCount;
}

module.exports = { queueDeploymentEmail, processEmailOutbox, MAX_ATTEMPTS };
