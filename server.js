require('dotenv').config();

const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const compression = require('compression');
// v1.1.3: found while touching this file for an unrelated reason —
// /health's version string was a hand-typed literal that had already
// drifted at least one release behind package.json's actual "version"
// before this fix (it still read '1.1.2' after package.json had already
// moved on). Reading it directly means it can never drift again; no
// version bump will ever need to remember to also edit a second, unrelated
// file just for /health to stay accurate.
const { version: APP_VERSION } = require('./package.json');
const { getPool, initDB } = require('./db/init');
const { adminSlugMiddleware } = require('./middleware/adminSlug');
const { pageRouter: adminLoginPageRouter, apiRouter: adminAuthApiRouter } = require('./routes/adminAuth');
const adminPagesRouter = require('./routes/adminPages');
const adminPaystackRouter = require('./routes/adminPaystack');
const adminHostingRouter = require('./routes/adminHosting');
const adminFreeRouter = require('./routes/adminFree');
const adminCouponsRouter = require('./routes/adminCoupons');
const { purgeStaleFreeClaims } = require('./lib/freeDeployments');
const { purgeOldEmailLog } = require('./lib/emailBudget');
const adminEmailBudgetRouter = require('./routes/adminEmailBudget');
const adminAiProvidersRouter = require('./routes/adminAiProviders');
const adminEmailProvidersRouter = require('./routes/adminEmailProviders');
const adminNotificationsRouter = require('./routes/adminNotifications');
const adminSecurityRouter = require('./routes/adminSecurity');
const adminWithdrawalsRouter = require('./routes/adminWithdrawals');
const withdrawalsLib = require('./lib/withdrawals');
const { deleteExpiredRenders } = require('./lib/buildRenders');
const { findUnsafePlaceholders } = require('./lib/siteSanitizer');
const adminSecurityLib = require('./lib/adminSecurity');
const loginThrottle = require('./lib/loginThrottle');
const { logStartupWarnings } = require('./lib/securityWarnings');
const clientIpConfig = require('./lib/clientIp');
const { cleanupSessions } = require('./lib/auth');
const { notifyAdminAlert } = require('./lib/notifications');
const { processEmailOutbox } = require('./lib/emailOutbox');
const { checkConfig } = require('./lib/configCheck');
const { getSetupStatus, resetSetupCache } = require('./lib/setupState');
const adminWebsiteTypesRouter = require('./routes/adminWebsiteTypes');
const adminCategoriesRouter = require('./routes/adminCategories');
const adminFaqRouter = require('./routes/adminFaq');
const adminSeoPagesRouter = require('./routes/adminSeoPages');
const adminDashboardRouter = require('./routes/adminDashboard');
const adminAnalyticsRouter = require('./routes/adminAnalytics');
const adminActivityRouter = require('./routes/adminActivity');
const adminSettingsRouter = require('./routes/adminSettings');
const adminSiteSettingsRouter = require('./routes/adminSiteSettings');
const adminScriptsRouter = require('./routes/adminScripts');
const adminLandingRouter = require('./routes/adminLanding');
const adminLandingSectionsRouter = require('./routes/adminLandingSections');
const adminRecoveryRouter = require('./routes/adminRecovery');
const adminFunnelRouter = require('./routes/adminFunnel');
const adminLegalRouter = require('./routes/adminLegal');
const adminTestDeployRouter = require('./routes/adminTestDeploy');
const adminReviewsRouter = require('./routes/adminReviews');
const adminPromotionsRouter = require('./routes/adminPromotions');
const promotionPublicRouter = require('./routes/promotionPublic');
const adminAdCardsRouter = require('./routes/adminAdCards');
const reviewRouter = require('./routes/review');
const { runReviewMaintenance } = require('./lib/reviewJobs');
const analyticsProxyRouter = require('./routes/analyticsProxy');
const publicRouter = require('./routes/public');
const { invalidatePublicCaches, registerInvalidator } = require('./lib/publicCache');
const { refreshSiteSettingsCache } = require('./lib/siteSettings');
const { refreshLandingContentCache } = require('./lib/landingContent');
const { refreshLandingSectionsCache } = require('./lib/landingSections');
const { refreshFooterExtrasCache } = require('./lib/footerExtras');
const { refreshSiteScriptsCache } = require('./lib/siteScripts');
const apiBuildRouter = require('./routes/apiBuild');
const eventsRouter = require('./routes/events');
const webhooksRouter = require('./routes/webhooks');
const sitePasswordCache = require('./lib/sitePasswordCache');
const { createRateLimiter } = require('./lib/rateLimit');
const { getRealClientIp } = require('./lib/clientIp');
const { refreshExchangeRates } = require('./lib/currency');
const { seedEmailProviderFromEnvIfNeeded } = require('./lib/emailProvider');
const { getIconSvg } = require('./lib/icons');
const { getLandingImageAsset, getLandingImageSet } = require('./lib/landingImageAssets');
const { assetUrl } = require('./lib/assetVersion');
const { escapeHtml, highlightWord } = require('./lib/template');
const { renderErrorPageHtml } = require('./lib/errorPage');

const app = express();
const PORT = process.env.PORT || 3000;

