// Stage 5 API: 2FA, passkeys, sessions, users and roles.
import { Router, HttpError, sendJson, readJson } from '../http.js';
import { requireAuth, requireRole } from './auth.js';
import {
  createUser, deleteUser, updateUser, getUserById, listAllUsersDetailed, listSessionsForUser,
  revokeSessionById, revokeAllSessions, ROLES,
} from '../auth.js';
import { hashPassword, verifyPassword, encryptSecret, decryptSecret } from '../crypto.js';
import { newSecret, otpauthUri, verifyTotp, newRecoveryCodes } from '../services/totp.js';
import { rpFromRequest, newChallenge, verifyRegistration } from '../services/webauthn.js';
import { logActivity } from '../activity.js';
import { notify } from '../services/alerts.js';

export function accountRouter() {
  const r = new Router();

  // ---------------------------------------------------------- 2FA
  r.post('/api/account/totp/setup', async (req, res) => {
    const { user } = await requireAuth(req);
    if (user.totp?.enabled) throw new HttpError(400, '2FA is already on');
    const secret = newSecret();
    await updateUser(user.id, (u) => { u.totp = { enabled: false, pending: encryptSecret(secret) }; });
    sendJson(res, 200, { secret, uri: otpauthUri(secret, user.username) });
  });

  r.post('/api/account/totp/enable', async (req, res) => {
    const { user } = await requireAuth(req);
    const { code } = await readJson(req);
    const fresh = getUserById(user.id);
    if (!fresh.totp?.pending) throw new HttpError(400, 'start setup first');
    const secret = decryptSecret(fresh.totp.pending);
    const step = verifyTotp(secret, code);
    if (step === null) throw new HttpError(400, 'that code is not right');
    const codes = newRecoveryCodes();
    await updateUser(user.id, (u) => { u.totp = { enabled: true, secret: encryptSecret(secret), lastStep: step, recovery: codes.hashed }; });
    await logActivity({ type: '2fa_enabled', name: user.username });
    sendJson(res, 200, { recoveryCodes: codes.plain });
  });

  r.post('/api/account/totp/disable', async (req, res) => {
    const { user } = await requireAuth(req);
    const { password } = await readJson(req);
    if (!verifyPassword(String(password || ''), user.passwordHash)) throw new HttpError(403, 'wrong password');
    await updateUser(user.id, (u) => { u.totp = null; });
    await logActivity({ type: '2fa_disabled', name: user.username });
    notify('security', '2FA turned off', `Two-factor login was turned off for ${user.username}.`).catch(() => {});
    sendJson(res, 200, { ok: true });
  });

  // ------------------------------------------------------- passkeys
  r.get('/api/account/passkeys', async (req, res) => {
    const { user } = await requireAuth(req);
    sendJson(res, 200, { passkeys: (user.passkeys || []).map((k) => ({ id: k.id, name: k.name, createdAt: k.createdAt, lastUsedAt: k.lastUsedAt || null })) });
  });

  r.post('/api/account/passkeys/options', async (req, res) => {
    const { user } = await requireAuth(req);
    let rp;
    try { rp = rpFromRequest(req); } catch (e) { throw new HttpError(400, e.message); }
    const { id, challenge } = newChallenge('register', user.id);
    sendJson(res, 200, {
      challengeId: id,
      publicKey: {
        challenge,
        rp: { id: rp.rpId, name: 'DroidPanel' },
        user: { id: Buffer.from(user.id).toString('base64url'), name: user.username, displayName: user.username },
        pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
        authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
        excludeCredentials: (user.passkeys || []).map((k) => ({ type: 'public-key', id: k.id })),
        attestation: 'none',
        timeout: 60000,
      },
    });
  });

  r.post('/api/account/passkeys/register', async (req, res) => {
    const { user } = await requireAuth(req);
    const b = await readJson(req);
    let out;
    try {
      out = verifyRegistration({ ...b, rp: rpFromRequest(req) });
    } catch (e) { throw new HttpError(400, e.message); }
    if (out.userId !== user.id) throw new HttpError(400, 'challenge was for another user');
    out.credential.name = String(b.name || 'Passkey').slice(0, 40);
    await updateUser(user.id, (u) => { u.passkeys = [...(u.passkeys || []), out.credential]; });
    await logActivity({ type: 'passkey_added', name: user.username });
    sendJson(res, 201, { id: out.credential.id });
  });

  r.post('/api/account/passkeys/delete', async (req, res) => {
    const { user } = await requireAuth(req);
    const { id } = await readJson(req);
    await updateUser(user.id, (u) => { u.passkeys = (u.passkeys || []).filter((k) => k.id !== id); });
    sendJson(res, 200, { ok: true });
  });

  // ------------------------------------------------------- sessions
  r.get('/api/account/sessions', async (req, res) => {
    const { user, session } = await requireAuth(req);
    const list = await listSessionsForUser(user.id);
    sendJson(res, 200, { sessions: list.map((s) => ({ ...s, current: s.id === session.id })) });
  });

  r.post('/api/account/sessions/revoke', async (req, res) => {
    const { user, session } = await requireAuth(req);
    const { id, all } = await readJson(req);
    if (all) await revokeAllSessions(user.id, session.id);
    else await revokeSessionById(user.id, id);
    sendJson(res, 200, { ok: true });
  });

  r.post('/api/account/password', async (req, res) => {
    const { user, session } = await requireAuth(req);
    const { current, next } = await readJson(req);
    if (!verifyPassword(String(current || ''), user.passwordHash)) throw new HttpError(403, 'current password is wrong');
    if (typeof next !== 'string' || next.length < 8) throw new HttpError(400, 'new password must be at least 8 characters');
    await updateUser(user.id, (u) => { u.passwordHash = hashPassword(next); });
    await revokeAllSessions(user.id, session.id);
    await logActivity({ type: 'password_changed', name: user.username });
    sendJson(res, 200, { ok: true });
  });

  // ---------------------------------------------------------- users
  r.get('/api/users', async (req, res) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    sendJson(res, 200, { users: listAllUsersDetailed(), roles: ROLES });
  });

  r.post('/api/users', async (req, res) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    const { username, password, role } = await readJson(req);
    try {
      const u = createUser({ username, password, role });
      await logActivity({ type: 'user_created', name: u.username, by: auth.user.username });
      sendJson(res, 201, { user: u });
    } catch (e) { throw new HttpError(400, e.message); }
  });

  r.post('/api/users/:id/role', async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    const { role } = await readJson(req);
    if (!ROLES.includes(role)) throw new HttpError(400, 'invalid role');
    if (params.id === auth.user.id && role !== 'admin') throw new HttpError(400, 'you cannot demote yourself');
    try { await updateUser(params.id, (u) => { u.role = role; }); } catch (e) { throw new HttpError(404, e.message); }
    sendJson(res, 200, { ok: true });
  });

  r.delete('/api/users/:id', async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    if (params.id === auth.user.id) throw new HttpError(400, 'you cannot delete yourself');
    try { await deleteUser(params.id); } catch (e) { throw new HttpError(400, e.message); }
    await logActivity({ type: 'user_deleted', by: auth.user.username });
    sendJson(res, 200, { ok: true });
  });

  return r;
}
