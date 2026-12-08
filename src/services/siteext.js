// Per-site extras: password protection (HTTP basic auth), redirects, custom 404.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { hashPassword, verifyPassword } from '../crypto.js';
import { updateSite } from '../routes/sites.js';

export function validateExtras(x) {
  const out = {};
  if (x.redirects !== undefined) {
    if (!Array.isArray(x.redirects) || x.redirects.length > 50) throw new Error('up to 50 redirects');
    out.redirects = x.redirects.map((r) => {
      if (!/^\/[^\s]*$/.test(r.from || '')) throw new Error('redirect "from" must start with /');
      if (!/^(\/|https?:\/\/)[^\s"';{}]*$/.test(r.to || '')) throw new Error('redirect "to" must be a path or http(s) URL');
      return { from: r.from, to: r.to, code: r.code === 302 ? 302 : 301 };
    });
  }
  if (x.notFound !== undefined) {
    if (x.notFound && !/^\/?[\w./-]+\.html?$/.test(x.notFound) || String(x.notFound || '').includes('..')) throw new Error('custom 404 must be an .html file inside the site');
    out.notFound = x.notFound ? x.notFound.replace(/^\//, '') : null;
  }
  return out;
}

export async function setExtras(site, input) {
  const patch = validateExtras(input);
  const cur = site.extras || {};
  await updateSite(site.id, { extras: { ...cur, ...patch } });
}

// Password: stored as a scrypt hash; the nginx htpasswd gets a salted SHA1 line.
export async function setProtection(site, { username, password } = {}) {
  const cur = site.extras || {};
  if (!username) {
    await updateSite(site.id, { extras: { ...cur, auth: null } });
    return;
  }
  if (!/^[A-Za-z0-9_.-]{1,32}$/.test(username)) throw new Error('bad username');
  if (typeof password !== 'string' || password.length < 6) throw new Error('password must be at least 6 characters');
  const salt = crypto.randomBytes(8);
  const ssha = '{SSHA}' + Buffer.concat([crypto.createHash('sha1').update(password).update(salt).digest(), salt]).toString('base64');
  await updateSite(site.id, { extras: { ...cur, auth: { username, hash: hashPassword(password), htpasswd: `${username}:${ssha}` } } });
}

export function publicExtras(site) {
  const x = site.extras || {};
  return { redirects: x.redirects || [], notFound: x.notFound || null, protected: Boolean(x.auth), username: x.auth?.username || null };
}

// Returns true when it fully answered the request.
export function handleExtras(site, req, res, pathname) {
  const x = site.extras;
  if (!x) return false;
  if (x.auth) {
    const h = String(req.headers.authorization || '');
    let ok = false;
    if (h.startsWith('Basic ')) {
      const [u, ...p] = Buffer.from(h.slice(6), 'base64').toString().split(':');
      ok = u === x.auth.username && verifyPassword(p.join(':'), x.auth.hash);
    }
    if (!ok) {
      res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Protected", charset="UTF-8"', 'Content-Type': 'text/plain' });
      res.end('Password required');
      return true;
    }
  }
  const hit = (x.redirects || []).find((r) => r.from === pathname);
  if (hit) {
    res.writeHead(hit.code, { Location: hit.to });
    res.end();
    return true;
  }
  return false;
}

export function customNotFound(site, root) {
  const f = site.extras?.notFound;
  if (!f) return null;
  const p = path.resolve(root, f);
  if (!p.startsWith(path.resolve(root) + path.sep)) return null;
  try { return fs.readFileSync(p); } catch { return null; }
}

export function htpasswdPath(site, dataDir) { return path.join(dataDir, 'nginx', `htpasswd-${site.id}`); }
