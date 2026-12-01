'use strict';

const express = require('express');
const { z } = require('zod');
const { asyncHandler } = require('../lib/asyncHandler');
const { getPool } = require('../db/init');
const { requireAdminSession } = require('../middleware/requireAdminSession');
const { requireCsrf } = require('../middleware/requireCsrf');
const { slugify } = require('../lib/slugify');
const { renderPost, normalizeTag } = require('../lib/blog');
const { logEvent } = require('../lib/activityEvents');
const { isReservedTopLevelSlug } = require('../lib/reservedSlugs');

const router = express.Router();
router.use(requireAdminSession);

const httpsUrl = z.string().trim().max(2000).refine((u) => /^https:\/\/[^\s]+$/i.test(u), 'Must be an https:// address');

const postSchema = z.object({
  title: z.string().trim().min(1).max(120),
  slug: z.string().trim().max(100).optional().default(''),
  excerpt: z.string().trim().max(300).optional().default(''),
  metaTitle: z.string().trim().max(70).optional().default(''),
  metaDescription: z.string().trim().max(170).optional().default(''),
  contentFormat: z.enum(['markdown', 'html']).default('markdown'),
  rawContent: z.string().max(300000),
  coverImageUrl: z.union([httpsUrl, z.literal('')]).optional().default(''),
  coverImageAlt: z.string().trim().max(125).optional().default(''),
  authorName: z.string().trim().max(80).optional().default(''),
  tags: z.array(z.string().trim().max(40)).max(8).optional().default([]),
  ctaWebsiteTypeId: z.number().int().positive().nullable().optional().default(null),
  status: z.enum(['draft', 'published']).default('draft'),
  noindex: z.boolean().optional().default(false)
}).strict();

function format(p) {
  return {
    id: p.id, slug: p.slug, title: p.title, excerpt: p.excerpt || '',
    metaTitle: p.meta_title || '', metaDescription: p.meta_description || '',
    contentFormat: p.content_format, rawContent: p.raw_content,
    coverImageUrl: p.cover_image_url || '', coverImageAlt: p.cover_image_alt || '',
    authorName: p.author_name || '', tags: p.tags || [], ctaWebsiteTypeId: p.cta_website_type_id,
    status: p.status, publishedAt: p.published_at, noindex: p.noindex,
    createdAt: p.created_at, updatedAt: p.updated_at
  };
}

async function uniqueSlug(db, base, ignoreId) {
  let slug = base || 'post';
  let n = 2;
  for (;;) {
    const hit = await db.query('SELECT id FROM blog_posts WHERE slug = $1 AND ($2::int IS NULL OR id <> $2)', [slug, ignoreId || null]);
    const hist = await db.query('SELECT 1 FROM blog_slug_history WHERE old_slug = $1 AND ($2::int IS NULL OR post_id <> $2)', [slug, ignoreId || null]);
    if (hit.rowCount === 0 && hist.rowCount === 0) return slug;
    slug = `${base}-${n++}`.slice(0, 100);
  }
}

router.get('/', asyncHandler(async (req, res) => {
  const r = await getPool().query(
    'SELECT id, slug, title, status, published_at, updated_at, tags, noindex FROM blog_posts ORDER BY updated_at DESC LIMIT 500'
  );
  const types = await getPool().query('SELECT id, name FROM website_types WHERE NOT is_deleted_placeholder ORDER BY name');
  res.json({
    posts: r.rows.map((p) => ({ id: p.id, slug: p.slug, title: p.title, status: p.status, publishedAt: p.published_at, updatedAt: p.updated_at, tags: p.tags, noindex: p.noindex })),
    websiteTypes: types.rows
  });
}));

router.get('/:id', asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid post id' });
  const r = await getPool().query('SELECT * FROM blog_posts WHERE id = $1', [id]);
  if (r.rowCount === 0) return res.status(404).json({ error: 'Post not found' });
  res.json(format(r.rows[0]));
}));

