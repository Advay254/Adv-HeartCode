'use strict';

// Database introspection and rules for what a backup contains. Nothing here is
// a hand-written list of every table: it reads the live schema, so a table
// added by a future migration is backed up automatically unless it is named in
// ALWAYS_EXCLUDED below.

// Never in a backup.
const ALWAYS_EXCLUDED = new Set([
  'admin_sessions',      // logins on the old host
  'admin_security',      // two-factor secret and recovery codes: the new admin enrols again
  'build_renders',       // short-lived previews
  'exchange_rates',      // refetched
  'schema_version',      // owned by the running app
  'setup_state',         // owned by the restore flow
  'backup_api_tokens',   // tokens are re-created on the new host
  'ai_usage_daily'       // daily counter
]);

// Selectable at export, off by default (large or low value).
const OPTIONAL_TABLES = ['funnel_events', 'activity_events', 'email_log', 'free_referral_hits'];

// Restore refuses to delete these: the table is insert-only by trigger.
const INSERT_ONLY = new Set(['withdrawal_audit']);

async function listTables(db) {
  const r = await db.query("SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename");
  return r.rows.map((x) => x.tablename);
}

function selectTables(all, includeOptional = []) {
  const optional = new Set(OPTIONAL_TABLES);
  const wanted = new Set(includeOptional.filter((t) => optional.has(t)));
  return all.filter((t) => !ALWAYS_EXCLUDED.has(t) && (!optional.has(t) || wanted.has(t)));
}

async function columnsOf(db, table) {
  const r = await db.query(
    `SELECT column_name, data_type, is_nullable, column_default
       FROM information_schema.columns WHERE table_schema = 'public' AND table_name = $1 ORDER BY ordinal_position`,
    [table]
  );
  return r.rows;
}

async function primaryKeyOf(db, table) {
  const r = await db.query(
    `SELECT a.attname FROM pg_index i
       JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY(i.indkey)
      WHERE i.indrelid = $1::regclass AND i.indisprimary
      ORDER BY array_position(i.indkey::int2[], a.attnum)`,
    [`public.${table}`]
  );
  return r.rows.map((x) => x.attname);
}

/** Parent tables first (foreign keys), so inserts never violate a constraint. */
async function insertOrder(db, tables) {
  const set = new Set(tables);
  const deps = new Map(tables.map((t) => [t, new Set()]));
  const r = await db.query(
    `SELECT c.conrelid::regclass::text AS child, c.confrelid::regclass::text AS parent
       FROM pg_constraint c WHERE c.contype = 'f' AND c.connamespace = 'public'::regnamespace`
  );
  r.rows.forEach(({ child, parent }) => {
    const ch = child.replace(/^public\./, '').replace(/"/g, '');
    const pa = parent.replace(/^public\./, '').replace(/"/g, '');
    if (ch !== pa && set.has(ch) && set.has(pa)) deps.get(ch).add(pa);
  });
  const order = [];
  const remaining = new Set(tables);
  while (remaining.size) {
    const ready = [...remaining].filter((t) => [...deps.get(t)].every((d) => !remaining.has(d)));
    if (ready.length === 0) throw new Error(`Circular foreign keys between: ${[...remaining].join(', ')}`);
    ready.sort().forEach((t) => { order.push(t); remaining.delete(t); });
  }
  return order;
}

/** Every column whose name ends in _encrypted, for the coverage report. */
async function encryptedColumns(db) {
  const r = await db.query(
    "SELECT table_name, column_name FROM information_schema.columns WHERE table_schema = 'public' AND column_name LIKE '%\\_encrypted' ORDER BY 1, 2"
  );
  return r.rows.map((x) => `${x.table_name}.${x.column_name}`);
}

module.exports = { ALWAYS_EXCLUDED, OPTIONAL_TABLES, INSERT_ONLY, listTables, selectTables, columnsOf, primaryKeyOf, insertOrder, encryptedColumns };
