// A tiny HTTP layer: router, cookies, JSON bodies, static files and the
// security middleware (headers, CSRF + Origin checks). No dependencies.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
  }
  return out;
}

export function setCookie(res, name, value, { maxAge, httpOnly = true, sameSite = 'Strict' } = {}) {
  const parts = [`${name}=${encodeURIComponent(value)}`, 'Path=/', `SameSite=${sameSite}`];
  if (httpOnly) parts.push('HttpOnly');
  if (config.secureCookies) parts.push('Secure');
  if (maxAge !== undefined && maxAge !== null) parts.push(`Max-Age=${Math.floor(maxAge / 1000)}`);
  const prev = res.getHeader('Set-Cookie');
  res.setHeader('Set-Cookie', [...(Array.isArray(prev) ? prev : prev ? [prev] : []), parts.join('; ')]);
}

export function clearCookie(res, name) {
  setCookie(res, name, '', { maxAge: 0 });
}

export function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(body);
}

export function readBody(req, limit = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new HttpError(413, 'request too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

export async function readJson(req, limit) {
  const raw = await readBody(req, limit);
  if (!raw.length) return {};
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}

// ------------------------------------------------------------- security

export function securityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self'; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
  );
  if (config.secureCookies) {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
}

// Origin check for mutating requests: when an Origin header is present it
// must match the Host the browser was sent to. Combined with a per-session
// CSRF token (sent as X-CSRF-Token) this blocks cross-site forgery.
export function checkOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true; // curl / same-origin fetch without Origin is fine
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

// -------------------------------------------------------------- routing

export class Router {
  constructor() {
    this.routes = [];
  }

  add(method, pattern, handler) {
    const keys = [];
    const regex = new RegExp(
      '^' + pattern.replace(/:[^/]+/g, (m) => { keys.push(m.slice(1)); return '([^/]+)'; }) + '$'
    );
    this.routes.push({ method, regex, keys, handler });
  }

  get(p, h) { this.add('GET', p, h); }
  post(p, h) { this.add('POST', p, h); }
  put(p, h) { this.add('PUT', p, h); }
  delete(p, h) { this.add('DELETE', p, h); }

  match(method, pathname) {
    for (const route of this.routes) {
      if (route.method !== method) continue;
      const m = route.regex.exec(pathname);
      if (!m) continue;
      const params = {};
      route.keys.forEach((key, i) => { params[key] = decodeURIComponent(m[i + 1]); });
      return { handler: route.handler, params };
    }
    return null;
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
};

// Changes whenever any public file changes (or the version does): stamps asset URLs.
export function buildId(root) {
  let newest = 0;
  for (const f of fs.readdirSync(root)) { try { newest = Math.max(newest, fs.statSync(path.join(root, f)).mtimeMs); } catch { /* ignore */ } }
  return `${config.version}-${Math.floor(newest / 1000).toString(36)}`;
}

export function serveStatic(publicDir) {
  const root = path.resolve(publicDir);
  return (req, res, pathname) => {
    const rel = pathname === '/' ? '/index.html' : pathname;
    const file = path.resolve(root, '.' + rel);
    if (!file.startsWith(root + path.sep)) throw new HttpError(403, 'forbidden');
    let stat;
    try {
      stat = fs.statSync(file);
    } catch {
      return false; // caller falls through to API 404 / SPA fallback
    }
    if (stat.isDirectory()) return false;
    const build = buildId(root);
    const type = MIME[path.extname(file)] || 'application/octet-stream';
    // Always revalidate, so an updated panel shows its new screens right away.
    const headers = { 'Content-Type': type, 'Cache-Control': 'no-cache', ETag: `"${stat.size}-${Math.floor(stat.mtimeMs)}-${build}"` };
    if (req.headers['if-none-match'] === headers.ETag) { res.writeHead(304, headers); res.end(); return true; }
    res.writeHead(200, headers);
    if (file.endsWith('index.html')) {
      res.end(fs.readFileSync(file, 'utf8').replaceAll('__BUILD__', build));
      return true;
    }
    fs.createReadStream(file).pipe(res);
    return true;
  };
}

export function createServer(handler) {
  return http.createServer(async (req, res) => {
    securityHeaders(res);
    try {
      await handler(req, res);
    } catch (err) {
      if (res.headersSent) {
        res.end();
        return;
      }
      const status = err instanceof HttpError ? err.status : 500;
      if (status >= 500) console.error('[panel]', err);
      sendJson(res, status, { error: status >= 500 ? 'internal error' : err.message, ...(err.exists ? { exists: err.exists } : {}) });
    }
  });
}
