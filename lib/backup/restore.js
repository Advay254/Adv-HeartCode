'use strict';

// Restore into a FRESH install. Everything happens in ONE transaction: if
// anything fails, everything rolls back and the install stays exactly as it
// was (setup_state remains 'pending').
//
// Rows are read back as JSON lines and inserted with json_populate_recordset,
// so Postgres converts every column type itself (dates, bytea, arrays, jsonb).
// Only columns present in BOTH the backup and this schema are written. A column
// that is new in this version is left out of the insert and takes its default;
// a column that no longer exists is skipped. Both are reported as warnings.

const { getPool } = require('../../db/init');
const { openBackup, verifyBackup } = require('./read');
const { listTables, columnsOf, INSERT_ONLY } = require('./schema');
const { reseal } = require('./secrets');

const BATCH = 200;

async function assertFreshTarget(db) {
  const s = await db.query('SELECT status FROM setup_state WHERE id = 1');
  if (!s.rowCount || s.rows[0].status !== 'pending') throw new Error('This install is already set up. A restore is only allowed into a brand new install.');
  for (const t of ['deployed_sites', 'reviews', 'withdrawals']) {
    const r = await db.query(`SELECT 1 FROM ${t} LIMIT 1`);
    if (r.rowCount) throw new Error(`This install already has data (${t}). A restore is only allowed into a brand new install.`);
  }
}

async function restoreBackup(zipPath, recoveryKeyText) {
  const pool = getPool();
  await assertFreshTarget(pool);
  // Pass 1: prove the whole file is readable and intact BEFORE touching anything.
  const summary = await verifyBackup(zipPath, recoveryKeyText);
  const { manifest, lines } = await openBackup(zipPath, recoveryKeyText);

  const warnings = [...(manifest.warnings || [])];
  const stats = { unsealed: 0, undecryptable: 0, resealed: 0 };
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    // Re-check inside the transaction and block a second restore at the same time.
    await client.query('SELECT status FROM setup_state WHERE id = 1 FOR UPDATE');
    await assertFreshTarget(client);

    const present = new Set(await listTables(client));
    const { rl } = lines();
    let order = [];
    const deletedFirst = [];
    let table = null; let targetCols = []; let sourceCols = []; let useCols = []; let batch = [];
    const restored = [];

    async function flush() {
      if (!table || batch.length === 0) return;
      const colList = useCols.map((c) => `"${c}"`).join(', ');
      await client.query(
        `INSERT INTO "${table}" (${colList}) SELECT ${colList} FROM json_populate_recordset(null::"${table}", $1::json)`,
        [JSON.stringify(batch)]
      );
      batch = [];
    }

    for await (const line of rl) {
      if (!line) continue;
      const obj = JSON.parse(line);
      if (obj.$order) {
        order = obj.$order.filter((t) => present.has(t));
        // Clear what the first boot seeded, children first. Insert-only tables are never deleted from.
        for (const t of [...order].reverse()) {
          if (INSERT_ONLY.has(t)) continue;
          await client.query(`DELETE FROM "${t}"`);
          deletedFirst.push(t);
        }
        continue;
      }
      if (obj.$table) {
        await flush();
        table = obj.$table;
        if (!present.has(table)) { warnings.push(`Table ${table} is in the backup but not in this version, skipped.`); table = null; continue; }
        sourceCols = obj.columns;
        targetCols = (await columnsOf(client, table)).map((c) => c.column_name);
        useCols = sourceCols.filter((c) => targetCols.includes(c));
        const dropped = sourceCols.filter((c) => !targetCols.includes(c));
        const defaulted = targetCols.filter((c) => !sourceCols.includes(c));
        if (dropped.length) warnings.push(`${table}: ignored columns that no longer exist (${dropped.join(', ')}).`);
        if (defaulted.length) warnings.push(`${table}: new columns took their default values (${defaulted.join(', ')}).`);
        restored.push(table);
        continue;
      }
      if (!table) continue;
      batch.push(reseal(obj, stats));
      if (batch.length >= BATCH) await flush();
    }
    await flush();

    // Serial sequences must continue after the highest restored id.
    for (const t of restored) {
      const seqCols = await client.query(
        `SELECT a.attname AS col, pg_get_serial_sequence($1, a.attname) AS seq
           FROM pg_attribute a WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped`,
        [`public."${t}"`]
      );
      for (const { col, seq } of seqCols.rows) {
        if (!seq) continue;
        await client.query(`SELECT setval($1, COALESCE((SELECT MAX("${col}") FROM "${t}"), 1), (SELECT MAX("${col}") IS NOT NULL FROM "${t}"))`, [seq]);
      }
    }

    await client.query("UPDATE setup_state SET status = 'restored', completed_at = NOW() WHERE id = 1");
    // The recovery public key came back with the data; keep it, reset export bookkeeping.
    await client.query("UPDATE backup_config SET last_export_at = NULL, last_export_status = '', last_alert_at = NULL WHERE id = 1").catch(() => {});
    await client.query('COMMIT');
    return { ok: true, summary, warnings, tablesRestored: restored.length, secretsReencrypted: stats.resealed };
  } catch (err) {
    try { await client.query('ROLLBACK'); } catch (_e) { /* gone */ }
    throw err;
  } finally {
    client.release();
  }
}

module.exports = { restoreBackup, assertFreshTarget };
