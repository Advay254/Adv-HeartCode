/* Advertising and analytics pixels, behind the visitor's consent.
 *
 * Rules this file follows:
 *  - Nothing from Meta, TikTok or Google is requested until the visitor agrees,
 *    unless the admin chose "notice only" mode.
 *  - If the browser sends Global Privacy Control or Do Not Track and the admin
 *    keeps "honour privacy signals" on, nothing loads and no banner is shown.
 *  - The choice is kept in localStorage under hc_consent. When the admin
 *    changes which platforms are on, the version number changes and visitors
 *    are asked again.
 *  - Purchase events carry the real order values and the order reference as
 *    the event id, so a platform can de-duplicate repeats (a reload, a retry).
 */
(function () {
  'use strict';

  var node = document.getElementById('hc-tracking');
  if (!node) return;
  var data;
  try { data = JSON.parse(node.textContent); } catch (e) { return; }
  var cfg = data && data.cfg;
  if (!cfg) return;

  var KEY = 'hc_consent';
  var loaded = false;

  function readChoice() {
    try {
      var v = JSON.parse(localStorage.getItem(KEY) || 'null');
      return v && v.version === cfg.version ? v : null;
    } catch (e) { return null; }
  }
  function saveChoice(accepted) {
    try { localStorage.setItem(KEY, JSON.stringify({ version: cfg.version, accepted: accepted, at: Date.now() })); } catch (e) { /* private mode */ }
  }
  function privacySignal() {
    return cfg.honor && (navigator.globalPrivacyControl === true || navigator.doNotTrack === '1' || window.doNotTrack === '1');
  }
  function addScript(src) {
    var s = document.createElement('script');
    s.async = true;
    s.src = src;
    document.head.appendChild(s);
  }

  /* ---------- platform loaders (run once, after consent) ---------- */
  function loadMeta(id) {
    /* eslint-disable */
    !function (f, b, e, v, n, t, s) {
      if (f.fbq) return; n = f.fbq = function () { n.callMethod ? n.callMethod.apply(n, arguments) : n.queue.push(arguments); };
      if (!f._fbq) f._fbq = n; n.push = n; n.loaded = !0; n.version = '2.0'; n.queue = [];
      t = b.createElement(e); t.async = !0; t.src = v; s = b.getElementsByTagName(e)[0]; s.parentNode.insertBefore(t, s);
    }(window, document, 'script', 'https://connect.facebook.net/en_US/fbevents.js');
    /* eslint-enable */
    window.fbq('init', id);
    window.fbq('track', 'PageView');
  }
  function loadTikTok(id) {
    /* eslint-disable */
    (function (w, d, t) {
      w.TiktokAnalyticsObject = t; var ttq = w[t] = w[t] || [];
      ttq.methods = ['page', 'track', 'identify', 'instances', 'debug', 'on', 'off', 'once', 'ready', 'alias', 'group', 'enableCookie', 'disableCookie'];
      ttq.setAndDefer = function (t, e) { t[e] = function () { t.push([e].concat(Array.prototype.slice.call(arguments, 0))); }; };
      for (var i = 0; i < ttq.methods.length; i++) ttq.setAndDefer(ttq, ttq.methods[i]);
      ttq.load = function (e) { ttq._i = ttq._i || {}; ttq._i[e] = []; ttq._t = ttq._t || {}; ttq._t[e] = +new Date();
        var s = d.createElement('script'); s.async = true; s.src = 'https://analytics.tiktok.com/i18n/pixel/events.js?sdkid=' + e + '&lib=' + t;
        var x = d.getElementsByTagName('script')[0]; x.parentNode.insertBefore(s, x); };
      ttq.load(id); ttq.page();
    })(window, document, 'ttq');
    /* eslint-enable */
  }
  function loadGoogle(g) {
    var first = g.ga4 || g.ads;
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { window.dataLayer.push(arguments); };
    window.gtag('js', new Date());
    window.gtag('consent', 'update', { ad_storage: 'granted', analytics_storage: 'granted', ad_user_data: 'granted', ad_personalization: 'granted' });
    addScript('https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(first));
    if (g.ga4) window.gtag('config', g.ga4);
    if (g.ads) window.gtag('config', g.ads);
  }

  function sendPurchase(p) {
    if (!p) return;
    var dedupeKey = 'hc_purchase_' + p.id;
    try { if (sessionStorage.getItem(dedupeKey)) return; sessionStorage.setItem(dedupeKey, '1'); } catch (e) { /* ignore */ }
    if (cfg.meta && window.fbq) window.fbq('track', 'Purchase', { value: p.value, currency: p.currency }, { eventID: p.id });
    if (cfg.tiktok && window.ttq) window.ttq.track('CompletePayment', { value: p.value, currency: p.currency, content_type: 'product' }, { event_id: p.id });
    if (cfg.google && window.gtag) {
      var g = cfg.google;
      if (g.ga4) window.gtag('event', 'purchase', { transaction_id: p.id, value: p.value, currency: p.currency, send_to: g.ga4 });
      if (g.ads && g.label) window.gtag('event', 'conversion', { send_to: g.ads + '/' + g.label, value: p.value, currency: p.currency, transaction_id: p.id });
    }
  }
  function sendCheckoutStart() {
    if (cfg.meta && window.fbq) window.fbq('track', 'InitiateCheckout');
    if (cfg.tiktok && window.ttq) window.ttq.track('InitiateCheckout');
    if (cfg.google && cfg.google.ga4 && window.gtag) window.gtag('event', 'begin_checkout', { send_to: cfg.google.ga4 });
  }

  function loadAll() {
    if (loaded) return;
    loaded = true;
    if (cfg.meta) loadMeta(cfg.meta);
    if (cfg.tiktok) loadTikTok(cfg.tiktok);
    if (cfg.google) loadGoogle(cfg.google);
    // Give the vendor libraries a moment to define their functions.
    setTimeout(function () {
      if (data.page === 'checkout') sendCheckoutStart();
      sendPurchase(data.purchase);
    }, 800);
  }

  /* ---------- consent banner ---------- */
  var banner = null;
  function closeBanner() { if (banner && banner.parentNode) banner.parentNode.removeChild(banner); banner = null; }

  function showBanner() {
    if (banner) return;
    banner = document.createElement('div');
    banner.setAttribute('role', 'dialog');
    banner.setAttribute('aria-label', 'Cookie choices');
    banner.style.cssText = 'position:fixed;left:12px;right:12px;bottom:12px;z-index:2147483000;max-width:560px;margin:0 auto;background:#fff;color:#0b1b3a;border:1px solid rgba(0,0,0,.12);border-radius:16px;box-shadow:0 10px 40px rgba(0,0,0,.18);padding:16px;font:14px/1.5 system-ui,sans-serif;';
    var optIn = cfg.mode === 'opt_in';
    var text = optIn
      ? 'We would like to use cookies from advertising and analytics partners to see which ads work. Nothing is loaded unless you agree. You can change your mind at any time from Cookie settings in the footer.'
      : 'We use advertising and analytics cookies to see which ads work. You can switch them off here at any time.';
    var p = document.createElement('p');
    p.style.margin = '0 0 12px';
    p.textContent = text + ' ';
    var a = document.createElement('a');
    a.href = '/cookie-policy'; a.textContent = 'Cookie policy'; a.style.cssText = 'color:#183FAD;text-decoration:underline;';
    p.appendChild(a);
    var row = document.createElement('div');
    row.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;';
    function btn(label, accepted, primary) {
      var b = document.createElement('button');
      b.type = 'button'; b.textContent = label;
      // Both choices share the same size, weight and prominence on purpose.
      b.style.cssText = 'flex:1 1 140px;min-height:44px;padding:10px 16px;border-radius:999px;font:600 14px system-ui,sans-serif;cursor:pointer;border:2px solid #183FAD;' + (primary ? 'background:#183FAD;color:#fff;' : 'background:#fff;color:#183FAD;');
      b.addEventListener('click', function () { decide(accepted); });
      return b;
    }
    row.appendChild(btn(optIn ? 'No thanks' : 'Switch off', false, false));
    row.appendChild(btn(optIn ? 'Accept' : 'Keep on', true, true));
    banner.appendChild(p); banner.appendChild(row);
    document.body.appendChild(banner);
    var first = row.querySelector('button');
    if (first) first.focus();
    banner.addEventListener('keydown', function (e) { if (e.key === 'Escape') { closeBanner(); } });
  }

  function decide(accepted) {
    saveChoice(accepted);
    closeBanner();
    if (accepted) loadAll();
  }

  /* ---------- start ---------- */
  document.addEventListener('click', function (e) {
    var t = e.target.closest ? e.target.closest('[data-hc-consent-open]') : null;
    if (t) { e.preventDefault(); showBanner(); }
  });

  // Google Consent Mode default: everything denied until the visitor agrees.
  if (cfg.google) {
    window.dataLayer = window.dataLayer || [];
    window.gtag = window.gtag || function () { window.dataLayer.push(arguments); };
    window.gtag('consent', 'default', { ad_storage: 'denied', analytics_storage: 'denied', ad_user_data: 'denied', ad_personalization: 'denied' });
  }

  if (privacySignal()) return; // respected: nothing loads, nothing is asked

  var choice = readChoice();
  if (choice) { if (choice.accepted) loadAll(); return; }
  if (cfg.mode === 'notice_only') { loadAll(); showBanner(); return; }
  showBanner();
})();