// v1.1.9 hotfix: real-world evidence (the admin Geolocation health check
// resolving every test to "private/local", and every visitor's currency
// silently defaulting to USD) showed `trust proxy: 1` was NOT enough hops
// for this deployment's actual topology — peeling back only one hop still
// landed on an internal, private-range address, so
// lib/geolocation.js's isPrivateOrLocalIp() short-circuited to the USD
// fallback for every single request, not just genuinely private/local
// ones. This is the SAME root cause behind both symptoms; there was
// never a separate geolocation bug once this is fixed.
//
// Rather than guess a specific hop COUNT (which breaks again the moment
// the real number changes — e.g. if a custom domain gets proxied through
// Cloudflare in front of Render, adding a hop this app has no visibility
// into), this trusts any number of hops whose reported address falls in
// a private/reserved range (loopback, link-local, RFC1918/unique-local)
// and stops at the first address that ISN'T one of those — which, under
// normal operation, is the genuine public client IP, regardless of how
// many purely-internal proxy layers sit between it and this app. This is
// one of Express's own built-in presets, not a custom regex.
//
// This does NOT reopen the door to X-Forwarded-For spoofing for the
// rate-limit keys below that key off req.ip (routes/adminAuth.js's login
// lockout, routes/apiBuild.js/events.js/public.js's per-IP limiters):
// unlike `trust proxy: true` (trust everything, including a
// client-supplied leftmost address), this only ever treats an address as
// "a proxy to see through" when it's in a private/reserved range — a
// real external attacker's actual TCP connection can never itself appear
// to originate from a private range, so the walk always still stops at
// a genuine public address, not one an attacker can forge their way past.
app.set('trust proxy', 'loopback, linklocal, uniquelocal');

app.set('view engine', 'ejs');
app.set('views', path.join(__dirname, 'views'));

// getIconSvg is a pure, synchronous, cached-after-first-read function
// (lib/icons.js) reused across many different views (landing page,
// type gallery, how-it-works steps) — registering it once on app.locals
// makes it available in every EJS template automatically
// (`<%- getIconSvg('sparkles') %>`) without every res.render() call
// needing to remember to pass it explicitly.
app.locals.getIconSvg = getIconSvg;

// Same reasoning as getIconSvg just above — views/partials/landing-sections/*.ejs
// resolve an image_asset_key to a real path (or null, for the placeholder
// path) via this, rather than every section partial needing its own
// require().
app.locals.getLandingImageAsset = getLandingImageAsset;
// Responsive WebP set (src, srcset, width, height) for the same keys.
app.locals.getLandingImageSet = getLandingImageSet;
// /styles/main.css -> /styles/main.css?v=<content hash>, so CSS and JS can be cached for a year.
app.locals.assetUrl = assetUrl;
// Escapes JSON-LD for use inside a <script> tag (see lib/jsonLd.js).
app.locals.safeJsonLd = require('./lib/jsonLd').safeJsonLd;

// Same reasoning again — views/partials/landing-sections/hero.ejs and
// split-image-text.ejs both need to escape a headline's surrounding text
// while leaving a hand-built <span> around the highlighted word
// unescaped, which needs `<%-%>` (raw output) — this is what makes doing
// that safely possible from inside an EJS template.
app.locals.escapeHtml = escapeHtml;
app.locals.highlightWord = highlightWord;

// Every 429 response tells the client when to try again.
app.use((req, res, next) => {
  const status = res.status.bind(res);
  res.status = (code) => {
    if (code === 429 && !res.get('Retry-After')) res.set('Retry-After', '60');
    return status(code);
  };
  next();
});

// ---- response compression ----
// Mounted before everything that sends a body, including static files. The
// middleware only compresses types that benefit (HTML, CSS, JS, JSON, SVG) and
// skips already-compressed formats (WebP, WOFF2, PNG, JPEG, MP4). If a CDN such
// as Cloudflare sits in front it receives an already-encoded body and passes it
// on unchanged, so nothing is compressed twice.
app.use(compression({ threshold: 1024 }));

// ---- security headers ----
// v1.0.7 split the single, site-wide CSP into two separate policies:
//
// - adminCsp: EXACTLY the v1.0.5 policy, unchanged (script-src 'self',
//   frame-ancestors 'none', everything else at helmet's defaults) —
//   applied to every admin-authenticated surface (the slug-gated admin
//   page router AND /api/admin/*).
// - publicCsp: the same policy, but with script-src, connect-src, and
//   img-src deliberately loosened — applied to everything else (public
//   pages, static assets, the public build API, the webhook).
//
// Why: v1.0.7 adds a script injection manager (routes/adminScripts.js) so
// Advay can paste arbitrary third-party snippets (analytics, etc.) that
// render into PUBLIC pages only (see lib/siteScripts.js and the comment
// on adminPageRouter below — site_scripts content is never reached from
// an admin-authenticated render). A strict `script-src 'self'` would
// block those from working at all: it blocks loading a script from any
// non-same-origin src, AND blocks inline <script>...</script> content
// outright, and plenty of real analytics snippets (not just Umami-style
// external-src tags) are inline code blocks, not just a src attribute.
//
// What actually changed, and why each piece is needed for the FEATURE to
// really work (not just for the script tag to load, but for it to
// function) — deliberate, not an oversight:
//   - script-src: 'self' 'unsafe-inline' https:
//     'unsafe-inline' allows inline <script> blocks (needed for snippets
//     that aren't just a src attribute). https: allows loading from any
//     HTTPS host, rather than a hardcoded allow-list that goes stale the
//     moment Advay adds a new tool — the whole point of a general script
//     manager is "any snippet," not "these specific pre-approved vendors."
//     'unsafe-eval' is deliberately NOT added — this is the one thing the
//     brief explicitly draws the line at, and legitimate analytics/tag
//     snippets essentially never need eval()/Function()-based dynamic
//     code execution.
//   - connect-src: 'self' https:
//     Without this, a tracker's script would LOAD fine (script-src covers
//     that) but every fetch()/XHR/sendBeacon() call it makes to actually
//     report analytics data back to its own servers would be silently
//     blocked by the default connect-src 'self' — the feature would look
//     like it works (no console error on load) while doing nothing
//     useful. This is needed for the feature to be genuinely functional,
//     not just technically present.
//   - img-src: 'self' data: https:
//     Some lightweight/legacy trackers report via a 1x1 pixel image
//     request rather than a script; without this they'd be silently
//     blocked the same way.
//
// frame-ancestors stays 'none' in BOTH policies — allowing third-party
// analytics scripts to execute is an unrelated concern from whether other
// sites can iframe this one, and there's no reason to loosen framing
// protection just because script-src loosened.
const cspDefaults = helmet.contentSecurityPolicy.getDefaultDirectives();

