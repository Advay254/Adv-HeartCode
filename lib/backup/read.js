'use strict';

// Opens a backup zip from disk and walks its decrypted lines. Used by Verify and
// Restore. Verification is a read-only pass: it writes nothing anywhere.

const fs = require('fs');
const zlib = require('zlib');
const crypto = require('crypto');
const readline = require('readline');
const unzipper = require('unzipper');
const pkg = require('../../package.json');
const { parseRecoveryKey, unwrapDataKey, FrameDecryptor } = require('./crypto');

function cmpVersion(a, b) {
  const x = String(a).split('.').map(Number); const y = String(b).split('.').map(Number);
  for (let i = 0; i < 3; i += 1) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0) ? -1 : 1; }
  return 0;
}

async function openBackup(zipPath, recoveryKeyText) {
  let dir;
  try { dir = await unzipper.Open.file(zipPath); } catch (_e) { throw new Error('That file is not a HeartCode backup (it is not a readable zip).'); }
  const find = (n) => dir.files.find((f) => f.path === n);
  const mf = find('manifest.json'); const data = find('data.enc');
  if (!mf || !data) throw new Error('That zip is missing manifest.json or data.enc, so it is not a complete HeartCode backup.');
  if (mf.uncompressedSize > 2 * 1024 * 1024) throw new Error('The backup manifest is unexpectedly large.');
  let manifest;
  try { manifest = JSON.parse((await mf.buffer()).toString('utf8')); } catch (_e) { throw new Error('The backup manifest cannot be read.'); }
  if (manifest.format !== 1) throw new Error('This backup was made by a format this version does not understand.');
  if (cmpVersion(manifest.schemaVersion, pkg.version) > 0) {
    throw new Error(`This backup is from a newer version (${manifest.schemaVersion}) than this app (${pkg.version}). Update the app first.`);
  }
  const key = parseRecoveryKey(recoveryKeyText);
  if (key.keyId !== manifest.recoveryKeyId) throw new Error('This recovery key does not belong to this backup.');
  const dataKey = unwrapDataKey(manifest.wrap, manifest.recoveryKeyId, key.privateKey);
  const prefix = Buffer.from(manifest.noncePrefix, 'base64');

  /** Fresh async iterator of decrypted lines. Also checks the encrypted file's SHA-256. */
  function lines() {
    const sha = crypto.createHash('sha256');
    const raw = data.stream();
    raw.on('data', (c) => sha.update(c));
    const dec = new FrameDecryptor(dataKey, prefix);
    raw.on('error', (e) => dec.destroy(e));
    const text = raw.pipe(dec).pipe(zlib.createGunzip());
    dec.on('error', (e) => text.destroy(e));
    const rl = readline.createInterface({ input: text, crlfDelay: Infinity });
    return { rl, checkFile: () => sha.digest('hex') === manifest.dataSha256 };
  }
  return { manifest, lines };
}

/** Read-only check: decrypts everything, recomputes per-table counts and checksums. */
async function verifyBackup(zipPath, recoveryKeyText) {
  const { manifest, lines } = await openBackup(zipPath, recoveryKeyText);
  const { rl, checkFile } = lines();
  const seen = {};
  let current = null; let hash = null; let count = 0;
  const closeTable = () => { if (current) seen[current] = { rows: count, sha256: hash.digest('hex') }; };
  try {
    for await (const line of rl) {
      if (!line) continue;
      const obj = JSON.parse(line);
      if (obj.$order) continue;
      if (obj.$table) { closeTable(); current = obj.$table; hash = crypto.createHash('sha256'); count = 0; hash.update(`${line}\n`); continue; }
      hash.update(`${line}\n`); count += 1;
    }
    closeTable();
  } catch (e) {
    throw new Error(e.message && /damaged|incomplete|cannot open/.test(e.message) ? e.message : 'The backup data could not be read. The file may be damaged.');
  }
  if (!checkFile()) throw new Error('The encrypted data does not match the checksum in the manifest. The file is damaged or was changed.');
  const problems = [];
  for (const [t, info] of Object.entries(manifest.tables || {})) {
    const got = seen[t];
    if (!got) problems.push(`Table ${t} is listed but missing from the data.`);
    else if (got.rows !== info.rows) problems.push(`Table ${t}: expected ${info.rows} rows, found ${got.rows}.`);
    else if (got.sha256 !== info.sha256) problems.push(`Table ${t}: checksum does not match.`);
  }
  if (problems.length) throw new Error(problems.join(' '));
  return {
    ok: true,
    createdAt: manifest.createdAt,
    appVersion: manifest.appVersion,
    schemaVersion: manifest.schemaVersion,
    optionalGroups: manifest.optionalGroups || [],
    warnings: manifest.warnings || [],
    tables: Object.fromEntries(Object.entries(manifest.tables || {}).map(([t, i]) => [t, i.rows]))
  };
}

module.exports = { openBackup, verifyBackup };
