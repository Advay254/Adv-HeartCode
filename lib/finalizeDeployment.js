const { getPool } = require('../db/init');
const { timedFetch } = require('./http');
const { getActivePaystackKeys } = require('./paystack');
const { deployToClarityHeart } = require('./clarityheart');
const { notifySaleCompleted } = require('./notifications');
const sitePasswordCache = require('./sitePasswordCache');
const { resolveDeploySeed } = require('./deploySlug');
const { sendDeploymentConfirmationEmail, formatDeployedAt } = require('./deploymentEmail');
const { getActivePasswordPageTemplate, renderPasswordPageContent } = require('./passwordPageTemplates');
const { addTargetBlankToExternalLinks } = require('./externalLinks');
const { neutraliseDangerousLinks } = require('./siteSanitizer');
const { logEvent } = require('./activityEvents');
const { createReviewLinkForDeployment, buildReviewUrl } = require('./reviews');
const analytics = require('./analytics');
const { getFreeSettings } = require('./freeDeployments');
const { queueDeploymentEmail } = require('./emailOutbox');

// v1.2.21: ClarityHeart folder each kind of deployment is filed under.
const FREE_FOLDER = 'Free';
const PAID_FOLDER = 'Paid';

// Free sites carry a small link back to HeartCode. Added at deploy time only.
function injectFreeBranding(html) {
  const base = String(process.env.PUBLIC_BASE_URL || 'https://heartcode.uk').replace(/\/+$/, '');
  const badge = `<div id="hc-free-badge" style="position:fixed;right:12px;bottom:12px;z-index:2147483646;font:600 12px/1 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;"><a href="${base}/?ref=free-site" target="_blank" rel="noopener" style="display:inline-block;padding:8px 12px;border-radius:999px;background:#183fad;color:#fff;text-decoration:none;box-shadow:0 4px 14px rgba(0,0,0,.25);">Built with HeartCode</a></div>`;
  return /<\/body>/i.test(html) ? html.replace(/<\/body>/i, badge + '</body>') : html + badge;
}

// v1.2.7: formatDeployedAt() moved to lib/deploymentEmail.js (shared with the
// admin test-deploy flow); imported above.

/**
 * The password-check script shared by BOTH the default gate design and
 * any admin-authored custom one (v1.1.4 Part C) — identical hash-check
 * logic either way, wired up to the same fixed ids
 * (hc-gate-overlay/hc-gate-input/hc-gate-submit/hc-gate-error) regardless
 * of which HTML surrounds them. Kept as its own function so the two
 * gate-building functions below share exactly one copy of this logic
 * rather than drifting apart over time.
 */
function buildGateCheckScript(hashHex) {
  return `
<script>
(function () {
  var HASH = ${JSON.stringify(hashHex)};
  function toHex(buf) {
    return Array.from(new Uint8Array(buf)).map(function (b) { return b.toString(16).padStart(2, '0'); }).join('');
  }
  function fromHex(h) {
    var out = new Uint8Array(h.length / 2);
    for (var i = 0; i < out.length; i++) out[i] = parseInt(h.substr(i * 2, 2), 16);
    return out;
  }
  // Compares every character, so the time taken does not depend on where a mismatch is.
  function same(a, b) {
    if (a.length !== b.length) return false;
    var diff = 0;
    for (var i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return diff === 0;
  }
  async function derive(input) {
    var enc = new TextEncoder().encode(input);
    var parts = HASH.split('$');
    if (parts[0] === 'pbkdf2') {
      var keyMaterial = await crypto.subtle.importKey('raw', enc, 'PBKDF2', false, ['deriveBits']);
      var bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: fromHex(parts[3]), iterations: parseInt(parts[2], 10) }, keyMaterial, 256);
      return { got: toHex(bits), want: parts[4] };
    }
    return { got: toHex(await crypto.subtle.digest('SHA-256', enc)), want: HASH }; // older sites
  }
  async function check() {
    var input = document.getElementById('hc-gate-input').value;
    var r = await derive(input);
    if (same(r.got, r.want)) {
      document.getElementById('hc-gate-overlay').style.display = 'none';
    } else {
      document.getElementById('hc-gate-error').style.display = 'block';
    }
  }
  var submitBtn = document.getElementById('hc-gate-submit');
  if (submitBtn) submitBtn.addEventListener('click', check);
  var inputEl = document.getElementById('hc-gate-input');
  if (inputEl) inputEl.addEventListener('keydown', function (e) {
    if (e.key === 'Enter') check();
  });
})();
</script>`;
}

