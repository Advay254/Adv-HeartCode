const { Pool } = require('pg');

let pool = null;

/**
 * Lazily creates and returns a single shared pg.Pool instance.
 * ssl.rejectUnauthorized is disabled to support Supabase/Aiven pooled connections, unless DATABASE_CA_CERT is set (v1.2.19).
 */
function getPool() {
  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      ssl: getSslConfig(),
      ...getPoolLimits()
    });
    // An idle client can be dropped by the database or a pooler. Without a
    // listener that error would crash the process.
    pool.on('error', (err) => console.error('[DB] Idle client error (the pool replaces it):', err.message));
  }
  return pool;
}

/**
 * Explicit pool limits, all overridable by environment variables:
 *   DB_POOL_MAX                 connections kept open at most (default 10)
 *   DB_IDLE_TIMEOUT_MS          close a connection idle this long (default 30000)
 *   DB_CONNECT_TIMEOUT_MS       give up waiting for a connection (default 10000)
 *   DB_STATEMENT_TIMEOUT_MS     longest an ordinary query may run (default 45000, 0 = off)
 *
 * query_timeout is enforced by the client and works behind any pooler.
 * statement_timeout is also sent to the server as a startup parameter, so the
 * server cancels the query too, EXCEPT when the connection string points at a
 * transaction-mode pooler (port 6543 or a "pooler" host, as Supabase uses),
 * which can reject unknown startup parameters. There the client-side limit
 * alone applies. Backup export streams use their own connection settings.
 */
function getPoolLimits() {
  const num = (name, fallback) => {
    const n = Number(process.env[name]);
    return Number.isFinite(n) && n >= 0 ? n : fallback;
  };
  const statementMs = num('DB_STATEMENT_TIMEOUT_MS', 45000);
  const url = String(process.env.DATABASE_URL || '');
  const looksLikeTransactionPooler = /:6543\b/.test(url) || /pooler\./i.test(url);
  const limits = {
    max: Math.max(1, num('DB_POOL_MAX', 10)),
    idleTimeoutMillis: num('DB_IDLE_TIMEOUT_MS', 30000),
    connectionTimeoutMillis: num('DB_CONNECT_TIMEOUT_MS', 10000)
  };
  if (statementMs > 0) {
    limits.query_timeout = statementMs + 5000;
    if (!looksLikeTransactionPooler) limits.statement_timeout = statementMs;
  }
  return limits;
}

/**
 * v1.2.19: DATABASE_CA_CERT is optional. When it is set to the database
 * provider's certificate (PEM text, PEM with \n written as two characters, or
 * the same PEM base64 encoded) the connection is properly verified. When it is
 * absent or unreadable the behaviour is exactly what it always was: encrypted,
 * but the certificate is not checked.
 */
function getSslConfig() {
  const raw = String(process.env.DATABASE_CA_CERT || '').trim();
  if (!raw) return { rejectUnauthorized: false };
  let pem = raw.replace(/\\n/g, '\n');
  if (!pem.includes('-----BEGIN')) {
    try { pem = Buffer.from(raw, 'base64').toString('utf8'); } catch (_e) { pem = ''; }
  }
  if (!pem.includes('-----BEGIN CERTIFICATE-----')) {
    console.error('[DB] DATABASE_CA_CERT is set but is not a certificate, so the certificate is NOT being checked. Paste the PEM text (starting with -----BEGIN CERTIFICATE-----) or its base64.');
    return { rejectUnauthorized: false };
  }
  console.log('[DB] Verifying the database certificate with DATABASE_CA_CERT.');
  return { ca: pem, rejectUnauthorized: true };
}

