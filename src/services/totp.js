// RFC 6238 TOTP (SHA-1, 6 digits, 30s) and one-time recovery codes.
import crypto from 'node:crypto';
import { hashPassword, verifyPassword } from '../crypto.js';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(str) {
  let bits = 0, value = 0; const out = [];
  for (const ch of String(str).toUpperCase().replace(/[=\s]/g, '')) {
    const i = B32.indexOf(ch);
    if (i < 0) throw new Error('bad base32');
    value = (value << 5) | i; bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}

export function newSecret() { return base32Encode(crypto.randomBytes(20)); }

export function hotp(secret, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac('sha1', base32Decode(secret)).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1e6).padStart(6, '0');
}

// Returns the matched time step (for replay protection) or null. +-1 step drift.
export function verifyTotp(secret, code, now = Date.now()) {
  const c = String(code || '').replace(/\s/g, '');
  if (!/^\d{6}$/.test(c)) return null;
  const step = Math.floor(now / 30000);
  for (const d of [0, -1, 1]) {
    const exp = hotp(secret, step + d);
    if (crypto.timingSafeEqual(Buffer.from(exp), Buffer.from(c))) return step + d;
  }
  return null;
}

export function otpauthUri(secret, account, issuer = 'DroidPanel') {
  return `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(account)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&digits=6&period=30`;
}

export function newRecoveryCodes(n = 8) {
  const plain = Array.from({ length: n }, () => {
    const h = crypto.randomBytes(5).toString('hex');
    return `${h.slice(0, 5)}-${h.slice(5)}`;
  });
  return { plain, hashed: plain.map((p) => hashPassword(p)) };
}

// Returns index of matching unused recovery code or -1.
export function matchRecovery(hashed, code) {
  const c = String(code || '').trim().toLowerCase();
  for (let i = 0; i < hashed.length; i++) if (verifyPassword(c, hashed[i])) return i;
  return -1;
}