/**
 * The original, hardcoded generic gate design — UNCHANGED from before
 * v1.1.4, byte-for-byte, since it's still exactly what a website type
 * with no custom password_page_templates row falls back to (see
 * injectPasswordGate below). This is NOT real security — the full page
 * content still ships to every visitor's browser regardless (ClarityHeart
 * serves static HTML by slug; there's no server-side enforcement without
 * a real auth layer in front of it, which is out of scope here). It's
 * obscurity: enough to stop a site from being casually stumbled on by
 * someone guessing a URL, not enough to stop anyone who opens DevTools or
 * views page source. This distinction matters for how it gets described
 * to clients — "password protected" oversells what this actually does.
 */
function buildDefaultGateHtml(hashHex) {
  const gate = `
<div id="hc-gate-overlay" style="position:fixed;inset:0;background:#0b0b0f;color:#e8e8ee;display:flex;align-items:center;justify-content:center;z-index:2147483647;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <div style="max-width:320px;width:100%;padding:1.5rem;text-align:center;">
    <h2 style="margin:0 0 1rem;font-size:1.2rem;">This site is password protected</h2>
    <input type="password" id="hc-gate-input" autocomplete="off" style="width:100%;padding:0.6rem;border-radius:6px;border:1px solid #2a2a35;background:#15151c;color:#fff;margin-bottom:0.75rem;box-sizing:border-box;">
    <button id="hc-gate-submit" style="width:100%;padding:0.6rem;border-radius:6px;border:none;background:#6c5ce7;color:#fff;cursor:pointer;">Enter</button>
    <p id="hc-gate-error" style="color:#e74c3c;margin-top:0.5rem;display:none;">Incorrect password</p>
  </div>
</div>`;
  return gate + buildGateCheckScript(hashHex);
}

/**
 * v1.1.4 Part C: the custom-password-page counterpart to
 * buildDefaultGateHtml above. Wraps the admin's own design (after
 * substituting its two supported tokens — see
 * lib/passwordPageTemplates.js) in the same full-screen, top-layer
 * overlay div the default gate uses, so hiding it on a correct password
 * behaves identically either way. Deliberately a MINIMAL wrapper
 * (position/z-index only, no background/centering) — the admin's own
 * HTML supplies all of that ("the admin designs everything around" the
 * functional element, per this feature's own spec), unlike the default
 * gate's wrapper, which also supplies the background/centering because
 * there's no admin design to defer to there.
 */
function buildCustomGateHtml(renderedPageHtml, hashHex) {
  const gate = `
<div id="hc-gate-overlay" style="position:fixed;inset:0;z-index:2147483647;overflow:auto;">
${renderedPageHtml}
</div>`;
  return gate + buildGateCheckScript(hashHex);
}

/**
 * Injects the password gate before </body> — the default hardcoded
 * design, or (v1.1.4 Part C) an admin-authored custom password page for
 * this website type if one has been saved and activated. Falls back to
 * the default the same non-breaking way email_templates already does
 * (v1.0.9): a type with no active password_page_templates row, or any
 * unexpected failure while building the custom one, silently uses the
 * default gate rather than the deployment ever failing over this.
 */
async function injectPasswordGate(html, hashHex, websiteTypeId, websiteTypeName) {
  let gateHtml;
  try {
    const customTemplate = await getActivePasswordPageTemplate(websiteTypeId);
    gateHtml = customTemplate
      ? buildCustomGateHtml(renderPasswordPageContent(customTemplate.html_content, websiteTypeName), hashHex)
      : buildDefaultGateHtml(hashHex);
  } catch (err) {
    console.error('[FINALIZE] Failed to build custom password page, falling back to the default gate:', err.message);
    gateHtml = buildDefaultGateHtml(hashHex);
  }
  return /<\/body>/i.test(html) ? html.replace(/<\/body>/i, gateHtml + '</body>') : html + gateHtml;
}

