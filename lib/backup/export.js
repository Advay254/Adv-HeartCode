'use strict';

// Streams an encrypted backup zip. Memory use stays small however big the
// database is: rows are read in batches by primary key through one read-only
// snapshot transaction, turned into JSON lines, gzipped, encrypted in frames and
// handed to the zip writer. Nothing is held in full.
//
// Zip contents: data.enc (the encrypted data), manifest.json (plain: NO secrets
// and NO personal data, only table names, row counts and checksums, versions
// and the recovery key id) and README.txt (plain language restore steps).

const crypto = require('crypto');
const zlib = require('zlib');
const { Readable, Transform } = require('stream');
const archiver = require('archiver');
const pkg = require('../../package.json');
const { getPool } = require('../../db/init');
const { newDataKeyFor, FrameEncryptor } = require('./crypto');
const { listTables, selectTables, primaryKeyOf, insertOrder, columnsOf } = require('./schema');
const { unseal } = require('./secrets');

const BATCH = 500;
const FORMAT = 1;

const maxBytes = () => Number(process.env.BACKUP_MAX_BYTES) > 0 ? Number(process.env.BACKUP_MAX_BYTES) : 500 * 1024 * 1024;
const maxMs = () => Number(process.env.BACKUP_MAX_MS) > 0 ? Number(process.env.BACKUP_MAX_MS) : 10 * 60 * 1000;

const ENV_NAMES = ['DATABASE_URL', 'DATABASE_CA_CERT', 'PUBLIC_BASE_URL', 'ENCRYPTION_KEY', 'SESSION_SECRET', 'ADMIN_USERNAME', 'ADMIN_PASSWORD', 'ADMIN_PATH_SLUG', 'PORT', 'NODE_ENV'];

function readme(manifest) {
  return `HeartCode backup
================
Created: ${manifest.createdAt}
App version: ${manifest.appVersion}   Schema version: ${manifest.schemaVersion}

This file is encrypted. Without your RECOVERY KEY nobody can open it, including you.
If the recovery key is lost, this backup cannot be opened. Keep the key somewhere safe
and separate from this file.

How to restore on a new host
1. Deploy HeartCode on the new host with a new, empty database.
2. Set these environment variables (names only, values are never stored here):
   ${ENV_NAMES.join(', ')}
   ENCRYPTION_KEY can be any new strong value: secrets are re-encrypted with it.
3. Open the admin, sign in, and choose "Restore from backup" in the first-run question.
4. Upload this zip, paste the recovery key, check the summary, type RESTORE.
5. Update the Paystack webhook URL to the new domain and run the health checks shown.

The websites your clients bought live in ClarityHeart, which has its own export. Back
both up on the same schedule.
`;
}

/**
 * @returns {{ stream: Readable, done: Promise<object>, filename: string }}
 * `done` resolves with the stats (also written in the manifest) or rejects.
 */
