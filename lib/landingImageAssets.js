// v1.1.3: static image assets bundled with the Skilline-styled landing
// page redesign. Per the build brief, these are committed files, NEVER
// admin-editable (no `image_url`/upload field anywhere in
// lib/landingSectionTypes.js's schemas) — an `image_asset_key` stored on
// a `split_image_text` / `cta_image_cards` / `bullet_list` row's content
// is just a lookup into this fixed map, resolved at render time.
//
// Every key here is set ONLY by the v1.1.3 seed migration (db/init.js),
// for the specific section instances that came from the original
// Skilline template. Sections the admin creates fresh through the
// "Add section" flow have no way to pick an image this version (see
// routes/adminLandingSections.js / views/admin/landing-sections.ejs —
// there is deliberately no image-picker UI), so their `image_asset_key`
// stays '' and getLandingImageAsset() below returns null for them.
// views/partials/landing-sections/*.ejs render a neutral placeholder
// panel (matching the pattern the old landing.ejs hero placeholder used)
// rather than a broken <img> in that case — see each partial's own
// comment.
//
// img/company/* (fake trusted-by logos) and the four images used
// exclusively by the dropped "Latest News" section
// (laptop-news/children-laptop/girl-laptop/cat-laptop.png) were
// deliberately never copied into public/images/landing/ at all — see
// this version's delivery notes. img/hero.png was ALSO excluded: it's
// unreferenced dead weight in the original template itself (the actual
// hero image the template renders is girl.png, not hero.png) — same
// "don't ship unused images" reasoning as the company-logo exclusion,
// just for a file that isn't part of an explicitly-dropped section.
const LANDING_IMAGE_ASSETS = {
  // split_image_text instances
  'teacher-explaining': '/images/landing/teacher-explaining.png',
  'girl-with-books': '/images/landing/girl-with-books.png',
  'true-false': '/images/landing/true-false.png',
  'gradebook': '/images/landing/gradebook.png',
  'discussion': '/images/landing/discussion.png',
  'integrations': '/images/landing/integrations.png',
  // cta_image_cards instances
  'for-instructors': '/images/landing/for-instructors.png',
  'for-students': '/images/landing/for-students.png',
  // bullet_list instance
  'vcall': '/images/landing/vcall.png'
};

// hero and testimonials each have exactly one real-world instance and,
// like the build brief specifies for hero, their image is hardcoded
// directly into that section type's own partial — never looked up by key
// at all, and never part of a section's `content` JSON. Exported here too
// just so every static landing image path lives in one file, not because
// any lookup happens through this map for these two.
const HERO_IMAGE_PATH = '/images/landing/hero-girl.png';
const HERO_DECORATIVE_PATHS = {
  calendar: '/images/landing/hero-calendar.svg',
  congrat: '/images/landing/hero-congrat.svg',
  uxClass: '/images/landing/hero-ux-class.svg'
};
const TESTIMONIALS_IMAGE_PATH = '/images/landing/testimonials.png';

/**
 * Resolves an `image_asset_key` to its static path, or null if the key is
 * empty/unrecognized (e.g. an admin-created section with no image, or
 * stale/hand-edited data) — callers render a placeholder rather than a
 * broken <img> in that case.
 */
function getLandingImageAsset(key) {
  if (!key) return null;
  return LANDING_IMAGE_ASSETS[key] || null;
}

// Responsive WebP variants made by scripts/optimize-landing-images.js.
// `w`/`h` are the intrinsic size of the PNG source; `lw` is the pixel width of
// the "-lg" file (never upscaled, 800 at most). The 480 wide "-sm" file is
// always 480. Width and height attributes on every <img> stop layout shift.
const LANDING_IMAGE_SETS = {
  'hero-girl': { w: 774, h: 990, lw: 774 },
  'teacher-explaining': { w: 705, h: 472, lw: 705 },
  'girl-with-books': { w: 682, h: 611, lw: 682 },
  'true-false': { w: 670, h: 724, lw: 670 },
  'gradebook': { w: 881, h: 624, lw: 800 },
  'discussion': { w: 761, h: 565, lw: 761 },
  'integrations': { w: 534, h: 459, lw: 534 },
  'for-instructors': { w: 600, h: 400, lw: 600 },
  'for-students': { w: 600, h: 400, lw: 600 },
  'vcall': { w: 956, h: 582, lw: 800 },
  'testimonials': { w: 784, h: 885, lw: 784 }
};

/**
 * Returns { src, srcset, width, height } for a bundled landing image (by its
 * asset key), or null when the key is unknown. `src` is the larger WebP, so a
 * browser without srcset support still gets a good picture.
 */
function getLandingImageSet(key) {
  const set = key && LANDING_IMAGE_SETS[key];
  if (!set) return null;
  return {
    src: `/images/landing/${key}-lg.webp`,
    srcset: `/images/landing/${key}-sm.webp 480w, /images/landing/${key}-lg.webp ${set.lw}w`,
    width: set.w,
    height: set.h
  };
}

module.exports = {
  getLandingImageSet,
  LANDING_IMAGE_SETS,
  LANDING_IMAGE_ASSETS,
  HERO_IMAGE_PATH,
  HERO_DECORATIVE_PATHS,
  TESTIMONIALS_IMAGE_PATH,
  getLandingImageAsset
};