const adminCsp = helmet.contentSecurityPolicy({
  directives: {
    ...cspDefaults,
    'frame-ancestors': ["'none'"]
  }
});

const publicCsp = helmet.contentSecurityPolicy({
  directives: {
    ...cspDefaults,
    'frame-ancestors': ["'none'"],
    'script-src': ["'self'", "'unsafe-inline'", 'https:'],
    'connect-src': ["'self'", 'https:'],
    'img-src': ["'self'", 'data:', 'https:']
  }
});

// Non-CSP helmet protections (X-Frame-Options, X-Content-Type-Options,
// etc.) stay global and identical for both admin and public — only CSP
// itself is split, applied per route-group further down.
app.use(helmet({
  contentSecurityPolicy: false,
  xFrameOptions: { action: 'deny' }
}));

// Public CSP is the default for everything that isn't explicitly admin
// (below) — covers the webhook, static assets, public pages, and the
// public build API in one place rather than needing to remember to apply
// it at each of those mount points individually.
app.use(publicCsp);

// ---- global abuse rate limiter ----
// A blunt backstop on top of the existing endpoint-specific limiters
// (login lockout, AI generate, checkout) — not a replacement for them.
// Excludes the Paystack webhook explicitly: that's legitimate
// server-to-server traffic from Paystack's infrastructure, not a client,
// and must never be blocked by a per-IP ceiling meant for basic
// flooding/scanning protection.
const globalLimiter = createRateLimiter({ max: 120, windowMs: 60 * 1000 });

app.use((req, res, next) => {
  if (req.path.startsWith('/api/webhooks/')) {
    return next();
  }
  // v1.2.14: promotion delivery is never rate limited. Another site's visitors
  // often share one address, and a blocked script or config means the promo
  // simply does not appear. (Counting has its own generous limits in
  // routes/promotionPublic.js, and those never affect what is shown.)
  if (req.path === '/embed.js' || req.path.startsWith('/embed/')
    || req.path.startsWith('/api/embed/') || req.path.startsWith('/go/')) {
    return next();
  }
  // v1.2.16: the analytics routes have their own generous limit and only
  // ever drop data when it is hit (routes/analyticsProxy.js).
  if (req.path === '/hc.js' || req.path.startsWith('/hc/')) {
    return next();
  }
  // v1.1.9 hotfix Part 2: see lib/clientIp.js -- req.ip alone can land on
  // Cloudflare's own edge address rather than the real visitor's once
  // Cloudflare is in front of a request, which would key this limiter
  // off the wrong address entirely.
  if (!globalLimiter.tryConsume(getRealClientIp(req))) {
    return res.status(429).json({ error: 'Too many requests, please slow down' });
  }
  next();
});

// Paystack webhook: mounted BEFORE publicRouter, deliberately. publicRouter
// (below) has its own express.json() with no path restriction, which would
// otherwise consume and parse the request body for EVERY request that
// reaches it — including /api/webhooks/paystack — before this route's own
// express.raw() ever got a chance to capture the untouched raw bytes it
// needs for signature verification. This was a real bug present since
// v1.0.4 (caught here, during this version's audit, by finally testing the
// webhook against the actual full server rather than in isolation — see
// the delivery write-up). Not session-gated, not CSRF-gated (Paystack
// isn't a browser with a session — CSRF doesn't apply), verified instead
// via its own HMAC-SHA512 signature check inside the router.
//
// Deliberately NOT wrapped in cors() — CORS is a browser-enforced
// mechanism (it governs whether a browser lets cross-origin JavaScript
// read a fetch/XHR response). Paystack's webhook delivery is a
// server-to-server HTTP POST with no browser involved and no Origin
// header being enforced by anything; there is no "cross-origin request"
// for CORS to have an opinion about here. Adding cors() to this route
// wouldn't reject anything Paystack sends — it would be inert middleware
// solving a problem that doesn't exist in this context, so it's left off
// rather than added for the sake of pattern-matching the other routes.
app.use('/api/webhooks', webhooksRouter);

// v1.2.13: promotion routes (/embed.js, /api/embed/*, /go/*, /embed/frame/*).
// Mounted before publicRouter so its catch-all /:seoSlug can never shadow
// /embed.js, and before the same-origin-only CORS below because the config
// response is deliberately readable from other sites (GET only, set inside the
// router). /embed/frame/:token is the one route that overrides the site-wide
// framing protection above; every other route keeps it.
app.use(promotionPublicRouter);

// v1.2.16: /hc.js and the optional "serve through this site" routes. Mounted
// before publicRouter so its catch-all cannot shadow them; each route steps
// aside (next) whenever analytics or that switch is off.
app.use(analyticsProxyRouter);

// Combine the unauthenticated login page route with the session-gated
// dashboard page routes into one router, then hand the whole thing to
// adminSlugMiddleware. Neither sub-router is ever mounted on a public
// app.use() path — the slug middleware is the only way to reach either.
// adminCsp is applied INSIDE this router (rather than via an app-level
// path prefix, which isn't possible here since the admin path segment is
// a runtime env var, not a fixed string the router tree can match on) —
// it runs after the publicCsp default above for every request that
// actually reaches this router, and since helmet's CSP middleware just
// does a plain res.setHeader() (last call wins), this correctly overrides
// back to the strict policy for every admin page. site_scripts content
// (v1.0.7) is never rendered anywhere in adminPagesRouter or its views —
// nothing in views/admin/** or views/partials/nav.ejs/head.ejs has an
// injection point for it, unlike views/partials/public-head.ejs and the
// public layout wrapper — so third-party trackers pasted into the script
// manager only ever see public, client-facing traffic, never an
// authenticated admin session.
const adminPageRouter = express.Router();
adminPageRouter.use(adminCsp);
adminPageRouter.use(adminLoginPageRouter);
adminPageRouter.use(adminPagesRouter);

