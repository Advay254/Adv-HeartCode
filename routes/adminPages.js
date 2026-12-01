const express = require('express');
const helmet = require('helmet');
const { asyncHandler } = require('../lib/asyncHandler');
const { getPool } = require('../db/init');
const { deriveCsrfToken } = require('../lib/auth');
const { requireAdminSession, getSessionCookie } = require('../middleware/requireAdminSession');
const { INTERNAL_ADMIN_PREFIX } = require('../middleware/adminSlug');
const { CATEGORY_ICON_NAMES, ALL_ICON_NAMES } = require('../lib/icons');
const { SECTION_TYPES, DEFAULT_CONTENT, ACCENT_COLOR_NAMES } = require('../lib/landingSectionTypes');
const { countPendingReviews } = require('../lib/reviews');
const { getSiteSettings } = require('../lib/siteSettings');
const { getSetupStatus } = require('../lib/setupState');

const router = express.Router();

router.use(requireAdminSession);

// Every dashboard page needs the current slug (to build nav links) and a
// CSRF token (to embed in the page for state-changing fetch calls) — set
// once here via res.locals rather than repeating it in every route.
// iconNames (v1.0.7) is here for the same reason: only the website-types
// views actually use it (the icon picker), but setting it once for every
// admin page is simpler and safer than remembering to pass it at each of
// the two specific routes that need it, and lib/icons.js's
// CATEGORY_ICON_NAMES stays the single source of truth either way.
// stepIconNames (v1.0.8) is the broader ALL_ICON_NAMES set, for the
// Landing Page admin's step icon picker — matches exactly what
// routes/adminLanding.js's own STEP_ICON_NAMES validates against.
router.use((req, res, next) => {
  res.locals.slug = process.env.ADMIN_PATH_SLUG;
  res.locals.csrfToken = deriveCsrfToken(getSessionCookie(req), process.env.SESSION_SECRET);
  res.locals.iconNames = CATEGORY_ICON_NAMES;
  res.locals.stepIconNames = ALL_ICON_NAMES;
  // v1.1.3: only the new Landing Sections page uses these, but set once
  // here for the same reason iconNames/stepIconNames are — one place to
  // keep in sync with lib/landingSectionTypes.js rather than remembering
  // it at just that one route.
  res.locals.landingSectionTypes = SECTION_TYPES;
  res.locals.landingSectionDefaults = DEFAULT_CONTENT;
  res.locals.landingAccentColors = ACCENT_COLOR_NAMES;
  next();
});

// v1.2.11: pending review count for the nav badge (every admin page) and the
// dashboard overview card. A failure here must never stop an admin page from
// rendering, so it falls back to 0.
router.use(asyncHandler(async (req, res, next) => {
  try {
    res.locals.pendingReviewCount = await countPendingReviews();
  } catch (err) {
    console.error('[REVIEWS] Could not load the pending review count:', err.message);
    res.locals.pendingReviewCount = 0;
  }
  next();
}));

// First-run question (see views/partials/nav.ejs): shown on every admin page
// while the install is still waiting for its owner's choice.
router.use(asyncHandler(async (req, res, next) => {
  res.locals.setupPending = (await getSetupStatus()) === 'pending';
  next();
}));

