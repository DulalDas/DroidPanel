// Users, sessions, roles and login throttling.
import crypto from 'node:crypto';
import { JsonStore } from './store.js';
import { config, paths } from './config.js';
import { hashPassword, verifyPassword, randomToken, sign, verifySignature } from './crypto.js';

export const ROLES = ['admin', 'developer', 'viewer'];

const usersStore = new JsonStore(paths.users(), { users: [] });
const sessionsStore = new JsonStore(paths.sessions(), { sessions: [] });
const throttleStore = new JsonStore(paths.throttle(), { attempts: {} });

// ---------------------------------------------------------------- users

export function createUser({ username, password, role = 'admin' }) {
  if (!/^[a-zA-Z0-9_.-]{2,32}$/.test(username)) throw new Error('invalid username');
  if (!ROLES.includes(role)) throw new Error('invalid role');
  if (typeof password !== 'string' || password.length < 8) throw new Error('password must be at least 8 characters');
  const data = usersStore.read();
  if (data.users.some((u) => u.username.toLowerCase() === username.toLowerCase())) {
    throw new Error('user already exists');
  }
  const user = {
    id: crypto.randomUUID(),
    username,
    role,
    passwordHash: hashPassword(password),
    totp: null,            // filled in by the 2FA stage
    passkeys: [],          // filled in by the WebAuthn stage
    createdAt: new Date().toISOString(),
  };
  data.users.push(user);
  usersStore.write(data);
  return publicUser(user);
}

export function publicUser(u) {
  return { id: u.id, username: u.username, role: u.role, totpEnabled: Boolean(u.totp), createdAt: u.createdAt };
}

export function findUser(username) {
  return usersStore.read().users.find((u) => u.username.toLowerCase() === String(username).toLowerCase()) || null;
}

export function getUserById(id) {
  return usersStore.read().users.find((u) => u.id === id) || null;
}

export function listUsers() {
  return usersStore.read().users.map(publicUser);
}

// ------------------------------------------------------------- throttling
// Two guards: exponential backoff per username+IP pair, and a hard per-IP
// block once one source racks up many failures (e.g. a password sprayer).
// Old entries are cleaned up automatically.

const BACKOFF_CAP_MS = 15 * 60 * 1000;
const IP_FAILURE_LIMIT = 20;

function throttleKeys(username, ip) {
  return [`user:${String(username).toLowerCase()}@${ip}`, `ip:${ip}`];
}

export function loginThrottleStatus(username, ip) {
  const { attempts } = throttleStore.read();
  let waitMs = 0;
  const pairKey = throttleKeys(username, ip)[0];
  const pair = attempts[pairKey];
  // First few mistakes are free (typos happen), then exponential backoff.
  if (pair && pair.failures > 3) {
    const backoff = Math.min(BACKOFF_CAP_MS, 1000 * 2 ** (pair.failures - 3));
    const until = pair.lastAt + backoff;
    if (until > Date.now()) waitMs = Math.max(waitMs, until - Date.now());
  }
  const ipRec = attempts[`ip:${ip}`];
  if (ipRec && ipRec.failures >= IP_FAILURE_LIMIT) {
    const until = ipRec.lastAt + BACKOFF_CAP_MS;
    if (until > Date.now()) waitMs = Math.max(waitMs, until - Date.now());
  }
  return { blocked: waitMs > 0, waitMs };
}

export async function recordLoginFailure(username, ip) {
  await throttleStore.update((data) => {
    for (const key of throttleKeys(username, ip)) {
      const rec = data.attempts[key] || { failures: 0, lastAt: 0 };
      data.attempts[key] = { failures: rec.failures + 1, lastAt: Date.now() };
    }
    // Cleanup: drop entries quiet for more than a day.
    const cutoff = Date.now() - 24 * 60 * 60 * 1000;
    for (const [k, rec] of Object.entries(data.attempts)) {
      if (rec.lastAt < cutoff) delete data.attempts[k];
    }
    return data;
  });
}

export async function clearLoginFailures(username, ip) {
  await throttleStore.update((data) => {
    for (const key of throttleKeys(username, ip)) delete data.attempts[key];
    return data;
  });
}

// --------------------------------------------------------------- sessions
// Persistent sessions (30 days), bound to a fingerprint of the client
// (user-agent + /24 of the IP) so a stolen cookie is harder to replay.