app.use(adminSlugMiddleware(adminPageRouter));

// Public client-facing pages (type selection, build form, preview,
// checkout, checkout callback) own the root path space. Mounted before
// static so these dynamic routes always take precedence. CORS here is
// same-origin-only too (origin: false) — the checkout POST endpoint lives
// under this router, and there's no legitimate reason another origin's JS
// needs to read responses from any of these routes. This doesn't affect
// normal page loads/navigation for real visitors — CORS only governs
// whether OTHER sites' JavaScript can read a cross-origin fetch response,
// not whether a browser can render a page it navigated to directly.
app.use(cors({ origin: false }));
// v1.2.11: public review form and its submit endpoint. Mounted before
// publicRouter so nothing there can shadow /review/:token. Sets its own
// strict CSP for just those two paths (see routes/review.js).
app.use(reviewRouter);
app.use(publicRouter);

// Static files. Fonts and images are cached for a year (they are replaced by
// uploading a file under a new name). CSS and JS are cached for a year only when
// requested with a ?v=<hash> URL (see lib/assetVersion.js); a plain request
// revalidates. HTML is never served from here.
const IMMUTABLE = 'public, max-age=31536000, immutable';
app.use((req, res, next) => {
  if (req.query && req.query.v && /\.(css|js)$/.test(req.path)) res.set('Cache-Control', IMMUTABLE);
  next();
});
app.use(express.static(path.join(__dirname, 'public'), {
  setHeaders(res, filePath) {
    if (/\.(woff2|webp|png|jpe?g|svg|gif|ico|avif)$/i.test(filePath)) {
      res.setHeader('Cache-Control', IMMUTABLE);
    }
  }
}));

// Admin API surface: not slug-gated (called by fetch from pages the browser
// already loaded), but every route is session-gated and every
// state-changing route is CSRF-gated inside its own router. CORS:
// same-origin only — there's no legitimate reason a browser on another
// domain calls these. adminCsp applied here too (path-scoped is fine for
// this one, since /api/admin is a real fixed prefix, unlike the page
// router above) — doesn't functionally matter for JSON responses, kept
// for consistency with "everything under the admin surface uses the
// strict policy."
app.use('/api/admin', adminCsp);
app.use('/api/admin', cors({ origin: false }));

// v1.1.4 Part B bug fix: a template of 2000+ lines failed to save, with
// "Save new version" appearing to silently do nothing. Root cause —
// confirmed by actually reproducing it locally, not just inferred —
// was Express's default express.json() body-size limit, 100kb, which a
// large pasted HTML template (or email HTML body) easily exceeds. The
// blanket limit below was previously a bare `express.json()` (100kb,
// Express's own default) applied to every single request under
// /api/admin regardless of route.
//
// Fix is scoped, not a blanket bump: only the three routes that
// legitimately accept a full pasted HTML document (Template tab, Email
// tab's HTML body, and the new Password Page tab — all three save routes
// share the same "admin pastes a large chunk of HTML" shape) get the
// raised 10mb ceiling. Every other /api/admin route keeps the original
// 100kb default — there's no legitimate reason e.g. a Paystack-config
// update or a field edit needs anything close to that, and a needlessly
// large blanket limit is itself a minor extra DoS surface even on an
// authenticated route. This also matches this project's established
// convention (see HANDOFF.md / lib/rateLimit.js discussion) of scoping
// body-parsing to the specific route that needs it rather than
// router-wide — the one thing that's different here is that "the
// specific route" still has to be decided BEFORE body-parser reads the
// stream, and by the time a request reaches an inner router the body may
// already be consumed, so the decision is made once, right here, rather
// than via a second express.json() call deeper in the chain (which would
// try to re-read an already-consumed request stream).
const ADMIN_DEFAULT_JSON_LIMIT = '100kb';
const ADMIN_LARGE_HTML_JSON_LIMIT = '10mb';
// v1.2.1 Part A: the Legal Pages save route added the same "admin pastes
// a large chunk of HTML" shape as the three website-types routes above,
// just site-wide instead of per website type — /legal-pages/:pageKey
// rather than /website-types/:id/template — so it gets the same raised
// ceiling for the exact same reason.
const LARGE_HTML_ADMIN_ROUTE_RE = /^\/(website-types\/\d+\/(template|email-template|password-page|review-reminder-template)|legal-pages\/[a-z_]+)$/;

function adminJsonBodyParser(req, res, next) {
  // req.path here is already relative to this router's '/api/admin' mount
  // point (Express strips the matched mount prefix before handing off to
  // a mounted middleware) — e.g. '/website-types/12/template', not
  // '/api/admin/website-types/12/template'.
  const isLargeHtmlRoute = req.method === 'PUT' && LARGE_HTML_ADMIN_ROUTE_RE.test(req.path);
  // Blog posts carry up to 300,000 characters of text.
  const isBlogWrite = (req.method === 'POST' || req.method === 'PUT') && /^\/blog(\/preview|\/\d+)?$/.test(req.path);
  const limit = isLargeHtmlRoute ? ADMIN_LARGE_HTML_JSON_LIMIT : (isBlogWrite ? '1mb' : ADMIN_DEFAULT_JSON_LIMIT);
  express.json({ limit, inflate: false })(req, res, next);
}

async function asyncHandlerGate(req, res, next) {
  try {
    if (/^\/(login|logout|session|backup)(\/|$)/.test(req.path)) return next();
    if ((await getSetupStatus()) === 'pending') {
      return res.status(409).json({ error: 'Finish the first-run setup first: choose Fresh start or Restore from backup.', setupPending: true });
    }
  } catch (_e) { /* never block on a read error */ }
  return next();
}

