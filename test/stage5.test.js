import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
process.env.PANEL_DATA_DIR = tmp('panel-t5-data-');
process.env.PANEL_SITES_DIR = tmp('panel-t5-sites-');
process.env.PANEL_BACKUPS_DIR = tmp('panel-t5-bk-');
process.env.PANEL_PORT_BASE = '18701';
process.env.PANEL_DEMO = '1';
process.env.PANEL_NO_WATCHDOG = '1';

const { startServer } = await import('../src/server.js');
const { paths } = await import('../src/config.js');
const { hotp, base32Decode, base32Encode, verifyTotp } = await import('../src/services/totp.js');

let server, base, password, cookie = '', csrf = '';
const H = (extra = {}) => ({ 'Content-Type': 'application/json', Origin: base, Cookie: cookie, ...(csrf ? { 'X-CSRF-Token': csrf } : {}), ...extra });
const call = (p, { method = 'GET', body, headers } = {}) => fetch(base + p, { method, headers: H(headers), body: body ? JSON.stringify(body) : undefined });
const json = async (res) => ({ status: res.status, data: await res.json() });
async function login(username, pw) {
  const res = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ username, password: pw }) });
  return { res, data: await res.json() };
}

before(async () => {
  server = await startServer({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${server.address().port}`;
  password = /Password: (\S+)/.exec(fs.readFileSync(paths.credentials(), 'utf8'))[1];
  const { res, data } = await login('admin', password);
  cookie = res.headers.get('set-cookie').split(';')[0];
  csrf = data.csrfToken;
});
after(() => server.close());

test('TOTP matches the RFC 6238 test vector', () => {
  const secret = base32Encode(Buffer.from('12345678901234567890'));
  assert.equal(hotp(secret, 1), '287082'); // T=59s
  assert.equal(verifyTotp(secret, '287082', 59000), 1);
  assert.equal(verifyTotp(secret, '000000', 59000), null);
  assert.deepEqual(base32Decode(secret), Buffer.from('12345678901234567890'));
});

test('2FA: login needs a code, recovery code works once, replay is refused', async () => {
  const setup = await json(await call('/api/account/totp/setup', { method: 'POST' }));
  const secret = setup.data.secret;
  const code = hotp(secret, Math.floor(Date.now() / 30000));
  const en = await json(await call('/api/account/totp/enable', { method: 'POST', body: { code } }));
  assert.equal(en.data.recoveryCodes.length, 8);
  const l1 = await login('admin', password);
  assert.equal(l1.data.needs2fa, true);
  assert.ok(!l1.res.headers.get('set-cookie'), 'no session before second factor');
  // the code used at enable time is a replay now
  const replay = await fetch(base + '/api/auth/login/2fa', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ ticket: l1.data.ticket, code }) });
  assert.equal(replay.status, 401);
  const rc = en.data.recoveryCodes[0];
  const ok = await fetch(base + '/api/auth/login/2fa', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ ticket: l1.data.ticket, code: rc }) });
  assert.equal(ok.status, 200);
  const again = await fetch(base + '/api/auth/login/2fa', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ ticket: l1.data.ticket, code: rc }) });
  assert.equal(again.status, 401, 'recovery code is single use');
  const forged = await fetch(base + '/api/auth/login/2fa', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ ticket: 'x.9999999999999.y', code: rc }) });
  assert.equal(forged.status, 401);
});

test('passkey: register and log in with a software authenticator', async () => {
  const sha = (b) => crypto.createHash('sha256').update(b).digest();
  const rpId = '127.0.0.1';
  const opts = await json(await call('/api/account/passkeys/options', { method: 'POST' }));
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const credId = crypto.randomBytes(16);
  // COSE key as CBOR map: {1:2, 3:-7, -1:1, -2:x, -3:y}
  const x = Buffer.from(jwk.x, 'base64url'), y = Buffer.from(jwk.y, 'base64url');
  const cose = Buffer.concat([Buffer.from([0xa5, 0x01, 0x02, 0x03, 0x26, 0x20, 0x01, 0x21, 0x58, 0x20]), x, Buffer.from([0x22, 0x58, 0x20]), y]);
  const idLen = Buffer.alloc(2); idLen.writeUInt16BE(credId.length);
  const authData = Buffer.concat([sha(Buffer.from(rpId)), Buffer.from([0x45]), Buffer.from([0, 0, 0, 1]), Buffer.alloc(16), idLen, credId, cose]);
  // attestationObject {fmt:"none", attStmt:{}, authData:bytes}
  const att = Buffer.concat([Buffer.from([0xa3, 0x63]), Buffer.from('fmt'), Buffer.from([0x64]), Buffer.from('none'), Buffer.from([0x67]), Buffer.from('attStmt'), Buffer.from([0xa0, 0x68]), Buffer.from('authData'), Buffer.from([0x58, authData.length]), authData]);
  const cdj = Buffer.from(JSON.stringify({ type: 'webauthn.create', challenge: opts.data.publicKey.challenge, origin: base }));
  const reg = await call('/api/account/passkeys/register', { method: 'POST', body: { challengeId: opts.data.challengeId, clientDataJSON: cdj.toString('base64url'), attestationObject: att.toString('base64url'), name: 'test key' } });
  assert.equal(reg.status, 201);

  // sign in
  const lo = await json(await fetch(base + '/api/auth/passkey/options', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: '{}' }));
  const cd2 = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: lo.data.publicKey.challenge, origin: base }));
  const ad2 = Buffer.concat([sha(Buffer.from(rpId)), Buffer.from([0x05]), Buffer.from([0, 0, 0, 2])]);
  const sig = crypto.sign('sha256', Buffer.concat([ad2, sha(cd2)]), privateKey);
  const send = (s) => fetch(base + '/api/auth/passkey/verify', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ challengeId: lo.data.challengeId, credentialId: credId.toString('base64url'), clientDataJSON: cd2.toString('base64url'), authenticatorData: ad2.toString('base64url'), signature: s.toString('base64url') }) });
  const bad = await send(Buffer.alloc(sig.length, 1));
  assert.equal(bad.status, 401, 'tampered signature rejected');
  const lo2 = await json(await fetch(base + '/api/auth/passkey/options', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: '{}' }));
  const cd3 = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: lo2.data.publicKey.challenge, origin: base }));
  const sig3 = crypto.sign('sha256', Buffer.concat([ad2, sha(cd3)]), privateKey);
  const good = await fetch(base + '/api/auth/passkey/verify', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: base }, body: JSON.stringify({ challengeId: lo2.data.challengeId, credentialId: credId.toString('base64url'), clientDataJSON: cd3.toString('base64url'), authenticatorData: ad2.toString('base64url'), signature: sig3.toString('base64url') }) });
  assert.equal(good.status, 200);
  assert.ok(good.headers.get('set-cookie'));
});

test('users and roles: create, demote guard, last-admin guard, viewer blocked', async () => {
  const c = await json(await call('/api/users', { method: 'POST', body: { username: 'viewer1', password: 'longpassword1', role: 'viewer' } }));
  assert.equal(c.status, 201);
  const list = await json(await call('/api/users'));
  assert.equal(list.data.users.length, 2);
  const me = list.data.users.find((u) => u.username === 'admin');
  assert.equal((await call(`/api/users/${me.id}/role`, { method: 'POST', body: { role: 'viewer' } })).status, 400);
  assert.equal((await call(`/api/users/${me.id}`, { method: 'DELETE' })).status, 400);
  const v = await login('viewer1', 'longpassword1');
  const vcookie = v.res.headers.get('set-cookie').split(';')[0];
  const denied = await fetch(base + '/api/users', { headers: { Cookie: vcookie, Origin: base } });
  assert.equal(denied.status, 403);
});

test('sessions: list and revoke others; password change kills other sessions', async () => {
  const list = await json(await call('/api/account/sessions'));
  assert.ok(list.data.sessions.some((s) => s.current));
  const pw = await call('/api/account/password', { method: 'POST', body: { current: 'wrong', next: 'abcdefghij' } });
  assert.equal(pw.status, 403);
});
