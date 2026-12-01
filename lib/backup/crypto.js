'use strict';

// Backup encryption. Only Node's built-in crypto and standard constructions:
// X25519 key agreement + HKDF-SHA256 to wrap a random per-backup data key, and
// AES-256-GCM in authenticated frames for the data itself. Design note:
// docs/BACKUP-DESIGN.md.
//
//  recovery key   X25519 key pair made once. The server stores ONLY the public
//                 key. The private key is shown to the owner once, as the text
//                 "HCRK1-<base64url PKCS8>", and is never stored.
//  per backup     random 32-byte data key. A fresh ephemeral X25519 pair is made;
//                 kek = HKDF-SHA256(ECDH(ephemeral private, recovery public),
//                 salt = ephemeral public key, info = "heartcode-backup-v1").
//                 The data key is sealed with AES-256-GCM under kek (AAD = key id).
//  data           gzip, then 64 KiB frames, each sealed with AES-256-GCM under
//                 the data key. Nonce = 4 random bytes (per backup) || 8-byte
//                 frame counter. AAD = counter || final-flag, so reordering,
//                 dropping or truncating frames is detected.

const crypto = require('crypto');
const { Transform } = require('stream');

const FRAME_SIZE = 64 * 1024;
const TAG_LEN = 16;
const INFO = Buffer.from('heartcode-backup-v1');
const KEY_PREFIX = 'HCRK1-';

function keyIdOf(publicDer) {
  return crypto.createHash('sha256').update(publicDer).digest('hex').slice(0, 16);
}

/** Makes a new recovery key pair. Returns the PUBLIC part to store and the PRIVATE text to show once. */
function generateRecoveryKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const pubDer = publicKey.export({ type: 'spki', format: 'der' });
  const privDer = privateKey.export({ type: 'pkcs8', format: 'der' });
  return {
    publicKey: pubDer.toString('base64'),
    keyId: keyIdOf(pubDer),
    recoveryKeyText: KEY_PREFIX + privDer.toString('base64url')
  };
}

function parseRecoveryKey(text) {
  const t = String(text || '').trim().replace(/\s+/g, '');
  if (!t.startsWith(KEY_PREFIX)) throw new Error('That does not look like a HeartCode recovery key.');
  try {
    const privateKey = crypto.createPrivateKey({ key: Buffer.from(t.slice(KEY_PREFIX.length), 'base64url'), format: 'der', type: 'pkcs8' });
    const pubDer = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'der' });
    return { privateKey, keyId: keyIdOf(pubDer) };
  } catch (_e) {
    throw new Error('That recovery key is not valid. Check that all of it was pasted.');
  }
}

function deriveKek(sharedSecret, ephemeralPubDer) {
  return Buffer.from(crypto.hkdfSync('sha256', sharedSecret, ephemeralPubDer, INFO, 32));
}

/** Creates a data key and the wrapped form that goes in the manifest. */
function newDataKeyFor(recoveryPublicBase64) {
  const recoveryPub = crypto.createPublicKey({ key: Buffer.from(recoveryPublicBase64, 'base64'), format: 'der', type: 'spki' });
  const keyId = keyIdOf(Buffer.from(recoveryPublicBase64, 'base64'));
  const eph = crypto.generateKeyPairSync('x25519');
  const ephPubDer = eph.publicKey.export({ type: 'spki', format: 'der' });
  const kek = deriveKek(crypto.diffieHellman({ privateKey: eph.privateKey, publicKey: recoveryPub }), ephPubDer);
  const dataKey = crypto.randomBytes(32);
  const wrapNonce = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', kek, wrapNonce);
  c.setAAD(Buffer.from(keyId));
  const wrapped = Buffer.concat([c.update(dataKey), c.final(), c.getAuthTag()]);
  return {
    dataKey,
    keyId,
    wrap: { ephemeralPublicKey: ephPubDer.toString('base64'), nonce: wrapNonce.toString('base64'), wrappedKey: wrapped.toString('base64') }
  };
}

function unwrapDataKey(wrap, keyId, privateKey) {
  const ephPubDer = Buffer.from(wrap.ephemeralPublicKey, 'base64');
  const ephPub = crypto.createPublicKey({ key: ephPubDer, format: 'der', type: 'spki' });
  const kek = deriveKek(crypto.diffieHellman({ privateKey, publicKey: ephPub }), ephPubDer);
  const blob = Buffer.from(wrap.wrappedKey, 'base64');
  const d = crypto.createDecipheriv('aes-256-gcm', kek, Buffer.from(wrap.nonce, 'base64'));
  d.setAAD(Buffer.from(keyId));
  d.setAuthTag(blob.subarray(blob.length - TAG_LEN));
  try {
    return Buffer.concat([d.update(blob.subarray(0, blob.length - TAG_LEN)), d.final()]);
  } catch (_e) {
    throw new Error('This recovery key cannot open this backup.');
  }
}