// Any successful admin write may change public output (landing sections,
// website types, FAQ, SEO pages, settings, scripts, blog, tracking...). Rather
// than remember to clear caches in every route, clear them all after any
// successful non-GET admin response. Cheap, because admin writes are rare.
registerInvalidator(() => refreshSiteSettingsCache());
registerInvalidator(() => refreshLandingContentCache());
registerInvalidator(() => refreshLandingSectionsCache());
registerInvalidator(() => refreshFooterExtrasCache());
registerInvalidator(() => refreshSiteScriptsCache());
app.use('/api/admin', (req, res, next) => {
  if (req.method !== 'GET' && req.method !== 'HEAD' && req.method !== 'OPTIONS') {
    res.on('finish', () => {
      if (res.statusCode < 400) { resetSetupCache(); invalidatePublicCaches('admin save').catch(() => {}); }
    });
  }
  next();
});

// While a brand new install is still waiting for the owner's first-run choice
// (fresh start or restore), the admin API answers 409 except for sign-in, the
// backup/restore flow and the setup choice itself. The admin still has to be
// signed in for any of it: a stranger cannot trigger a restore.
app.use('/api/admin', asyncHandlerGate);

app.use('/api/admin', adminJsonBodyParser);
app.use('/api/admin', adminAuthApiRouter);
app.use('/api/admin/paystack', adminPaystackRouter);
app.use('/api/admin/hosting', adminHostingRouter);
app.use('/api/admin/free', adminFreeRouter);
app.use('/api/admin/email-budget', adminEmailBudgetRouter);
app.use('/api/admin/coupons', adminCouponsRouter);
app.use('/api/admin/ai-providers', adminAiProvidersRouter);
app.use('/api/admin/email-providers', adminEmailProvidersRouter);
app.use('/api/admin/notifications', adminNotificationsRouter);
app.use('/api/admin/security', adminSecurityRouter);
app.use('/api/admin/withdrawals', adminWithdrawalsRouter);
app.use('/api/admin/website-types', adminWebsiteTypesRouter);
app.use('/api/admin/categories', adminCategoriesRouter);
app.use('/api/admin/faq', adminFaqRouter);
app.use('/api/admin/seo-pages', adminSeoPagesRouter);
app.use('/api/admin/dashboard', adminDashboardRouter);
app.use('/api/admin/analytics', adminAnalyticsRouter);
app.use('/api/admin/activity', adminActivityRouter);
app.use('/api/admin/settings', adminSettingsRouter);
app.use('/api/admin/site-settings', adminSiteSettingsRouter);
app.use('/api/admin/scripts', adminScriptsRouter);
app.use('/api/admin/blog', require('./routes/adminBlog'));
app.use('/api/admin/backup', require('./routes/adminBackup'));
// Automation endpoint: bearer token, outside the admin session area.
app.use('/api/backup', require('./routes/backupApi'));
app.use('/api/admin/tracking', require('./routes/adminTracking'));
app.use('/api/admin/landing', adminLandingRouter);
app.use('/api/admin/landing-sections', adminLandingSectionsRouter);
app.use('/api/admin/pending-deployments', adminRecoveryRouter);
app.use('/api/admin/funnel', adminFunnelRouter);
app.use('/api/admin/legal-pages', adminLegalRouter);
// v1.2.11: review moderation (session + CSRF gated inside the router).
app.use('/api/admin/reviews', adminReviewsRouter);
// v1.2.13: promotion campaigns (session + CSRF gated inside the router).
app.use('/api/admin/promotions', adminPromotionsRouter);
// v1.2.15: ad cards (session + CSRF gated inside the router).
app.use('/api/admin/ad-cards', adminAdCardsRouter);
// v1.2.7: admin-only test deployment (no Paystack, forced -test slug, flagged
// is_test). Session + CSRF gated INSIDE its router, session check first --
// see routes/adminTestDeploy.js's header for why that order is load-bearing.
app.use('/api/admin/test-deploy', adminTestDeployRouter);

// v1.1.4 Part B: body-parser (express.json(), used above) forwards a
// request whose body exceeds its configured limit — or whose body isn't
// valid JSON at all — as an error to next(err) rather than responding
// itself. With no error-handling middleware anywhere on this path,
// Express's own default handler took over and sent back a generic HTML
// error page. The admin dashboard's fetch-based forms (admin.js) only
// ever call `await res.json()` on the response; handed an HTML page
// instead, that throws, and — because none of those call sites had a
// surrounding try/catch — the whole save silently failed with no visible
// error at all. This is the OTHER half of the Part B fix: raising the
// limit (above) fixes it for anything under the new 10mb ceiling; this
// handler makes sure anything that's STILL too large (or malformed) gets
// a clear, visible, genuinely-JSON error back instead of a silent no-op.
//
// Deliberately scoped to /api/admin, not a global app-wide error handler —
// that's still a known, separately-tracked gap (see HANDOFF.md's Known
// Gaps: no global Express error-handling middleware, async handlers not
// wrapped to forward rejections to it). Fixing that properly means
// wrapping every async route handler across the whole app, which is a
// much larger, separate piece of work — out of scope for this version's
// six parts. This handler only closes the one specific, newly-relevant
// failure mode Part B's own fix could otherwise reintroduce (a request
// that exceeds even the new 10mb limit, or sends malformed JSON).
app.use('/api/admin', (err, req, res, next) => {
  if (err && err.type === 'encoding.unsupported') {
    return res.status(415).json({ error: 'Compressed request bodies are not accepted.' });
  }
  if (err && err.type === 'entity.too.large') {
    return res.status(413).json({ error: 'Content too large, please reduce it or contact support.' });
  }
  if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError)) {
    return res.status(400).json({ error: 'Malformed request body.' });
  }
  next(err);
});

// Public event beacon (v1.1.0 Part B): not session-gated (fired from
// anonymous client-side JS on every public page — see public/funnel.js),
// rate-limited per IP inside the router instead. CORS: same-origin only,
// same reasoning as /api/build below — there's no legitimate reason
// another origin's JS posts events into this app's funnel data.
app.use('/api/events', cors({ origin: false }));
app.use('/api/events', eventsRouter);

