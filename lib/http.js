'use strict';

// fetch() with a hard timeout. Every outbound call to a third party (AI
// provider, Paystack, hosting, email API, exchange rates) goes through this, so
// a stalled upstream can never leave a request hanging or hold a connection.
//
// A timeout rejects with an error whose `code` is 'HC_TIMEOUT' and whose message
// is safe to show to a visitor. Callers that already catch errors keep working.
//
// Defaults come from HTTP_TIMEOUT_MS (default 15000). Pass { timeoutMs } to
// override per call, for example a longer limit for AI generation.

const DEFAULT_TIMEOUT_MS = () => {
  const n = Number(process.env.HTTP_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 1000 ? n : 15000;
};

class TimeoutError extends Error {
  constructor(label, ms) {
    super(`${label || 'The request'} took too long (over ${Math.round(ms / 1000)} seconds). Please try again.`);
    this.name = 'TimeoutError';
    this.code = 'HC_TIMEOUT';
    this.status = 504;
  }
}

async function timedFetch(url, options = {}, { timeoutMs, label } = {}) {
  const ms = timeoutMs || DEFAULT_TIMEOUT_MS();
  const signal = AbortSignal.timeout(ms);
  try {
    return await fetch(url, { ...options, signal: options.signal ? AbortSignal.any([options.signal, signal]) : signal });
  } catch (err) {
    if (err && (err.name === 'TimeoutError' || (err.name === 'AbortError' && signal.aborted))) {
      throw new TimeoutError(label, ms);
    }
    throw err;
  }
}

module.exports = { timedFetch, TimeoutError, DEFAULT_TIMEOUT_MS };
