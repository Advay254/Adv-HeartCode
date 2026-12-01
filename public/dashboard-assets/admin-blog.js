/* Blog admin page. Uses the shared window.adminFetch from admin.js. */
(function () {
  'use strict';
  var BASE = '/api/admin/blog';
  var editingId = null;
  function $(id) { return document.getElementById(id); }
  function esc(v) { var d = document.createElement('div'); d.textContent = v == null ? '' : String(v); return d.innerHTML; }
  function say(text, kind) { var m = $('postMsg'); m.textContent = text; m.className = 'admin-msg admin-msg-' + kind; m.style.display = text ? 'block' : 'none'; }
  function fmt(iso) { var d = iso ? new Date(iso) : null; return d && !isNaN(d) ? d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : ''; }
  function counts() {
    $('titleCount').textContent = $('title').value.length;
    $('metaTitleCount').textContent = $('metaTitle').value.length;
    $('metaDescCount').textContent = $('metaDescription').value.length;
  }

  async function loadList() {
    var res = await window.adminFetch(BASE);
    var data = await res.json();
    var sel = $('ctaType');
    sel.innerHTML = '<option value="">None</option>' + data.websiteTypes.map(function (t) { return '<option value="' + t.id + '">' + esc(t.name) + '</option>'; }).join('');
    $('postRows').innerHTML = data.posts.map(function (p) {
      return '<tr><td>' + esc(p.title) + '</td><td><span class="admin-badge ' + (p.status === 'published' ? 'admin-badge-brand' : '') + '">' + esc(p.status) + '</span></td>' +
        '<td><code>/blog/' + esc(p.slug) + '</code></td><td>' + esc(fmt(p.updatedAt)) + '</td>' +
        '<td><button class="admin-btn admin-btn-secondary" data-edit="' + p.id + '">Edit</button> <button class="admin-btn admin-btn-danger" data-del="' + p.id + '">Delete</button></td></tr>';
    }).join('');
    $('emptyMsg').style.display = data.posts.length ? 'none' : 'block';
  }

  function fill(p) {
    editingId = p ? p.id : null;
    $('editorTitle').textContent = p ? 'Edit post' : 'New post';
    $('editorEyebrow').textContent = p ? 'Editing' : 'New';
    $('title').value = p ? p.title : '';
    $('slug').value = p ? p.slug : '';
    $('excerpt').value = p ? p.excerpt : '';
    $('metaTitle').value = p ? p.metaTitle : '';
    $('metaDescription').value = p ? p.metaDescription : '';
    $('contentFormat').value = p ? p.contentFormat : 'markdown';
    $('rawContent').value = p ? p.rawContent : '';
    $('coverImageUrl').value = p ? p.coverImageUrl : '';
    $('coverImageAlt').value = p ? p.coverImageAlt : '';
    $('authorName').value = p ? p.authorName : '';
    $('tags').value = p ? p.tags.join(', ') : '';
    $('ctaType').value = p && p.ctaWebsiteTypeId ? String(p.ctaWebsiteTypeId) : '';
    $('status').value = p ? p.status : 'draft';
    $('noindex').checked = p ? !!p.noindex : false;
    $('previewBox').style.display = 'none';
    $('readingTime').textContent = '';
    say('', 'ok');
    counts();
    $('listCard').style.display = 'none';
    $('editorCard').style.display = 'block';
    window.scrollTo(0, 0);
  }

  function backToList() { $('editorCard').style.display = 'none'; $('listCard').style.display = 'block'; loadList(); }

  document.addEventListener('DOMContentLoaded', function () {
    loadList();
    $('newPostBtn').addEventListener('click', function () { fill(null); });
    $('cancelBtn').addEventListener('click', backToList);
    ['title', 'metaTitle', 'metaDescription'].forEach(function (id) { $(id).addEventListener('input', counts); });

    $('postRows').addEventListener('click', async function (e) {
      var edit = e.target.closest('[data-edit]');
      var del = e.target.closest('[data-del]');
      if (edit) { var r = await window.adminFetch(BASE + '/' + edit.getAttribute('data-edit')); fill(await r.json()); }
      if (del && window.confirm('Delete this post for good? Its address will stop working.')) {
        await window.adminFetch(BASE + '/' + del.getAttribute('data-del'), { method: 'DELETE' });
        loadList();
      }
    });

    $('previewBtn').addEventListener('click', async function () {
      var res = await window.adminFetch(BASE + '/preview', { method: 'POST', body: JSON.stringify({ contentFormat: $('contentFormat').value, rawContent: $('rawContent').value }) });
      var data = await res.json();
      if (!res.ok) { say(data.error || 'Preview failed', 'error'); return; }
      $('previewBox').innerHTML = data.html;
      $('previewBox').style.display = 'block';
      $('readingTime').textContent = data.readingMinutes + ' min read';
    });

    $('postForm').addEventListener('submit', async function (e) {
      e.preventDefault();
      var body = {
        title: $('title').value, slug: $('slug').value, excerpt: $('excerpt').value, metaTitle: $('metaTitle').value,
        metaDescription: $('metaDescription').value, contentFormat: $('contentFormat').value, rawContent: $('rawContent').value,
        coverImageUrl: $('coverImageUrl').value, coverImageAlt: $('coverImageAlt').value, authorName: $('authorName').value,
        tags: $('tags').value.split(',').map(function (t) { return t.trim(); }).filter(Boolean),
        ctaWebsiteTypeId: $('ctaType').value ? Number($('ctaType').value) : null,
        status: $('status').value, noindex: $('noindex').checked
      };
      var res = await window.adminFetch(editingId ? BASE + '/' + editingId : BASE, { method: editingId ? 'PUT' : 'POST', body: JSON.stringify(body) });
      var data = await res.json();
      if (!res.ok) { say(data.error || 'Could not save', 'error'); return; }
      editingId = data.id;
      $('slug').value = data.slug;
      say('Saved.', 'ok');
    });
  });
})();
