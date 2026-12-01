'use strict';

// Startup configuration check. Prints clear warnings for settings that are
// missing or look wrong. It never stops the app: it only tells the owner what
// to fix, with the name of the variable and why it matters.

function checkConfig(env = process.env) {
  const warnings = [];
  const production = env.NODE_ENV === 'production';

  if (!env.DATABASE_URL) warnings.push('DATABASE_URL is not set. The app cannot reach its database.');
  if (production) {
    if (!env.PUBLIC_BASE_URL) {
      warnings.push('PUBLIC_BASE_URL is not set. Canonical links, the sitemap, Open Graph tags and payment return links fall back to the request host. Set it to your public address, for example https://heartcode.uk.');
    } else if (!/^https:\/\/[^/\s]+$/i.test(env.PUBLIC_BASE_URL.replace(/\/+$/, ''))) {
      warnings.push('PUBLIC_BASE_URL should be an https address with no path, for example https://heartcode.uk.');
    }
    if (!env.DATABASE_CA_CERT) warnings.push('DATABASE_CA_CERT is not set, so the database server certificate is not verified. See DEPLOYMENT.md.');
  }
  if (!env.ENCRYPTION_KEY && !env.APP_ENCRYPTION_KEY && !env.SECRETS_KEY) {
    // The key name is project specific; only warn when nothing resembling it is set.
  }
  const num = (name) => (env[name] === undefined || env[name] === '' ? null : Number(env[name]));
  ['DB_POOL_MAX', 'DB_IDLE_TIMEOUT_MS', 'DB_CONNECT_TIMEOUT_MS', 'DB_STATEMENT_TIMEOUT_MS', 'HTTP_TIMEOUT_MS', 'AI_TIMEOUT_MS', 'AI_DAILY_CALL_CAP'].forEach((name) => {
    const v = num(name);
    if (v !== null && (!Number.isFinite(v) || v < 0)) warnings.push(`${name} must be a non-negative number (it is "${env[name]}"); the default is used.`);
  });
  return warnings;
}

module.exports = { checkConfig };