router.get(`${INTERNAL_ADMIN_PREFIX}/`, (req, res) => {
  res.render('admin/overview');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/payments`, (req, res) => {
  res.render('admin/paystack');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/backup`, (req, res) => {
  res.render('admin/backup');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/tracking`, (req, res) => {
  res.render('admin/tracking');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/blog`, (req, res) => {
  res.render('admin/blog');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/free`, (req, res) => {
  res.render('admin/free');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/coupons`, (req, res) => {
  res.render('admin/coupons');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/hosting`, (req, res) => {
  res.render('admin/hosting');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/ai-provider`, (req, res) => {
  res.render('admin/ai-providers');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/email-providers`, (req, res) => {
  res.render('admin/email-providers');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/notifications`, (req, res) => {
  res.render('admin/notifications');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/website-types`, (req, res) => {
  res.render('admin/website-types/index');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/website-types/:id`, asyncHandler(async (req, res) => {
  const pool = getPool();
  const result = await pool.query('SELECT * FROM website_types WHERE id = $1 AND is_deleted_placeholder = false', [req.params.id]);
  if (result.rowCount === 0) {
    return res.status(404).send('Website type not found');
  }
  // v1.1.4 Part D: the Details tab's category dropdown needs the full
  // category list up front (client-fetched data would work too, but this
  // page already renders websiteType server-side, so fetching categories
  // the same way avoids an extra round trip before the dropdown can
  // render with the right option pre-selected).
  const categoriesResult = await pool.query(
    'SELECT id, name FROM website_categories ORDER BY display_order ASC, id ASC'
  );
  res.render('admin/website-types/detail', {
    websiteType: result.rows[0],
    categories: categoriesResult.rows
  });
}));

// v1.2.7: Test Deploy page. Looked up by slug (matches the "Test Deploy"
// link on the types list, which already has the slug) rather than id, and
// deliberately has NO is_active filter — testing an inactive/in-progress
// type is a primary reason this page exists.
router.get(`${INTERNAL_ADMIN_PREFIX}/test-deploy/:slug`, asyncHandler(async (req, res) => {
  const pool = getPool();
  const typeResult = await pool.query('SELECT * FROM website_types WHERE slug = $1 AND is_deleted_placeholder = false', [req.params.slug]);
  if (typeResult.rowCount === 0) {
    return res.status(404).send('Website type not found');
  }
  const websiteType = typeResult.rows[0];
  const fieldsResult = await pool.query(
    'SELECT * FROM template_fields WHERE website_type_id = $1 ORDER BY display_order ASC, id ASC',
    [websiteType.id]
  );
  const activeTemplate = await pool.query(
    'SELECT version FROM templates WHERE website_type_id = $1 AND is_active = true LIMIT 1',
    [websiteType.id]
  );
  res.render('admin/test-deploy', {
    websiteType: {
      id: websiteType.id,
      slug: websiteType.slug,
      name: websiteType.name,
      isActive: websiteType.is_active,
      hasActiveTemplate: activeTemplate.rowCount > 0
    },
    fields: fieldsResult.rows.map(f => ({
      fieldKey: f.field_key,
      fieldLabel: f.field_label,
      fieldType: f.field_type,
      placeholderText: f.placeholder_text,
      isRequired: f.is_required,
      dropdownOptions: f.dropdown_options
    }))
  });
}));

router.get(`${INTERNAL_ADMIN_PREFIX}/categories`, (req, res) => {
  res.render('admin/categories');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/faq`, (req, res) => {
  res.render('admin/faq');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/seo-pages`, asyncHandler(async (req, res) => {
  const pool = getPool();
  // Same reasoning as the website-types detail route just above: this
  // page already server-renders, so fetching the target-type dropdown's
  // options here avoids a separate client round trip before it can show
  // the right one pre-selected on edit.
  const typesResult = await pool.query(
    'SELECT id, name FROM website_types WHERE is_deleted_placeholder = false ORDER BY display_order ASC, id ASC'
  );
  res.render('admin/seo-pages', { websiteTypes: typesResult.rows });
}));

router.get(`${INTERNAL_ADMIN_PREFIX}/submissions`, (req, res) => {
  res.render('admin/submissions');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/activity`, (req, res) => {
  res.render('admin/activity');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/reviews`, (req, res) => {
  res.render('admin/reviews');
});

// v1.2.13: Promotion page. The admin chrome shows the site's own name, read
// from site settings, so this page never hardcodes it.
router.get(`${INTERNAL_ADMIN_PREFIX}/promotion`, asyncHandler(async (req, res) => {
  const settings = await getSiteSettings();
  res.render('admin/promotion', { siteTitle: settings.site_title || '' });
}));

// v1.2.15: Ad Cards page. Its preview shows the media straight from the link
// the admin pastes, so this one page also allows images and video from any
// https address. Every other directive stays exactly as strict as the rest of
// the admin (scripts only from this site, no framing).
const adCardsPageCsp = helmet.contentSecurityPolicy({
  directives: {
    ...helmet.contentSecurityPolicy.getDefaultDirectives(),
    'frame-ancestors': ["'none'"],
    'img-src': ["'self'", 'data:', 'https:'],
    'media-src': ["'self'", 'https:']
  }
});

router.get(`${INTERNAL_ADMIN_PREFIX}/ad-cards`, adCardsPageCsp, asyncHandler(async (req, res) => {
  const settings = await getSiteSettings();
  res.render('admin/ad-cards', { siteTitle: settings.site_title || '' });
}));

router.get(`${INTERNAL_ADMIN_PREFIX}/recovery`, (req, res) => {
  res.render('admin/recovery');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/funnel`, (req, res) => {
  res.render('admin/funnel');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/withdrawals`, (req, res) => {
  res.render('admin/withdrawals');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/security`, (req, res) => {
  res.render('admin/security');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/site-settings`, (req, res) => {
  res.render('admin/site-settings');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/landing-page`, (req, res) => {
  res.render('admin/landing-page');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/landing-sections`, (req, res) => {
  // v1.2.2 Part C: the page selector is Home-only now -- SEO pages no
  // longer have a landing_sections section list at all (see
  // routes/adminSeoPages.js's content sub-routes and routes/public.js's
  // GET /:seoSlug), so the seo_pages query this route used to run just
  // to populate that selector's extra options is gone along with them.
  res.render('admin/landing-sections');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/scripts`, (req, res) => {
  res.render('admin/scripts');
});

router.get(`${INTERNAL_ADMIN_PREFIX}/legal-pages`, (req, res) => {
  res.render('admin/legal-pages');
});

module.exports = router;