/**
 * Idempotently finalizes a deployment for a given Paystack transaction
 * reference. Safe to call concurrently or repeatedly for the same
 * reference from either trigger (the webhook, the browser callback page,
 * or both at nearly the same instant) — exactly one deployment
 * and one email will ever happen per reference, regardless of call order
 * or timing. See the write-up alongside this file's delivery for a
 * concrete walkthrough of how the locking below achieves that; the short
 * version is that a plain "check deployed_sites first" guard is NOT
 * sufficient under real concurrency (both callers could pass the check
 * before either has inserted) — the SELECT ... FOR UPDATE below is what
 * actually serializes concurrent calls for the same reference.
 *
 * v1.1.0: `skipExpiryCheck` (default false) — when true, bypasses the
 * `pending.expires_at` short-circuit below entirely and proceeds straight
 * to a real Paystack verification regardless of how long ago that 1-hour
 * window closed. The webhook (routes/webhooks.js) and the browser's own
 * checkout-callback page (routes/public.js) both call this function with
 * NO second argument, so their behavior is completely unchanged — a
 * client landing on a genuinely stale callback page still gets exactly
 * the same fast, no-network-call "expired" response as before. ONLY the
 * new admin-triggered retry route (routes/adminRecovery.js) ever passes
 * `true` — that's a deliberate trust-boundary line: only an authenticated
 * admin deliberately clicking "Check & Deploy" gets the bypass, not the
 * public unauthenticated callback URL. This is what makes recovering a
 * payment whose webhook never fired possible at all: without this, ANY
 * row an admin could see in the new Recovery view (by definition already
 * past its 1-hour expires_at — that's what "Needs attention" means) would
 * always hit the old short-circuit and never actually get re-verified.
 *
 * v1.2.5: `source` (default `'webhook_or_callback'`) — pass `'recovery'`
 * ONLY from routes/adminRecovery.js's retry route. It changes nothing
 * about the deployment logic itself; it only tags the activity-feed
 * event a successful outcome logs (see lib/activityEvents.js), so an
 * admin-recovered payment shows up in the feed distinctly from the
 * normal live-webhook path rather than looking identical to it.
 */
// v1.2.16: `visitor` ({ userAgent, ip }) is passed only by the checkout return
// page, so the revenue event can be grouped with the buyer's visit in Umami.
// The webhook and admin recovery pass nothing. It is never stored.
// How long one finalisation attempt may hold the claim on a reference. Longer
// than the two network calls it makes can take (Paystack 15 s plus hosting
// 60 s). If a process dies mid-way the claim simply lapses and a retry is
// allowed, so a crash can never leave a payment stuck.
const FINALIZE_LEASE_SECONDS = Number(process.env.FINALIZE_LEASE_SECONDS) > 0 ? Number(process.env.FINALIZE_LEASE_SECONDS) : 180;
// How long a second caller waits for the first to finish before giving up.
const FINALIZE_WAIT_MS = 90 * 1000;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Phase 1: a short transaction that locks the pending row, applies the guards
 * and records a lease, then RELEASES its connection. Nothing slow happens
 * while a database connection is held.
 * Returns { done: true, result } when there is nothing more to do, or
 * { pending, leaseStamp } when this caller now owns the finalisation.
 */
