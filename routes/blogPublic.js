'use strict';

// Public blog: /blog, /blog/page/N, /blog/tag/TAG, /blog/feed.xml, /blog/SLUG.
// Registered on the public router in routes/public.js BEFORE the catch-all
// /:seoSlug route, so these paths are never mistaken for an SEO page.
// Only published posts are ever shown here. Drafts exist only in the admin.

const { asyncHandler } = require('../lib/asyncHandler');
const { getPool } = require('../db/init');
const { cached } = require('../lib/publicCache');
const { renderPost, excerptOf, normalizeTag, POSTS_PER_PAGE } = require('../lib/blog');

const PUBLISHED = "status = 'published' AND published_at <= NOW()";
const LIST_COLUMNS = 'id, slug, title, excerpt, content_text, cover_image_url, cover_image_alt, author_name, tags, published_at, updated_at, noindex';

function xmlEscape(s) {
  return String(s == null ? '' : s).replace(/[<>&"']/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' }[c]));
}

function card(p) {
  return {
    slug: p.slug, title: p.title, excerpt: excerptOf(p), coverImageUrl: p.cover_image_url, coverImageAlt: p.cover_image_alt || '',
    tags: p.tags || [], publishedAt: p.published_at,
    readingMinutes: Math.max(1, Math.round(((p.content_text || '').split(/\s+/).length) / 220))
  };
}

function register(router) {
  const pageCache = (handler) => cached(handler);

  async function renderIndex(req, res, { page, tag }) {
    const db = getPool();
    const where = tag ? `${PUBLISHED} AND $1 = ANY(tags)` : PUBLISHED;
    const params = tag ? [tag] : [];
    const total = Number((await db.query(`SELECT COUNT(*)::int AS n FROM blog_posts WHERE ${where}`, params)).rows[0].n);
    const pages = Math.max(1, Math.ceil(total / POSTS_PER_PAGE));
    if (page > pages || (tag && total === 0)) {
      return res.status(404).render('public/not-found', { pageTitle: 'Page not found' });
    }
    const rows = await db.query(
      `SELECT ${LIST_COLUMNS} FROM blog_posts WHERE ${where} ORDER BY published_at DESC, id DESC LIMIT ${POSTS_PER_PAGE} OFFSET ${(page - 1) * POSTS_PER_PAGE}`,
      params
    );
    const tags = await db.query(`SELECT t AS tag, COUNT(*)::int AS n FROM blog_posts, unnest(tags) t WHERE ${PUBLISHED} GROUP BY t ORDER BY n DESC, t LIMIT 20`);
    const base = tag ? `/blog/tag/${tag}` : '/blog';
    const pagePath = (n) => (n <= 1 ? base : `${base}/page/${n}`);
    const title = tag ? `Posts tagged ${tag}` : 'Blog';
    res.locals.canonicalPath = pagePath(page);
    res.render('public/blog-index', {
      pageTitle: page > 1 ? `${title}, page ${page}` : title,
      pageDescription: tag ? `Articles about ${tag.replace(/-/g, ' ')} from ${res.locals.siteSettings.site_title}.` : `Ideas, guides and stories from ${res.locals.siteSettings.site_title}.`,
      posts: rows.rows.map(card), tags: tags.rows, activeTag: tag || null, page, pages,
      pagePath, relPrev: page > 1 ? `${res.locals.baseUrl}${pagePath(page - 1)}` : null,
      relNext: page < pages ? `${res.locals.baseUrl}${pagePath(page + 1)}` : null,
      structuredData: [{
        '@context': 'https://schema.org', '@type': 'BreadcrumbList',
        itemListElement: [
          { '@type': 'ListItem', position: 1, name: 'Home', item: `${res.locals.baseUrl}/` },
          { '@type': 'ListItem', position: 2, name: 'Blog', item: `${res.locals.baseUrl}/blog` }
        ]
      }]
    });
  }

  router.get('/blog', pageCache(asyncHandler((req, res) => renderIndex(req, res, { page: 1, tag: null }))));
  router.get('/blog/page/:n', asyncHandler(async (req, res, next) => {
    const n = Number(req.params.n);
    if (!Number.isInteger(n) || n < 1) return next();
    if (n === 1) return res.redirect(301, '/blog');
    return pageCache(asyncHandler((rq, rs) => renderIndex(rq, rs, { page: n, tag: null })))(req, res, next);
  }));
  router.get('/blog/tag/:tag', pageCache(asyncHandler((req, res) => {
    const tag = normalizeTag(req.params.tag);
    if (!tag) return res.status(404).render('public/not-found', { pageTitle: 'Page not found' });
    return renderIndex(req, res, { page: 1, tag });
  })));
  router.get('/blog/tag/:tag/page/:n', asyncHandler(async (req, res, next) => {
    const tag = normalizeTag(req.params.tag);
    const n = Number(req.params.n);
    if (!tag || !Number.isInteger(n) || n < 2) return next();
    return renderIndex(req, res, { page: n, tag });
  }));

  router.get('/blog/feed.xml', asyncHandler(async (req, res) => {
    const base = res.locals.baseUrl;
    const site = res.locals.siteSettings;
    const rows = await getPool().query(`SELECT ${LIST_COLUMNS} FROM blog_posts WHERE ${PUBLISHED} AND NOT noindex ORDER BY published_at DESC LIMIT 20`);
    const items = rows.rows.map((p) => `<item><title>${xmlEscape(p.title)}</title><link>${xmlEscape(`${base}/blog/${p.slug}`)}</link><guid isPermaLink="true">${xmlEscape(`${base}/blog/${p.slug}`)}</guid><pubDate>${new Date(p.published_at).toUTCString()}</pubDate><description>${xmlEscape(excerptOf(p))}</description></item>`).join('');
    res.set('Cache-Control', 'public, max-age=300');
    res.type('application/rss+xml').send(`<?xml version="1.0" encoding="UTF-8"?>\n<rss version="2.0"><channel><title>${xmlEscape(site.site_title)} Blog</title><link>${xmlEscape(`${base}/blog`)}</link><description>${xmlEscape(site.meta_description || '')}</description>${items}</channel></rss>`);
  }));

  router.get('/blog/:slug', pageCache(asyncHandler(async (req, res, next) => {
    const slug = String(req.params.slug || '').toLowerCase();
    const db = getPool();
    const r = await db.query(`SELECT * FROM blog_posts WHERE slug = $1 AND ${PUBLISHED}`, [slug]);
    if (r.rowCount === 0) {
      // A renamed post keeps working: the old address redirects permanently.
      const old = await db.query(
        `SELECT p.slug FROM blog_slug_history h JOIN blog_posts p ON p.id = h.post_id
          WHERE h.old_slug = $1 AND p.status = 'published' AND p.published_at <= NOW()`,
        [slug]
      );
      if (old.rowCount > 0) return res.redirect(301, `/blog/${old.rows[0].slug}`);
      return next();
    }
    const post = r.rows[0];
    const body = renderPost(post.content_format, post.raw_content);
    const base = res.locals.baseUrl;
    const site = res.locals.siteSettings;

    let related = [];
    if ((post.tags || []).length) {
      const rel = await db.query(
        `SELECT ${LIST_COLUMNS} FROM blog_posts WHERE ${PUBLISHED} AND id <> $1 AND tags && $2 ORDER BY published_at DESC LIMIT 3`,
        [post.id, post.tags]
      );
      related = rel.rows.map(card);
    }
    let cta = null;
    if (post.cta_website_type_id) {
      const t = await db.query('SELECT name, slug, description FROM website_types WHERE id = $1 AND is_active = true', [post.cta_website_type_id]);
      if (t.rowCount > 0) cta = { name: t.rows[0].name, description: t.rows[0].description, href: `/build/${t.rows[0].slug}` };
    }

    const description = post.meta_description || excerptOf(post);
    const url = `${base}/blog/${post.slug}`;
    res.locals.canonicalPath = `/blog/${post.slug}`;
    res.render('public/blog-post', {
      pageTitle: post.meta_title || post.title,
      pageDescription: description,
      ogType: 'article',
      ogImage: post.cover_image_url || undefined,
      noindex: Boolean(post.noindex),
      robotsDirective: post.noindex ? 'noindex, follow' : '',
      alternates: [{ type: 'application/rss+xml', href: `${base}/blog/feed.xml`, title: `${site.site_title} Blog` }],
      articleMeta: { publishedTime: new Date(post.published_at).toISOString(), modifiedTime: new Date(post.updated_at).toISOString(), tags: post.tags || [] },
      post: { title: post.title, authorName: post.author_name, coverImageUrl: post.cover_image_url, coverImageAlt: post.cover_image_alt || '', tags: post.tags || [], publishedAt: post.published_at, updatedAt: post.updated_at },
      bodyHtml: body.html, toc: body.toc.length >= 3 ? body.toc : [], readingMinutes: body.readingMinutes, related, cta,
      structuredData: [
        {
          '@context': 'https://schema.org', '@type': 'BlogPosting', headline: post.title, description,
          ...(post.cover_image_url ? { image: [post.cover_image_url] } : {}),
          datePublished: new Date(post.published_at).toISOString(), dateModified: new Date(post.updated_at).toISOString(),
          author: post.author_name ? { '@type': 'Person', name: post.author_name } : { '@type': 'Organization', name: site.site_title },
          publisher: { '@type': 'Organization', name: site.site_title },
          mainEntityOfPage: { '@type': 'WebPage', '@id': url }
        },
        {
          '@context': 'https://schema.org', '@type': 'BreadcrumbList',
          itemListElement: [
            { '@type': 'ListItem', position: 1, name: 'Home', item: `${base}/` },
            { '@type': 'ListItem', position: 2, name: 'Blog', item: `${base}/blog` },
            { '@type': 'ListItem', position: 3, name: post.title, item: url }
          ]
        }
      ]
    });
  })));
  // Anything else under /blog is a plain 404 (and never falls through to the
  // SEO page route).
  router.get(/^\/blog\/.+/, (req, res) => {
    res.status(404).render('public/not-found', { pageTitle: 'Page not found' });
  });
}

module.exports = { register };
