/* Backup and restore admin page. Uses the shared window.adminFetch from admin.js. */
(function () {
  'use strict';
  var API = '/api/admin/backup';
  function $(id) { return document.getElementById(id); }
  function esc(v) { var d = document.createElement('div'); d.textContent = v == null ? '' : String(v); return d.innerHTML; }
  function say(id, text, kind) { var m = $(id); m.textContent = text; m.className = 'admin-msg admin-msg-' + kind; m.style.display = text ? 'block' : 'none'; }
  function fmt(iso) { var d = iso ? new Date(iso) : null; return d && !isNaN(d) ? d.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' }) : 'never'; }
  function download(name, text) {
    var a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
    a.download = name; document.body.appendChild(a); a.click(); a.remove();
  }
  var state = null;

  async function load() {
    var res = await window.adminFetch(API + '/status');
    state = await res.json();
    $('keyStatus').textContent = state.keyCreated ? 'A recovery key exists (id ' + state.keyId + ', created ' + fmt(state.keyCreatedAt) + '). HeartCode stores only its public half.' : 'No recovery key yet. Create one before you can make a backup.';
    $('createKeyBtn').style.display = state.keyCreated ? 'none' : '';
    $('rotateKeyBtn').style.display = state.keyCreated ? '' : 'none';
    $('rotateWarn').style.display = state.keyCreated ? 'block' : 'none';
    $('lastExport').textContent = 'Last backup: ' + fmt(state.lastExportAt) + (state.lastExportStatus ? ' (' + state.lastExportStatus + ')' : '') + '. Includes ' + state.tableCount + ' tables.';
    $('optionalGroups').innerHTML = state.optionalGroups.map(function (g) { return '<label class="admin-checkbox-label"><input type="checkbox" class="opt" value="' + esc(g) + '"> ' + esc(g.replace(/_/g, ' ')) + '</label>'; }).join('');
    $('exportUrl').textContent = location.origin + '/api/backup/export';
    $('alertDays').value = state.alertAfterDays;
    $('tokenRows').innerHTML = state.tokens.map(function (t) {
      return '<tr><td>' + esc(t.label) + (t.revoked ? ' (revoked)' : '') + '</td><td>' + esc(fmt(t.createdAt)) + '</td><td>' + esc(fmt(t.lastUsedAt)) + '</td><td>' + (t.revoked ? '' : '<button class="admin-btn admin-btn-danger" data-revoke="' + t.id + '">Revoke</button>') + '</td></tr>';
    }).join('');
    var blocked = state.setupState !== 'pending';
    $('restoreBlocked').style.display = blocked ? 'block' : 'none';
    $('restoreForm').style.display = blocked ? 'none' : 'block';
  }

  async function keyAction(path) {
    var body = { password: $('reauthPassword').value, code: $('reauthCode').value };
    var res = await window.adminFetch(API + path, { method: 'POST', body: JSON.stringify(body) });
    var data = await res.json();
    if (!res.ok) {
      if (/code/i.test(data.error || '')) $('reauthCodeWrap').style.display = 'block';
      say('keyMsg', data.error || 'Could not do that', 'error'); return;
    }
    $('reauthPassword').value = ''; $('reauthCode').value = '';
    $('keyText').value = data.recoveryKey; $('keyReveal').style.display = 'block'; say('keyMsg', '', 'ok');
    load();
  }

  async function upload(path, fileId, keyId, extra, msgId) {
    var fileInput = $(fileId);
    var keyInput = $(keyId);
    if (!fileInput.files[0]) { say(msgId, 'Choose the backup file first', 'error'); return null; }
    var fd = new FormData();
    fd.append('recoveryKey', keyInput.value);
    Object.keys(extra || {}).forEach(function (k) { fd.append(k, extra[k]); });
    fd.append('backup', fileInput.files[0]); // the file goes last so the fields above are read first
    say(msgId, 'Working. Large backups can take a minute.', 'ok');
    var res = await window.adminFetch(API + path, { method: 'POST', body: fd });
    var data = await res.json();
    if (!res.ok) { say(msgId, data.error || 'Failed', 'error'); return null; }
    say(msgId, '', 'ok');
    return data;
  }
  function summary(s) {
    var rows = Object.keys(s.tables).map(function (t) { return t + ': ' + s.tables[t]; }).join('\n');
    return 'Backup made: ' + fmt(s.createdAt) + '\nApp version ' + s.appVersion + ', schema ' + s.schemaVersion + '\nOptional groups: ' + (s.optionalGroups.join(', ') || 'none') + '\n' + (s.warnings.length ? 'Warnings: ' + s.warnings.join(' ') + '\n' : '') + '\nRows per table\n' + rows;
  }

  document.addEventListener('DOMContentLoaded', function () {
    load();
    $('createKeyBtn').addEventListener('click', function () { keyAction('/key'); });
    $('rotateKeyBtn').addEventListener('click', function () { if (window.confirm('Rotate the recovery key? Older backups will still need the OLD key.')) keyAction('/key/rotate'); });
    $('copyKeyBtn').addEventListener('click', function () { $('keyText').select(); if (navigator.clipboard) navigator.clipboard.writeText($('keyText').value); });
    $('saveKeyBtn').addEventListener('click', function () { download('heartcode-recovery-key.txt', $('keyText').value + '\n'); });
    $('downloadBtn').addEventListener('click', function (e) {
      e.preventDefault();
      if (!state || !state.keyCreated) { say('keyMsg', 'Create a recovery key first', 'error'); return; }
      var opts = Array.prototype.map.call(document.querySelectorAll('.opt:checked'), function (c) { return c.value; });
      window.location.href = API + '/download' + (opts.length ? '?optional=' + encodeURIComponent(opts.join(',')) : '');
      setTimeout(load, 8000);
    });
    $('newTokenBtn').addEventListener('click', async function () {
      var res = await window.adminFetch(API + '/tokens', { method: 'POST', body: JSON.stringify({ label: $('tokenLabel').value }) });
      var d = await res.json();
      if (res.ok) { $('tokenText').value = d.token; $('tokenReveal').style.display = 'block'; $('tokenLabel').value = ''; load(); } else { window.alert(d.error || 'Could not create the token'); }
    });
    $('tokenRows').addEventListener('click', async function (e) {
      var b = e.target.closest('[data-revoke]');
      if (b && window.confirm('Revoke this token? Automations using it will stop.')) { await window.adminFetch(API + '/tokens/' + b.getAttribute('data-revoke'), { method: 'DELETE' }); load(); }
    });
    $('saveAlertBtn').addEventListener('click', async function () {
      await window.adminFetch(API + '/alert-days', { method: 'POST', body: JSON.stringify({ days: Number($('alertDays').value) }) });
    });
    $('verifyBtn').addEventListener('click', async function () {
      var d = await upload('/verify', 'verifyFile', 'verifyKey', {}, 'verifyMsg');
      if (d) { $('verifyOut').style.display = 'block'; $('verifyOut').textContent = 'The backup is complete and the recovery key opens it.\n\n' + summary(d); }
    });
    $('restoreCheckBtn').addEventListener('click', async function () {
      var d = await upload('/verify', 'restoreFile', 'restoreKey', {}, 'restoreMsg');
      if (d) { $('restoreSummary').style.display = 'block'; $('restoreSummary').textContent = summary(d); $('restoreConfirmWrap').style.display = 'block'; }
    });
    $('restoreBtn').addEventListener('click', async function () {
      var d = await upload('/restore', 'restoreFile', 'restoreKey', { confirm: $('restoreConfirm').value }, 'restoreMsg');
      if (d) { $('restoreForm').style.display = 'none'; $('envList').textContent = d.envNames.join(', '); $('restoreDone').style.display = 'block'; }
    });
    $('healthBtn').addEventListener('click', async function () {
      $('healthOut').innerHTML = '<li>Checking...</li>';
      var res = await window.adminFetch(API + '/health', { method: 'POST' });
      var d = await res.json();
      $('healthOut').innerHTML = d.checks.map(function (c) { return '<li>' + (c.ok ? 'OK' : 'Problem') + ': <strong>' + esc(c.name) + '</strong>. ' + esc(c.detail) + '</li>'; }).join('');
    });
  });
})();