function frameNonce(prefix, counter) {
  const n = Buffer.alloc(12);
  prefix.copy(n, 0);
  n.writeBigUInt64BE(BigInt(counter), 4);
  return n;
}
function frameAad(counter, isFinal) {
  const a = Buffer.alloc(9);
  a.writeBigUInt64BE(BigInt(counter), 0);
  a.writeUInt8(isFinal ? 1 : 0, 8);
  return a;
}

/** Transform: plaintext in, [len(4)][ciphertext+tag] frames out. Counts bytes for the size limit. */
class FrameEncryptor extends Transform {
  constructor(dataKey, noncePrefix, { maxBytes = 0 } = {}) {
    super();
    this.key = dataKey; this.prefix = noncePrefix; this.buf = Buffer.alloc(0);
    this.counter = 0; this.bytesOut = 0; this.maxBytes = maxBytes;
  }
  _seal(plain, isFinal) {
    const c = crypto.createCipheriv('aes-256-gcm', this.key, frameNonce(this.prefix, this.counter));
    c.setAAD(frameAad(this.counter, isFinal));
    const body = Buffer.concat([c.update(plain), c.final(), c.getAuthTag()]);
    const len = Buffer.alloc(4); len.writeUInt32BE(body.length, 0);
    this.counter += 1;
    const out = Buffer.concat([len, body]);
    this.bytesOut += out.length;
    if (this.maxBytes && this.bytesOut > this.maxBytes) throw new Error('The backup is larger than the allowed maximum size.');
    return out;
  }
  _transform(chunk, _enc, cb) {
    try {
      this.buf = Buffer.concat([this.buf, chunk]);
      while (this.buf.length > FRAME_SIZE) {
        this.push(this._seal(this.buf.subarray(0, FRAME_SIZE), false));
        this.buf = this.buf.subarray(FRAME_SIZE);
      }
      cb();
    } catch (e) { cb(e); }
  }
  _flush(cb) {
    try { this.push(this._seal(this.buf, true)); cb(); } catch (e) { cb(e); }
  }
}

/** Transform: frames in, plaintext out. Fails on any tampering, reordering or truncation. */
class FrameDecryptor extends Transform {
  constructor(dataKey, noncePrefix) {
    super();
    this.key = dataKey; this.prefix = noncePrefix; this.buf = Buffer.alloc(0);
    this.counter = 0; this.sawFinal = false;
  }
  _tryOpen(body, isFinal) {
    const d = crypto.createDecipheriv('aes-256-gcm', this.key, frameNonce(this.prefix, this.counter));
    d.setAAD(frameAad(this.counter, isFinal));
    d.setAuthTag(body.subarray(body.length - TAG_LEN));
    return Buffer.concat([d.update(body.subarray(0, body.length - TAG_LEN)), d.final()]);
  }
  _transform(chunk, _enc, cb) {
    try {
      if (this.sawFinal) throw new Error('data after the final frame');
      this.buf = Buffer.concat([this.buf, chunk]);
      while (this.buf.length >= 4) {
        const len = this.buf.readUInt32BE(0);
        if (len < TAG_LEN || len > FRAME_SIZE + TAG_LEN) throw new Error('corrupt frame length');
        if (this.buf.length < 4 + len) break;
        const body = this.buf.subarray(4, 4 + len);
        let plain;
        let isFinal = false;
        try { plain = this._tryOpen(body, false); } catch (_e) { plain = this._tryOpen(body, true); isFinal = true; }
        this.counter += 1;
        this.buf = this.buf.subarray(4 + len);
        this.push(plain);
        if (isFinal) {
          this.sawFinal = true;
          if (this.buf.length > 0) throw new Error('data after the final frame');
          break;
        }
      }
      cb();
    } catch (_e) { cb(new Error('The backup data is damaged or has been changed.')); }
  }
  _flush(cb) {
    if (!this.sawFinal) return cb(new Error('The backup data is incomplete (it was cut short).'));
    return cb();
  }
}

module.exports = {
  generateRecoveryKey, parseRecoveryKey, newDataKeyFor, unwrapDataKey, FrameEncryptor, FrameDecryptor, keyIdOf, FRAME_SIZE
};
