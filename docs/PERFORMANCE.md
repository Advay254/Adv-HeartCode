# Performance rules

How the public site stays fast on a slow phone, and the rules that keep it that way.

## What was changed in 1.3.0

- **Fonts are self-hosted** (`public/fonts/*.woff2`, Latin subset) with `font-display: swap` and metric-matched fallbacks. The old Google Fonts `@import` blocked rendering behind a second stylesheet. The landing page preloads only the two Poppins files it needs for the first paint.
- **Images are WebP** in two sizes (`-sm` 480 px, `-lg` up to 800 px), with `srcset`, `sizes`, real `width` and `height` and `decoding="async"`. The hero image is `loading="eager"` with `fetchpriority="high"` and a matching preload. Re-create them with `node scripts/optimize-landing-images.js` after changing a PNG in `public/images/landing/`.
- **Content is visible by default.** The scroll reveal only hides a section while it waits to animate, and only when the one-line script in `views/partials/public-head.ejs` has added the `js` class to `<html>`. If `site-interactions.js` has not run after 4 seconds, the `reveal-all` class shows everything. **Rule: never put `data-reveal` on anything above the fold** (the hero, the nav).
- **Compression** (gzip) for HTML, CSS, JS, JSON and SVG. WebP and WOFF2 are already compressed and are skipped.
- **Caching headers.** Fonts and images: one year, immutable (to replace one, upload it under a new name). CSS and JS are requested as `/file.css?v=<hash>` (see `lib/assetVersion.js`) and cached for a year; the hash changes when the file does.
- **Micro cache for public HTML** (`lib/publicCache.js`): the landing page, `/explore`, category pages, SEO pages and the blog are kept in memory for 60 seconds, keyed by path plus the visitor's country and currency. It is cleared automatically after any successful admin save. If a re-render fails or takes over 3 seconds, the last good copy (up to an hour old) is served, so a slow or unavailable database does not take the public pages down. Bounded to 300 pages and 24 MB. Responses carry `X-Cache: HIT | MISS | STALE`.
- **Price pages and CDNs.** Pages that show prices vary by country, so they are sent as `private` and a CDN will not share one copy. If you set up a Cloudflare cache rule whose key includes the visitor country, set `CDN_CACHE_PRICE_PAGES=true` to send `s-maxage` for them.

## Database connection limits

`DB_POOL_MAX` (default 10), `DB_IDLE_TIMEOUT_MS`, `DB_CONNECT_TIMEOUT_MS`, `DB_STATEMENT_TIMEOUT_MS` (default 45000). Behind a transaction pooler (port 6543 or a host containing "pooler") only the client-side timeout is used, because such poolers can reject server startup parameters.

## Checking it yourself

1. Lighthouse (mobile preset, throttled) on `/`, `/explore` and a blog post. Compare LCP and CLS with the numbers before this version.
2. Turn JavaScript off in the browser: the whole landing page must still be readable.
3. `curl -sI -H 'Accept-Encoding: gzip' https://your-site/` shows `Content-Encoding: gzip`; request `/` twice and the second answer shows `X-Cache: HIT`.

These were not measured in the delivery environment (no browser or production network there), so run step 1 on your real host.