async function claimForFinalize(pool, reference, { skipExpiryCheck }) {
  const deadline = Date.now() + FINALIZE_WAIT_MS;
  for (;;) {
    const client = await pool.connect();
    let waitAndRetry = false;
    try {
      await client.query('BEGIN');
      // Row lock: concurrent claims for the SAME reference queue up here for
      // the few milliseconds this transaction lasts.
      const pendingResult = await client.query(
        `SELECT *, (finalize_lease_until IS NOT NULL AND finalize_lease_until > NOW()) AS lease_active
         FROM pending_deployments WHERE reference = $1 FOR UPDATE`,
        [reference]
      );

      if (pendingResult.rowCount === 0) {
        // No pending row: it never existed, or another call already finished
        // and removed it as its last step.
        const existing = await client.query('SELECT * FROM deployed_sites WHERE reference = $1', [reference]);
        await client.query('COMMIT');
        return { done: true, result: existing.rowCount > 0
          ? { status: 'already_deployed', site: existing.rows[0] }
          : { status: 'not_found' } };
      }

      const pending = pendingResult.rows[0];
      const isFree = Boolean(pending.is_free);

      // v1.2.21: a free deployment is only ever finalised after its emailed
      // link was opened (lib/freeDeployments.js verifyFreeClaim).
      if (isFree) {
        const verifiedClaim = await client.query("SELECT 1 FROM free_claims WHERE reference = $1 AND status = 'verified'", [reference]);
        if (verifiedClaim.rowCount === 0) {
          await client.query('COMMIT');
          return { done: true, result: { status: 'not_paid' } };
        }
      }

      if (!isFree && !skipExpiryCheck && new Date(pending.expires_at) < new Date()) {
        await client.query('COMMIT');
        return { done: true, result: { status: 'expired' } };
      }

      if (pending.lease_active) {
        // Another call is finalising this reference right now. Wait for it
        // (outside any transaction), then look again: normally the pending row
        // is gone and the answer is "already deployed".
        await client.query('COMMIT');
        if (Date.now() > deadline) {
          return { done: true, result: { status: 'error', error: 'This payment is already being finalised. Please check again in a minute.' } };
        }
        waitAndRetry = true;
      } else {
        const claimed = await client.query(
          `UPDATE pending_deployments
              SET finalize_lease_until = NOW() + ($2 || ' seconds')::interval,
                  finalize_started_at = NOW()
            WHERE reference = $1
        RETURNING finalize_started_at::text AS stamp`,
          [reference, String(FINALIZE_LEASE_SECONDS)]
        );
        await client.query('COMMIT');
        return { pending, leaseStamp: claimed.rows[0].stamp };
      }
    } catch (err) {
      try { await client.query('ROLLBACK'); } catch (_e) { /* connection already gone */ }
      throw err;
    } finally {
      client.release();
    }
    if (waitAndRetry) await sleep(750);
  }
}

/** Gives the claim back so an immediate retry (or admin recovery) can proceed. */
async function releaseLease(pool, reference, leaseStamp) {
  try {
    await pool.query(
      `UPDATE pending_deployments SET finalize_lease_until = NULL, finalize_started_at = NULL
        WHERE reference = $1 AND finalize_started_at::text = $2`,
      [reference, leaseStamp]
    );
  } catch (err) {
    console.error('[FINALIZE] Could not release the finalisation claim (it lapses by itself):', err.message);
  }
}