// Public build API: not session-gated (there's no session for a client
// filling out a form), rate-limited per IP inside the router instead.
// CORS: same-origin only, same reasoning as /api/admin above.
app.use('/api/build', cors({ origin: false }));
app.use('/api/build', apiBuildRouter);

app.get('/health', async (req, res) => {
  try {
    const pool = getPool();
    await pool.query('SELECT 1');
    // v1.2.19: the public answer is only ok or error. The version and the
    // detail are not shown to visitors; a failure is explained in the server log.
    res.json({ status: 'ok' });
  } catch (err) {
    console.error(`[HEALTH] DB check failed (app ${APP_VERSION}):`, err.message);
    res.status(500).json({ status: 'error' });
  }
});
// Not wrapped in asyncHandler (see lib/asyncHandler.js, applied everywhere
// else in routes/) -- deliberately audited and left alone, not missed.
// This handler already fully try/catches its own only await (pool.query)
// and always resolves the response in either branch; there is no rejection
// path here that could ever reach an unhandled state in the first place,
// so wrapping it would be inert padding rather than closing a real gap.

// ---- global error-handling middleware (v1.1.6 Part A) ----
// Registered LAST -- after every route, every router mount, and static
// file serving above -- so it's the true final link in the middleware
// chain, exactly as Express requires for a catch-all error handler (an
// (err, req, res, next) => {} signature is only ever invoked via
// next(err), and only reached if nothing before it already sent a
// response).
//
// This closes the reliability gap HANDOFF.md's "Known gaps" section
// flagged as the top priority carried into this version: "No global
// Express error-handling middleware, and async route handlers aren't
// wrapped to forward rejections to it." Both halves are needed together
// and neither is sufficient alone:
//   1. lib/asyncHandler.js wraps every async route handler across every
//      router in routes/ (see that file's own comment) -- this is what
//      actually gets a REJECTED promise from an async handler routed to
//      next(err) at all. Express 4 does this automatically ONLY for a
//      synchronous throw, never for an async rejection.
//   2. This middleware is what actually DOES something useful once an
//      error reaches next(err) -- before this version, an error that
//      somehow got here anyway fell through to Express's own built-in
//      handler, which sends a raw stack trace / file paths to the client.
//
// This is a safety net for the UNHANDLED case only -- it deliberately
// changes nothing about any route that already sends its own explicit
// error response (every zod validation failure across this app's ~90
// routes, adminAuth's login-failure JSON, the /api/admin body-parser
// handler a few lines above this one, etc.) -- none of those call
// next(err), so none of them ever reach this handler; their existing
// behavior is completely untouched.
app.use((err, req, res, next) => {
  // Real error detail (message + stack) is logged server-side ONLY. This
  // is the one and only place that detail is ever written down anywhere
  // for an unhandled error -- neither response branch below includes any
  // of it.
  // v1.2.16.1: a compressed request body is refused by the body readers; answer plainly, no log noise.
  if (err && err.type === 'encoding.unsupported' && !res.headersSent) {
    return res.status(415).json({ error: 'Compressed request bodies are not accepted.' });
  }
  console.error('[UNHANDLED ERROR]', err && err.stack ? err.stack : err);

  // Express itself can only safely finish a response that hasn't been
  // written to yet. If something already streamed part of a response
  // before throwing (rare -- none of this app's own routes do this today,
  // but a future one might), the correct move is to delegate to Express's
  // own built-in handler, which knows how to close out an in-flight
  // response without corrupting it, rather than attempting a second
  // res.status()/res.send() on top of one already in progress.
  if (res.headersSent) {
    return next(err);
  }

  const status = typeof (err && err.status) === 'number' ? err.status
    : typeof (err && err.statusCode) === 'number' ? err.statusCode
    : 500;

  // API/admin-fetch requests get JSON; regular page visits get the HTML
  // error page. Detected via route prefix first (every JSON-speaking
  // surface in this app -- /api/build, /api/admin, /api/events,
  // /api/webhooks -- lives under /api/), falling back to the Accept
  // header for the rare case a non-/api/ request explicitly asks for
  // JSON.
  const wantsJson = req.originalUrl.startsWith('/api/')
    || (req.headers.accept || '').includes('application/json');

  if (wantsJson) {
    return res.status(status).json({ error: 'Something went wrong. Please try again.' });
  }

  res.status(status).type('html').send(renderErrorPageHtml());
});

// Periodic cleanup: sweeps old pending_deployments and funnel_events rows,
// and prunes the matching entries out of the in-memory site-password
// cache. Runs every 15 minutes; only started after initDB() succeeds.
//
// v1.1.0: pending_deployments' deletion threshold moved from "expires_at
// already passed" (rows lived ~1h15m at most) to "expires_at passed more
// than 7 DAYS ago" — see the migration comment in db/init.js for the full
// "why" (pending-deployment recovery). expires_at itself still means
// exactly what it always did (a checkout session is only fresh enough for
// the CLIENT'S OWN browser to complete for 1 hour); what changed is only
// how long the row survives AFTER that for an ADMIN to manually recover it
// via routes/adminRecovery.js. Deliberately kept as two SEPARATE try/catch
// blocks below (was one) so a failure sweeping one table never prevents
// the other from running.
const CLEANUP_INTERVAL_MS = 15 * 60 * 1000;
const PENDING_DEPLOYMENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const FUNNEL_EVENT_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
const PROMOTION_STATS_RETENTION_DAYS = 90;

