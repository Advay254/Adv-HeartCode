# Backup and restore: design note

## What it protects against
The database is lost, or you move to another host or database provider. You deploy HeartCode on the new host with an empty database, sign in, choose **Restore from backup**, and give it the backup file and your recovery key.

## What a backup contains
`heartcode-backup-YYYYMMDD-HHMM.zip` holds:
- `data.enc`: all tables, encrypted.
- `manifest.json` (plain, no secrets, no personal data): versions, creation time, every table's row count and SHA-256, optional groups, the recovery key id and the wrapped data key.
- `README.txt`: restore steps and environment variable NAMES.

Every table in the `public` schema is included automatically, except: `admin_sessions`, `admin_security` (two-factor secret and recovery codes: the new admin enrols again), `build_renders`, `exchange_rates`, `schema_version`, `setup_state`, `backup_api_tokens`, `ai_usage_daily`. Optional, off by default: `funnel_events`, `activity_events`, `email_log`, `free_referral_hits`. A table added by a later migration is therefore backed up without code changes. Environment variables and their values are never read.

## Cryptography (Node built-in `crypto` only, no custom algorithms)
1. The owner's **recovery key** is an X25519 key pair made once. HeartCode stores only the public key (`backup_config`). The private key is shown once as `HCRK1-...` and never stored.
2. Each backup gets a random 32-byte **data key**. A fresh ephemeral X25519 pair is made; `kek = HKDF-SHA256(ECDH(ephemeral private, recovery public), salt = ephemeral public key, info = "heartcode-backup-v1")`. The data key is sealed with AES-256-GCM under `kek` (AAD = recovery key id) and the result goes in the manifest.
3. The data is newline-delimited JSON, gzipped, then cut into 64 KiB frames, each sealed with AES-256-GCM under the data key. Nonce = 4 random bytes (per backup) plus an 8-byte frame counter. AAD = the counter plus a final-frame flag, so reordered, removed, repeated or truncated frames fail to open.
4. The manifest records the SHA-256 of `data.enc` and of every table's lines. Verify recomputes all of it.

A stolen backup file, or a stolen export token, is useless without the recovery key. **If the recovery key is lost, existing backups cannot be opened.** Rotating the key makes a new key for new backups; older backups still need the old key.

## Secrets
Stored secrets are encrypted with the host's `ENCRYPTION_KEY`. On export every field whose name ends in `_encrypted` (a column, or a key inside a JSON column such as `config.api_key_encrypted`) is decrypted and kept inside the encrypted data; on import it is encrypted again with the NEW host's `ENCRYPTION_KEY`. The old key is not needed.

## Memory and time
Rows are read in batches of 500 by primary key inside one read-only `REPEATABLE READ` snapshot, streamed through gzip and encryption into the zip. Nothing is held in full. Limits: `BACKUP_MAX_BYTES` (default 500 MB), `BACKUP_MAX_MS` (default 10 minutes), `BACKUP_MAX_UPLOAD_MB` (default 100) enforced while the upload is received. Uploads go to a temporary file that is always removed.

## Restore
Allowed only when `setup_state` is `pending` and there are no deployed sites, reviews or withdrawals. The whole file is verified first (nothing is written). Then, in ONE transaction: seeded rows are deleted (children first; `withdrawal_audit` is insert-only), backup rows are inserted by column name (new columns take defaults, removed columns are skipped, both reported), serial sequences are reset, and secrets are re-encrypted. Any error rolls everything back and the install stays `pending`. Wrong recovery keys are throttled like admin logins.

## n8n
Create a token on the Backup page (shown once). HTTP Request node: method `POST`, URL `https://YOUR-DOMAIN/api/backup/export`, header `Authorization: Bearer YOUR_TOKEN`, Response Format `File`. Six exports per hour per token and per address. A wrong token gets a generic 401 and counts toward a lockout. Save the file somewhere you control. If no backup has succeeded for N days (default 3) the admin gets a notification.

## ClarityHeart
Your clients' sites live in ClarityHeart. A restored `deployed_sites` table holds links only, so export ClarityHeart on the same schedule.

## Tested here
Export, verify (right key, wrong key, tampered file), and restore into an empty database that used a different `ENCRYPTION_KEY` were run against PostgreSQL 16, including secret re-encryption, sequence reset and refusal of a second restore.
