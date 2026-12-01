'use strict';

// setup_state: 'pending' on a brand new empty install until the owner chooses
// "Fresh start" or restores a backup. Read with a very short cache because the
// admin API gate checks it on every request.

const { getPool } = require('../db/init');

let cached = null;
let at = 0;

async function getSetupStatus() {
  if (cached && Date.now() - at < 3000) return cached;
  try {
    const r = await getPool().query('SELECT status FROM setup_state WHERE id = 1');
    cached = r.rowCount ? r.rows[0].status : 'fresh';
  } catch (_e) {
    cached = 'fresh'; // never lock the owner out because of a read error
  }
  at = Date.now();
  return cached;
}
function resetSetupCache() { cached = null; }

module.exports = { getSetupStatus, resetSetupCache };