// Deliberately UNRELATED to the two constants above, despite the similar
// name: this is how long a PLAINTEXT site password sits in the in-memory
// bridge cache (lib/sitePasswordCache.js) between checkout and the
// confirmation email, not how long the DB row survives. It stays at its
// original 1 hour regardless of pending_deployments' new 7-day DB
// retention — a plaintext password has no business sitting in memory for
// a week. One real, accepted consequence: if an admin recovers a payment
// via the new "Check & Deploy" retry button more than ~1 hour after the
// original checkout attempt, this cache entry will already be gone, so
// the confirmation email won't be able to remind the client of a password
// they set. The deployment itself is completely unaffected either way —
// the password gate baked into the deployed page checks against the hash
// stored in pending_deployments.site_password_hash, never against
// anything in this cache.
const SITE_PASSWORD_CACHE_MAX_AGE_MS = 60 * 60 * 1000;

function startCleanupJob() {
  setInterval(async () => {
    const pool = getPool();

    // v1.2.17: expired and idle admin sessions are deleted here, not only
    // when someone presents one.
    try {
      const removed = await cleanupSessions(pool);
      if (removed > 0) console.log(`[CLEANUP] Removed ${removed} expired or idle admin session(s).`);
    } catch (err) {
      console.error('[CLEANUP] Failed to sweep admin sessions:', err.message);
    }

    try {
      const pendingCutoff = new Date(Date.now() - PENDING_DEPLOYMENT_RETENTION_MS);
      const result = await pool.query(
        'DELETE FROM pending_deployments WHERE expires_at < $1 RETURNING reference',
        [pendingCutoff]
      );
      if (result.rowCount > 0) {
        console.log(`[CLEANUP] Removed ${result.rowCount} pending deployment(s) past the 7-day recovery window.`);
      }
    } catch (err) {
      console.error('[CLEANUP] Failed to sweep old pending_deployments:', err.message);
    }

    // v1.2.21: free-deployment requests whose link was never opened.
    try {
      const droppedClaims = await purgeStaleFreeClaims();
      if (droppedClaims > 0) console.log(`[CLEANUP] Removed ${droppedClaims} lapsed free deployment request(s).`);
    } catch (err) {
      console.error('[CLEANUP] Failed to sweep free claims:', err.message);
    }

    // v1.2.23: the email counter keeps 40 days.
    try {
      await purgeOldEmailLog();
    } catch (err) {
      console.error('[CLEANUP] Failed to trim the email log:', err.message);
    }

    // v1.2.19: stored renders past their expiry (default 2 hours) are removed.
    try {
      const removedRenders = await deleteExpiredRenders();
      if (removedRenders > 0) console.log(`[CLEANUP] Removed ${removedRenders} expired stored render(s).`);
    } catch (err) {
      console.error('[CLEANUP] Failed to sweep expired stored renders:', err.message);
    }

    try {
      const funnelCutoff = new Date(Date.now() - FUNNEL_EVENT_RETENTION_MS);
      const funnelResult = await pool.query(
        'DELETE FROM funnel_events WHERE created_at < $1',
        [funnelCutoff]
      );
      if (funnelResult.rowCount > 0) {
        console.log(`[CLEANUP] Pruned ${funnelResult.rowCount} funnel event(s) older than 90 days.`);
      }
    } catch (err) {
      console.error('[CLEANUP] Failed to prune old funnel_events:', err.message);
    }

    // v1.2.13: promotion counts are kept for 90 days, as daily rows.
    try {
      const promoResult = await pool.query(
        `DELETE FROM promotion_stats WHERE day < (NOW() AT TIME ZONE 'UTC')::date - $1::int`,
        [PROMOTION_STATS_RETENTION_DAYS]
      );
      if (promoResult.rowCount > 0) {
        console.log(`[CLEANUP] Pruned ${promoResult.rowCount} promotion stat row(s) older than ${PROMOTION_STATS_RETENTION_DAYS} days.`);
      }
    } catch (err) {
      console.error('[CLEANUP] Failed to prune old promotion_stats:', err.message);
    }

    // v1.2.15: the same 90 days for ad card counts.
    try {
      const adResult = await pool.query(
        `DELETE FROM ad_card_stats WHERE day < (NOW() AT TIME ZONE 'UTC')::date - $1::int`,
        [PROMOTION_STATS_RETENTION_DAYS]
      );
      if (adResult.rowCount > 0) {
        console.log(`[CLEANUP] Pruned ${adResult.rowCount} ad card stat row(s) older than ${PROMOTION_STATS_RETENTION_DAYS} days.`);
      }
    } catch (err) {
      console.error('[CLEANUP] Failed to prune old ad_card_stats:', err.message);
    }

    sitePasswordCache.pruneExpired(SITE_PASSWORD_CACHE_MAX_AGE_MS);
  }, CLEANUP_INTERVAL_MS);
}

// v1.0.6: keeps lib/currency.js's exchange_rates table warm. Runs once at
// boot (fire-and-forget — refreshExchangeRates() already catches and logs
// its own errors, so a slow/failed first fetch never delays or blocks
// server startup) and then every 24h, same pattern as the cleanup job
// above.
const EXCHANGE_RATE_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1000;

function startExchangeRateRefreshJob() {
  refreshExchangeRates().catch(() => {});
  setInterval(() => {
    refreshExchangeRates().catch(() => {});
  }, EXCHANGE_RATE_REFRESH_INTERVAL_MS);
}

// v1.2.11: the single scheduled job for reviews (2-day reminders, 14-day
// link cleanup, 14-day auto-publish). Same in-process interval pattern as the
// jobs above. All state lives in the database, nothing in memory, so it is
// safe across restarts and safe if two runs ever overlap (see
// lib/reviewJobs.js). The first pass runs shortly after boot rather than
// waiting a full interval, so a restart never delays overdue work.
const REVIEW_JOB_INTERVAL_MS = 15 * 60 * 1000;
const REVIEW_JOB_FIRST_RUN_DELAY_MS = 60 * 1000;