function createExport({ recoveryPublicKey, includeOptional = [] }) {
  if (!recoveryPublicKey) throw new Error('No recovery key has been created yet.');
  const { dataKey, keyId, wrap } = newDataKeyFor(recoveryPublicKey);
  const noncePrefix = crypto.randomBytes(4);
  const archive = archiver('zip', { zlib: { level: 1 } });
  const startedAt = Date.now();
  const stats = { tables: {}, warnings: [], secrets: { unsealed: 0, undecryptable: 0, resealed: 0 } };

  const encryptor = new FrameEncryptor(dataKey, noncePrefix, { maxBytes: maxBytes() });
  const gzip = zlib.createGzip({ level: 6 });
  let dataSha = crypto.createHash('sha256');
  // Hashes the encrypted bytes as they pass through to the zip writer.
  const dataTap = new Transform({ transform(chunk, _enc, cb) { dataSha.update(chunk); cb(null, chunk); } });

  let resolveDone; let rejectDone;
  const done = new Promise((res, rej) => { resolveDone = res; rejectDone = rej; });
  const fail = (err) => { archive.destroy(err); rejectDone(err); };

  async function* lines() {
    const pool = getPool();
    const client = await pool.connect();
    try {
      // One consistent snapshot, read only: the backup never changes data and
      // never sees half of a transaction.
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const all = selectTables(await listTables(client), includeOptional);
      const order = await insertOrder(client, all);
      yield `${JSON.stringify({ $order: order })}\n`;
      for (const table of order) {
        if (Date.now() - startedAt > maxMs()) throw new Error('The backup took longer than the allowed time.');
        const cols = (await columnsOf(client, table)).map((c) => c.column_name);
        const pk = await primaryKeyOf(client, table);
        const hash = crypto.createHash('sha256');
        let count = 0;
        const head = `${JSON.stringify({ $table: table, columns: cols })}\n`;
        hash.update(head); yield head;

        const q = `"${table.replace(/"/g, '""')}"`;
        const pkCols = pk.map((c) => `t."${c}"`);
        let cursor = null;
        let offset = 0;
        for (;;) {
          let sql; let params = [];
          if (pk.length) {
            const where = cursor ? `WHERE (${pkCols.join(', ')}) > (${pk.map((_, i) => `$${i + 1}`).join(', ')})` : '';
            sql = `SELECT ${pkCols.map((c, i) => `${c} AS _pk${i}`).join(', ')}, row_to_json(t)::text AS j FROM ${q} t ${where} ORDER BY ${pkCols.join(', ')} LIMIT ${BATCH}`;
            params = cursor || [];
          } else {
            sql = `SELECT row_to_json(t)::text AS j FROM ${q} t ORDER BY ctid LIMIT ${BATCH} OFFSET ${offset}`;
          }
          const r = await client.query(sql, params);
          if (r.rowCount === 0) break;
          for (const row of r.rows) {
            const obj = unseal(JSON.parse(row.j), stats.secrets);
            const line = `${JSON.stringify(obj)}\n`;
            hash.update(line); count += 1;
            yield line;
          }
          if (pk.length) {
            const last = r.rows[r.rows.length - 1];
            cursor = pk.map((_, i) => last[`_pk${i}`]);
          } else offset += r.rowCount;
          if (r.rowCount < BATCH) break;
        }
        stats.tables[table] = { rows: count, sha256: hash.digest('hex') };
      }
      await client.query('COMMIT');
    } catch (e) {
      try { await client.query('ROLLBACK'); } catch (_x) { /* gone */ }
      throw e;
    } finally {
      client.release();
    }
  }

  const source = Readable.from(lines());
  source.on('error', fail);
  gzip.on('error', fail);
  encryptor.on('error', fail);
  source.pipe(gzip).pipe(encryptor).pipe(dataTap);

  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13);
  const filename = `heartcode-backup-${stamp}.zip`;

  archive.on('error', fail);
  archive.append(dataTap, { name: 'data.enc' });
  dataTap.on('end', () => {
    try {
      if (stats.secrets.undecryptable) stats.warnings.push(`${stats.secrets.undecryptable} stored secret(s) could not be read with this host's ENCRYPTION_KEY and were saved empty.`);
      const manifest = {
        format: FORMAT,
        appVersion: pkg.version,
        schemaVersion: pkg.version,
        createdAt: new Date().toISOString(),
        recoveryKeyId: keyId,
        wrap,
        noncePrefix: noncePrefix.toString('base64'),
        encryption: 'x25519+hkdf-sha256 / aes-256-gcm frames (see docs/BACKUP-DESIGN.md)',
        dataSha256: dataSha.digest('hex'),
        optionalGroups: includeOptional,
        tables: stats.tables,
        warnings: stats.warnings
      };
      archive.append(JSON.stringify(manifest, null, 2), { name: 'manifest.json' });
      archive.append(readme(manifest), { name: 'README.txt' });
      archive.finalize();
      archive.on('end', () => resolveDone({ ...stats, createdAt: manifest.createdAt, tableCount: Object.keys(stats.tables).length }));
    } catch (e) { fail(e); }
  });

  return { stream: archive, done, filename };
}

module.exports = { createExport, ENV_NAMES };
