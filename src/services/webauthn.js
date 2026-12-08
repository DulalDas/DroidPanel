// Minimal WebAuthn (passkeys) relying party. ES256 only, attestation "none".
// ES256 is what iOS, Android, Windows Hello and security keys all offer.
import crypto from 'node:crypto';

// ---- tiny CBOR decoder (maps, arrays, ints, bytes, text) ----
export function cborDecode(buf) {
  let pos = 0;
  function read() {
    const ib = buf[pos++];
    const major = ib >> 5;
    const info = ib & 31;
    let val;
    if (info < 24) val = info;
    else if (info === 24) val = buf[pos++];
    else if (info === 25) { val = buf.readUInt16BE(pos); pos += 2; }
    else if (info === 26) { val = buf.readUInt32BE(pos); pos += 4; }
    else throw new Error('cbor: unsupported length');
    switch (major) {
      case 0: return val;
      case 1: return -1 - val;
      case 2: { const b = buf.subarray(pos, pos + val); pos += val; return Buffer.from(b); }
      case 3: { const s = buf.toString('utf8', pos, pos + val); pos += val; return s; }
      case 4: return Array.from({ length: val }, read);
      case 5: { const m = new Map(); for (let i = 0; i < val; i++) { const k = read(); m.set(k, read()); } return m; }
      default: throw new Error('cbor: unsupported type');
    }
  }
  const out = read();
  return { value: out, length: pos };
}

const challenges = new Map(); // id -> { challenge, userId, purpose, exp }
function sweep() { const now = Date.now(); for (const [k, v] of challenges) if (v.exp < now) challenges.delete(k); }

export function newChallenge(purpose, userId = null) {
  sweep();
  const id = crypto.randomBytes(12).toString('base64url');
  const challenge = crypto.randomBytes(32).toString('base64url');
  challenges.set(id, { challenge, userId, purpose, exp: Date.now() + 5 * 60 * 1000 });
  return { id, challenge };
}

function takeChallenge(id, purpose) {
  const c = challenges.get(id);
  challenges.delete(id);
  if (!c || c.purpose !== purpose || c.exp < Date.now()) throw new Error('challenge expired, try again');
  return c;
}

// rpId/origin come from the browser's Origin header, which must match Host.
export function rpFromRequest(req) {
  const origin = req.headers.origin;
  const host = req.headers.host;
  if (!origin || !host) throw new Error('missing origin');
  const u = new URL(origin);
  if (u.host !== host) throw new Error('origin does not match host');
  return { origin: u.origin, rpId: u.hostname };
}

function checkClientData(clientDataJSON, type, challenge, origin) {
  const cd = JSON.parse(Buffer.from(clientDataJSON, 'base64url').toString('utf8'));
  if (cd.type !== type) throw new Error('wrong ceremony type');
  if (cd.challenge !== challenge) throw new Error('challenge mismatch');
  if (cd.origin !== origin) throw new Error('origin mismatch');
  return cd;
}

function parseAuthData(ad) {
  return { rpIdHash: ad.subarray(0, 32), flags: ad[32], signCount: ad.readUInt32BE(33), rest: ad.subarray(37) };
}

const sha256 = (b) => crypto.createHash('sha256').update(b).digest();

export function verifyRegistration({ challengeId, clientDataJSON, attestationObject, rp }) {
  const c = takeChallenge(challengeId, 'register');
  checkClientData(clientDataJSON, 'webauthn.create', c.challenge, rp.origin);
  const att = cborDecode(Buffer.from(attestationObject, 'base64url')).value;
  const authData = att.get('authData');
  const p = parseAuthData(authData);
  if (!p.rpIdHash.equals(sha256(Buffer.from(rp.rpId)))) throw new Error('rp id mismatch');
  if (!(p.flags & 1)) throw new Error('user presence required');
  if (!(p.flags & 0x40)) throw new Error('no credential data');
  const idLen = p.rest.readUInt16BE(16);
  const credId = p.rest.subarray(18, 18 + idLen);
  const cose = cborDecode(p.rest.subarray(18 + idLen)).value;
  if (cose.get(3) !== -7 || cose.get(1) !== 2) throw new Error('only ES256 passkeys are supported');
  const jwk = { kty: 'EC', crv: 'P-256', x: cose.get(-2).toString('base64url'), y: cose.get(-3).toString('base64url') };
  const spki = crypto.createPublicKey({ key: jwk, format: 'jwk' }).export({ type: 'spki', format: 'der' });
  return { userId: c.userId, credential: { id: credId.toString('base64url'), publicKey: spki.toString('base64'), signCount: p.signCount, createdAt: new Date().toISOString() } };
}

export function verifyAssertion({ challengeId, credentialId, clientDataJSON, authenticatorData, signature, credential, rp }) {
  const c = takeChallenge(challengeId, 'login');
  checkClientData(clientDataJSON, 'webauthn.get', c.challenge, rp.origin);
  const ad = Buffer.from(authenticatorData, 'base64url');
  const p = parseAuthData(ad);
  if (!p.rpIdHash.equals(sha256(Buffer.from(rp.rpId)))) throw new Error('rp id mismatch');
  if (!(p.flags & 1)) throw new Error('user presence required');
  if (!(p.flags & 4)) throw new Error('user verification (biometric or PIN) required');
  const key = crypto.createPublicKey({ key: Buffer.from(credential.publicKey, 'base64'), format: 'der', type: 'spki' });
  const signed = Buffer.concat([ad, sha256(Buffer.from(clientDataJSON, 'base64url'))]);
  if (!crypto.verify('sha256', signed, key, Buffer.from(signature, 'base64url'))) throw new Error('bad signature');
  // Counter must grow when the authenticator uses one (clone detection).
  if ((p.signCount || credential.signCount) && p.signCount <= credential.signCount) throw new Error('credential counter went backwards');
  void credentialId;
  return { signCount: p.signCount };
}