// Retries confirmation emails that failed right after a deployment.
function startEmailOutboxJob() {
  const run = () => {
    processEmailOutbox({ notifyAdmin: (p) => notifyAdminAlert({ event: 'email_failed', ...p }) })
      .catch((err) => console.error('[EMAIL OUTBOX] Run failed:', err.message));
  };
  setTimeout(run, 45 * 1000);
  setInterval(run, 5 * 60 * 1000);
}

// Tells the admin when no backup has been made for too long (default 3 days).
function startBackupAlertJob() {
  const run = async () => {
    try {
      const pool = getPool();
      const r = await pool.query(
        `SELECT recovery_public_key <> '' AS has_key, alert_after_days,
                (last_export_at IS NULL OR last_export_at < NOW() - (alert_after_days || ' days')::interval) AS overdue,
                (last_alert_at IS NULL OR last_alert_at < NOW() - interval '24 hours') AS can_alert,
                (SELECT status FROM setup_state WHERE id = 1) AS setup
           FROM backup_config WHERE id = 1`
      );
      const row = r.rows[0];
      if (!row || !row.has_key || !row.overdue || !row.can_alert || row.setup === 'pending') return;
      await pool.query('UPDATE backup_config SET last_alert_at = NOW() WHERE id = 1');
      await notifyAdminAlert({ event: 'backup_overdue', title: 'No recent HeartCode backup', message: `No successful backup in the last ${row.alert_after_days} day(s). Check your backup automation or download one from the Backup page.` });
    } catch (err) { console.error('[BACKUP] Alert check failed:', err.message); }
  };
  setTimeout(run, 2 * 60 * 1000);
  setInterval(run, 6 * 60 * 60 * 1000);
}

function startReviewJob() {
  const run = () => { runReviewMaintenance().catch((err) => console.error('[REVIEWS] Maintenance run failed:', err.message)); };
  setTimeout(run, REVIEW_JOB_FIRST_RUN_DELAY_MS);
  setInterval(run, REVIEW_JOB_INTERVAL_MS);
}

// v1.2.18: settles withdrawals whose state is unclear (pending, unknown or
// waiting for a Paystack code for too long) by looking them up with Paystack by
// reference. It only reads from Paystack and never sends money.
const WITHDRAWAL_RECONCILE_INTERVAL_MS = 2 * 60 * 1000;
function startWithdrawalReconcileJob() {
  const run = () => {
    withdrawalsLib.reconcile(getPool()).then((r) => {
      if (r.fixed > 0) console.log(`[WITHDRAWALS] Reconcile settled ${r.fixed} of ${r.checked} checked withdrawal(s).`);
    }).catch((err) => console.error('[WITHDRAWALS] Reconcile run failed:', err.message));
  };
  setTimeout(run, 30 * 1000);
  setInterval(run, WITHDRAWAL_RECONCILE_INTERVAL_MS);
}

async function start() {
  try {
    await initDB();
  } catch (err) {
    console.error('[SERVER] Database init failed — exiting so we don\'t serve traffic against a broken DB.');
    process.exit(1);
  }

  // v1.1.1 Part C: must run AFTER initDB() (needs the email_providers
  // table to exist) and BEFORE the server starts accepting traffic — see
  // lib/emailProvider.js's own doc comment for exactly what this does and
  // why it never throws.
  await seedEmailProviderFromEnvIfNeeded();

  // v1.2.17: security setup. None of this can stop the app from starting.
  let twoStepOn = false;
  try {
    const pool = getPool();
    await adminSecurityLib.applyEmergencySwitchAtStartup(pool);
    twoStepOn = await adminSecurityLib.isTwoStepActive(pool);
    const removed = await cleanupSessions(pool);
    if (removed > 0) console.log(`[CLEANUP] Removed ${removed} expired or idle admin session(s) at startup.`);
  } catch (err) {
    console.error('[SECURITY] Startup security checks hit a problem (the app keeps starting):', err.message);
  }
  // v1.2.19: names the website types whose active template puts a customer
  // placeholder inside a script block or an on... attribute, where escaping
  // alone cannot protect. Names only, never values. Never stops startup.
  try {
    const tpl = await getPool().query(
      `SELECT wt.slug, t.html_content FROM templates t
       JOIN website_types wt ON wt.id = t.website_type_id
       WHERE t.is_active = true AND wt.is_active = true`
    );
    for (const row of tpl.rows) {
      const hits = findUnsafePlaceholders(row.html_content);
      if (hits.length > 0) {
        console.warn(`[SECURITY] Template for "${row.slug}" puts customer fields inside script or event code: ${hits.map((h) => `{{${h.key}}} in ${h.where}`).join(', ')}. Escaping cannot fully protect those places, so move the value into the page text or a data- attribute.`);
      }
    }
  } catch (err) {
    console.error('[SECURITY] Could not check templates for script placeholders:', err.message);
  }
  try {
    logStartupWarnings(twoStepOn);
    const ipProblems = clientIpConfig.describeConfigProblems();
    ipProblems.forEach((line) => console.warn(`[SECURITY] ${line}`));
    const ipInfo = clientIpConfig.describeConfig();
    console.log(`[SECURITY] Visitor address: Cloudflare header mode "${ipInfo.mode}", ${ipInfo.rangeCount} Cloudflare ranges (${ipInfo.rangesFrom}).`);
  } catch (err) {
    console.error('[SECURITY] Could not print startup warnings:', err.message);
  }
  checkConfig().forEach((line) => console.warn(`[CONFIG] ${line}`));
  loginThrottle.startThrottleSweep((payload) => notifyAdminAlert(payload));

  startCleanupJob();
  startExchangeRateRefreshJob();
  startReviewJob();
  startEmailOutboxJob();
  startBackupAlertJob();
  startWithdrawalReconcileJob();

  app.listen(PORT, () => {
    console.log(`[SERVER] Node.js ${process.version}`);
    console.log(`[SERVER] HeartCode listening on port ${PORT}`);
  });
}

start();