// Bootstrap tables only. Anything beyond these two belongs in a later version.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS site_settings (
  key TEXT PRIMARY KEY,
  value TEXT,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS schema_version (
  id SERIAL PRIMARY KEY,
  version TEXT NOT NULL,
  applied_at TIMESTAMPTZ DEFAULT NOW()
);
`;

// Kept as a separate block from SCHEMA on purpose: future versions append
// `ALTER TABLE ... ADD COLUMN IF NOT EXISTS ...` statements here without
// ever touching the base CREATE TABLE statements above. New standalone
// tables (like admin_sessions below) are also fine to land here rather
// than in SCHEMA, since SCHEMA is meant to stay as the original bootstrap set.
const MIGRATIONS = `
-- v1.0.1: admin auth session storage
CREATE TABLE IF NOT EXISTS admin_sessions (
  token TEXT PRIMARY KEY,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- v1.0.2: Paystack config, AI provider config, website types/fields/templates
CREATE TABLE IF NOT EXISTS paystack_config (
  id SERIAL PRIMARY KEY,
  mode TEXT NOT NULL DEFAULT 'test' CHECK (mode IN ('test', 'live')),
  public_key_test TEXT DEFAULT '',
  secret_key_test_encrypted TEXT DEFAULT '',
  public_key_live TEXT DEFAULT '',
  secret_key_live_encrypted TEXT DEFAULT '',
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ai_providers (
  id SERIAL PRIMARY KEY,
  label TEXT NOT NULL,
  base_url TEXT NOT NULL,
  is_active BOOLEAN DEFAULT false,
  selected_model TEXT DEFAULT '',
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ai_provider_keys (
  id SERIAL PRIMARY KEY,
  provider_id INTEGER NOT NULL REFERENCES ai_providers(id) ON DELETE CASCADE,
  key_encrypted TEXT NOT NULL,
  priority INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS website_types (
  id SERIAL PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  description TEXT DEFAULT '',
  is_active BOOLEAN DEFAULT true,
  display_order INTEGER DEFAULT 0,
  price_kes INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS template_fields (
  id SERIAL PRIMARY KEY,
  website_type_id INTEGER NOT NULL REFERENCES website_types(id) ON DELETE CASCADE,
  field_key TEXT NOT NULL,
  field_label TEXT NOT NULL,
  field_type TEXT NOT NULL DEFAULT 'text' CHECK (field_type IN ('text', 'textarea', 'email', 'password', 'dropdown')),
  placeholder_text TEXT DEFAULT '',
  is_required BOOLEAN DEFAULT true,
  dropdown_options JSONB DEFAULT NULL,
  display_order INTEGER DEFAULT 0,
  UNIQUE(website_type_id, field_key)
);

CREATE TABLE IF NOT EXISTS templates (
  id SERIAL PRIMARY KEY,
  website_type_id INTEGER NOT NULL REFERENCES website_types(id) ON DELETE CASCADE,
  html_content TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- v1.0.4: payment + deployment pipeline
CREATE TABLE IF NOT EXISTS pending_deployments (
  reference TEXT PRIMARY KEY,
  website_type_id INTEGER NOT NULL REFERENCES website_types(id),
  client_email TEXT NOT NULL,
  site_password_hash TEXT DEFAULT NULL,
  rendered_html TEXT NOT NULL,
  amount_kes INTEGER NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS deployed_sites (
  id SERIAL PRIMARY KEY,
  reference TEXT UNIQUE NOT NULL,
  website_type_id INTEGER REFERENCES website_types(id),
  client_email TEXT NOT NULL,
  site_url TEXT NOT NULL,
  cloudflare_project_name TEXT NOT NULL,
  amount_kes INTEGER NOT NULL,
  deployed_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS subscriber_emails (
  email TEXT PRIMARY KEY,
  first_seen_at TIMESTAMPTZ DEFAULT NOW(),
  opted_out BOOLEAN DEFAULT false
);

-- v1.0.6: real currency conversion (website_types.price_kes was never
-- really KES to begin with -- it was a raw number with a hardcoded "KES"
-- label and no actual conversion anywhere. price_usd is the new source of
-- truth; price_kes is left in place, populated once below, but nothing in
-- the application reads it after this version.
ALTER TABLE website_types ADD COLUMN IF NOT EXISTS price_usd NUMERIC(10,2);

-- One-time backfill, NO conversion math: the old numeric value becomes the
-- new price_usd as-is, since it was already effectively the intended price
-- (just mislabeled). Only touches rows that haven't been backfilled yet
-- (price_usd IS NULL) so this stays safe to run on every boot -- it will
-- never re-clobber a price an admin has since edited via the new UI.
UPDATE website_types SET price_usd = price_kes WHERE price_usd IS NULL;

CREATE TABLE IF NOT EXISTS exchange_rates (
  base_currency TEXT NOT NULL DEFAULT 'USD',
  target_currency TEXT NOT NULL,
  rate NUMERIC(18,6) NOT NULL,
  fetched_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (base_currency, target_currency)
);

-- Toggle Advay flips once M-Pesa is actually enabled on his Paystack
-- account. Until then, Kenyan visitors are charged in USD by card, same as
-- everyone else. ON CONFLICT DO NOTHING so this seed never clobbers a
-- value an admin has already set via the dashboard.
INSERT INTO site_settings (key, value) VALUES ('kenyan_payment_currency', 'USD')
  ON CONFLICT (key) DO NOTHING;

-- pending_deployments/deployed_sites.amount_kes was the same
-- raw-number-mislabeled-as-KES value as website_types.price_kes, snapshotted
-- at checkout time. The new charge_currency/charge_amount(_usd) columns
-- below are the real, currency-aware replacement for it going forward.
-- amount_kes is left in place (NOT NULL relaxed so new rows can omit it)
-- purely so historical rows from before this version keep their original
-- value -- nothing in the application writes to it anymore after this
-- version. Safe to run every boot: dropping NOT NULL from an
-- already-nullable column is a no-op.
ALTER TABLE pending_deployments ADD COLUMN IF NOT EXISTS charge_currency TEXT;
ALTER TABLE pending_deployments ADD COLUMN IF NOT EXISTS charge_amount NUMERIC(12,2);
ALTER TABLE pending_deployments ADD COLUMN IF NOT EXISTS exchange_rate_snapshot NUMERIC(18,6);
ALTER TABLE pending_deployments ALTER COLUMN amount_kes DROP NOT NULL;

ALTER TABLE deployed_sites ADD COLUMN IF NOT EXISTS charge_currency TEXT;
ALTER TABLE deployed_sites ADD COLUMN IF NOT EXISTS charge_amount NUMERIC(12,2);
ALTER TABLE deployed_sites ADD COLUMN IF NOT EXISTS charge_amount_usd NUMERIC(10,2);
ALTER TABLE deployed_sites ALTER COLUMN amount_kes DROP NOT NULL;

-- v1.0.6: per-website-type AI configuration. AI is OFF by default for
-- every type (ai_enabled defaults false) -- the admin opts each type in
-- explicitly and configures it like a node: a system prompt, a
-- user-prompt template built from the type's own raw fields, and a set of
-- output fields (ai_output_fields below) describing exactly what
-- structured JSON to request back.
ALTER TABLE website_types ADD COLUMN IF NOT EXISTS ai_enabled BOOLEAN DEFAULT false;
ALTER TABLE website_types ADD COLUMN IF NOT EXISTS ai_system_prompt TEXT DEFAULT '';
ALTER TABLE website_types ADD COLUMN IF NOT EXISTS ai_user_prompt_template TEXT DEFAULT '';

CREATE TABLE IF NOT EXISTS ai_output_fields (
  id SERIAL PRIMARY KEY,
  website_type_id INTEGER NOT NULL REFERENCES website_types(id) ON DELETE CASCADE,
  output_key TEXT NOT NULL,
  output_type TEXT NOT NULL DEFAULT 'string' CHECK (output_type IN ('string', 'array_of_strings', 'array_of_objects')),
  description TEXT DEFAULT '',
  object_shape JSONB DEFAULT NULL,
  display_order INTEGER DEFAULT 0,
  UNIQUE(website_type_id, output_key)
);

-- v1.0.7: design system + landing page + type gallery + script manager.
-- site_settings reuses the existing generic key-value table -- no schema
-- change needed there, just seeding sensible defaults below so the
-- landing page and every page's <head> have something real to render
-- before the admin ever visits the new Site Settings page. ON CONFLICT DO
-- NOTHING throughout so this never clobbers a value an admin has already
-- customized, on this or any future boot.
INSERT INTO site_settings (key, value) VALUES
  ('manual_stats_number', '4500'),
  ('manual_stats_label', 'Sites built and counting'),
  ('favicon_url', ''),
  ('og_image_url', ''),
  ('meta_description', 'Pick a website type, fill in your details, and get a live site in minutes.'),
  ('site_title', 'HeartCode')
ON CONFLICT (key) DO NOTHING;

-- Curated icon name (matches a filename in public/icons/, see
-- routes/adminWebsiteTypes.js's ICON_NAMES allow-list) shown on the type
-- gallery and landing page's type teaser cards. Defaults every existing
-- row to a real, sensible icon rather than leaving it null and having to
-- special-case "no icon" rendering on every card.
ALTER TABLE website_types ADD COLUMN IF NOT EXISTS icon_name TEXT NOT NULL DEFAULT 'sparkles';

CREATE TABLE IF NOT EXISTS site_scripts (
  id SERIAL PRIMARY KEY,
  placement TEXT NOT NULL CHECK (placement IN ('head', 'body_start', 'footer')),
  name TEXT NOT NULL,
  script_content TEXT NOT NULL,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- v1.0.8 Part A: expanded field types. The original inline CHECK constraint
-- (no explicit name given) got Postgres's auto-generated name
-- "template_fields_field_type_check" -- dropped and re-added with the
-- expanded list every boot. Cheap, and simpler than tracking whether the
-- constraint definition already matches; a fresh DB gets the same
-- constraint from SCHEMA above anyway, so this is only ever doing real
-- work on a pre-1.0.8 database.
ALTER TABLE template_fields DROP CONSTRAINT IF EXISTS template_fields_field_type_check;
-- v1.2.6: 'image' MUST also be listed here, not only in the later v1.2.6
-- re-add near the end of this block. MIGRATIONS re-runs top to bottom on
-- EVERY boot, so this earlier drop-and-re-add executes again each time --
-- once any 'image' row exists, re-adding a constraint WITHOUT 'image'
-- here fails ("violated by some row") and initDB() aborts boot. Found only
-- by restarting the app after creating an image field; a fresh-DB first
-- boot passes either way.
ALTER TABLE template_fields ADD CONSTRAINT template_fields_field_type_check
  CHECK (field_type IN ('text', 'textarea', 'email', 'password', 'dropdown', 'number', 'date', 'checkboxes', 'radio', 'image'));

-- v1.0.8 Part B: optional per-website-type deploy slug pattern. NULL means
-- "keep today's random-slug behavior" -- see lib/deploySlug.js.
ALTER TABLE website_types ADD COLUMN IF NOT EXISTS deploy_slug_pattern TEXT DEFAULT NULL;

-- Persists the client's raw form field values from checkout through to
-- deploy time -- previously these only ever existed transiently during
-- the /api/build/:slug/generate call and were never stored anywhere, so
-- by the time finalizeDeployment.js actually runs (at payment
-- verification, potentially long after the original form submission) they
-- were already gone. A deploy_slug_pattern needs them at THAT point (to
-- substitute {{field_key}} tokens), which is what this column exists for.
-- Nullable and only meaningfully populated going forward -- historical
-- pre-1.0.8 rows never had this data to begin with, which is fine since
-- deploy_slug_pattern itself defaults to NULL (unused) unless an admin
-- opts a website type into it.
ALTER TABLE pending_deployments ADD COLUMN IF NOT EXISTS raw_field_values JSONB DEFAULT NULL;

-- v1.0.8 Part C: landing page CMS. landing_content is a single-row table
-- (enforced in application code the same way routes/adminPaystack.js
-- enforces paystack_config's single row -- SELECT ... FOR UPDATE inside a
-- transaction, not a DB-level constraint here, consistent with the
-- existing pattern). Seeded with the EXACT v1.0.7 hardcoded landing-page
-- copy so this migration changes zero visual output by itself -- the
-- point of moving this into the DB is that an admin CAN edit it from here
-- on, not that anything looks different the moment this migration runs.
--
-- One deliberate content change from the literal v1.0.7 markup: the trust
-- line was two separate badges ("Secure checkout via Paystack" / "No
-- account or registration required") -- this table has one
-- trust_line_text column, not a list, so those two are combined into one
-- line here and the section is rendered as a single line going forward.
-- Flagged clearly in the delivery notes, not silently changed.
CREATE TABLE IF NOT EXISTS landing_content (
  id SERIAL PRIMARY KEY,
  hero_headline TEXT DEFAULT 'HeartCode',
  hero_tagline TEXT DEFAULT 'Pick a type, answer a short form, and get a real website — copy written, hosted, and live before you close the tab.',
  hero_cta_text TEXT DEFAULT 'Explore website types',
  trust_line_text TEXT DEFAULT 'Secure checkout via Paystack — no account or registration required.',
  footer_text TEXT DEFAULT '© 2026 HeartCode. All rights reserved.',
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

INSERT INTO landing_content (hero_headline, hero_tagline, hero_cta_text, trust_line_text, footer_text)
SELECT
  'HeartCode',
  'Pick a type, answer a short form, and get a real website — copy written, hosted, and live before you close the tab.',
  'Explore website types',
  'Secure checkout via Paystack — no account or registration required.',
  '© 2026 HeartCode. All rights reserved.'
WHERE NOT EXISTS (SELECT 1 FROM landing_content);

CREATE TABLE IF NOT EXISTS landing_steps (
  id SERIAL PRIMARY KEY,
  icon_name TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  display_order INTEGER DEFAULT 0
);

-- Seeded once, only if the table has never had a row -- an admin later
-- deleting every step intentionally (leaving the table empty) must NOT
-- cause it to silently reseed on the next boot.
INSERT INTO landing_steps (icon_name, title, description, display_order)
SELECT * FROM (VALUES
  ('layout-template', 'Pick a type', 'Choose the kind of site that fits your business — bakery, salon, studio, and more.', 1),
  ('pencil', 'Fill in details', 'A short form asks what makes your business yours. Real copy comes back, not a template.', 2),
  ('rocket', 'Get your live site', 'Pay once, and your site deploys live in minutes — no hosting to manage, ever.', 3)
) AS seed(icon_name, title, description, display_order)
WHERE NOT EXISTS (SELECT 1 FROM landing_steps);

CREATE TABLE IF NOT EXISTS landing_footer_links (
  id SERIAL PRIMARY KEY,
  label TEXT NOT NULL,
  url TEXT NOT NULL,
  display_order INTEGER DEFAULT 0
);

INSERT INTO landing_footer_links (label, url, display_order)
SELECT * FROM (VALUES
  ('How it works', '/#how-it-works', 1),
  ('Explore types', '/explore', 2)
) AS seed(label, url, display_order)
WHERE NOT EXISTS (SELECT 1 FROM landing_footer_links);

-- v1.0.9 Part A: per-website-type email templates. Same versioning
-- discipline as the site "templates" table above -- saving a new version
-- inserts a new row and deactivates the previous active one for that
-- type, never deletes history. A type with NO row here at all (the
-- default, for every existing type until an admin visits the new Email
-- tab) falls back to the original hardcoded generic email exactly as
-- before -- see lib/finalizeDeployment.js.
CREATE TABLE IF NOT EXISTS email_templates (
  id SERIAL PRIMARY KEY,
  website_type_id INTEGER NOT NULL REFERENCES website_types(id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  html_body TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- v1.0.9 Part A: mirrors pending_deployments.raw_field_values (v1.0.8) --
-- the AI's parsed structured output only ever existed transiently during
-- the original /api/build/:slug/generate call, and by the time
-- finalizeDeployment.js actually runs (at payment verification,
-- potentially long after that call) it was already gone. An email
-- template wants the SAME merged variable set the site template already
-- had access to (raw fields + AI output), so this carries the AI's raw
-- JSON output through checkout the same way raw_field_values already
-- carries the raw form submission through. NULL for AI-disabled types,
-- or for any deployment finalized before this version existed.
ALTER TABLE pending_deployments ADD COLUMN IF NOT EXISTS ai_output_values JSONB DEFAULT NULL;

-- v1.1.0 Part A: pending-deployment recovery. server.js's cleanup interval
-- now keeps a pending_deployments row for a full 7 days past expires_at
-- (was: deleted almost immediately) so an admin has a real window to
-- recover a payment that succeeded but whose webhook never fired AND
-- whose client never landed back on the callback page -- see
-- routes/adminRecovery.js. No new table needed for that; expires_at
-- itself is UNCHANGED (still set at checkout time to now + 1 hour) and
-- keeps its original meaning ("is this checkout session still fresh
-- enough for the client's own browser to complete it") -- only the
-- CLEANUP interval's deletion threshold moved. See
-- lib/finalizeDeployment.js's skipExpiryCheck parameter for how the new
-- admin retry path distinguishes "expired for a normal client-facing
-- callback" from "expired but an admin is deliberately asking us to
-- re-check anyway".
--
-- v1.1.0 Part B: carries the client's anonymous funnel session_id
-- (public/funnel.js) through checkout, for exactly the same structural
-- reason raw_field_values (v1.0.8) and ai_output_values (v1.0.9) already
-- carry THEIR data through checkout -- the payment_completed funnel event
-- is fired server-side from inside lib/finalizeDeployment.js (deliberately
-- never trusted from a client-submitted event -- see routes/events.js),
-- which runs later, in a separate request, after the session_id's
-- original point of origin (the build/checkout page load) is long gone
-- unless something carries it forward. NULL-safe: if this wasn't
-- captured (old pending row, JS blocked, sendBeacon unsupported), the
-- payment_completed event for that one deployment is simply skipped
-- rather than inserting a NULL into funnel_events.session_id's NOT NULL
-- column -- an analytics gap, never a reason to fail a real deployment.
ALTER TABLE pending_deployments ADD COLUMN IF NOT EXISTS funnel_session_id TEXT DEFAULT NULL;

-- v1.1.0 Part B: lightweight, first-party, fully anonymous funnel event
-- log. session_id is a random client-generated identifier
-- (crypto.randomUUID(), see public/funnel.js) living only in
-- sessionStorage -- NOT a persistent cookie, NOT tied to an email
-- address, IP, or any other identifying information, gone the moment the
-- browser tab/session ends. Its only purpose is letting the admin Funnel
-- page count how many (anonymous) visits reached each stage of the
-- client journey within a date range -- see routes/adminFunnel.js. No
-- personal data of any kind is ever written to this table.
CREATE TABLE IF NOT EXISTS funnel_events (
  id SERIAL PRIMARY KEY,
  event_type TEXT NOT NULL,
  website_type_id INTEGER REFERENCES website_types(id),
  session_id TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Supports both the admin Funnel page's per-stage COUNT(*) queries
-- (filtered by event_type + a created_at range, optionally further
-- filtered by website_type_id) and the periodic 90-day pruning sweep
-- (server.js) that deletes purely by created_at.
CREATE INDEX IF NOT EXISTS idx_funnel_events_type_created ON funnel_events(event_type, created_at);
CREATE INDEX IF NOT EXISTS idx_funnel_events_website_type ON funnel_events(website_type_id);

-- v1.1.1 Part C: multi-provider email configuration, moving email sending
-- off the single hardcoded RESEND_API_KEY env var and into the admin
-- dashboard — same "admin adds one or more, picks one active, tests
-- before relying on it" shape as ai_providers above, not a new pattern.
--
-- config is JSONB because the two provider_types genuinely need
-- different shapes (a bare API key + from address vs. a full SMTP host/
-- port/credentials/security tuple) — see lib/emailProvider.js for exactly
-- which sub-fields each type expects. Only the SENSITIVE sub-field(s)
-- within config are encrypted (api_key_encrypted / password_encrypted, via
-- the existing lib/crypto.js) — non-sensitive fields (host, port, from
-- address) are left as plain JSON so they stay readable/editable in the
-- admin UI without a decrypt round-trip, exactly like paystack_config's
-- public keys sitting alongside its encrypted secret keys.
--
-- is_active enforcement follows ai_providers' existing pattern: SELECT ...
-- FOR UPDATE inside a transaction in routes/adminEmailProviders.js, not a
-- DB-level constraint here.
--
-- Graceful migration (see lib/emailProvider.js's seedEmailProviderFromEnvIfNeeded,
-- called once at server boot in server.js): if this table has zero rows
-- AND process.env.RESEND_API_KEY is set, one 'resend' row is auto-seeded
-- from that env var, marked active, labeled "Resend (migrated from
-- environment)" — so upgrading to this version doesn't silently stop email
-- from sending for anyone who already had RESEND_API_KEY configured. That
-- seed check runs on EVERY boot (not just once-ever) since it's driven by
-- "does this table currently have zero rows", the same idempotency style
-- as every other seed in this file (e.g. the landing_content/landing_steps
-- seeds above) — see server.js and this version's delivery notes for the
-- one real consequence worth knowing: if every provider row is later
-- deleted while RESEND_API_KEY is still set in Render's environment, it
-- WILL be re-seeded on the next restart. That's a deliberate safety net,
-- not a bug — remove the env var once you're fully relying on DB-configured
-- providers if you don't want this fallback anymore.
CREATE TABLE IF NOT EXISTS email_providers (
  id SERIAL PRIMARY KEY,
  provider_type TEXT NOT NULL CHECK (provider_type IN ('resend', 'smtp')),
  label TEXT NOT NULL,
  config JSONB NOT NULL,
  is_active BOOLEAN DEFAULT false,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- v1.1.2 Part A: per-website-type SEO overrides. Both NULL by default and
-- left NULL for every existing row -- routes/public.js's GET /build/:slug
-- falls back to site_settings' global site_title/meta_description when
-- either is unset, so this is purely additive: an admin doesn't have to
-- fill these in for a single existing type for anything to keep working
-- exactly as it already does today.
ALTER TABLE website_types ADD COLUMN IF NOT EXISTS seo_title TEXT DEFAULT NULL;
ALTER TABLE website_types ADD COLUMN IF NOT EXISTS seo_description TEXT DEFAULT NULL;

-- v1.1.2 Part C: a real, pre-existing gap found while building the resend-
-- details feature, not something this feature introduces -- flagged here
-- rather than silently worked around. deployed_sites has NEVER recorded
-- whether a site was password-protected: the only copy of that fact was
-- pending_deployments.site_password_hash, and that row is deleted the
-- moment a deployment finalizes (see lib/finalizeDeployment.js's final
-- DELETE, right before COMMIT). The password gate itself never needed a
-- database copy to keep working post-deployment -- the hash is baked
-- directly into the deployed static HTML and checked client-side (see
-- injectPasswordGate in lib/finalizeDeployment.js) -- so this was never a
-- problem until now, when a genuinely new use case (telling a client via
-- the resend-details email whether their site has a password) needs to
-- know that fact long after the original checkout. Populated going
-- forward at deploy time (lib/finalizeDeployment.js's INSERT); defaults to
-- false for every row that already exists. HONEST LIMITATION, stated
-- plainly rather than glossed over: there is no way to retroactively know
-- whether a site deployed BEFORE this column existed had a password set —
-- the original hash is long gone for those rows. Any resend-details email
-- covering a pre-v1.1.2 password-protected site will incorrectly omit the
-- "password can't be recovered" notice, not because the code is wrong, but
-- because the underlying fact was never persisted anywhere retrievable.
ALTER TABLE deployed_sites ADD COLUMN IF NOT EXISTS has_password BOOLEAN NOT NULL DEFAULT false;

-- v1.1.2 Part B: real-time admin sale notifications, across up to three
-- simultaneous channel types. Same "config JSONB, encrypt only the
-- sensitive sub-field(s)" shape as email_providers above:
--   - email:   { address }                              -- nothing sensitive to encrypt
--   - webhook: { url_encrypted }                         -- the URL itself may embed a secret token in its query string
--   - gotify:  { server_url, token_encrypted }           -- server_url is not sensitive on its own, the token is
-- is_active here means "included when a sale notification fires" (an
-- enable/disable toggle per channel, per the admin UI spec) -- NOT a
-- single-active-row invariant like ai_providers/email_providers. Multiple
-- channels, of mixed types, can be active simultaneously by design: the
-- whole point of this feature is fanning one event out to up to three
-- channels at once, not picking exactly one.
-- Per-type row caps (3 email / 1 webhook / 1 gotify) are enforced in
-- routes/adminNotifications.js at insert time via the same row-locked
-- count-then-insert pattern as v1.0.7's script manager (site_scripts,
-- MAX_PER_PLACEMENT = 3) -- not a DB-level constraint here, consistent
-- with how every other per-type cap in this app is enforced.
CREATE TABLE IF NOT EXISTS notification_channels (
  id SERIAL PRIMARY KEY,
  channel_type TEXT NOT NULL CHECK (channel_type IN ('email', 'webhook', 'gotify')),
  label TEXT NOT NULL,
  config JSONB NOT NULL,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- v1.1.2 Part C: admin-configurable daily cap on GET/POST /resend-details
-- lookups per IP -- deliberately a real site_settings row (read fresh at
-- request time by lib/rateLimit.js's new createDynamicRateLimiter) rather
-- than a hardcoded constant, since this is the first rate limit in the
-- app an admin can actually tune without a code change. Default of 1 is
-- deliberately strict: this endpoint's whole purpose is looking up
-- deployment history by email address, so a low default cap matters more
-- for anti-enumeration/anti-abuse here than it would for, say, a checkout
-- attempt limiter.
INSERT INTO site_settings (key, value) VALUES ('resend_details_rate_limit_per_day', '1')
ON CONFLICT (key) DO NOTHING;

-- v1.1.3: flexible section-based landing page CMS (Skilline template
-- redesign). This is the new source of truth for the LANDING PAGE ITSELF
-- (routes/public.js's GET / now renders an ordered loop of these rows —
-- see lib/landingSections.js). One row per visual section; 'content''s
-- shape depends on 'section_type' — see lib/landingSectionTypes.js for
-- the full per-type zod schema, which is the single source of truth both
-- the admin API (routes/adminLandingSections.js) and this migration's
-- seed below are kept consistent with by hand.
--
-- Deliberately NOT dropping or ceasing to populate landing_content /
-- landing_steps / landing_footer_links (all three stay exactly as they
-- were before this version, still read by lib/landingContent.js): this
-- version's scope is the landing page ONLY — /explore is untouched, and
-- views/partials/public-footer.ejs (shared by /explore) still reads its
-- footer text/links from those old tables. Migrating landing_sections
-- OFF of them and then leaving them stale would be invisible today but
-- wrong the moment /explore's own redesign eventually lands and someone
-- assumes those tables are dead. They're not — only the LANDING page
-- stopped reading them. See this version's delivery notes and
-- views/partials/nav.ejs's comment for the admin-UI side of this same
-- decision (the old "Landing Page" admin screen is kept, relabeled,
-- rather than removed, specifically so /explore's footer stays editable).
CREATE TABLE IF NOT EXISTS landing_sections (
  id SERIAL PRIMARY KEY,
  section_type TEXT NOT NULL CHECK (section_type IN
    ('hero', 'feature_cards', 'split_image_text', 'cta_image_cards', 'bullet_list', 'testimonials', 'footer')),
  content JSONB NOT NULL,
  display_order INTEGER DEFAULT 0,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- One-time seed, guarded on the WHOLE landing_sections TABLE being empty
-- (matches this file's existing convention for every other first-boot
-- seed above — e.g. landing_steps — so an admin deliberately deleting
-- every section later does NOT cause a silent reseed on the next
-- restart). All three branches share that single guard by being ONE
-- statement (UNION ALL, not three separate INSERTs) — evaluating the
-- guard three times separately would have a real bug: the first branch's
-- INSERT would make the table non-empty before the second branch's own
-- WHERE NOT EXISTS check ran, silently skipping it.
--
-- Migrates the CURRENT LIVE landing_content / landing_steps /
-- landing_footer_links data (never Skilline's own placeholder marketing
-- copy) so an existing install's actual hero text/steps/footer links
-- keep showing on the redesigned page rather than reverting to empty —
-- see this version's delivery notes, item 2.
--
-- landing_steps -> a 'feature_cards' section, not 'bullet_list': each
-- existing step already has an icon + title + description, which is
-- exactly feature_cards' per-card shape (bullet_list's items are a
-- shorter icon+text pair with no separate title), so this is the closer
-- structural match, not an arbitrary pick between the two options the
-- build prompt allowed.
--
-- icon_color cycles through three of the new blue/yellow-derived accent
-- tokens (see tailwind.config.js) so the migrated cards don't all render
-- with the same flat color. icon_name is included alongside icon_color —
-- a deliberate, additive extension beyond the shape as literally
-- specified (which only listed icon_color): with no icon name field at
-- all, there would be no way to pick WHICH curated icon a card shows,
-- which contradicts the instruction to reuse the curated Lucide set per
-- card. Flagged clearly in the delivery notes, not silently changed.
--
-- v1.1.3 correction: the hero branch below no longer writes a
-- 'hero_image_url' key at all (an earlier pass through this migration
-- did, pointing at a path that was never actually populated with a real
-- file). The hero image is now hardcoded directly into
-- views/partials/landing-sections/hero.ejs — see lib/landingSectionTypes.js's
-- comment on heroSchema for why the content JSON has no image field at
-- all for this type.
--
-- Six NEW 'split_image_text' rows, one 'cta_image_cards' row, one
-- 'bullet_list' row, and one empty 'testimonials' row are seeded below
-- alongside the three migrated sections — these have no prior HeartCode
-- content to migrate FROM (landing_content/landing_steps/landing_footer_links
-- never had anything shaped like them), so they're seeded with fresh copy
-- written for HeartCode's actual product (building/deploying a website),
-- NOT Skilline's own virtual-classroom marketing copy — only the
-- template's IMAGES are reused as-is, per the build brief's explicit
-- "only colors and text content are meant to be swapped" instruction.
-- Each 'image_asset_key' value below matches a key in
-- lib/landingImageAssets.js's LANDING_IMAGE_ASSETS map.
INSERT INTO landing_sections (section_type, content, display_order)
SELECT 'hero', jsonb_build_object(
    'headline', COALESCE((SELECT hero_headline FROM landing_content ORDER BY id ASC LIMIT 1), 'HeartCode'),
    'highlighted_word', '',
    'tagline', COALESCE((SELECT hero_tagline FROM landing_content ORDER BY id ASC LIMIT 1), ''),
    'primary_cta_text', COALESCE((SELECT hero_cta_text FROM landing_content ORDER BY id ASC LIMIT 1), 'Explore website types'),
    'primary_cta_url', '/explore',
    'secondary_cta_text', '',
    'secondary_cta_url', ''
  ), 1
WHERE NOT EXISTS (SELECT 1 FROM landing_sections)
UNION ALL
SELECT 'feature_cards', jsonb_build_object(
    'heading', 'Three steps. One live site.',
    'highlighted_word', 'live site',
    'cards', COALESCE((
      SELECT jsonb_agg(jsonb_build_object(
          'icon_name', sub.icon_name,
          'icon_color', (ARRAY['sk-blue', 'sk-yellow-deep', 'sk-blue-soft'])[((sub.rn - 1) % 3) + 1],
          'title', sub.title,
          'description', sub.description
        ) ORDER BY sub.rn)
      FROM (
        SELECT icon_name, title, description,
               row_number() OVER (ORDER BY display_order ASC, id ASC) AS rn
        FROM landing_steps
      ) sub
    ), '[]'::jsonb)
  ), 2
WHERE NOT EXISTS (SELECT 1 FROM landing_sections)
UNION ALL
SELECT 'split_image_text', jsonb_build_object(
    'heading', 'Everything you need to launch, in one guided flow',
    'highlighted_word', 'one guided flow',
    'body_text', 'Pick a website type, answer a short form, and let AI turn your answers into real copy - no design software, no code editor, and no blank page to stare at.',
    'image_side', 'right',
    'cta_text', 'See how it works',
    'cta_url', '/explore',
    'decorative_accent_color', 'sk-blue',
    'image_asset_key', 'teacher-explaining'
  ), 3
WHERE NOT EXISTS (SELECT 1 FROM landing_sections)
UNION ALL
SELECT 'split_image_text', jsonb_build_object(
    'heading', 'Built for people who have never built a website before',
    'highlighted_word', 'never built a website',
    'body_text', 'Every field is explained in plain language, every step shows what happens next, and there is always a live preview before you pay for anything.',
    'image_side', 'right',
    'cta_text', '',
    'cta_url', '',
    'decorative_accent_color', 'sk-yellow',
    'image_asset_key', 'girl-with-books'
  ), 4
WHERE NOT EXISTS (SELECT 1 FROM landing_sections)
UNION ALL
SELECT 'split_image_text', jsonb_build_object(
    'heading', 'Know exactly what you are getting before you pay',
    'highlighted_word', 'before you pay',
    'body_text', 'Your AI-generated copy renders in a real preview first. Nothing goes live, and nothing gets charged, until you are happy with what you see.',
    'image_side', 'left',
    'cta_text', '',
    'cta_url', '',
    'decorative_accent_color', 'sk-blue-soft',
    'image_asset_key', 'true-false'
  ), 5
WHERE NOT EXISTS (SELECT 1 FROM landing_sections)
UNION ALL
SELECT 'split_image_text', jsonb_build_object(
    'heading', 'Manage your live site without a developer',
    'highlighted_word', 'without a developer',
    'body_text', 'Update copy, swap images, and adjust settings for your published site whenever you need to - no ticket, no waiting on someone else.',
    'image_side', 'right',
    'cta_text', '',
    'cta_url', '',
    'decorative_accent_color', 'sk-yellow-deep',
    'image_asset_key', 'gradebook'
  ), 6
WHERE NOT EXISTS (SELECT 1 FROM landing_sections)
UNION ALL
SELECT 'split_image_text', jsonb_build_object(
    'heading', 'Real support when something does not look right',
    'highlighted_word', 'Real support',
    'body_text', 'If a deployment stalls or an email does not arrive, you can reach out and get a real answer, not a bot loop.',
    'image_side', 'left',
    'cta_text', '',
    'cta_url', '',
    'decorative_accent_color', 'sk-blue-pale',
    'image_asset_key', 'discussion'
  ), 7
WHERE NOT EXISTS (SELECT 1 FROM landing_sections)
UNION ALL
SELECT 'split_image_text', jsonb_build_object(
    'heading', 'Payments, hosting, and email, already connected',
    'highlighted_word', 'already connected',
    'body_text', 'Every site launches on fast, reliable infrastructure with secure checkout and an automatic confirmation email - nothing extra to wire up yourself.',
    'image_side', 'left',
    'cta_text', '',
    'cta_url', '',
    'decorative_accent_color', 'sk-yellow-soft',
    'image_asset_key', 'integrations'
  ), 8
WHERE NOT EXISTS (SELECT 1 FROM landing_sections)
UNION ALL
SELECT 'cta_image_cards', jsonb_build_object(
    'heading', 'Two ways to get started',
    'cards', jsonb_build_array(
      jsonb_build_object(
        'image_asset_key', 'for-instructors',
        'overlay_label', 'BUSINESSES AND CREATORS',
        'button_text', 'Explore website types',
        'button_url', '/explore'
      ),
      jsonb_build_object(
        'image_asset_key', 'for-students',
        'overlay_label', 'ALREADY PAID',
        'button_text', 'Find your site details',
        'button_url', '/resend-details'
      )
    )
  ), 9
WHERE NOT EXISTS (SELECT 1 FROM landing_sections)
UNION ALL
SELECT 'bullet_list', jsonb_build_object(
    'heading', 'A build flow designed for people with no time to waste',
    'highlighted_word', 'no time to waste',
    'body_text', 'Every screen is built mobile-first and gets straight to the point.',
    'items', jsonb_build_array(
      jsonb_build_object('icon_color', 'sk-blue', 'text', 'Fill out one short form - most types take under five minutes.'),
      jsonb_build_object('icon_color', 'sk-yellow-deep', 'text', 'See your AI-written copy in a live preview before paying anything.'),
      jsonb_build_object('icon_color', 'sk-blue-soft', 'text', 'Get a working, deployed site and a confirmation email within minutes of checkout.')
    ),
    'image_asset_key', 'vcall'
  ), 10
WHERE NOT EXISTS (SELECT 1 FROM landing_sections)
UNION ALL
SELECT 'testimonials', jsonb_build_object(
    'heading', 'What people say',
    'eyebrow_text', 'TESTIMONIALS',
    'items', '[]'::jsonb
  ), 11
WHERE NOT EXISTS (SELECT 1 FROM landing_sections)
UNION ALL
SELECT 'footer', jsonb_build_object(
    'tagline', COALESCE((SELECT footer_text FROM landing_content ORDER BY id ASC LIMIT 1), ''),
    'link_columns', jsonb_build_array(jsonb_build_object(
      'heading', 'Links',
      'links', COALESCE((
        SELECT jsonb_agg(jsonb_build_object('label', lfl.label, 'url', lfl.url) ORDER BY lfl.display_order ASC, lfl.id ASC)
        FROM landing_footer_links lfl
      ), '[]'::jsonb)
    ))
  ), 99
WHERE NOT EXISTS (SELECT 1 FROM landing_sections);

-- v1.1.4 Part C: per-website-type password page CMS. Same versioning
-- discipline as templates/email_templates above -- saving a new version
-- inserts a new row and deactivates the previous active one, rollback is
-- a pointer-flip, nothing is ever deleted. A type with no row here at all
-- (the default, for every existing type until an admin visits the new
-- Password Page tab) falls back to the original hardcoded generic gate
-- design baked into lib/finalizeDeployment.js -- same non-breaking
-- fallback pattern already used for Email templates in v1.0.9. See
-- lib/passwordPageTemplates.js for the small, dedicated (NOT the full
-- raw/AI field) placeholder set this table's html_content supports.
CREATE TABLE IF NOT EXISTS password_page_templates (
  id SERIAL PRIMARY KEY,
  website_type_id INTEGER NOT NULL REFERENCES website_types(id) ON DELETE CASCADE,
  html_content TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- v1.1.4 Part D: an organizational layer above website types (e.g.
-- "Birthday", "Valentine's") so /explore can group types into cards
-- instead of showing one long flat list -- see routes/adminCategories.js
-- and routes/public.js's GET /explore.
--
-- website_types.category_id is nullable, and ON DELETE SET NULL rather
-- than CASCADE: deleting a category must never delete or orphan the
-- types inside it, only uncategorize them -- same "never silently
-- destroy content the admin didn't explicitly ask to delete" posture as
-- every other FK relationship in this schema. Every existing
-- website_types row is simply uncategorized (category_id NULL) the
-- moment this migration runs on an existing install -- see this
-- version's delivery notes and GET /explore's fallback section for why
-- that does NOT mean an existing type silently disappears from the
-- public site.
CREATE TABLE IF NOT EXISTS website_categories (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT UNIQUE NOT NULL,
  description TEXT DEFAULT '',
  icon_name TEXT NOT NULL DEFAULT 'sparkles',
  display_order INTEGER DEFAULT 0,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

ALTER TABLE website_types ADD COLUMN IF NOT EXISTS category_id INTEGER REFERENCES website_categories(id) ON DELETE SET NULL;

-- v1.1.5 Part B: widened to allow the new 'category_teaser' section type
-- (replaces the old fixed, non-CMS website-type-teaser section — see
-- lib/landingSectionTypes.js's comment on categoryTeaserSchema). Same
-- drop-and-recreate-every-boot pattern already established for
-- template_fields.field_type in v1.0.8 — cheap, and simpler than
-- tracking whether the constraint definition already matches; a fresh DB
-- gets the same constraint from SCHEMA above anyway, so this is only
-- ever doing real work on a pre-1.1.5 database.
--
-- v1.1.6 INCIDENT FIX: added NOT VALID. This was v1.1.5's original,
-- validating ALTER -- the very first time this constraint was EVER
-- (re-)applied via migration since the table's original CREATE TABLE.
-- Production had a landing_sections row, from outside any of this app's
-- own validated write paths (routes/adminLandingSections.js's POST/PUT
-- always zod-enum-validates sectionType -- this could not have come from
-- there), whose section_type was never covered by ANY constraint list --
-- dormant and harmless (views/public/landing.ejs simply skips any
-- section_type with no matching SECTION_PARTIALS entry, so it never
-- rendered, never errored, and nobody noticed). This ALTER re-validating
-- ALL rows on every single boot is what surfaced it, the very next time
-- ANY change touched this constraint (v1.1.6's own widening below,
-- itself a strict superset that could not otherwise have newly rejected
-- anything v1.1.5 already accepted) -- crashing boot entirely. NOT VALID
-- tells Postgres to skip validating EXISTING rows against this
-- constraint -- it still fully applies to any NEW insert/update from this
-- point forward (routes/adminLandingSections.js's own zod validation was
-- never the gap; this is a second, redundant layer of protection at the
-- DB level, same as everywhere else in this schema). Nothing is deleted,
-- renamed, or otherwise touched -- the unknown row simply continues
-- sitting there exactly as before, invisible to rendering, until an
-- admin investigates it directly (see initDB()'s new diagnostic query
-- below, which will name it directly in the boot log).
ALTER TABLE landing_sections DROP CONSTRAINT IF EXISTS landing_sections_section_type_check;
ALTER TABLE landing_sections ADD CONSTRAINT landing_sections_section_type_check
  CHECK (section_type IN ('hero', 'feature_cards', 'split_image_text', 'cta_image_cards', 'bullet_list', 'testimonials', 'footer', 'category_teaser')) NOT VALID;

-- v1.1.5 Part B: seeds the new category_teaser row with corrected copy
-- (no "business" wording — see this version's delivery notes) into an
-- ALREADY-populated landing_sections table, unlike the v1.1.3 seed block
-- above (which only ever fires once, on a truly empty table). Guarded on
-- the section_type itself existing yet, not on the table being empty, so
-- this correctly fires exactly once whether hit on a fresh install
-- (moments after the v1.1.3 seed just populated the table earlier in
-- this same migration run) or on an existing install upgrading from
-- v1.1.4.
--
-- The UPDATE shifts every existing row at display_order 2 or higher
-- (EXCLUDING the footer's fixed 99, which always renders in its own
-- guaranteed slot regardless of display_order — see
-- views/public/landing.ejs) up by one BEFORE the INSERT claims order 2 —
-- so on an upgrading install this section lands in the exact same visual
-- position the old fixed teaser occupied (directly after hero, before
-- feature_cards), not appended to the end where an admin would have to
-- notice and manually reorder it. Both statements share the identical
-- guard condition so they either both fire (first time) or both no-op
-- (every time after).
UPDATE landing_sections SET display_order = display_order + 1
WHERE display_order >= 2 AND display_order < 99
  AND NOT EXISTS (SELECT 1 FROM landing_sections WHERE section_type = 'category_teaser');

INSERT INTO landing_sections (section_type, content, display_order)
SELECT 'category_teaser', jsonb_build_object(
    'eyebrow_text', 'Website categories',
    'heading', 'Built for whoever you are building this for',
    'highlighted_word', 'whoever you are building this for'
  ), 2
WHERE NOT EXISTS (SELECT 1 FROM landing_sections WHERE section_type = 'category_teaser');

-- v1.1.6 Part D: FAQ CRUD + FAQPage/Organization structured data.
--
-- faq_entries is a real, independently-managed table -- NOT admin-authored
-- JSON on a landing_sections row -- same "same list-management pattern
-- used for Categories/Fields" reasoning website_categories got in v1.1.4:
-- an admin manages the actual questions on their own dedicated page
-- (routes/adminFaq.js), while the 'faq' landing_sections row (seeded
-- below) only carries the heading/eyebrow copy around them. See
-- lib/landingSectionTypes.js's faqSchema comment for the full reasoning.
CREATE TABLE IF NOT EXISTS faq_entries (
  id SERIAL PRIMARY KEY,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  display_order INTEGER DEFAULT 0,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Same drop-and-recreate-every-boot pattern as v1.1.5's own widening of
-- this exact constraint just above -- cheap, and a fresh DB gets the same
-- constraint from SCHEMA above regardless, so this only ever does real
-- work on a pre-1.1.6 database. Also NOT VALID -- see the incident note
-- on the v1.1.5 ALTER just above for why.
ALTER TABLE landing_sections DROP CONSTRAINT IF EXISTS landing_sections_section_type_check;
ALTER TABLE landing_sections ADD CONSTRAINT landing_sections_section_type_check
  CHECK (section_type IN ('hero', 'feature_cards', 'split_image_text', 'cta_image_cards', 'bullet_list', 'testimonials', 'footer', 'category_teaser', 'faq')) NOT VALID;

-- Deliberately NOT auto-seeded into landing_sections the way v1.1.5's
-- category_teaser migration seeded itself into every install (that one
-- was REPLACING a fixed section that already existed on every page;
-- there is no prior FAQ section for this one to stand in for). A fresh
-- FAQ section with zero faq_entries rows behind it would just render its
-- "Nothing here yet" empty state on every existing site until an admin
-- both adds it AND writes real questions -- shipping that automatically
-- would put a half-finished-looking section on every live site the
-- moment this migration runs. An admin who wants this section adds it
-- themselves from the Landing Sections page (same "Add section" flow as
-- any other type), once they've actually written some FAQ entries on the
-- new FAQ admin page to back it.
--
-- Placement note (this version's own call, not spec-mandated): the
-- "Add section" flow always appends a new section at the end of
-- display_order (see routes/adminLandingSections.js's POST / handler) --
-- meaning an admin adding this lands it directly above the footer by
-- default, which is exactly where an FAQ block conventionally belongs
-- (a last trust-building/objection-handling section right before someone
-- either converts or leaves). No special-cased default display_order was
-- needed to achieve that; it falls out of existing "add section" behavior
-- for free.

-- Organization structured data (see public-head.ejs's existing
-- Organization entity, unchanged in shape since v1.1.2) gains a real logo
-- field and optional contact/social links here -- reusing the exact same
-- generic site_settings key-value table every other site-wide setting
-- already lives in, same ON CONFLICT DO NOTHING seeding pattern as
-- v1.0.7's own settings above. All default to '' (omitted from the
-- rendered JSON-LD entirely when blank -- see routes/public.js) so
-- nothing changes on any existing install until an admin actually fills
-- one in. og_image_url (v1.0.7) is intentionally left as Open Graph's own
-- field, not reused as the Organization logo -- the two serve visually
-- different purposes (a social-share preview image vs. a small square
-- brand mark) and an admin may reasonably want different images for each.
INSERT INTO site_settings (key, value) VALUES
  ('logo_url', ''),
  ('contact_email', ''),
  ('social_twitter_url', ''),
  ('social_facebook_url', ''),
  ('social_instagram_url', ''),
  ('social_linkedin_url', '')
ON CONFLICT (key) DO NOTHING;

-- v1.1.9 Part A: migrating site deployment from Cloudflare Pages to
-- ClarityHeart (see lib/clarityheart.js). hosting_config is a single-row
-- admin config table, same upsert-id-1 shape as paystack_config: a base
-- URL (e.g. "https://manage.heartcode.uk", no trailing slash) and an
-- encrypted API token, both required together for lib/clarityheart.js's
-- deployToClarityHeart() to have anything to call.
CREATE TABLE IF NOT EXISTS hosting_config (
  id SERIAL PRIMARY KEY,
  base_url TEXT NOT NULL,
  api_token_encrypted TEXT NOT NULL,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- deployed_sites.cloudflare_project_name -> deployed_slug. A pure rename,
-- NOT a data migration — every existing row keeps whatever value it
-- already has (its real historical Cloudflare Pages project name); this
-- only gives the column a hosting-backend-neutral name going forward,
-- since a NEW row from this version on holds a ClarityHeart slug instead,
-- which is no longer necessarily a Cloudflare Pages project name.
--
-- Guarded with an information_schema check rather than a bare RENAME
-- COLUMN: unlike ADD COLUMN IF NOT EXISTS, Postgres's RENAME COLUMN
-- syntax has no IF EXISTS form for the column itself — an unguarded
-- RENAME would succeed once and then fail on every boot after (there's no
-- "cloudflare_project_name" left to rename the second time this runs).
-- This same guard also correctly handles a genuinely fresh install: the
-- SCHEMA block above still creates deployed_sites with the ORIGINAL
-- column name (deliberately left untouched, per this file's own
-- convention of never editing SCHEMA after the fact — new tables/columns
-- always land in MIGRATIONS instead), so this guarded rename fires once,
-- harmlessly, on a brand new database too.
DO $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_name = 'deployed_sites' AND column_name = 'cloudflare_project_name'
  ) THEN
    ALTER TABLE deployed_sites RENAME COLUMN cloudflare_project_name TO deployed_slug;
  END IF;
END $$;

-- v1.1.9 Part B: master on/off switch for showing a specific type's price
-- on /explore's cards and the /build form header. Same generic
-- site_settings table and ON CONFLICT DO NOTHING seeding pattern as every
-- other site-wide toggle in this file -- see lib/siteSettings.js's
-- DEFAULTS (which already covers a fresh install where this row hasn't
-- been seeded yet) and routes/adminSiteSettings.js's updateSchema for the
-- admin-facing side. Defaults to 'false': prices stay hidden until an
-- admin explicitly turns this on.
INSERT INTO site_settings (key, value) VALUES ('show_type_prices_early', 'false')
ON CONFLICT (key) DO NOTHING;

-- v1.1.9 Part C: an optional live-demo link per website type, shown as a
-- secondary "Preview" action alongside "Build this" on /explore's cards
-- when set (see routes/public.js's formatExploreType and
-- views/public/explore.ejs / explore-category.ejs). NULL by default and
-- left NULL on every existing row -- purely additive, nothing renders
-- differently for a type until an admin fills one in via the Website Type
-- Details page.
ALTER TABLE website_types ADD COLUMN IF NOT EXISTS demo_url TEXT DEFAULT NULL;

-- v1.2.0: SEO landing pages. seo_pages is a NEW, independent table -- each
-- row is one keyword-targeted page (e.g. "thank-you-website"), deliberately
-- decoupled from website_types (several SEO pages can point at the same
-- type; a type can gain/lose SEO pages) with no change to the product
-- configuration itself. target_website_type_id is nullable and ON DELETE
-- SET NULL (not CASCADE) -- deleting a website type must never delete or
-- hide an SEO page that pointed at it, the same "don't let a parent
-- deletion silently hide child content" principle every other FK in this
-- schema already follows (see website_types.category_id's own ON DELETE
-- SET NULL). A page left with a null target degrades its CTA to /explore
-- rather than a broken link -- see routes/public.js's renderLandingPage().
CREATE TABLE IF NOT EXISTS seo_pages (
  id SERIAL PRIMARY KEY,
  slug TEXT UNIQUE NOT NULL,
  page_title TEXT NOT NULL,
  meta_description TEXT NOT NULL,
  target_website_type_id INTEGER REFERENCES website_types(id) ON DELETE SET NULL,
  cta_text TEXT NOT NULL DEFAULT 'Build this website',
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- v1.2.0: extends the existing v1.1.3 landing_sections CMS (see that
-- version's migration comment above) to support MULTIPLE independent
-- pages instead of just the homepage, rather than building a second
-- content system for SEO pages. DEFAULT 'home' means every row that
-- exists before this migration runs automatically becomes a 'home'
-- section with no separate UPDATE needed -- the existing homepage keeps
-- rendering exactly as it did before this version, unchanged. A new SEO
-- page gets its own distinct page_slug (matching its seo_pages.slug) and
-- its own independent ordered list of sections -- see
-- lib/landingSections.js (now cached per page_slug, not as one shared
-- array) and routes/adminLandingSections.js (every route now scoped by
-- page_slug, including the up/down move swap, which must never pick a
-- neighbor belonging to a DIFFERENT page's list).
ALTER TABLE landing_sections ADD COLUMN IF NOT EXISTS page_slug TEXT NOT NULL DEFAULT 'home';

-- v1.2.0: related_pages joins the section-type catalog -- internal
-- cross-linking between SEO pages (e.g. an "anniversary website" page
-- linking to "birthday website"), same add/edit/remove/reorder list UI
-- every other repeatable section already has. Same drop-and-recreate
-- pattern as this constraint's every prior widening above -- NOT VALID
-- for the same reason (see the v1.1.5 incident note on this same
-- constraint further up this file): re-validating every existing row
-- against a WIDER allowed-values list can never fail (widening only ever
-- adds permitted values, never removes one an existing row might already
-- have), so paying for a full-table re-scan on every boot to re-confirm
-- that is pure waste at this project's scale.
ALTER TABLE landing_sections DROP CONSTRAINT IF EXISTS landing_sections_section_type_check;
ALTER TABLE landing_sections ADD CONSTRAINT landing_sections_section_type_check
  CHECK (section_type IN ('hero', 'feature_cards', 'split_image_text', 'cta_image_cards', 'bullet_list', 'testimonials', 'footer', 'category_teaser', 'faq', 'related_pages')) NOT VALID;

-- v1.2.1 Part A: three static, site-wide legal pages (Privacy Policy,
-- Terms and Conditions, Cookie Policy), versioned the exact same way
-- templates/email_templates/password_page_templates already are (a new
-- row on save, the previous active row deactivated, nothing ever
-- deleted, rollback is a pointer flip). This table is deliberately NOT
-- scoped to a website_type_id the way password_page_templates is: these
-- three pages are site-wide, one active version per page_key, not one
-- per website type. See routes/adminLegal.js for the admin CRUD and
-- routes/public.js for the public GET routes.
CREATE TABLE IF NOT EXISTS legal_pages (
  id SERIAL PRIMARY KEY,
  page_key TEXT NOT NULL,
  html_content TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Seeded with real starting content, not placeholder text, describing
-- exactly what this specific installation actually does today (see this
-- version's delivery notes for the full reasoning behind each claim
-- below). Third-party AI/email providers are named generically
-- ("a third-party AI provider" / "whichever email provider is currently
-- configured") rather than by vendor, since both are admin-configurable
-- and can change at any time (see lib/ai-provider.js and
-- lib/emailProvider.js) -- naming a specific vendor here would go stale
-- the moment an admin switches providers, with nothing to remind them
-- this page needs updating too.
--
-- WHERE NOT EXISTS (per page_key), not ON CONFLICT -- same reasoning as
-- landing_content/landing_sections above: page_key has no unique
-- constraint of its own (is_active/version already carry the real
-- per-page invariant, enforced at the application layer the same way
-- every other versioned-content table in this schema is, not via a DB
-- constraint), so there is no natural conflict target for ON CONFLICT to
-- key off. Each INSERT only ever fires once per page_key, on a truly
-- fresh install; an existing install upgrading to v1.2.1 already has no
-- rows for any of these three keys, so this seeds real content on that
-- first boot too, not just a brand new database.
--
-- The Terms page's refund policy section is left as a clearly marked
-- placeholder on purpose -- there is no actual refund policy decided yet,
-- and inventing one here would misrepresent a real, binding commitment
-- this business has not made. An admin can replace it via the Legal
-- Pages tab once a real policy exists.
INSERT INTO legal_pages (page_key, html_content)
SELECT 'privacy_policy', $$<h2>What this page covers</h2>
<p>This policy explains what information this site collects from you, and how it is used, when you build and buy a website through it.</p>
<h2>Your email address</h2>
<p>We only collect your email address after you complete a successful payment for a website. Filling out a build form and generating a preview does not, by itself, send us your email address or any of your other answers.</p>
<h2>Form answers and AI-generated content</h2>
<p>The answers you type into a build form, and any AI-generated copy produced from them, are sent to a third-party AI provider for processing. Which provider is used is a setting the site owner can change at any time, so this policy describes it generically rather than naming one specific company.</p>
<h2>Payment information</h2>
<p>Payments are processed directly by Paystack. This site does not see or store your card details at any point. Paystack has its own privacy policy governing how it handles your payment information.</p>
<h2>Confirmation emails</h2>
<p>Once your website is deployed, a confirmation email with your site details is sent to the email address you provided at checkout. This email is sent through whichever email provider is currently configured for this site, another setting the site owner can change at any time.</p>
<h2>Your IP address</h2>
<p>Your IP address is used transiently, at the moment of your visit, to decide which currency to display prices in and to apply basic rate limiting against abuse. It is not stored permanently.</p>
<h2>Analytics</h2>
<p>Anonymous, non-identifying session data is collected for internal funnel analytics, to help understand how visitors move through the build process. This data is not tied to your name or email address.</p>
<h2>Contact</h2>
<p>If you have questions about this policy, please get in touch using the contact details provided elsewhere on this site.</p>$$
WHERE NOT EXISTS (SELECT 1 FROM legal_pages WHERE page_key = 'privacy_policy');

INSERT INTO legal_pages (page_key, html_content)
SELECT 'terms', $$<h2>Using this site</h2>
<p>No registration or account is required to use this site. You choose a website type, fill out a short form, preview the result, and pay to have it deployed.</p>
<h2>Pricing</h2>
<p>Pricing is set by the site owner and may vary by website type. The price shown to you at checkout is the price you pay.</p>
<h2>Payment</h2>
<p>Payment is processed by Paystack. By completing checkout, you also agree to Paystack's own terms governing how your payment is processed.</p>
<h2>Site passwords</h2>
<p>If you set a password to gate access to your deployed site, that password is a basic visitor deterrent only, not real security. It is never stored in a form that can be recovered, so if you forget it, it cannot be looked up or reset for you.</p>
<h2>AI-generated content</h2>
<p>Where AI-generated content is used, it is based entirely on the information you submit through the build form. Beyond that, we do not guarantee the accuracy of any AI-generated content.</p>
<h2>Refund policy</h2>
<p>[Placeholder: a refund policy has not been written yet. This section will be updated once one is in place.]</p>
<h2>Contact</h2>
<p>If you have questions about these terms, please get in touch using the contact details provided elsewhere on this site.</p>$$
WHERE NOT EXISTS (SELECT 1 FROM legal_pages WHERE page_key = 'terms');

INSERT INTO legal_pages (page_key, html_content)
SELECT 'cookie_policy', $$<h2>Cookies</h2>
<p>This site uses one cookie: a session cookie for the admin dashboard, used only to keep the site owner logged in while managing this site. If you are a regular visitor building or previewing a website, you will not receive this cookie.</p>
<h2>Local browser storage</h2>
<p>While you fill out a build form, your answers are temporarily held in your browser's sessionStorage so your progress is not lost if you navigate back a step. This data stays in your browser and clears when you close the tab. sessionStorage is also used to correlate anonymous analytics events during your visit, without identifying you personally.</p>
<h2>Future changes</h2>
<p>The site owner may add third-party analytics scripts to this site in the future, using an admin tool built for that purpose. If that happens, this policy will be updated to reflect it.</p>
<h2>Contact</h2>
<p>If you have questions about this policy, please get in touch using the contact details provided elsewhere on this site.</p>$$
WHERE NOT EXISTS (SELECT 1 FROM legal_pages WHERE page_key = 'cookie_policy');

-- v1.2.2 Part C: seo_pages gains content_format, and seo_page_content is
-- a NEW, independent versioned-content table -- an SEO page's body is no
-- longer built from the landing_sections section-type catalog at all
-- (that system stays exactly as-is for the homepage; see
-- routes/adminLandingSections.js's page selector, which no longer lists
-- SEO pages as of this version). Versioned the exact same way
-- legal_pages/templates/email_templates/password_page_templates already
-- are: a new row on save, the previous active row deactivated, nothing
-- ever deleted, rollback is a pointer flip -- see routes/adminSeoPages.js's
-- content sub-routes, structurally identical to routes/adminLegal.js.
-- ON DELETE CASCADE (unlike every content-versioning table above, which
-- has no parent FK at all) is deliberate here: seo_page_content rows have
-- no meaning independent of the seo_pages row they belong to, so deleting
-- an SEO page correctly takes its content history with it -- there's no
-- "orphaned content an admin might want back" the way an orphaned
-- landing_sections page_slug is kept around for (see routes/adminSeoPages.js's
-- own DELETE /:id comment on that different, deliberate choice for that
-- other table).
ALTER TABLE seo_pages ADD COLUMN IF NOT EXISTS content_format TEXT NOT NULL DEFAULT 'html';

-- Same DROP-then-ADD idempotent pattern as every other CHECK constraint
-- in this file (e.g. landing_sections_section_type_check above) --
-- NOT VALID since every row already satisfies this the moment the column
-- above is added (DEFAULT 'html' backfills every existing row before this
-- constraint ever runs), so there is nothing for a full-table revalidation
-- scan to usefully catch, only cost to pay for it (see this file's own
-- NOT VALID precedent and HANDOFF.md's/learnings' note on this exact
-- tradeoff).
ALTER TABLE seo_pages DROP CONSTRAINT IF EXISTS seo_pages_content_format_check;
ALTER TABLE seo_pages ADD CONSTRAINT seo_pages_content_format_check
  CHECK (content_format IN ('html', 'markdown')) NOT VALID;

CREATE TABLE IF NOT EXISTS seo_page_content (
  id SERIAL PRIMARY KEY,
  seo_page_id INTEGER NOT NULL REFERENCES seo_pages(id) ON DELETE CASCADE,
  raw_content TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Added via its own ALTER, not folded into the CREATE TABLE above, even
-- though both landed in this same version -- CREATE TABLE IF NOT EXISTS
-- is a no-op the moment the table already exists (confirmed the hard way
-- during this version's own testing: restarting against a DB that had
-- already run the block above once did NOT pick up this column), so a
-- column added after its table's own CREATE TABLE always needs an
-- explicit ALTER, same as every other retrofitted column in this file
-- (e.g. seo_pages.content_format two statements up).
--
-- Caught by actually running the rollback flow end-to-end during this
-- version's own testing (real bug, not a hypothetical): rolling back to
-- a version saved under a different format than the page's CURRENT
-- content_format left the two disagreeing, so the restored raw_content
-- rendered through the wrong renderer (Markdown source shown as literal
-- unparsed text, or raw HTML tags shown as plain text the other way
-- around). Each version now carries the format it was actually saved
-- under; routes/adminSeoPages.js's rollback route restores both
-- together, and seo_pages.content_format (kept, exactly as originally
-- scoped) still reflects whichever version is currently active -- it's
-- now simply kept in sync BY rollback too, not just by a content save.
ALTER TABLE seo_page_content ADD COLUMN IF NOT EXISTS content_format TEXT NOT NULL DEFAULT 'html';

ALTER TABLE seo_page_content DROP CONSTRAINT IF EXISTS seo_page_content_content_format_check;
ALTER TABLE seo_page_content ADD CONSTRAINT seo_page_content_content_format_check
  CHECK (content_format IN ('html', 'markdown')) NOT VALID;

-- v1.2.2 Part F: admin-managed custom footer links -- same shape and same
-- add/edit/remove/reorder list-management pattern as landing_footer_links
-- above (see routes/adminSiteSettings.js's custom-links sub-routes,
-- structurally identical to routes/adminLanding.js's footer-links ones).
-- Deliberately its own table, not folded into landing_footer_links --
-- those feed the OLD pre-v1.1.3 footer wiring
-- (landingFooterLinks/lib/landingContent.js) that only views/partials/public-footer.ejs's
-- nav row still reads; these feed the NEW site-wide contact/social/custom
-- links row this version adds to every public page's footer (see
-- views/partials/public-footer-extras.ejs), a visually and semantically
-- separate row. Starts empty on every install (no seed row) -- unlike
-- landing_footer_links, there's no sensible default custom link to
-- pre-fill.
CREATE TABLE IF NOT EXISTS custom_footer_links (
  id SERIAL PRIMARY KEY,
  label TEXT NOT NULL,
  url TEXT NOT NULL,
  display_order INTEGER DEFAULT 0
);

-- v1.2.3 (Deployment Center): deployed_sites was created with only its
-- primary key and the UNIQUE(reference) constraint -- fine at a few dozen
-- rows, but the admin's Deployments page is a chronological feed with
-- keyset (cursor) pagination now, and that only stays cheap if the exact
-- ordering it walks is indexed. Both indexes end in (deployed_at DESC,
-- id DESC) because that is precisely the sort the feed uses (id is the
-- tie-breaker for rows sharing a timestamp -- see lib/deploymentQueries.js).
-- A btree can also be scanned backwards, so these serve the "oldest first"
-- sort too. The (website_type_id, ...) one serves the type filter without
-- re-sorting. IF NOT EXISTS keeps this idempotent on every boot.
CREATE INDEX IF NOT EXISTS idx_deployed_sites_deployed_at_id
  ON deployed_sites (deployed_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_deployed_sites_type_deployed_at_id
  ON deployed_sites (website_type_id, deployed_at DESC, id DESC);

-- deployed_at has always had a DEFAULT NOW() and every insert path relies
-- on it, so no NULL should exist -- but the column was never declared NOT
-- NULL, and keyset pagination compares (deployed_at, id) row values, which
-- silently drops a row whose deployed_at is NULL. Tighten it ONLY if that
-- is provably safe right now; if any NULL exists, leave the column alone
-- rather than failing boot (the same "never let a new constraint turn a
-- successful init into a failed one" rule as the NOT VALID note on
-- landing_sections_section_type_check above).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM deployed_sites WHERE deployed_at IS NULL) THEN
    ALTER TABLE deployed_sites ALTER COLUMN deployed_at SET NOT NULL;
  END IF;
END $$;

-- v1.2.5 (Chunk C: activity feed). An append-only event log -- see
-- lib/activityEvents.js for the full reasoning on scope and event types.
-- BIGSERIAL because this table only ever grows (nothing here is ever
-- updated or deleted the way deployed_sites or website_types rows can
-- be), so it's worth not worrying about the INTEGER id space at scale.
-- metadata is a free-form JSONB bag for whatever a given event type wants
-- to carry beyond the common columns (e.g. a provider's label, a site
-- count) without a schema change every time a new event type needs one
-- more field.
CREATE TABLE IF NOT EXISTS activity_events (
  id BIGSERIAL PRIMARY KEY,
  event_type TEXT NOT NULL,
  title TEXT NOT NULL,
  detail TEXT,
  reference TEXT,
  amount_usd NUMERIC(12,2),
  metadata JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- Same shape as deployed_sites' (deployed_at DESC, id DESC) indexes in
-- v1.2.3, for the same reason: the activity feed is a keyset-paginated
-- chronological feed, and this is exactly the sort it walks.
CREATE INDEX IF NOT EXISTS idx_activity_events_created_at_id
  ON activity_events (created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS idx_activity_events_type_created_at_id
  ON activity_events (event_type, created_at DESC, id DESC);

-- v1.2.6: 'image' added to template_fields.field_type -- same
-- drop-and-re-add pattern used in v1.0.8 (see that migration above) to
-- extend an existing CHECK constraint idempotently. An 'image' field's
-- value is a base64 data URI by the time it's stored anywhere (see
-- lib/imageProcessing.js/routes/apiBuild.js); this constraint only governs
-- what field_type itself is allowed to be, not the shape of a submitted
-- value.
ALTER TABLE template_fields DROP CONSTRAINT IF EXISTS template_fields_field_type_check;
ALTER TABLE template_fields ADD CONSTRAINT template_fields_field_type_check
  CHECK (field_type IN ('text', 'textarea', 'email', 'password', 'dropdown', 'number', 'date', 'checkboxes', 'radio', 'image'));

-- v1.2.7 (Admin Test Deploy): flags a deployed_sites row as created by the
-- admin-only test-deploy flow (routes/adminTestDeploy.js) rather than a
-- real, paid deployment. NOT NULL DEFAULT false on purpose: every existing
-- row (and every real deployment inserted by lib/finalizeDeployment.js,
-- which never mentions this column) is correctly "not a test" with no
-- backfill, and a NOT NULL boolean means every revenue/analytics filter
-- can be the plain "is_test = false" -- there is no third NULL state that
-- an "= false" comparison would silently drop from a real total. Adding a
-- column with a constant default is a metadata-only change in Postgres 11+
-- (no table rewrite), so this is safe at any table size.
ALTER TABLE deployed_sites ADD COLUMN IF NOT EXISTS is_test BOOLEAN NOT NULL DEFAULT false;

-- v1.2.9: flags the ONE shared "Deleted Website Types" placeholder row that
-- deployments from deleted website types are re-pointed at (see
-- lib/deletedTypePlaceholder.js). NOT NULL DEFAULT false: every existing
-- type is correctly "not a placeholder" with no backfill (metadata-only
-- change). The partial unique index guarantees there can never be more than
-- one placeholder, even if two first-ever deletes race.
ALTER TABLE website_types ADD COLUMN IF NOT EXISTS is_deleted_placeholder BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX IF NOT EXISTS uq_website_types_single_placeholder
  ON website_types (is_deleted_placeholder) WHERE is_deleted_placeholder = true;

-- v1.2.11: review collection and moderation.
--
-- TWO SEPARATE TABLES, on purpose: the link must be permanently deleted the
-- moment it is used (or expires) while the review itself must stay. If they
-- were one table, deleting the link would mean deleting the review, or
-- keeping a dead token around forever. Keeping them apart means a used link
-- leaves no trace in the reviews table at all.
--
-- review_links holds ONLY what the link needs to work. ON DELETE CASCADE is
-- right here (unlike reviews below): a link with no deployment behind it is
-- meaningless, so it should go with it.
CREATE TABLE IF NOT EXISTS review_links (
  id SERIAL PRIMARY KEY,
  token TEXT NOT NULL UNIQUE,
  deployed_site_id INTEGER NOT NULL REFERENCES deployed_sites(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  reminder_sent_at TIMESTAMPTZ DEFAULT NULL
);
-- Exactly one link per deployment, enforced by the database itself, so even
-- a repeated finalization can never produce a second one.
CREATE UNIQUE INDEX IF NOT EXISTS uq_review_links_deployed_site
  ON review_links (deployed_site_id);
-- The cleanup job and the reminder job both scan by these columns.
CREATE INDEX IF NOT EXISTS idx_review_links_expires_at
  ON review_links (expires_at);

-- reviews references the DEPLOYMENT, never the token. There is deliberately
-- no token column and no link id column here: deleting the link row leaves
-- no trace of it. There is no 'rejected' status: an admin who does not want
-- a review deletes it, and delete means the row is gone. ON DELETE SET NULL
-- (not CASCADE): removing a deployment record must never silently remove a
-- client's published testimonial. The char_length checks count real
-- characters (code points), matching the server-side validation.
CREATE TABLE IF NOT EXISTS reviews (
  id SERIAL PRIMARY KEY,
  deployed_site_id INTEGER REFERENCES deployed_sites(id) ON DELETE SET NULL,
  reviewer_name TEXT NOT NULL CHECK (char_length(reviewer_name) BETWEEN 2 AND 60),
  rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
  testimonial TEXT NOT NULL CHECK (char_length(testimonial) BETWEEN 20 AND 600),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved')),
  auto_approved BOOLEAN NOT NULL DEFAULT false,
  submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  approved_at TIMESTAMPTZ DEFAULT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_reviews_deployed_site
  ON reviews (deployed_site_id) WHERE deployed_site_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_reviews_status_submitted_at
  ON reviews (status, submitted_at);

-- v1.2.11: the review reminder email template. Same shape and same
-- versioning discipline as email_templates above (capped at 4 versions by
-- lib/versionPrune.js like every other versioned table). A website type with
-- no row here sends the built-in default reminder copy.
CREATE TABLE IF NOT EXISTS review_reminder_templates (
  id SERIAL PRIMARY KEY,
  website_type_id INTEGER NOT NULL REFERENCES website_types(id) ON DELETE CASCADE,
  subject TEXT NOT NULL,
  html_body TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  is_active BOOLEAN DEFAULT true,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- v1.2.12: public review display.
--
-- Indexes for the three public queries. All are partial on
-- status = 'approved' so they stay small (pending reviews never appear
-- publicly).
--   /testimonials list:  approved reviews newest first, keyset-stable order.
--   build page:          approved reviews rated 4 or 5, best first, then newest
--                        (the join key is deployed_sites.website_type_id).
--   join to deployments: deployed_sites by type, for the build page query.
CREATE INDEX IF NOT EXISTS idx_reviews_approved_recent
  ON reviews (approved_at DESC, id DESC) WHERE status = 'approved';
CREATE INDEX IF NOT EXISTS idx_reviews_approved_top_rated
  ON reviews (rating DESC, approved_at DESC, id DESC) WHERE status = 'approved' AND rating >= 4;
CREATE INDEX IF NOT EXISTS idx_deployed_sites_website_type_id
  ON deployed_sites (website_type_id);

-- v1.2.12: the single broadcast message on /testimonials. One row at most
-- (id is pinned to 1 by the CHECK), so saving a new message replaces the old
-- one. expires_at is set to 7 days after every save; readers also compare it
-- to NOW() so an expired message is treated as gone before the scheduled
-- job physically deletes it. The length check counts real characters.
CREATE TABLE IF NOT EXISTS testimonials_broadcast (
  id SMALLINT PRIMARY KEY CHECK (id = 1),
  message TEXT NOT NULL CHECK (char_length(message) BETWEEN 1 AND 160),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);

-- v1.2.12: site_scripts gains a fourth slot, 'checkout_confirmation',
-- rendered only on the checkout confirmation page with {{variable}}
-- substitution (lib/checkoutScripts.js). Same drop-and-re-add pattern used
-- to extend other CHECK constraints in this file. The constraint was created
-- inline, so Postgres named it site_scripts_placement_check.
ALTER TABLE site_scripts DROP CONSTRAINT IF EXISTS site_scripts_placement_check;
ALTER TABLE site_scripts ADD CONSTRAINT site_scripts_placement_check
  CHECK (placement IN ('head', 'body_start', 'footer', 'checkout_confirmation'));

-- v1.2.13: promotions.
--
-- website_types.promo_line: one optional plain-text line shown in
-- promotions. NULL means "not set", and promotions then fall back to the
-- type's normal description. It needs its own ALTER (the table already
-- exists on every install that ran an earlier migration). The length check
-- is NOT VALID like the other retroactive checks in this file, so it only
-- applies to future writes and can never fail boot over old data. The
-- server validates length and content before it ever reaches this check.
ALTER TABLE website_types ADD COLUMN IF NOT EXISTS promo_line TEXT DEFAULT NULL;
ALTER TABLE website_types DROP CONSTRAINT IF EXISTS website_types_promo_line_length_check;
ALTER TABLE website_types ADD CONSTRAINT website_types_promo_line_length_check
  CHECK (promo_line IS NULL OR char_length(promo_line) <= 100) NOT VALID;

-- v1.2.13: promotion campaigns. One row per snippet handed to another
-- website. category_id is ON DELETE SET NULL (never CASCADE): deleting a
-- category must never delete or break a campaign. A category-mode campaign
-- whose category_id is NULL (or points at an inactive category, or one with
-- no active types) simply serves the general promotion until it recovers.
-- token is the random, unguessable public identifier used in snippets and in
-- /go/:token links. The char_length checks count real characters, matching
-- the server-side validation.
CREATE TABLE IF NOT EXISTS promotion_campaigns (
  id SERIAL PRIMARY KEY,
  label TEXT NOT NULL CHECK (char_length(label) BETWEEN 1 AND 100),
  token TEXT NOT NULL UNIQUE,
  mode TEXT NOT NULL DEFAULT 'general' CHECK (mode IN ('general', 'category')),
  category_id INTEGER REFERENCES website_categories(id) ON DELETE SET NULL,
  style TEXT NOT NULL DEFAULT 'card' CHECK (style = 'card'),
  theme TEXT NOT NULL DEFAULT 'auto' CHECK (theme IN ('light', 'dark', 'auto')),
  accent_color TEXT DEFAULT NULL CHECK (accent_color IS NULL OR accent_color ~ '^#[0-9a-fA-F]{6}$'),
  custom_headline TEXT DEFAULT NULL CHECK (custom_headline IS NULL OR char_length(custom_headline) <= 60),
  custom_line TEXT DEFAULT NULL CHECK (custom_line IS NULL OR char_length(custom_line) <= 120),
  button_label TEXT NOT NULL DEFAULT 'Build yours' CHECK (char_length(button_label) BETWEEN 1 AND 24),
  is_active BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- v1.2.13: daily promotion counts. One row per campaign per day (UTC),
-- updated in place by an upsert, never one row per event. Counts only: no
-- cookies, no IP addresses, no personal data. ON DELETE CASCADE is right
-- here: deleting a campaign removes its stats too. The scheduled cleanup job
-- removes rows older than 90 days (server.js).
CREATE TABLE IF NOT EXISTS promotion_stats (
  campaign_id INTEGER NOT NULL REFERENCES promotion_campaigns(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  impressions INTEGER NOT NULL DEFAULT 0,
  clicks INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (campaign_id, day)
);
CREATE INDEX IF NOT EXISTS idx_promotion_stats_day
  ON promotion_stats (day);

-- v1.2.14: the promotion card is the only style. Slim line and text link are
-- gone, so every campaign that used one is converted to the card (nothing else
-- about it changes), and the column only accepts 'card' from now on. The old
-- check is dropped and replaced, so the conversion runs before the new check.
ALTER TABLE promotion_campaigns DROP CONSTRAINT IF EXISTS promotion_campaigns_style_check;
UPDATE promotion_campaigns SET style = 'card' WHERE style <> 'card';
ALTER TABLE promotion_campaigns ADD CONSTRAINT promotion_campaigns_style_check CHECK (style = 'card');

-- v1.2.14: optional card appearance. NULL colours mean "use the defaults",
-- and corner and density default to the standard look, so every existing
-- campaign keeps its current appearance until someone edits it.
ALTER TABLE promotion_campaigns ADD COLUMN IF NOT EXISTS card_bg TEXT DEFAULT NULL;
ALTER TABLE promotion_campaigns ADD COLUMN IF NOT EXISTS text_color TEXT DEFAULT NULL;
ALTER TABLE promotion_campaigns ADD COLUMN IF NOT EXISTS corner TEXT NOT NULL DEFAULT 'soft';
ALTER TABLE promotion_campaigns ADD COLUMN IF NOT EXISTS density TEXT NOT NULL DEFAULT 'comfortable';
ALTER TABLE promotion_campaigns DROP CONSTRAINT IF EXISTS promotion_campaigns_card_bg_check;
ALTER TABLE promotion_campaigns ADD CONSTRAINT promotion_campaigns_card_bg_check
  CHECK (card_bg IS NULL OR card_bg ~ '^#[0-9a-fA-F]{6}$');
ALTER TABLE promotion_campaigns DROP CONSTRAINT IF EXISTS promotion_campaigns_text_color_check;
ALTER TABLE promotion_campaigns ADD CONSTRAINT promotion_campaigns_text_color_check
  CHECK (text_color IS NULL OR text_color ~ '^#[0-9a-fA-F]{6}$');
ALTER TABLE promotion_campaigns DROP CONSTRAINT IF EXISTS promotion_campaigns_corner_check;
ALTER TABLE promotion_campaigns ADD CONSTRAINT promotion_campaigns_corner_check
  CHECK (corner IN ('sharp', 'soft', 'round'));
ALTER TABLE promotion_campaigns DROP CONSTRAINT IF EXISTS promotion_campaigns_density_check;
ALTER TABLE promotion_campaigns ADD CONSTRAINT promotion_campaigns_density_check
  CHECK (density IN ('compact', 'comfortable'));

-- v1.2.15: ad cards. Cards designed by hand, shown by promotion campaigns.
-- Media is never uploaded or stored here: media_url and still_url are links to
-- files hosted elsewhere, https only (checked on the server before saving).
-- dest_type_id is ON DELETE SET NULL: a deleted website type simply sends
-- visitors to the home page. The corner, density and colour columns are
-- nullable: NULL means "use the campaign's choice".
CREATE TABLE IF NOT EXISTS ad_cards (
  id SERIAL PRIMARY KEY,
  name TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
  layout TEXT NOT NULL DEFAULT 'text' CHECK (layout IN ('text', 'media', 'banner')),
  media_url TEXT DEFAULT NULL CHECK (media_url IS NULL OR (char_length(media_url) <= 2000 AND media_url LIKE 'https://%')),
  media_kind TEXT NOT NULL DEFAULT 'image' CHECK (media_kind IN ('image', 'video')),
  ratio_w INTEGER NOT NULL DEFAULT 16 CHECK (ratio_w BETWEEN 1 AND 100),
  ratio_h INTEGER NOT NULL DEFAULT 9 CHECK (ratio_h BETWEEN 1 AND 100),
  media_fit TEXT NOT NULL DEFAULT 'fill' CHECK (media_fit IN ('fill', 'fit')),
  media_alt TEXT DEFAULT NULL CHECK (media_alt IS NULL OR char_length(media_alt) <= 125),
  still_url TEXT DEFAULT NULL CHECK (still_url IS NULL OR (char_length(still_url) <= 2000 AND still_url LIKE 'https://%')),
  headline TEXT NOT NULL CHECK (char_length(headline) BETWEEN 1 AND 60),
  line TEXT DEFAULT NULL CHECK (line IS NULL OR char_length(line) <= 120),
  button_label TEXT NOT NULL DEFAULT 'Build yours' CHECK (char_length(button_label) BETWEEN 1 AND 24),
  dest_type_id INTEGER REFERENCES website_types(id) ON DELETE SET NULL,
  accent_color TEXT DEFAULT NULL CHECK (accent_color IS NULL OR accent_color ~ '^#[0-9a-fA-F]{6}$'),
  card_bg TEXT DEFAULT NULL CHECK (card_bg IS NULL OR card_bg ~ '^#[0-9a-fA-F]{6}$'),
  text_color TEXT DEFAULT NULL CHECK (text_color IS NULL OR text_color ~ '^#[0-9a-fA-F]{6}$'),
  corner TEXT DEFAULT NULL CHECK (corner IS NULL OR corner IN ('sharp', 'soft', 'round')),
  density TEXT DEFAULT NULL CHECK (density IS NULL OR density IN ('compact', 'comfortable')),
  is_active BOOLEAN NOT NULL DEFAULT true,
  starts_on DATE DEFAULT NULL,
  ends_on DATE DEFAULT NULL,
  weight INTEGER NOT NULL DEFAULT 5 CHECK (weight BETWEEN 1 AND 10),
  all_campaigns BOOLEAN NOT NULL DEFAULT true,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Which campaigns a card is assigned to (used when all_campaigns is false).
CREATE TABLE IF NOT EXISTS ad_card_campaigns (
  ad_card_id INTEGER NOT NULL REFERENCES ad_cards(id) ON DELETE CASCADE,
  campaign_id INTEGER NOT NULL REFERENCES promotion_campaigns(id) ON DELETE CASCADE,
  PRIMARY KEY (ad_card_id, campaign_id)
);

-- Daily counts, one row per ad card per campaign per day (UTC), updated in
-- place. Counts only: no cookies, no IP addresses, no personal data. Deleting
-- an ad card or a campaign deletes its rows. The scheduled cleanup job removes
-- rows older than 90 days (server.js).
CREATE TABLE IF NOT EXISTS ad_card_stats (
  ad_card_id INTEGER NOT NULL REFERENCES ad_cards(id) ON DELETE CASCADE,
  campaign_id INTEGER NOT NULL REFERENCES promotion_campaigns(id) ON DELETE CASCADE,
  day DATE NOT NULL,
  impressions INTEGER NOT NULL DEFAULT 0,
  clicks INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ad_card_id, campaign_id, day)
);
CREATE INDEX IF NOT EXISTS idx_ad_card_stats_day ON ad_card_stats (day);

-- What a campaign shows: automatic cards only (the default, and what every
-- existing campaign keeps doing), ad cards only, or both.
ALTER TABLE promotion_campaigns ADD COLUMN IF NOT EXISTS card_source TEXT NOT NULL DEFAULT 'auto';
ALTER TABLE promotion_campaigns DROP CONSTRAINT IF EXISTS promotion_campaigns_card_source_check;
ALTER TABLE promotion_campaigns ADD CONSTRAINT promotion_campaigns_card_source_check
  CHECK (card_source IN ('auto', 'ads', 'both'));

-- v1.2.15: reviews are text only. The optional photo is gone, so its column
-- goes with it. Existing reviews keep their name, rating and text; only the
-- stored picture address disappears.
ALTER TABLE reviews DROP COLUMN IF EXISTS image_url;

-- v1.2.17: two-step admin login and session idle timeout.
-- One row only (id is always 1). The authenticator secret is stored encrypted
-- with ENCRYPTION_KEY (lib/crypto.js); recovery codes are stored only as salted
-- hashes. totp_last_counter is the newest 30 second step already accepted, so
-- the same code cannot be used twice.
CREATE TABLE IF NOT EXISTS admin_security (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  totp_enabled BOOLEAN NOT NULL DEFAULT false,
  totp_secret_encrypted TEXT,
  totp_pending_secret_encrypted TEXT,
  totp_pending_at TIMESTAMPTZ,
  totp_last_counter BIGINT NOT NULL DEFAULT 0,
  recovery_codes JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
INSERT INTO admin_security (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- When a session was last used, written at most about once a minute.
ALTER TABLE admin_sessions ADD COLUMN IF NOT EXISTS last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
CREATE INDEX IF NOT EXISTS idx_admin_sessions_expires_at ON admin_sessions (expires_at);
CREATE INDEX IF NOT EXISTS idx_admin_sessions_last_used_at ON admin_sessions (last_used_at);

-- v1.2.18: withdrawals from the Paystack balance.
-- Recipients hold only a masked number and Paystack's recipient code; the full
-- number is never stored here. usable_at is fixed when the recipient is added.
CREATE TABLE IF NOT EXISTS withdrawal_recipients (
  id SERIAL PRIMARY KEY,
  label VARCHAR(60) NOT NULL,
  recipient_type VARCHAR(20) NOT NULL CHECK (recipient_type IN ('mpesa', 'till', 'bank')),
  bank_code VARCHAR(30) NOT NULL,
  bank_name VARCHAR(120),
  currency CHAR(3) NOT NULL,
  account_name VARCHAR(120) NOT NULL,
  paystack_recipient_code VARCHAR(60) NOT NULL UNIQUE,
  masked_number VARCHAR(24) NOT NULL,
  status VARCHAR(12) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
  added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  usable_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_withdrawal_recipients_status ON withdrawal_recipients (status, added_at DESC);

-- One row per withdrawal, written BEFORE Paystack is called. amount, fee and
-- balance_before are whole numbers in the smallest unit. submit_key makes a
-- repeated submission of the same review a no-op. The recipient columns are a
-- snapshot, so history survives deleting the recipient.
CREATE TABLE IF NOT EXISTS withdrawals (
  id SERIAL PRIMARY KEY,
  reference VARCHAR(50) NOT NULL UNIQUE,
  submit_key VARCHAR(64) NOT NULL UNIQUE,
  recipient_id INTEGER REFERENCES withdrawal_recipients(id) ON DELETE SET NULL,
  recipient_label VARCHAR(60) NOT NULL,
  recipient_type VARCHAR(20) NOT NULL,
  recipient_masked VARCHAR(24) NOT NULL,
  recipient_name VARCHAR(120) NOT NULL,
  paystack_recipient_code VARCHAR(60) NOT NULL,
  currency CHAR(3) NOT NULL,
  amount BIGINT NOT NULL CHECK (amount > 0),
  fee BIGINT,
  balance_before BIGINT,
  note VARCHAR(100),
  status VARCHAR(16) NOT NULL DEFAULT 'created'
    CHECK (status IN ('created', 'awaiting_otp', 'finalizing', 'processing', 'unknown', 'success', 'failed', 'reversed', 'expired')),
  transfer_code VARCHAR(60),
  failure_reason TEXT,
  failed_by_recon BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  otp_expires_at TIMESTAMPTZ,
  last_checked_at TIMESTAMPTZ,
  completed_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_withdrawals_created_at ON withdrawals (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_withdrawals_status ON withdrawals (status, updated_at);

-- Insert-only audit log. The trigger below refuses UPDATE, DELETE and TRUNCATE
-- for everyone, including this app. It holds no passwords, codes or full numbers.
CREATE TABLE IF NOT EXISTS withdrawal_audit (
  id BIGSERIAL PRIMARY KEY,
  event_type VARCHAR(40) NOT NULL,
  outcome VARCHAR(10) NOT NULL CHECK (outcome IN ('ok', 'refused', 'failed', 'info')),
  detail TEXT,
  withdrawal_id INTEGER,
  recipient_id INTEGER,
  reference VARCHAR(50),
  amount BIGINT,
  currency CHAR(3),
  actor VARCHAR(20) NOT NULL DEFAULT 'admin',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_withdrawal_audit_created_at ON withdrawal_audit (created_at DESC);
CREATE INDEX IF NOT EXISTS idx_withdrawal_audit_type ON withdrawal_audit (event_type, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_withdrawal_audit_attempts ON withdrawal_audit (event_type, created_at);

CREATE OR REPLACE FUNCTION withdrawal_audit_immutable() RETURNS trigger AS $fn$
BEGIN
  RAISE EXCEPTION 'withdrawal_audit is insert-only';
END;
$fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS withdrawal_audit_no_change ON withdrawal_audit;
CREATE TRIGGER withdrawal_audit_no_change BEFORE UPDATE OR DELETE ON withdrawal_audit
  FOR EACH ROW EXECUTE FUNCTION withdrawal_audit_immutable();
DROP TRIGGER IF EXISTS withdrawal_audit_no_truncate ON withdrawal_audit;
CREATE TRIGGER withdrawal_audit_no_truncate BEFORE TRUNCATE ON withdrawal_audit
  FOR EACH STATEMENT EXECUTE FUNCTION withdrawal_audit_immutable();

-- v1.2.19: the server keeps what it built. A render is the site HTML the build
-- step produced, plus the raw field values and AI output it was made from, held
-- under a long random id. Checkout takes only that id. Expired rows are removed
-- by the scheduled cleanup (and before a new one is stored).
CREATE TABLE IF NOT EXISTS build_renders (
  id TEXT PRIMARY KEY,
  website_type_id INTEGER NOT NULL REFERENCES website_types(id) ON DELETE CASCADE,
  rendered_html TEXT NOT NULL,
  raw_field_values JSONB DEFAULT NULL,
  ai_output_values JSONB DEFAULT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_build_renders_expires_at ON build_renders (expires_at);
-- Which render a pending deployment was made from, so the render is deleted once that deployment succeeds.
ALTER TABLE pending_deployments ADD COLUMN IF NOT EXISTS render_id TEXT DEFAULT NULL;

-- v1.2.21: free deployments and coupons.
-- A free deployment is a normal pending deployment with is_free = true. It is
-- only finalised after the visitor clicks the emailed link (see free_claims).
ALTER TABLE pending_deployments ADD COLUMN IF NOT EXISTS is_free BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE pending_deployments ADD COLUMN IF NOT EXISTS coupon_id INTEGER DEFAULT NULL;
ALTER TABLE pending_deployments ADD COLUMN IF NOT EXISTS coupon_code TEXT DEFAULT NULL;
ALTER TABLE pending_deployments ADD COLUMN IF NOT EXISTS discount_percent INTEGER DEFAULT NULL;
-- Free sites are kept out of revenue, sales counts and the Deployment Center
-- exactly like test deployments (see lib/analyticsQueries.js, lib/deploymentQueries.js).
ALTER TABLE deployed_sites ADD COLUMN IF NOT EXISTS is_free BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE deployed_sites ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ DEFAULT NULL;
ALTER TABLE deployed_sites ADD COLUMN IF NOT EXISTS coupon_code TEXT DEFAULT NULL;
ALTER TABLE deployed_sites ADD COLUMN IF NOT EXISTS discount_percent INTEGER DEFAULT NULL;

-- One row per free-deployment request. email_key is the normalised address
-- (lowercase, no +tag, gmail dots removed) so one person cannot claim twice by
-- varying the spelling. A verified claim is kept for good: one free
-- deployment per email, ever. Unverified ones are cleaned up after a couple of days.
CREATE TABLE IF NOT EXISTS free_claims (
  id SERIAL PRIMARY KEY,
  email TEXT NOT NULL,
  email_key TEXT NOT NULL,
  ip_hash TEXT NOT NULL DEFAULT '',
  reference TEXT UNIQUE NOT NULL,
  token_hash TEXT UNIQUE NOT NULL,
  website_type_id INTEGER,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'verified')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL,
  verified_at TIMESTAMPTZ DEFAULT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_free_claims_verified_email ON free_claims (email_key) WHERE status = 'verified';
CREATE INDEX IF NOT EXISTS idx_free_claims_email_key ON free_claims (email_key);
CREATE INDEX IF NOT EXISTS idx_free_claims_created_at ON free_claims (created_at);

-- Promotional coupons. The 25 percent ceiling is enforced here, in the
-- admin route and again at checkout, so no single mistake can exceed it.
CREATE TABLE IF NOT EXISTS coupons (
  id SERIAL PRIMARY KEY,
  code TEXT NOT NULL,
  percent INTEGER NOT NULL CHECK (percent BETWEEN 1 AND 25),
  is_active BOOLEAN NOT NULL DEFAULT true,
  expires_at TIMESTAMPTZ DEFAULT NULL,
  max_uses INTEGER DEFAULT NULL CHECK (max_uses IS NULL OR max_uses >= 1),
  uses_count INTEGER NOT NULL DEFAULT 0,
  website_type_ids INTEGER[] DEFAULT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_coupons_code ON coupons (UPPER(code));

CREATE TABLE IF NOT EXISTS coupon_redemptions (
  id SERIAL PRIMARY KEY,
  coupon_id INTEGER NOT NULL REFERENCES coupons(id) ON DELETE CASCADE,
  email_key TEXT NOT NULL,
  reference TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (coupon_id, email_key)
);

-- v1.2.23: every email HeartCode sends is counted, so the admin can see usage
-- against the daily limit of whatever email plan they have.
CREATE TABLE IF NOT EXISTS email_log (
  id BIGSERIAL PRIMARY KEY,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ok BOOLEAN NOT NULL DEFAULT true
);
CREATE INDEX IF NOT EXISTS idx_email_log_sent_at ON email_log (sent_at);

-- v1.2.23: visits that arrived through the "Built with HeartCode" badge. One
-- row per visitor per day (a hashed address, never the address itself).
CREATE TABLE IF NOT EXISTS free_referral_hits (
  id BIGSERIAL PRIMARY KEY,
  day DATE NOT NULL,
  ip_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (day, ip_hash)
);

-- v1.3.0: blog (admin-written posts, public at /blog)
CREATE TABLE IF NOT EXISTS blog_posts (
  id SERIAL PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE
    CHECK (slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length(slug) <= 100),
  title TEXT NOT NULL CHECK (char_length(title) BETWEEN 1 AND 120),
  excerpt TEXT CHECK (excerpt IS NULL OR char_length(excerpt) <= 300),
  meta_title TEXT CHECK (meta_title IS NULL OR char_length(meta_title) <= 70),
  meta_description TEXT CHECK (meta_description IS NULL OR char_length(meta_description) <= 170),
  content_format TEXT NOT NULL DEFAULT 'markdown' CHECK (content_format IN ('markdown', 'html')),
  raw_content TEXT NOT NULL CHECK (char_length(raw_content) <= 300000),
  content_text TEXT NOT NULL DEFAULT '',
  cover_image_url TEXT CHECK (cover_image_url IS NULL OR (cover_image_url LIKE 'https://%' AND char_length(cover_image_url) <= 2000)),
  cover_image_alt TEXT CHECK (cover_image_alt IS NULL OR char_length(cover_image_alt) <= 125),
  author_name TEXT NOT NULL DEFAULT '',
  tags TEXT[] NOT NULL DEFAULT '{}',
  cta_website_type_id INTEGER REFERENCES website_types(id) ON DELETE SET NULL,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  published_at TIMESTAMPTZ,
  noindex BOOLEAN NOT NULL DEFAULT false,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_blog_posts_published
  ON blog_posts (published_at DESC, id DESC) WHERE status = 'published';
CREATE INDEX IF NOT EXISTS idx_blog_posts_tags ON blog_posts USING gin (tags);

CREATE TABLE IF NOT EXISTS blog_slug_history (
  old_slug TEXT PRIMARY KEY,
  post_id INTEGER NOT NULL REFERENCES blog_posts(id) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- v1.3.0: tracking pixels (public identifiers only, no secrets)
CREATE TABLE IF NOT EXISTS tracking_config (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  meta_enabled BOOLEAN NOT NULL DEFAULT false,
  meta_pixel_id TEXT NOT NULL DEFAULT '',
  tiktok_enabled BOOLEAN NOT NULL DEFAULT false,
  tiktok_pixel_id TEXT NOT NULL DEFAULT '',
  google_enabled BOOLEAN NOT NULL DEFAULT false,
  google_ads_id TEXT NOT NULL DEFAULT '',
  google_purchase_label TEXT NOT NULL DEFAULT '',
  google_ga4_id TEXT NOT NULL DEFAULT '',
  consent_mode TEXT NOT NULL DEFAULT 'opt_in' CHECK (consent_mode IN ('opt_in', 'notice_only')),
  honor_privacy_signals BOOLEAN NOT NULL DEFAULT true,
  consent_version INTEGER NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO tracking_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- v1.3.0: backup and restore
CREATE TABLE IF NOT EXISTS backup_config (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  recovery_public_key TEXT NOT NULL DEFAULT '',
  recovery_key_id TEXT NOT NULL DEFAULT '',
  recovery_key_created_at TIMESTAMPTZ,
  last_export_at TIMESTAMPTZ,
  last_export_status TEXT NOT NULL DEFAULT '',
  alert_after_days INTEGER NOT NULL DEFAULT 3 CHECK (alert_after_days BETWEEN 1 AND 90),
  last_alert_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
INSERT INTO backup_config (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

CREATE TABLE IF NOT EXISTS backup_api_tokens (
  id SERIAL PRIMARY KEY,
  label TEXT NOT NULL CHECK (char_length(label) BETWEEN 1 AND 60),
  token_hash TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_used_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);

-- Single row. A database that already holds real data (any website type,
-- deployment or review) is "fresh" automatically, so an existing live site is
-- never interrupted by the first-run question. A genuinely new, empty install
-- starts as "pending".
CREATE TABLE IF NOT EXISTS setup_state (
  id SMALLINT PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'fresh', 'restored')),
  completed_at TIMESTAMPTZ
);
INSERT INTO setup_state (id, status, completed_at)
SELECT 1,
  CASE WHEN EXISTS (SELECT 1 FROM website_types WHERE NOT is_deleted_placeholder)
         OR EXISTS (SELECT 1 FROM deployed_sites)
         OR EXISTS (SELECT 1 FROM reviews)
       THEN 'fresh' ELSE 'pending' END,
  CASE WHEN EXISTS (SELECT 1 FROM website_types WHERE NOT is_deleted_placeholder)
         OR EXISTS (SELECT 1 FROM deployed_sites)
         OR EXISTS (SELECT 1 FROM reviews)
       THEN NOW() ELSE NULL END
ON CONFLICT (id) DO NOTHING;

-- v1.3.0: confirmation emails that failed to send are retried from here.
CREATE TABLE IF NOT EXISTS email_outbox (
  id BIGSERIAL PRIMARY KEY,
  reference TEXT NOT NULL,
  template TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error TEXT,
  payload JSONB,
  sent_at TIMESTAMPTZ,
  gave_up_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (reference, template)
);
ALTER TABLE email_outbox ADD COLUMN IF NOT EXISTS payload JSONB;
CREATE INDEX IF NOT EXISTS idx_email_outbox_due ON email_outbox (next_attempt_at) WHERE sent_at IS NULL AND gave_up_at IS NULL;

-- v1.3.0: AI generation cost control. One row per UTC day.
CREATE TABLE IF NOT EXISTS ai_usage_daily (
  day DATE PRIMARY KEY,
  calls INTEGER NOT NULL DEFAULT 0,
  warned_80 BOOLEAN NOT NULL DEFAULT false,
  warned_100 BOOLEAN NOT NULL DEFAULT false
);

-- v1.3.0: lease for finalizing a payment without holding a transaction open
-- across network calls (see lib/finalizeDeployment.js).
ALTER TABLE pending_deployments ADD COLUMN IF NOT EXISTS finalize_lease_until TIMESTAMPTZ;
ALTER TABLE pending_deployments ADD COLUMN IF NOT EXISTS finalize_started_at TIMESTAMPTZ;
`;

const CURRENT_VERSION = '1.3.0';

/**
 * v1.2.3: trigram indexes for the Deployments page's partial-match search
 * (client_email / reference / site_url ILIKE '%term%'), which a plain btree
 * can never serve. Deliberately NOT part of the MIGRATIONS string above:
 * MIGRATIONS runs as one multi-statement query, so a failing statement in
 * it aborts boot entirely -- and CREATE EXTENSION can legitimately fail on
 * a managed Postgres whose role isn't allowed to install extensions.
 * Search still works without these indexes (it just scans the table, which
 * is fine at small scale), so failure here is logged and swallowed; the
 * indexes appear automatically on the first boot where the extension is
 * installable. Every statement is IF NOT EXISTS, so this is idempotent.
 */
async function ensureSearchIndexes(db) {
  try {
    await db.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
  } catch (err) {
    console.warn(
      '[DB] pg_trgm extension unavailable -- Deployments search will still work but scans the table instead of using a trigram index (non-fatal):',
      err.message
    );
    return;
  }
  try {
    await db.query(
      `CREATE INDEX IF NOT EXISTS idx_deployed_sites_client_email_trgm ON deployed_sites USING gin (client_email gin_trgm_ops);
       CREATE INDEX IF NOT EXISTS idx_deployed_sites_reference_trgm ON deployed_sites USING gin (reference gin_trgm_ops);
       CREATE INDEX IF NOT EXISTS idx_deployed_sites_site_url_trgm ON deployed_sites USING gin (site_url gin_trgm_ops)`
    );
    console.log('[DB] Deployment search indexes ready.');
  } catch (err) {
    console.warn('[DB] Could not create trigram search indexes (non-fatal):', err.message);
  }
}

/**
 * v1.3.0: Row Level Security on EVERY table in the public schema, with no
 * policies. Supabase exposes the public schema through its REST API using the
 * public anon key; with RLS off, anyone holding that key could read or write
 * these tables. With RLS on and no policy, the anon and authenticated roles
 * can do nothing. The app itself connects as the table owner (or a role with
 * BYPASSRLS, such as Supabase's postgres role) and is unaffected. FORCE ROW
 * LEVEL SECURITY is deliberately NOT used, so the owner keeps full access.
 *
 * It loops over pg_tables, so every table created by a later migration is
 * covered on the next boot automatically. Plain Postgres and Aiven have no
 * anon or authenticated role: those steps are skipped silently.
 */
async function enableRowLevelSecurity(db) {
  try {
    await db.query(`
DO $$
DECLARE r RECORD;
BEGIN
  FOR r IN SELECT tablename FROM pg_tables WHERE schemaname = 'public' LOOP
    BEGIN
      EXECUTE format('ALTER TABLE %I.%I ENABLE ROW LEVEL SECURITY', 'public', r.tablename);
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'Could not enable RLS on public.%: %', r.tablename, SQLERRM;
    END;
  END LOOP;

  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    BEGIN
      REVOKE ALL ON ALL TABLES IN SCHEMA public FROM anon;
      REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM anon;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM anon;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM anon;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'Could not revoke privileges from anon: %', SQLERRM;
    END;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'authenticated') THEN
    BEGIN
      REVOKE ALL ON ALL TABLES IN SCHEMA public FROM authenticated;
      REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM authenticated;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON TABLES FROM authenticated;
      ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON SEQUENCES FROM authenticated;
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING 'Could not revoke privileges from authenticated: %', SQLERRM;
    END;
  END IF;
END $$;`);
    console.log('[DB] Row Level Security enabled on all public tables.');
  } catch (err) {
    // Never stops boot. The check below and the admin overview notice report it.
    console.error('[DB] Could not enable Row Level Security (see the admin overview notice):', err.message);
  }
}

/**
 * Reports tables with RLS off, and tables the anon or authenticated role can
 * still touch. Used at boot and by the admin overview.
 * Verify by hand with:
 *   select tablename, rowsecurity from pg_tables where schemaname = 'public';
 */
async function checkRlsStatus(db) {
  const result = { checked: false, tablesWithoutRls: [], exposedTo: [], error: null };
  try {
    const t = await db.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND rowsecurity = false ORDER BY tablename");
    result.tablesWithoutRls = t.rows.map((r) => r.tablename);
    const g = await db.query(`
      SELECT DISTINCT grantee, table_name FROM information_schema.role_table_grants
      WHERE table_schema = 'public' AND grantee IN ('anon', 'authenticated') ORDER BY grantee, table_name`);
    result.exposedTo = g.rows.map((r) => `${r.grantee}:${r.table_name}`);
    result.checked = true;
  } catch (err) {
    result.error = err.message;
  }
  return result;
}

/**
 * Runs schema + migrations, then records the current schema_version once.
 * Safe to call on every server boot. Throws (after logging) on any failure
 * so the caller can fail fast instead of serving traffic against a broken DB.
 */
async function initDB() {
  console.log('[DB] Connecting...');
  const db = getPool();

  try {
    await db.query('SELECT 1');
    console.log('[DB] Connected.');

    console.log('[DB] Running schema...');
    await db.query(SCHEMA);
    console.log('[DB] Schema ready.');

    console.log('[DB] Running migrations...');
    await db.query(MIGRATIONS);
    console.log('[DB] Migrations ready.');

    await ensureSearchIndexes(db);
    await enableRowLevelSecurity(db);
    const rls = await checkRlsStatus(db);
    if (rls.checked && (rls.tablesWithoutRls.length || rls.exposedTo.length)) {
      console.warn(`[SECURITY] ROW LEVEL SECURITY WARNING: ${rls.tablesWithoutRls.length} public table(s) have RLS off${rls.tablesWithoutRls.length ? ` (${rls.tablesWithoutRls.slice(0, 10).join(', ')})` : ''}; anon/authenticated privileges on ${rls.exposedTo.length} table(s). Anyone with the Supabase anon key could reach them. Run: select tablename, rowsecurity from pg_tables where schemaname = 'public';`);
    }
    if (process.env.NODE_ENV === 'production' && !String(process.env.DATABASE_CA_CERT || '').trim()) {
      console.warn('[SECURITY] DATABASE_CA_CERT is not set: the database connection is encrypted but the server certificate is NOT verified. See DEPLOYMENT.md for where to get the CA certificate.');
    }

    // v1.1.6 INCIDENT DIAGNOSTIC: purely informational, never blocks boot
    // (see db/init.js's NOT VALID comment on landing_sections_section_type_check
    // for the incident this responds to). Surfaces any landing_sections
    // row with a section_type outside every currently-known type directly
    // in this log, right here, on every boot -- so identifying it never
    // again requires a separate SQL console. Wrapped in its own try/catch
    // so a problem with this diagnostic itself (e.g. running against an
    // unexpectedly old schema mid-migration) can never turn a successful
    // init into a failed one -- it is deliberately not allowed to be a
    // new way for this exact incident to recur.
    try {
      const unknownSections = await db.query(
        `SELECT id, section_type, display_order, is_active FROM landing_sections
         WHERE section_type NOT IN ('hero', 'feature_cards', 'split_image_text', 'cta_image_cards', 'bullet_list', 'testimonials', 'footer', 'category_teaser', 'faq', 'related_pages')`
      );
      if (unknownSections.rowCount > 0) {
        console.warn(
          '[DB] WARNING: landing_sections has row(s) with a section_type this app does not recognize (harmless -- they are simply never rendered -- but worth cleaning up):',
          JSON.stringify(unknownSections.rows)
        );
      }
    } catch (diagErr) {
      console.warn('[DB] Unknown-section-type diagnostic query failed (non-fatal):', diagErr.message);
    }

    const existing = await db.query(
      'SELECT id FROM schema_version WHERE version = $1',
      [CURRENT_VERSION]
    );

    if (existing.rowCount === 0) {
      await db.query(
        'INSERT INTO schema_version (version) VALUES ($1)',
        [CURRENT_VERSION]
      );
      console.log(`[DB] Recorded schema_version ${CURRENT_VERSION}.`);
    } else {
      console.log(`[DB] schema_version ${CURRENT_VERSION} already recorded, skipping insert.`);
    }

    console.log('[DB] Init complete.');
  } catch (err) {
    console.error('[DB] Error during initDB:', err.message);
    throw err;
  }
}

module.exports = { getPool, initDB, checkRlsStatus };