async function finalizeDeployment(reference, { skipExpiryCheck = false, source = 'webhook_or_callback', visitor = null } = {}) {
  const pool = getPool();

  // ---- Phase 1: claim (short transaction, connection released) ----
  let claim;
  try {
    claim = await claimForFinalize(pool, reference, { skipExpiryCheck });
  } catch (err) {
    console.error(`[FINALIZE] Error claiming reference ${reference}:`, err.message);
    return { status: 'error', error: 'Failed to finalize deployment' };
  }
  if (claim.done) return claim.result;
  const { pending, leaseStamp } = claim;
  const isFree = Boolean(pending.is_free);

  let websiteTypeRow = null;
  let deployResult = null;
  let freeSettings = null;
  let paymentAmountUsd = null;

  // ---- Phase 2: network work, NO database connection held ----
  try {
    // Verify with Paystack. Skipped entirely for a free deployment.
    if (!isFree) {
      const keys = await getActivePaystackKeys();
      if (!keys) {
        await releaseLease(pool, reference, leaseStamp);
        return { status: 'error', error: 'Paystack is not configured' };
      }

      let verifyData;
      try {
        const verifyRes = await timedFetch(
          `https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`,
          { headers: { Authorization: `Bearer ${keys.secretKey}` } },
          { timeoutMs: 15000, label: 'Paystack' }
        );
        verifyData = await verifyRes.json();
      } catch (err) {
        await releaseLease(pool, reference, leaseStamp);
        return { status: 'error', error: 'Could not reach Paystack to verify the transaction' };
      }

      // v1.0.6: verified against the SNAPSHOT taken at checkout time, never
      // recomputed here. Currency is checked as well as the amount.
      const txn = verifyData && verifyData.data;
      const expectedAmountMinorUnits = Math.round(Number(pending.charge_amount) * 100);
      if (
        !txn ||
        txn.status !== 'success' ||
        txn.amount !== expectedAmountMinorUnits ||
        txn.currency !== pending.charge_currency
      ) {
        await releaseLease(pool, reference, leaseStamp);
        return { status: 'not_paid' };
      }

      paymentAmountUsd = pending.charge_currency === 'USD'
        ? Number(pending.charge_amount)
        : (pending.exchange_rate_snapshot
          ? Math.round((Number(pending.charge_amount) / Number(pending.exchange_rate_snapshot) + Number.EPSILON) * 100) / 100
          : null);
    }

    const typeResult = await pool.query('SELECT * FROM website_types WHERE id = $1', [pending.website_type_id]);
    websiteTypeRow = typeResult.rowCount > 0 ? typeResult.rows[0] : null;
    const deploySlugPattern = websiteTypeRow ? websiteTypeRow.deploy_slug_pattern : null;

    // v1.2.19: pending.rendered_html is only ever what the server itself stored
    // (see lib/buildRenders.js); the link neutraliser runs once more here as a
    // second layer, and is a no-op on an already clean page.
    let htmlToDeploy = addTargetBlankToExternalLinks(neutraliseDangerousLinks(pending.rendered_html));
    if (isFree) htmlToDeploy = injectFreeBranding(htmlToDeploy);
    if (pending.site_password_hash) {
      htmlToDeploy = await injectPasswordGate(
        htmlToDeploy,
        pending.site_password_hash,
        pending.website_type_id,
        websiteTypeRow ? websiteTypeRow.name : ''
      );
    }

    // v1.0.8 Part B: if this website type has a custom deploy_slug_pattern,
    // resolve it against the raw form values captured at checkout
    // (pending.raw_field_values) and use THAT as the deploy seed instead
    // of the default reference-based one. If there's no pattern, or it
    // resolves to nothing usable (e.g. only referenced fields that weren't
    // submitted), this falls through to the default — the reference
    // itself.
    //
    // pending.reference is a Paystack reference (routes/public.js:
    // `hc-${crypto.randomBytes(8).toString('hex')}`) — that "hc-" belongs
    // to the payment reference format, not to any hosting backend's
    // naming, and is unconditionally stripped here before use as a
    // deploy seed (otherwise it would flow straight through slugify()
    // into the final slug unchanged).
    //
    // v1.1.9 Part A: this no longer pre-checks deployed_sites for a
    // collision or carries an "appendRandom" decision the way the old
    // Cloudflare Pages path did — that responsibility now belongs
    // entirely to ClarityHeart itself, per its own documented contract
    // (a collision on its side changes the returned `slug`, which is
    // always what actually gets used — see lib/clarityheart.js and the
    // INSERT below, which stores deployResult.slug, never this seed).
    // Removing that pre-check isn't a corner cut: it's what the spec for
    // this migration explicitly calls for ("always use the returned
    // url/slug, never assume the requested one was honored"), and it
    // removes a whole class of TOCTOU-shaped staleness this function
    // never needed once ClarityHeart owns uniqueness on its own side.
    // v1.2.7: the seed derivation itself (strip the payment-reference prefix,
    // let a resolvable deploy_slug_pattern override it) now lives in
    // lib/deploySlug.js's resolveDeploySeed so the admin test-deploy flow
    // shares it -- same logic, moved, not changed.
    const seed = resolveDeploySeed(pending.reference, deploySlugPattern, pending.raw_field_values);

    // v1.2.21: free sites go in the "Free" folder and expire; paid ones go in "Paid".
    freeSettings = isFree ? await getFreeSettings() : null;
    deployResult = await deployToClarityHeart(seed, htmlToDeploy, {
      folder: isFree ? FREE_FOLDER : PAID_FOLDER,
      expiresInDays: isFree ? freeSettings.expiryDays : undefined
    });
  } catch (err) {
    await releaseLease(pool, reference, leaseStamp);
    console.error(`[FINALIZE] Error finalizing deployment for reference ${reference}:`, err.message);
    return { status: 'error', error: 'Failed to finalize deployment' };
  }

  // ---- Phase 3: record the result (second short transaction) ----
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    // Still ours? The claim stamp must match. If the row is gone, someone else
    // finished it; if the stamp differs, a lapsed claim was taken over.
    const stillOurs = await client.query(
      'SELECT reference FROM pending_deployments WHERE reference = $1 AND finalize_started_at::text = $2 FOR UPDATE',
      [reference, leaseStamp]
    );
    if (stillOurs.rowCount === 0) {
      const existing = await client.query('SELECT * FROM deployed_sites WHERE reference = $1', [reference]);
      await client.query('COMMIT');
      if (existing.rowCount > 0) return { status: 'already_deployed', site: existing.rows[0] };
      console.error(`[FINALIZE] Claim on ${reference} was lost before the result could be recorded. Check the hosting service for a stray site.`);
      return { status: 'error', error: 'Failed to finalize deployment' };
    }

    if (!isFree) {
      // Logged in the same transaction as the deployment record, so an event
      // never exists for a payment whose deployment then rolled back.
      await logEvent(client, {
        eventType: 'payment_received',
        title: `Payment received (${pending.charge_currency} ${Number(pending.charge_amount).toFixed(2)})`,
        reference: pending.reference,
        amountUsd: paymentAmountUsd
      });
    }

    // v1.0.6: back-calculate a USD-equivalent figure from the snapshotted
    // charge, purely so admin revenue totals (routes/adminDashboard.js)
    // stay meaningful when deployments are charged in a mix of USD and
    // KES — summed directly, they'd be summing two different currencies
    // together as if they were the same number. amount_kes is
    // deliberately left NULL for new rows (it's nullable as of this
    // version) — see db/init.js's v1.0.6 migration comment for why it's
    // kept around at all.
    const chargeAmountUsd = pending.charge_currency === 'USD'
      ? Number(pending.charge_amount)
      : (pending.exchange_rate_snapshot
        ? Math.round((Number(pending.charge_amount) / Number(pending.exchange_rate_snapshot) + Number.EPSILON) * 100) / 100
        : null);

    const insertResult = await client.query(
      `INSERT INTO deployed_sites
         (reference, website_type_id, client_email, site_url, deployed_slug,
          charge_currency, charge_amount, charge_amount_usd, has_password,
          is_free, expires_at, coupon_code, discount_percent)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *`,
      [
        pending.reference,
        pending.website_type_id,
        pending.client_email,
        deployResult.url,
        deployResult.slug,
        pending.charge_currency,
        pending.charge_amount,
        chargeAmountUsd,
        Boolean(pending.site_password_hash),
        isFree,
        isFree ? (deployResult.expiresAt || new Date(Date.now() + freeSettings.expiryDays * 86400000).toISOString()) : null,
        pending.coupon_code || null,
        pending.discount_percent || null
      ]
    );
    const site = insertResult.rows[0];

    // v1.2.21: a coupon is used up only once its payment is verified and the site
    // is deployed, never by an abandoned checkout.
    if (pending.coupon_id) {
      const redemption = await client.query(
        `INSERT INTO coupon_redemptions (coupon_id, email_key, reference) VALUES ($1, $2, $3)
         ON CONFLICT (coupon_id, email_key) DO NOTHING RETURNING id`,
        [pending.coupon_id, require('./freeDeployments').normalizeEmailKey(pending.client_email), pending.reference]
      );
      if (redemption.rowCount > 0) {
        await client.query('UPDATE coupons SET uses_count = uses_count + 1 WHERE id = $1', [pending.coupon_id]);
      }
    }

    // v1.2.11: exactly one review link per REAL deployment, created here
    // inside the same transaction as the deployment record. This is the only
    // place a link is ever created, and this block runs once per reference
    // (the pending_deployments row lock above plus the DELETE below mean a
    // repeated or concurrent finalize never reaches it a second time), and
    // the unique index on review_links.deployed_site_id backs that up in the
    // database itself. Test deployments (routes/adminTestDeploy.js) never
    // pass through this function at all. A failure to create the link is
    // contained by a savepoint inside the helper and never affects the
    // deployment.
    const reviewToken = await createReviewLinkForDeployment(client, site);

    // v1.2.5: same transaction as the insert above (see the payment_received
    // comment for why). websiteTypeRow can be null (a deployment whose type
    // was later deleted) — the title just omits the type name in that case
    // rather than failing the event.
    await logEvent(client, {
      eventType: 'deployment_completed',
      title: isFree
        ? (websiteTypeRow ? `Free ${websiteTypeRow.name} site deployed` : 'Free site deployed')
        : (websiteTypeRow ? `${websiteTypeRow.name} site deployed` : 'Site deployed'),
      detail: site.site_url,
      reference: site.reference,
      amountUsd: isFree ? null : chargeAmountUsd,
      metadata: { websiteTypeId: pending.website_type_id, websiteTypeName: websiteTypeRow ? websiteTypeRow.name : null }
    });
    if (source === 'recovery') {
      await logEvent(client, {
        eventType: 'recovery_completed',
        title: websiteTypeRow ? `Recovered: ${websiteTypeRow.name} site` : 'Deployment recovered',
        detail: 'Recovered via admin retry after the original webhook did not complete it',
        reference: site.reference,
        amountUsd: chargeAmountUsd
      });
    }


    await client.query(
      'INSERT INTO subscriber_emails (email) VALUES ($1) ON CONFLICT (email) DO NOTHING',
      [pending.client_email]
    );

    // v1.1.0 Part B: the ONLY place in the entire app that ever inserts a
    // 'payment_completed' funnel event — deliberately never accepted from
    // the public client-submitted POST /api/events (see routes/events.js,
    // which validates event_type against an enum that explicitly excludes
    // this value). A client-side event for "I paid" would be trivially
    // fakeable by anyone who opens devtools and replays the request, and
    // pointless to chart regardless — this is the one stage where only a
    // server-verified fact (we just committed a real deployment
    // for a Paystack-verified transaction, in the same transaction as this
    // insert) counts. Guarded on funnel_session_id being present — an
    // older pending row (pre-v1.1.0), or a checkout where the client never
    // captured a session_id (JS blocked, sendBeacon unsupported), simply
    // skips this one event rather than violating funnel_events.session_id's
    // NOT NULL constraint. An analytics gap here is acceptable; the
    // deployment itself is entirely unaffected either way. This also means
    // a deployment recovered LATER via the admin "Check & Deploy" retry
    // button (routes/adminRecovery.js, which calls this same function)
    // correctly fires payment_completed too — a payment recovered days
    // after the fact still genuinely completed, and should count.
    if (pending.funnel_session_id && !isFree) {
      await client.query(
        'INSERT INTO funnel_events (event_type, website_type_id, session_id) VALUES ($1, $2, $3)',
        ['payment_completed', pending.website_type_id, pending.funnel_session_id]
      );
    }

    await client.query('DELETE FROM pending_deployments WHERE reference = $1', [reference]);
    // v1.2.19: the stored render has done its job.
    if (pending.render_id) await client.query('DELETE FROM build_renders WHERE id = $1', [pending.render_id]);

    await client.query('COMMIT');

    // v1.2.16: payment_success, once per deployment. This is the single
    // post-commit point reached only by the call that actually created the
    // deployment (every repeat call returns earlier as already_deployed), so
    // a second call sends nothing. Fire and forget: it never waits, never
    // throws and never blocks the email below.
    try {
      if (isFree) {
        // No payment happened, so there is no payment_success to report.
      } else if (chargeAmountUsd === null) {
        console.error('[ANALYTICS] payment_success not sent: no USD amount is known for this payment.');
      } else {
        analytics.firePaymentSuccess({
          typeSlug: websiteTypeRow ? websiteTypeRow.slug : '',
          revenueUsd: chargeAmountUsd,
          paidAmount: pending.charge_amount,
          paidCurrency: pending.charge_currency,
          visitor
        });
      }
    } catch (err) { /* analytics never affects finalisation */ }

    // Email is sent AFTER commit — a delivery hiccup here shouldn't roll
    // back a real, already-live deployment. takeOnce() both reads and
    // discards the plaintext password in one step, whether or not the
    // send actually succeeds.
    const plaintextPassword = sitePasswordCache.takeOnce(reference);
    try {
      // v1.0.9 Part A / v1.2.7: the custom-template-or-generic-fallback
      // logic (with its own inner try/catch so a template problem falls
      // back to the generic email instead of no email) now lives in
      // lib/deploymentEmail.js, shared with the admin test-deploy flow.
      // This outer try/catch still handles a failure of the final send
      // exactly as before.
      const { sentCustom } = await sendDeploymentConfirmationEmail({
        websiteTypeId: pending.website_type_id,
        websiteTypeName: websiteTypeRow ? websiteTypeRow.name : '',
        clientEmail: pending.client_email,
        siteUrl: deployResult.url,
        deployedAt: site.deployed_at,
        sitePassword: plaintextPassword,
        rawFieldValues: pending.raw_field_values,
        aiOutputValues: pending.ai_output_values,
        reviewLink: reviewToken ? buildReviewUrl(reviewToken) : '',
        expiryNote: isFree ? `This free site stays online for ${freeSettings.expiryDays} days, then it is removed.` : ''
      });

      // v1.2.5: post-commit (this whole block runs after COMMIT above), so
      // uses the pool directly rather than the transaction's `client` —
      // there's no transaction left for this to be atomic with by this
      // point. Logged only on SUCCESS; a send failure falls straight to
      // the catch below without an email_sent event, which is exactly
      // right (nothing was actually sent).
      await logEvent(getPool(), {
        eventType: 'email_sent',
        title: sentCustom ? 'Confirmation email sent (custom template)' : 'Confirmation email sent',
        detail: pending.client_email,
        reference: pending.reference
      });
    } catch (err) {
      console.error('[FINALIZE] Failed to send site-ready email:', err.message);
      // The deployment is live; the email is retried from the outbox with
      // bounded backoff (lib/emailOutbox.js) and the admin is told if every
      // attempt fails. The visitor-facing /resend-details flow is unchanged.
      try {
        await queueDeploymentEmail(getPool(), {
          reference: pending.reference,
          error: err.message,
          payload: {
            websiteTypeId: pending.website_type_id,
            websiteTypeName: websiteTypeRow ? websiteTypeRow.name : '',
            clientEmail: pending.client_email,
            siteUrl: deployResult.url,
            deployedAt: site.deployed_at,
            rawFieldValues: pending.raw_field_values,
            aiOutputValues: pending.ai_output_values,
            reviewLink: reviewToken ? buildReviewUrl(reviewToken) : '',
            expiryNote: isFree ? `This free site stays online for ${freeSettings.expiryDays} days, then it is removed.` : ''
          }
        });
      } catch (queueErr) {
        console.error('[FINALIZE] Could not queue the confirmation email for retry:', queueErr.message);
      }
    }

    // v1.1.2 Part B: admin sale notifications — same point, same "never
    // let a delivery problem here affect the deployment or the client's
    // own email" posture as the block above, but this is its own try/catch
    // (not folded into the one above) so a client-email failure and a
    // notification failure are logged and handled completely independently
    // of one another. notifySaleCompleted() itself already never throws
    // (see lib/notifications.js) — this try/catch is defense in depth in
    // case that contract is ever violated by a future change, not
    // something expected to trigger in practice.
    try {
      if (!isFree) await notifySaleCompleted({
        websiteType: websiteTypeRow ? websiteTypeRow.name : 'Unknown type',
        clientEmail: pending.client_email,
        siteUrl: deployResult.url,
        amount: Number(pending.charge_amount),
        currency: pending.charge_currency,
        deployedAtDisplay: formatDeployedAt(site.deployed_at),
        deployedAtIso: new Date(site.deployed_at).toISOString()
      });
    } catch (err) {
      console.error('[FINALIZE] notifySaleCompleted threw unexpectedly (it should never throw) — sale notifications may not have been sent:', err.message);
    }

    return { status: 'deployed', site };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_e) { /* connection already gone */ }
    await releaseLease(pool, reference, leaseStamp);
    console.error(`[FINALIZE] Error finalizing deployment for reference ${reference}:`, err.message);
    return { status: 'error', error: 'Failed to finalize deployment' };
  } finally {
    client.release();
  }
}

// v1.2.7: injectPasswordGate is exported for the admin test-deploy flow
// (routes/adminTestDeploy.js), so a test deployment's optional password gate
// is built by the same function -- including a type's custom Password Page
// template -- as a real one.
module.exports = { finalizeDeployment, injectPasswordGate };
