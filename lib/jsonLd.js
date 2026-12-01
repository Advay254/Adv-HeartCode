'use strict';

// Serialises an object for use inside <script type="application/ld+json">.
// JSON.stringify alone is not safe there: admin-entered text containing
// "</script>" would close the tag early. Escaping < > & and the two JS line
// separators keeps the output valid JSON while making a breakout impossible.
function safeJsonLd(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

module.exports = { safeJsonLd };
