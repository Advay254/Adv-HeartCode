'use strict';

// Blog content handling: renders admin-written Markdown or HTML to SAFE html.
// Everything that reaches a visitor goes through sanitize-html with an
// allowlist, so a script tag, an inline event handler, a javascript: link or an
// iframe can never be published, whichever format the post is written in.

const { marked } = require('marked');
const sanitizeHtml = require('sanitize-html');
const { slugify } = require('./slugify');

const POSTS_PER_PAGE = 12;

const ALLOWED_TAGS = [
  'h2', 'h3', 'h4', 'p', 'a', 'ul', 'ol', 'li', 'strong', 'em', 'b', 'i', 'u', 'blockquote',
  'code', 'pre', 'hr', 'br', 'img', 'figure', 'figcaption',
  'table', 'thead', 'tbody', 'tr', 'th', 'td'
];

function sanitize(html) {
  return sanitizeHtml(html, {
    allowedTags: ALLOWED_TAGS,
    allowedAttributes: {
      a: ['href', 'title', 'rel', 'target'],
      img: ['src', 'alt', 'title', 'width', 'height', 'loading'],
      h2: ['id'], h3: ['id'], h4: ['id'],
      th: ['colspan', 'rowspan'], td: ['colspan', 'rowspan']
    },
    allowedSchemes: ['https', 'http', 'mailto'],
    allowedSchemesByTag: { img: ['https'] },
    allowProtocolRelative: false,
    // A top-level heading belongs to the page, not the body copy.
    transformTags: {
      h1: 'h2',
      h5: 'h4',
      h6: 'h4',
      a: (tagName, attribs) => {
        const external = /^https?:\/\//i.test(attribs.href || '');
        return { tagName, attribs: { ...attribs, ...(external ? { rel: 'noopener noreferrer nofollow', target: '_blank' } : {}) } };
      },
      img: (tagName, attribs) => ({ tagName, attribs: { ...attribs, loading: 'lazy', alt: attribs.alt || '' } })
    }
  });
}

/** Adds an id to every h2/h3 so a table of contents can link to it. */
function addHeadingIds(html) {
  const used = new Set();
  const toc = [];
  const out = html.replace(/<(h[23])>([\s\S]*?)<\/\1>/g, (m, tag, inner) => {
    const text = inner.replace(/<[^>]+>/g, '').trim();
    let id = slugify(text) || 'section';
    let n = 2;
    const base = id;
    while (used.has(id)) { id = `${base}-${n++}`; }
    used.add(id);
    toc.push({ level: tag === 'h2' ? 2 : 3, id, text });
    return `<${tag} id="${id}">${inner}</${tag}>`;
  });
  return { html: out, toc };
}

function plainText(html) {
  return sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} })
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ').trim();
}

/** Returns { html, toc, text, readingMinutes }. */
function renderPost(format, raw) {
  const source = String(raw || '');
  const rough = format === 'html' ? source : marked.parse(source, { gfm: true, breaks: false, async: false });
  const clean = sanitize(rough);
  const { html, toc } = addHeadingIds(clean);
  const text = plainText(html);
  const words = text ? text.split(/\s+/).length : 0;
  return { html, toc, text, readingMinutes: Math.max(1, Math.round(words / 220)) };
}

function excerptOf(post) {
  if (post.excerpt) return post.excerpt;
  const t = post.content_text || '';
  return t.length > 160 ? `${t.slice(0, 157).replace(/\s+\S*$/, '')}...` : t;
}

function normalizeTag(tag) {
  return slugify(String(tag || '')).slice(0, 40);
}

module.exports = { renderPost, sanitize, excerptOf, normalizeTag, POSTS_PER_PAGE };