function fingerprint(req) {
  const ua = req.headers['user-agent'] || '';
  const ip = clientIp(req);
  const subnet = ip.includes(':') ? ip.split(':').slice(0, 4).join(':') : ip.split('.').slice(0, 3).join('.');
  return crypto.createHash('sha256').update(`${ua}|${subnet}`).digest('base64url');
}

export function clientIp(req) {
  // The panel never sits behind an untrusted proxy; use the socket address.
  return req.socket.remoteAddress || '';
}

export async function createSession(req, user) {
  const token = randomToken(32);
  const session = {
    id: crypto.randomUUID(),
    tokenHash: crypto.createHash('sha256').update(token).digest('base64url'),
    userId: user.id,
    csrf: randomToken(24),
    fingerprint: fingerprint(req),
    createdAt: new Date().toISOString(),
    lastSeenAt: new Date().toISOString(),
  };
  await sessionsStore.update((data) => {
    data.sessions.push(session);
    return data;
  });
  // Cookie value = token.signature; only the token hash is stored on disk.
  return { token: `${token}.${sign(token)}`, csrf: session.csrf };
}

export async function validateSession(req, cookieValue) {
  const [token, sig] = String(cookieValue || '').split('.');
  if (!cookieValue) { req.authWhy = 'no session cookie'; return null; }
  if (!token || !verifySignature(token, sig)) { req.authWhy = 'session cookie not valid'; return null; }
  const data = sessionsStore.read();
  const tokenHash = crypto.createHash('sha256').update(token).digest('base64url');
  const found = data.sessions.find((s) => s.tokenHash === tokenHash);
  if (!found) { req.authWhy = 'session not found (signed out or reset)'; return null; }
  if (found.fingerprint !== fingerprint(req)) { req.authWhy = 'this browser or network looks different from the one you signed in with'; return null; } // session binding
  const age = Date.now() - new Date(found.createdAt).getTime();
  if (age > config.sessionTtlMs) { req.authWhy = 'session older than 30 days'; return null; }
  // Sliding touch (at most once a minute to avoid write storms).
  if (Date.now() - new Date(found.lastSeenAt).getTime() > 60_000) {
    found.lastSeenAt = new Date().toISOString();
    sessionsStore.write(data);
  }
  const user = getUserById(found.userId);
  if (!user) return null;
  return { session: found, user };
}

export async function revokeSession(cookieValue) {
  const [token] = String(cookieValue || '').split('.');
  if (!token) return;
  const tokenHash = crypto.createHash('sha256').update(token).digest('base64url');
  await sessionsStore.update((data) => {
    data.sessions = data.sessions.filter((s) => s.tokenHash !== tokenHash);
    return data;
  });
}

export async function listSessionsForUser(userId) {
  return sessionsStore.read().sessions
    .filter((s) => s.userId === userId)
    .map((s) => ({ id: s.id, createdAt: s.createdAt, lastSeenAt: s.lastSeenAt }));
}

// ------------------------------------------------- account management (stage 5)

export async function updateUser(id, fn) {
  let out = null;
  await usersStore.update((data) => {
    const u = data.users.find((x) => x.id === id);
    if (!u) throw new Error('user not found');
    fn(u);
    out = u;
    return data;
  });
  return out;
}

export async function deleteUser(id) {
  await usersStore.update((data) => {
    const admins = data.users.filter((u) => u.role === 'admin');
    const target = data.users.find((u) => u.id === id);
    if (!target) throw new Error('user not found');
    if (target.role === 'admin' && admins.length <= 1) throw new Error('cannot delete the last admin');
    data.users = data.users.filter((u) => u.id !== id);
    return data;
  });
  await revokeAllSessions(id);
}

export async function revokeSessionById(userId, sessionId) {
  await sessionsStore.update((data) => {
    data.sessions = data.sessions.filter((s) => !(s.id === sessionId && s.userId === userId));
    return data;
  });
}

export async function revokeAllSessions(userId, exceptId = null) {
  await sessionsStore.update((data) => {
    data.sessions = data.sessions.filter((s) => s.userId !== userId || s.id === exceptId);
    return data;
  });
}

export function listAllUsersDetailed() {
  return usersStore.read().users.map((u) => ({ ...publicUser(u), passkeys: (u.passkeys || []).length }));
}

export function findPasskey(credentialId) {
  for (const user of usersStore.read().users) {
    const passkey = (user.passkeys || []).find((k) => k.id === credentialId);
    if (passkey) return { user, passkey };
  }
  return null;
}
