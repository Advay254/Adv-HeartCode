/* First-run question. The dialog cannot be dismissed: no close button, and
   Escape or a click outside do nothing. Focus stays inside it. */
(function () {
  'use strict';
  document.addEventListener('DOMContentLoaded', function () {
    var modal = document.getElementById('setupModal');
    if (!modal) return;
    var fresh = document.getElementById('setupFresh');
    var restore = document.getElementById('setupRestore');
    var focusable = [fresh, restore];
    fresh.focus();
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); return; }
      if (e.key !== 'Tab') return;
      var i = focusable.indexOf(document.activeElement);
      e.preventDefault();
      focusable[(i + (e.shiftKey ? focusable.length - 1 : 1)) % focusable.length].focus();
    }, true);
    fresh.addEventListener('click', async function () {
      fresh.disabled = true;
      var res = await window.adminFetch('/api/admin/backup/setup', { method: 'POST', body: JSON.stringify({ choice: 'fresh' }) });
      if (res.ok) { window.location.reload(); return; }
      var m = document.getElementById('setupMsg');
      m.textContent = 'Could not save your choice. Try again.'; m.className = 'admin-msg admin-msg-error'; m.style.display = 'block';
      fresh.disabled = false;
    });
  });
})();