// Safe preview of what a post will look like. Same sanitiser as the public page.
router.post('/preview', requireCsrf, asyncHandler(async (req, res) => {
  const body = z.object({ contentFormat: z.enum(['markdown', 'html']), rawContent: z.string().max(300000) }).safeParse(req.body);
  if (!body.success) return res.status(400).json({ error: 'Invalid preview request' });
  const out = renderPost(body.data.contentFormat, body.data.rawContent);
  res.json({ html: out.html, readingMinutes: out.readingMinutes });
}));

async function save(req, res, id) {
  const parsed = postSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0].message ? `${parsed.error.issues[0].path.join('.') || 'Post'}: ${parsed.error.issues[0].message}` : 'Invalid post' });
  }
  const d = parsed.data;
  const db = getPool();
  const baseSlug = slugify(d.slug || d.title).slice(0, 100);
  if (!baseSlug) return res.status(400).json({ error: 'Add a title or slug' });

  const existing = id ? (await db.query('SELECT * FROM blog_posts WHERE id = $1', [id])).rows[0] : null;
  if (id && !existing) return res.status(404).json({ error: 'Post not found' });

  const slug = await uniqueSlug(db, baseSlug, id);
  const tags = [...new Set(d.tags.map(normalizeTag).filter(Boolean))];
  const rendered = renderPost(d.contentFormat, d.rawContent);
  if (d.status === 'published' && !rendered.text) return res.status(400).json({ error: 'A published post needs some content' });
  if (d.ctaWebsiteTypeId) {
    const t = await db.query('SELECT 1 FROM website_types WHERE id = $1', [d.ctaWebsiteTypeId]);
    if (t.rowCount === 0) return res.status(400).json({ error: 'The chosen website type no longer exists' });
  }

  const values = [slug, d.title, d.excerpt || null, d.metaTitle || null, d.metaDescription || null, d.contentFormat, d.rawContent,
    rendered.text, d.coverImageUrl || null, d.coverImageAlt || null, d.authorName, tags, d.ctaWebsiteTypeId, d.status, d.noindex];

  let row;
  if (!existing) {
    const r = await db.query(
      `INSERT INTO blog_posts (slug, title, excerpt, meta_title, meta_description, content_format, raw_content, content_text,
         cover_image_url, cover_image_alt, author_name, tags, cta_website_type_id, status, noindex, published_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15, CASE WHEN $14 = 'published' THEN NOW() END) RETURNING *`,
      values
    );
    row = r.rows[0];
  } else {
    if (existing.slug !== slug) {
      await db.query('INSERT INTO blog_slug_history (old_slug, post_id) VALUES ($1, $2) ON CONFLICT (old_slug) DO NOTHING', [existing.slug, id]);
    }
    const r = await db.query(
      `UPDATE blog_posts SET slug=$1, title=$2, excerpt=$3, meta_title=$4, meta_description=$5, content_format=$6, raw_content=$7,
         content_text=$8, cover_image_url=$9, cover_image_alt=$10, author_name=$11, tags=$12, cta_website_type_id=$13, status=$14, noindex=$15,
         published_at = CASE WHEN $14 = 'published' AND published_at IS NULL THEN NOW() ELSE published_at END,
         updated_at = NOW()
       WHERE id = $16 RETURNING *`,
      [...values, id]
    );
    row = r.rows[0];
  }
  const publishing = d.status === 'published' && (!existing || existing.status !== 'published');
  await logEvent(db, {
    eventType: publishing ? 'blog_post_published' : 'blog_post_updated',
    title: `${publishing ? 'Blog post published' : 'Blog post saved'}: ${row.title}`.slice(0, 200)
  });
  return res.json(format(row));
}

router.post('/', requireCsrf, asyncHandler(async (req, res) => save(req, res, null)));
router.put('/:id', requireCsrf, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid post id' });
  return save(req, res, id);
}));

router.delete('/:id', requireCsrf, asyncHandler(async (req, res) => {
  const id = Number(req.params.id);
  if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid post id' });
  const r = await getPool().query('DELETE FROM blog_posts WHERE id = $1 RETURNING title', [id]);
  if (r.rowCount === 0) return res.status(404).json({ error: 'Post not found' });
  await logEvent(getPool(), { eventType: 'blog_post_updated', title: `Blog post deleted: ${r.rows[0].title}`.slice(0, 200) });
  res.json({ ok: true });
}));

module.exports = router;
