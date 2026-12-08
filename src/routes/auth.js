// Auth API: login (with throttling), logout, current user, CSRF token.
import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  createUser, findUser, publicUser, listUsers,
  loginThrottleStatus, recordLoginFailure, clearLoginFailures,
  createSession, validateSession, revokeSession, clientIp, getUserById, updateUser, findPasskey,
} from '../auth.js';
import { rpFromRequest, newChallenge, verifyAssertion } from '../services/webauthn.js';
import { verifyTotp, matchRecovery } from '../services/totp.js';
import { decryptSecret } from '../crypto.js';
import { hashPassword, verifyPassword, sign, verifySignature } from '../crypto.js';
import { Router, HttpError, sendJson, readJson, setCookie, clearCookie, parseCookies } from '../http.js';
import { config, paths } from '../config.js';
import { logActivity } from '../activity.js';
import { notify } from '../services/alerts.js';

let lastLoginAlert = 0;

export const SESSION_COOKIE = 'pp_session';

// First run: make an owner account with a random password, written to
// credentials.txt (0600) so the owner reads it from the device only.
export function ensureOwner() {
  if (listUsers().length > 0) return null;
  const password = generatePassword();
  const user = createUser({ username: 'admin', password, role: 'admin' });
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.writeFileSync(
    paths.credentials(),
    `DroidPanel first-login credentials\nUsername: admin\nPassword: ${password}\nChange this after signing in.\n`,
    { mode: 0o600 }
  );
  return user;
}

function generatePassword() {
  const chars = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let out = '';
  for (const b of crypto.randomBytes(16)) out += chars[b % chars.length];
  return out;
}

export function authRouter() {
  const r = new Router();

  r.post('/api/auth/login', async (req, res) => {
    const { username, password } = await readJson(req);
    if (!username || !password) throw new HttpError(400, 'username and password required');
    const ip = clientIp(req);
    const throttle = loginThrottleStatus(username, ip);
    if (throttle.blocked) {
      throw new HttpError(429, `too many attempts, try again in ${Math.ceil(throttle.waitMs / 1000)}s`);
    }
    const user = findUser(username);
    const ok = user ? verifyPassword(password, user.passwordHash) : verifyPassword(password, DUMMY_HASH);
    if (!user || !ok) {
      await recordLoginFailure(username, ip);
      await logActivity({ type: 'login_failed', username, ip });
      if (loginThrottleStatus(username, ip).blocked && Date.now() - lastLoginAlert > 10 * 60 * 1000) {
        lastLoginAlert = Date.now();
        notify('failed_logins', 'Repeated failed logins', `Several failed sign-ins for "${String(username).slice(0, 32)}" from ${ip}.`).catch(() => {});
      }
      throw new HttpError(401, 'wrong username or password');
    }
    if (user.totp?.enabled) {
      // Password is right; the second factor is still owed. No session yet.
      const exp = Date.now() + 5 * 60 * 1000;
      const body = `${user.id}.${exp}`;
      return sendJson(res, 200, { needs2fa: true, ticket: `${body}.${sign(body)}` });
    }
    await clearLoginFailures(username, ip);
    await finishLogin(req, res, user);
  });

  r.post('/api/auth/login/2fa', async (req, res) => {
    const { ticket, code } = await readJson(req);
    const [uid, exp, sig] = String(ticket || '').split('.');
    if (!uid || !verifySignature(`${uid}.${exp}`, sig) || Number(exp) < Date.now()) throw new HttpError(401, 'sign in again');
    const user = getUserById(uid);
    if (!user?.totp?.enabled) throw new HttpError(401, 'sign in again');
    const ip = clientIp(req);
    const throttle = loginThrottleStatus(user.username, ip);
    if (throttle.blocked) throw new HttpError(429, `too many attempts, try again in ${Math.ceil(throttle.waitMs / 1000)}s`);
    const ok = await checkSecondFactor(user, code);
    if (!ok) {
      await recordLoginFailure(user.username, ip);
      await logActivity({ type: 'login_2fa_failed', username: user.username, ip });
      throw new HttpError(401, 'wrong code');
    }
    await clearLoginFailures(user.username, ip);
    await finishLogin(req, res, user, '2fa');
  });

  r.post('/api/auth/passkey/options', async (req, res) => {
    let rp;
    try { rp = rpFromRequest(req); } catch (e) { throw new HttpError(400, e.message); }
    const { id, challenge } = newChallenge('login');
    sendJson(res, 200, { challengeId: id, publicKey: { challenge, rpId: rp.rpId, userVerification: 'required', timeout: 60000 } });
  });

  r.post('/api/auth/passkey/verify', async (req, res) => {
    const b = await readJson(req);
    const ip = clientIp(req);
    let rp;
    try { rp = rpFromRequest(req); } catch (e) { throw new HttpError(400, e.message); }
    const found = findPasskey(String(b.credentialId || ''));
    if (!found) throw new HttpError(401, 'unknown passkey');
    try {
      const r2 = verifyAssertion({ ...b, credential: found.passkey, rp });
      await updateUser(found.user.id, (u) => { const k = u.passkeys.find((x) => x.id === found.passkey.id); k.signCount = r2.signCount; k.lastUsedAt = new Date().toISOString(); });
    } catch (e) {
      await logActivity({ type: 'passkey_login_failed', username: found.user.username, ip });
      throw new HttpError(401, 'passkey check failed');
    }
    await finishLogin(req, res, getUserById(found.user.id), 'passkey');
  });

  r.post('/api/auth/logout', async (req, res) => {
    const cookies = parseCookies(req);
    await revokeSession(cookies[SESSION_COOKIE]);
    clearCookie(res, SESSION_COOKIE);
    sendJson(res, 200, { ok: true });
  });

  r.get('/api/auth/me', async (req, res) => {
    const auth = await requireAuth(req);
    sendJson(res, 200, { user: publicUser(auth.user), csrfToken: auth.session.csrf });
  });

  return r;
}

// A fixed scrypt hash so unknown usernames cost the same as wrong passwords.
const DUMMY_HASH = hashPassword('not-the-password');

export async function requireAuth(req) {
  const cookies = parseCookies(req);
  const auth = await validateSession(req, cookies[SESSION_COOKIE]);
  if (!auth) throw new HttpError(401, `not signed in${req.authWhy ? ` (${req.authWhy})` : ''}`);
  return auth;
}

export function requireRole(auth, ...roles) {
  if (!roles.includes(auth.user.role)) throw new HttpError(403, 'insufficient role');
}

async function finishLogin(req, res, user, via = 'password') {
  const { token, csrf } = await createSession(req, user);
  setCookie(res, SESSION_COOKIE, token, { maxAge: config.sessionTtlMs });
  await logActivity({ type: 'login_success', username: user.username, ip: clientIp(req), via });
  sendJson(res, 200, { user: publicUser(user), csrfToken: csrf });
}

// TOTP code (with replay protection) or a one-time recovery code.
async function checkSecondFactor(user, code) {
  const step = verifyTotp(decryptSecret(user.totp.secret), code);
  if (step !== null) {
    if (step <= (user.totp.lastStep || 0)) return false; // same code reused
    await updateUser(user.id, (u) => { u.totp.lastStep = step; });
    return true;
  }
  const i = matchRecovery(user.totp.recovery || [], code);
  if (i < 0) return false;
  await updateUser(user.id, (u) => { u.totp.recovery.splice(i, 1); });
  return true;
}
