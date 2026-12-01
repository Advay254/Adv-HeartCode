'use strict';

// /sitemap.xml (and /sitemap-N.xml when it grows), /robots.txt, /llms.txt and
// /llms-full.txt. All four are generated from the live database and from the
// configured public base URL (PUBLIC_BASE_URL), never from a raw Host header,
// so a wrong or spoofed Host header can never put another domain into them.
//
// The sitemap lists only public, indexable pages, each with a real <lastmod>.
// It leaves out changefreq and priority: Google ignores both. The result is
// kept in memory for 10 minutes and cleared whenever an admin saves anything.
// robots.txt is a courtesy for well-behaved crawlers, never a security
// control: private pages are protected by authentication and noindex headers.

const { asyncHandler } = require('../lib/asyncHandler');
const { getPool } = require('../db/init');
const { registerInvalidator } = require('../lib/publicCache');
const { excerptOf } = require('../lib/blog');

const TTL_MS = 10 * 60 * 1000;
const URLS_PER_SITEMAP = 45000; // the protocol allows 50,000
let cache = null; // { at, base, urls }
registerInvalidator(() => { cache = null; });

const esc = (s) => String(s == null ? '' : s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
const day = (d) => (d ? new Date(d).toISOString().slice(0, 10) : null);

async function collectUrls(base, siteSettings) {
  const db = getPool();
  const [types, cats, seo, posts, tags, legal] = await Promise.all([
    db.query('SELECT slug, updated_at FROM website_types WHERE is_active = true AND NOT is_deleted_placeholder ORDER BY display_order, id'),
    db.query('SELECT slug, created_at FROM website_categories WHERE is_active = true ORDER BY display_order, id'),
    db.query(`SELECT sp.slug, COALESCE(MAX(c.created_at), sp.created_at) AS lastmod
                FROM seo_pages sp LEFT JOIN seo_page_content c ON c.seo_page_id = sp.id AND c.is_active
               WHERE sp.is_active = true GROUP BY sp.id ORDER BY sp.slug`),
    db.query("SELECT slug, updated_at FROM blog_posts WHERE status = 'published' AND published_at <= NOW() AND NOT noindex ORDER BY published_at DESC"),
    db.query("SELECT t AS tag, MAX(p.updated_at) AS lastmod FROM blog_posts p, unnest(p.tags) t WHERE p.status = 'published' AND p.published_at <= NOW() AND NOT p.noindex GROUP BY t ORDER BY t"),
    db.query("SELECT page_key, MAX(created_at) AS lastmod FROM legal_pages WHERE is_active = true GROUP BY page_key")
  ]);
  const legalMod = Object.fromEntries(legal.rows.map((r) => [r.page_key, day(r.lastmod)]));
  const newest = (rows, col) => rows.reduce((m, r) => (r[col] && (!m || new Date(r[col]) > new Date(m)) ? r[col] : m), null);

  const urls = [
    { loc: `${base}/`, lastmod: day(newest(types.rows, 'updated_at')) },
    { loc: `${base}/explore`, lastmod: day(newest(types.rows, 'updated_at')) },
    ...cats.rows.map((c) => ({ loc: `${base}/explore/${c.slug}`, lastmod: day(c.created_at) })),
    ...types.rows.map((t) => ({ loc: `${base}/build/${t.slug}`, lastmod: day(t.updated_at) })),
    ...seo.rows.map((p) => ({ loc: `${base}/${p.slug}`, lastmod: day(p.lastmod) })),
    ...(posts.rowCount ? [{ loc: `${base}/blog`, lastmod: day(newest(posts.rows, 'updated_at')) }] : []),
    ...posts.rows.map((p) => ({ loc: `${base}/blog/${p.slug}`, lastmod: day(p.updated_at) })),
    ...tags.rows.map((t) => ({ loc: `${base}/blog/tag/${t.tag}`, lastmod: day(t.lastmod) })),
    ...(siteSettings && siteSettings.testimonials_page_enabled === 'true' ? [{ loc: `${base}/testimonials`, lastmod: null }] : []),
    { loc: `${base}/privacy-policy`, lastmod: legalMod.privacy_policy || null },
    { loc: `${base}/terms`, lastmod: legalMod.terms || null },
    { loc: `${base}/cookie-policy`, lastmod: legalMod.cookie_policy || null }
  ];
  return urls;
}

async function getUrls(base, siteSettings) {
  if (cache && cache.base === base && Date.now() - cache.at < TTL_MS) return cache.urls;
  const urls = await collectUrls(base, siteSettings);
  cache = { at: Date.now(), base, urls };
  return urls;
}

const urlset = (urls) => `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.map((u) => `  <url><loc>${esc(u.loc)}</loc>${u.lastmod ? `<lastmod>${u.lastmod}</lastmod>` : ''}</url>`).join('\n')}\n</urlset>`;

function register(router) {
  router.get('/sitemap.xml', asyncHandler(async (req, res) => {
    const base = res.locals.baseUrl;
    const urls = await getUrls(base, res.locals.siteSettings);
    res.set('Cache-Control', 'public, max-age=600');
    res.type('application/xml');
    if (urls.length <= URLS_PER_SITEMAP) return res.send(urlset(urls));
    const parts = Math.ceil(urls.length / URLS_PER_SITEMAP);
    const index = Array.from({ length: parts }, (_, i) => `  <sitemap><loc>${esc(`${base}/sitemap-${i + 1}.xml`)}</loc></sitemap>`).join('\n');
    return res.send(`<?xml version="1.0" encoding="UTF-8"?>\n<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${index}\n</sitemapindex>`);
  }));

  router.get(/^\/sitemap-(\d+)\.xml$/, asyncHandler(async (req, res, next) => {
    const n = Number(req.params[0]);
    const urls = await getUrls(res.locals.baseUrl, res.locals.siteSettings);
    const slice = urls.slice((n - 1) * URLS_PER_SITEMAP, n * URLS_PER_SITEMAP);
    if (n < 1 || slice.length === 0) return next();
    res.set('Cache-Control', 'public, max-age=600');
    return res.type('application/xml').send(urlset(slice));
  }));

  router.get('/robots.txt', (req, res) => {
    const base = res.locals.baseUrl;
    // Pages that are public in the sense of "no login" but carry a token, a
    // payment reference or a private preview. Not a security measure.
    const rules = [
      'Allow: /',
      'Disallow: /api/',
      'Disallow: /build/*/preview',
      'Disallow: /build/*/checkout',
      'Disallow: /free/verify/',
      'Disallow: /resend-details',
      'Disallow: /review/',
      'Disallow: /go/',
      'Disallow: /embed/'
    ];
    const bots = [
      ['*'],
      ['GPTBot', 'OAI-SearchBot', 'ChatGPT-User'],
      ['ClaudeBot', 'Claude-SearchBot', 'Claude-User'],
      ['PerplexityBot', 'Perplexity-User'],
      ['Google-Extended'], ['Applebot-Extended'], ['Amazonbot'], ['Meta-ExternalAgent']
    ];
    const lines = [];
    bots.forEach((group) => { group.forEach((b) => lines.push(`User-agent: ${b}`)); lines.push(...rules, ''); });
    lines.push(`Sitemap: ${base}/sitemap.xml`);
    res.set('Cache-Control', 'public, max-age=3600');
    res.type('text/plain').send(lines.join('\n'));
  });

  async function llmsBody(res, full) {
    const base = res.locals.baseUrl;
    const site = res.locals.siteSettings;
    const db = getPool();
    const [types, seo, posts, faq] = await Promise.all([
      db.query('SELECT name, slug, description FROM website_types WHERE is_active = true AND NOT is_deleted_placeholder ORDER BY display_order, id'),
      db.query('SELECT slug, page_title, meta_description FROM seo_pages WHERE is_active = true ORDER BY slug'),
      db.query(`SELECT slug, title, excerpt, content_text FROM blog_posts WHERE status = 'published' AND published_at <= NOW() AND NOT noindex ORDER BY published_at DESC LIMIT ${full ? 50 : 15}`),
      full ? db.query('SELECT question, answer FROM faq_entries WHERE is_active = true ORDER BY display_order, id') : Promise.resolve({ rows: [] })
    ]);
    const L = [`# ${site.site_title}`, '', `> ${site.meta_description || ''}`, '',
      `${site.site_title} is a website builder for personal gifts and occasions. A visitor picks a website type, fills in a short form, previews the result and has it published at its own address.`, ''];
    L.push('## Pages', '', `- [Home](${base}/): what it is and how it works`, `- [Browse website types](${base}/explore): every website type available`);
    if (posts.rowCount) L.push(`- [Blog](${base}/blog): articles and guides`);
    L.push(`- [Privacy policy](${base}/privacy-policy)`, `- [Terms](${base}/terms)`, '');
    if (types.rowCount) {
      L.push('## Website types', '');
      types.rows.forEach((t) => L.push(`- [${t.name}](${base}/build/${t.slug}): ${(t.description || '').replace(/\s+/g, ' ')}`));
      L.push('');
    }
    if (seo.rowCount) {
      L.push('## Guides', '');
      seo.rows.forEach((p) => L.push(`- [${p.page_title}](${base}/${p.slug})${p.meta_description ? `: ${p.meta_description}` : ''}`));
      L.push('');
    }
    if (posts.rowCount) {
      L.push('## Recent articles', '');
      posts.rows.forEach((p) => L.push(`- [${p.title}](${base}/blog/${p.slug}): ${excerptOf(p)}`));
      L.push('');
    }
    if (full && faq.rowCount) {
      L.push('## Frequently asked questions', '');
      faq.rows.forEach((f) => L.push(`### ${f.question}`, '', f.answer.replace(/\s+/g, ' '), ''));
    }
    return L.join('\n');
  }

  router.get('/llms.txt', asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'public, max-age=3600');
    res.type('text/plain').send(await llmsBody(res, false));
  }));
  router.get('/llms-full.txt', asyncHandler(async (req, res) => {
    res.set('Cache-Control', 'public, max-age=3600');
    res.type('text/plain').send(await llmsBody(res, true));
  }));
}

module.exports = { register };
