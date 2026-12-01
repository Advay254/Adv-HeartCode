'use strict';

// Daily cap on AI generation calls, so a bug, a loop or abuse cannot run up an
// unbounded provider bill. One counter row per UTC day (table ai_usage_daily).
// Set AI_DAILY_CALL_CAP (default 3000; 0 turns the cap off). The admin is
// alerted once at 80 percent and once at 100 percent of the cap. Calls above
// the cap are refused with a friendly message until the next UTC day.

const { getPool } = require('../db/init');

function cap() {
  const n = Number(process.env.AI_DAILY_CALL_CAP);
  return Number.isFinite(n) && n >= 0 ? n : 3000;
}

class AiQuotaError extends Error {
  constructor() {
    super('We have reached our limit for automatic writing for today. Please try again tomorrow.');
    this.code = 'AI_QUOTA';
    this.status = 429;
  }
}

/** Counts one call. Throws AiQuotaError once the day's cap is used up. */
async function reserveAiCall({ notifyAdmin } = {}) {
  const limit = cap();
  if (limit === 0) return;
  const db = getPool();
  const r = await db.query(
    `INSERT INTO ai_usage_daily (day, calls) VALUES ((NOW() AT TIME ZONE 'UTC')::date, 1)
     ON CONFLICT (day) DO UPDATE SET calls = ai_usage_daily.calls + 1
     RETURNING calls, warned_80, warned_100`
  );
  const { calls, warned_80: w80, warned_100: w100 } = r.rows[0];
  const alert = async (flag, title, message) => {
    const claimed = await db.query(
      `UPDATE ai_usage_daily SET ${flag} = true WHERE day = (NOW() AT TIME ZONE 'UTC')::date AND ${flag} = false RETURNING day`
    );
    if (claimed.rowCount && typeof notifyAdmin === 'function') {
      try { await notifyAdmin({ title, message }); } catch (_e) { /* never blocks */ }
    }
  };
  if (calls >= limit * 0.8 && !w80) await alert('warned_80', 'AI usage at 80 percent of the daily limit', `${calls} of ${limit} automatic writing calls used today.`);
  if (calls >= limit && !w100) await alert('warned_100', 'AI daily limit reached', `The daily cap of ${limit} calls is used up. Further requests are refused until tomorrow (UTC). Raise AI_DAILY_CALL_CAP if this is expected.`);
  if (calls > limit) throw new AiQuotaError();
}

module.exports = { reserveAiCall, AiQuotaError };
