# 1.3.0

## Added
- FREE label wherever a price is shown for a $0 type (`lib/priceLabel.js`).
- Faster public site: self-hosted fonts, WebP images, compression, caching, micro cache (see `docs/PERFORMANCE.md`).
- Row Level Security on every table in the `public` schema, re-applied at each boot, with a startup warning if anything is still exposed.
- Payment finalisation no longer holds a database connection while it calls Paystack and the hosting service. A claim ("lease") on the pending row keeps two callers from deploying twice; a crash lets the claim lapse by itself.
- Timeouts on every outbound call (`lib/http.js`), a daily AI call cap (`AI_DAILY_CALL_CAP`), `Retry-After` on every 429, retries of failed confirmation emails (`email_outbox`), PBKDF2 for the optional site password, a malformed cookie can no longer crash a request, JSON-LD is escaped, config check at startup.
- SEO: canonical URLs, Open Graph and Twitter tags, theme colour, base URL from `PUBLIC_BASE_URL`, a sitemap with real `lastmod` values, `robots.txt`, `llms.txt`, `llms-full.txt`, a 404 page that helps people recover.
- Blog (`/blog`, admin page "Blog"), Tracking Pixels page with consent, Backup and restore page.

## New environment variables (all optional)
`PUBLIC_BASE_URL` (strongly recommended in production), `DB_POOL_MAX`, `DB_IDLE_TIMEOUT_MS`, `DB_CONNECT_TIMEOUT_MS`, `DB_STATEMENT_TIMEOUT_MS`, `HTTP_TIMEOUT_MS`, `AI_TIMEOUT_MS`, `AI_DAILY_CALL_CAP`, `FINALIZE_LEASE_SECONDS`, `PUBLIC_CACHE_FRESH_MS`, `CDN_CACHE_PRICE_PAGES`, `BACKUP_MAX_BYTES`, `BACKUP_MAX_MS`, `BACKUP_MAX_UPLOAD_MB`.

## Upgrading
1. `npm install` (new packages: compression, marked, sanitize-html, archiver, unzipper; fonts and images are committed).
2. Deploy. The schema migrates itself on boot. An existing live site is marked as already set up, so nobody is asked the first-run question. A brand new empty database asks "Fresh start or restore?" on the first admin page.
3. Supabase: RLS is switched on automatically. The app connects as the table owner, which is not affected. Check with `select tablename, rowsecurity from pg_tables where schemaname = 'public';`.
4. Set `PUBLIC_BASE_URL`. Create the recovery key on the Backup page and store it safely.
5. Remove the unused duplicates `routes/publicUrl.js` and `routes/reservedSlugs.js` (nothing imported them; the live copies are in `lib/`).

## Known limits
- The in-memory rate limiters and the micro cache are per process. With several instances each keeps its own counters.
- The site password is a basic deterrent for casual visitors, not access control: the page is still sent to the browser.
