/* Tracking Pixels admin page. Uses the shared window.adminFetch from admin.js. */
(function () {
  'use strict';
  var URL_ = '/api/admin/tracking';
  var BOOL = ['metaEnabled', 'tiktokEnabled', 'googleEnabled', 'honorPrivacySignals'];
  var TEXT = ['metaPixelId', 'tiktokPixelId', 'googleAdsId', 'googlePurchaseLabel', 'googleGa4Id', 'consentMode'];
  function $(id) { return document.getElementById(id); }
  function say(t, k) { var m = $('trackingMsg'); m.textContent = t; m.className = 'admin-msg admin-msg-' + k; m.style.display = t ? 'block' : 'none'; }
  document.addEventListener('DOMContentLoaded', async function () {
    var res = await window.adminFetch(URL_);
    var d = await res.json();
    BOOL.forEach(function (k) { $(k).checked = !!d[k]; });
    TEXT.forEach(function (k) { $(k).value = d[k] || ''; });
    $('trackingForm').addEventListener('submit', async function (e) {
      e.preventDefault();
      var body = {};
      BOOL.forEach(function (k) { body[k] = $(k).checked; });
      TEXT.forEach(function (k) { body[k] = $(k).value.trim(); });
      var r = await window.adminFetch(URL_, { method: 'PUT', body: JSON.stringify(body) });
      var out = await r.json();
      say(r.ok ? 'Saved.' : (out.error || 'Could not save'), r.ok ? 'ok' : 'error');
    });
  });
})();
