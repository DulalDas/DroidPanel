// File manager API, scoped strictly inside a site's root directory.
// All paths are resolved and prefix-checked; traversal outside the root
// is refused. Uploads are base64 JSON for now (multipart lands later).
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { Router, HttpError, sendJson, readJson } from '../http.js';
import { requireAuth, requireRole } from './auth.js';
import { getSite } from './sites.js';
import { logActivity } from '../activity.js';
import { ensurePkg } from '../services/prereq.js';

const MAX_READ = 1024 * 1024;      // 1 MB text reads
const MAX_UPLOAD = 25 * 1024 * 1024; // 25 MB base64 uploads

const inside = (root, p) => p === root || p.startsWith(root + path.sep);

function resolveInside(site, relPath) {
  const root = path.resolve(site.root);
  const target = path.resolve(root, '.' + (relPath || '/'));
  if (!inside(root, target)) throw new HttpError(403, 'path escapes the site root');
  // Symlinks must not lead out of the site either: check the real location of the nearest existing part.
  let probe = target;
  while (!fs.existsSync(probe) && probe !== root) probe = path.dirname(probe);
  try {
    if (!inside(fs.realpathSync(root), fs.realpathSync(probe))) throw new HttpError(403, 'path escapes the site root');
  } catch (e) { if (e instanceof HttpError) throw e; }
  return { root, target };
}

const LIMITS = { zipBytes: 1024 * 1024 * 1024, unzipBytes: 1024 * 1024 * 1024, unzipEntries: 20000, walk: 100000, searchHits: 200 };

// Total size and count of a path, never following symlinks.
function measure(p, cap = LIMITS.walk) {
  let bytes = 0, count = 0;
  const stack = [p];
  while (stack.length) {
    const cur = stack.pop();
    let st;
    try { st = fs.lstatSync(cur); } catch { continue; }
    count += 1;
    if (count > cap) throw new HttpError(413, 'too many files to process');
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) { for (const n of fs.readdirSync(cur)) stack.push(path.join(cur, n)); } else bytes += st.size;
  }
  return { bytes, count };
}

const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', svg: 'image/svg+xml', ico: 'image/x-icon', pdf: 'application/pdf', mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4' };
const mimeFor = (p) => MIME[path.extname(p).slice(1).toLowerCase()] || null;
// A file is binary if it has a NUL byte or is not valid UTF-8 (checked on the first 64 KB).
function isBinary(buf) {
  let head = buf.subarray(0, 65536);
  if (head.includes(0)) return true;
  if (buf.length > 65536) head = head.subarray(0, head.length - 3); // may cut a character in half
  try { new TextDecoder('utf-8', { fatal: true }).decode(head); return false; } catch { return true; }
}
function isBinaryFile(p) {
  const fd = fs.openSync(p, 'r');
  try { const b = Buffer.alloc(65536); const n = fs.readSync(fd, b, 0, 65536, 0); return isBinary(b.subarray(0, n)); } finally { fs.closeSync(fd); }
}
// Files made through the panel are readable by the web server and other tools: 644 / 755 whatever the umask.
function fixModes(root, target, { onlyNew = false, keepExec = true } = {}) {
  const stack = [target];
  while (stack.length) {
    const cur = stack.pop();
    let st;
    try { st = fs.lstatSync(cur); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) { try { fs.chmodSync(cur, 0o755); } catch { /* not ours */ } for (const n of fs.readdirSync(cur)) stack.push(path.join(cur, n)); } else {
      try { fs.chmodSync(cur, keepExec && (st.mode & 0o100) ? 0o755 : 0o644); } catch { /* not ours */ }
    }
  }
}
function mkdirs(root, dir) {
  const missing = [];
  let cur = dir;
  while (cur !== root && !fs.existsSync(cur) && inside(root, cur)) { missing.push(cur); cur = path.dirname(cur); }
  fs.mkdirSync(dir, { recursive: true });
  for (const m of missing) { try { fs.chmodSync(m, 0o755); } catch { /* ignore */ } }
}
const relOf = (root, target) => '/' + path.relative(root, target).split(path.sep).join('/');
const pathList = (b) => (Array.isArray(b.paths) ? b.paths : b.path ? [b.path] : []);
const goodName = (n) => typeof n === 'string' && n.length > 0 && n.length <= 200 && !/[\\/\0]/.test(n) && n !== '.' && n !== '..';

function run(cmd, args, cwd) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 120000, cwd, maxBuffer: 20 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new HttpError(500, `${cmd} failed: ${stderr || err.message}`));
      else resolve(stdout);
    });
  });
}

export function filesRouter() {
  const r = new Router();

  const siteFrom = (query) => {
    const site = getSite(query.get('site') || '');
    if (!site) throw new HttpError(404, 'site not found');
    return site;
  };

  r.get('/api/files/list', async (req, res, _params, query) => {
    await requireAuth(req);
    const site = siteFrom(query);
    const { target } = resolveInside(site, query.get('path') || '/');
    let entries;
    try {
      entries = fs.readdirSync(target, { withFileTypes: true });
    } catch {
      throw new HttpError(404, 'directory not found');
    }
    const items = entries.map((e) => {
      let size = 0, mtime = null, mode = null, link = false;
      try {
        const ls = fs.lstatSync(path.join(target, e.name));
        link = ls.isSymbolicLink();
        const st = link ? ls : fs.statSync(path.join(target, e.name));
        size = st.size;
        mtime = st.mtime.toISOString();
        mode = (st.mode & 0o777).toString(8).padStart(3, '0');
      } catch { /* unreadable */ }
      return { name: e.name, type: e.isDirectory() && !link ? 'dir' : 'file', size, mtime, mode, link };
    }).sort((a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === 'dir' ? -1 : 1));
    sendJson(res, 200, { items });
  });

  r.get('/api/files/read', async (req, res, _params, query) => {
    await requireAuth(req);
    const site = siteFrom(query);
    const { target } = resolveInside(site, query.get('path') || '/');
    let stat;
    try {
      stat = fs.statSync(target);
    } catch {
      throw new HttpError(404, 'file not found');
    }
    if (stat.size > MAX_READ) {
      if (isBinaryFile(target)) { sendJson(res, 200, { binary: true, size: stat.size, type: mimeFor(target) }); return; }
      throw new HttpError(413, 'file too large to edit here (over 1 MB). Download it instead.');
    }
    if (!stat.isFile()) throw new HttpError(400, 'not a file');
    const buf = fs.readFileSync(target);
    if (isBinary(buf)) { sendJson(res, 200, { binary: true, size: stat.size, type: mimeFor(target) }); return; }
    sendJson(res, 200, { content: buf.toString('utf8'), size: stat.size });
  });

  r.put('/api/files/write', async (req, res) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin', 'developer');
    const { site: siteId, path: rel, content } = await readJson(req);
    const site = getSite(siteId);
    if (!site) throw new HttpError(404, 'site not found');
    if (typeof content !== 'string') throw new HttpError(400, 'content required');
    const { root, target } = resolveInside(site, rel);
    const existed = fs.existsSync(target);
    mkdirs(root, path.dirname(target));
    fs.writeFileSync(target, content);
    if (!existed) fs.chmodSync(target, 0o644);
    await logActivity({ type: 'file_written', name: site.name, path: rel, by: auth.user.username });
    sendJson(res, 200, { ok: true, size: Buffer.byteLength(content) });
  });

  r.post('/api/files/mkdir', async (req, res) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin', 'developer');
    const { site: siteId, path: rel } = await readJson(req);
    const site = getSite(siteId);
    if (!site) throw new HttpError(404, 'site not found');
    const { root, target } = resolveInside(site, rel);
    mkdirs(root, target);
    sendJson(res, 200, { ok: true });
  });

  const adminSite = async (req) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin', 'developer');
    return auth;
  };
  const siteBody = (b) => {
    const site = getSite(b.site);
    if (!site) throw new HttpError(404, 'site not found');
    return site;
  };

  r.post('/api/files/delete', async (req, res) => {
    const auth = await adminSite(req);
    const b = await readJson(req);
    const site = siteBody(b);
    const list = pathList(b);
    if (!list.length) throw new HttpError(400, 'nothing selected');
    for (const rel of list) {
      const { root, target } = resolveInside(site, rel);
      if (target === root) throw new HttpError(400, 'cannot delete the site root');
    }
    for (const rel of list) fs.rmSync(resolveInside(site, rel).target, { recursive: true, force: true });
    await logActivity({ type: 'file_deleted', name: site.name, path: list.join(', ').slice(0, 200), by: auth.user.username });
    sendJson(res, 200, { ok: true, count: list.length });
  });

  // Rename one item inside its folder.
  r.post('/api/files/rename', async (req, res) => {
    const auth = await adminSite(req);
    const b = await readJson(req);
    const site = siteBody(b);
    if (!goodName(b.newName)) throw new HttpError(400, 'use a plain name: no slashes');
    const { root, target } = resolveInside(site, b.path);
    if (target === root) throw new HttpError(400, 'cannot rename the site root');
    const dest = resolveInside(site, relOf(root, path.join(path.dirname(target), b.newName))).target;
    if (dest === target) return sendJson(res, 200, { ok: true });
    if (fs.existsSync(dest) && !b.overwrite) throw Object.assign(new HttpError(409, `${b.newName} already exists`), { exists: [b.newName] });
    if (fs.existsSync(dest)) fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(target, dest);
    await logActivity({ type: 'file_renamed', name: site.name, path: b.path, by: auth.user.username });
    sendJson(res, 200, { ok: true });
  });

  // Move or copy items into a folder. Existing names need overwrite:true.
  const transfer = (copy) => async (req, res) => {
    const auth = await adminSite(req);
    const b = await readJson(req);
    const site = siteBody(b);
    const list = pathList(b);
    if (!list.length) throw new HttpError(400, 'nothing selected');
    const { root, target: destDir } = resolveInside(site, b.destDir || '/');
    if (!fs.existsSync(destDir) || !fs.statSync(destDir).isDirectory()) throw new HttpError(404, 'destination folder not found');
    const plan = list.map((rel) => {
      const { target } = resolveInside(site, rel);
      if (target === root) throw new HttpError(400, 'cannot move the site root');
      if (!fs.existsSync(target)) throw new HttpError(404, `${rel} not found`);
      const dest = path.join(destDir, path.basename(target));
      if (dest === target || inside(target, destDir)) throw new HttpError(400, `cannot ${copy ? 'copy' : 'move'} ${path.basename(target)} into itself`);
      return { target, dest };
    });
    const clash = plan.filter((x) => fs.existsSync(x.dest)).map((x) => path.basename(x.dest));
    if (clash.length && !b.overwrite) throw Object.assign(new HttpError(409, `already exists: ${clash.join(', ')}`), { exists: clash });
    for (const x of plan) {
      if (fs.existsSync(x.dest) && x.dest !== x.target) fs.rmSync(x.dest, { recursive: true, force: true });
      if (copy) {
        const { bytes } = measure(x.target);
        if (bytes > LIMITS.zipBytes) throw new HttpError(413, 'too big to copy (over 1 GB)');
        fs.cpSync(x.target, x.dest, { recursive: true, filter: (src) => !fs.lstatSync(src).isSymbolicLink() });
      } else {
        try { fs.renameSync(x.target, x.dest); } catch { fs.cpSync(x.target, x.dest, { recursive: true }); fs.rmSync(x.target, { recursive: true, force: true }); }
      }
    }
    await logActivity({ type: copy ? 'file_copied' : 'file_moved', name: site.name, path: list.join(', ').slice(0, 200), by: auth.user.username });
    sendJson(res, 200, { ok: true, count: plan.length });
  };
  r.post('/api/files/move', transfer(false));
  r.post('/api/files/copy', transfer(true));

  r.post('/api/files/chmod', async (req, res) => {
    const auth = await adminSite(req);
    const b = await readJson(req);
    const site = siteBody(b);
    if (!/^[0-7]{3}$/.test(String(b.mode))) throw new HttpError(400, 'mode must be 3 octal digits, for example 644 or 755');
    const list = pathList(b);
    if (!list.length) throw new HttpError(400, 'nothing selected');
    for (const rel of list) {
      const { root, target } = resolveInside(site, rel);
      if (target === root) throw new HttpError(400, 'not the site root');
      const stack = [target];
      let n = 0;
      while (stack.length) {
        const cur = stack.pop();
        const st = fs.lstatSync(cur);
        if (st.isSymbolicLink()) continue;
        if (++n > LIMITS.walk) throw new HttpError(413, 'too many files');
        fs.chmodSync(cur, parseInt(b.mode, 8));
        if (b.recursive && st.isDirectory()) for (const x of fs.readdirSync(cur)) stack.push(path.join(cur, x));
        if (!b.recursive) break;
      }
    }
    await logActivity({ type: 'file_chmod', name: site.name, path: list.join(', ').slice(0, 200), by: auth.user.username });
    sendJson(res, 200, { ok: true, count: list.length });
  });

  r.get('/api/files/download', async (req, res, _params, query) => {
    await requireAuth(req);
    const site = siteFrom(query);
    const { root, target } = resolveInside(site, query.get('path') || '/');
    let st;
    try { st = fs.lstatSync(target); } catch { throw new HttpError(404, 'file not found'); }
    if (target === root || !st.isFile()) throw new HttpError(400, 'only files can be downloaded: zip a folder first');
    const name = path.basename(target).replace(/[^\w.\- ]/g, '_');
    res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'Content-Length': st.size, 'Content-Disposition': `attachment; filename="${name}"`, 'X-Content-Type-Options': 'nosniff' });
    fs.createReadStream(target).pipe(res);
  });

  // Inline preview for images, pdf, audio and video. Sandboxed, never HTML.
  r.get('/api/files/raw', async (req, res, _params, query) => {
    await requireAuth(req);
    const site = siteFrom(query);
    const { target } = resolveInside(site, query.get('path') || '/');
    const type = mimeFor(target);
    let st;
    try { st = fs.lstatSync(target); } catch { throw new HttpError(404, 'file not found'); }
    if (!type || !st.isFile()) throw new HttpError(400, 'no preview for this file type');
    const head = { 'Content-Type': type, 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'", 'Cache-Control': 'no-store' };
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
    if (m && (m[1] || m[2])) {
      let start = m[1] ? Number(m[1]) : Math.max(0, st.size - Number(m[2]));
      let end = m[1] && m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
      if (start > end || start >= st.size) { res.writeHead(416, { 'Content-Range': `bytes */${st.size}` }); res.end(); return; }
      res.writeHead(206, { ...head, 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Content-Length': end - start + 1 });
      fs.createReadStream(target, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, { ...head, 'Content-Length': st.size });
    fs.createReadStream(target).pipe(res);
  });

  r.get('/api/files/size', async (req, res, _params, query) => {
    await requireAuth(req);
    const site = siteFrom(query);
    const { target } = resolveInside(site, query.get('path') || '/');
    if (!fs.existsSync(target)) throw new HttpError(404, 'not found');
    const m = measure(target);
    sendJson(res, 200, { bytes: m.bytes, items: m.count });
  });

  r.get('/api/files/search', async (req, res, _params, query) => {
    await requireAuth(req);
    const site = siteFrom(query);
    const q = String(query.get('q') || '').toLowerCase();
    if (!q) throw new HttpError(400, 'type something to search for');
    const { root, target } = resolveInside(site, query.get('path') || '/');
    const hits = [];
    let seen = 0;
    const stack = [target];
    while (stack.length && hits.length < LIMITS.searchHits) {
      const cur = stack.pop();
      let entries = [];
      try { entries = fs.readdirSync(cur, { withFileTypes: true }); } catch { continue; }
      for (const e of entries) {
        if (++seen > LIMITS.walk) { stack.length = 0; break; }
        const full = path.join(cur, e.name);
        if (e.name.toLowerCase().includes(q)) {
          let size = 0;
          try { size = fs.lstatSync(full).size; } catch { /* gone */ }
          hits.push({ path: relOf(root, full), name: e.name, type: e.isDirectory() ? 'dir' : 'file', size });
          if (hits.length >= LIMITS.searchHits) break;
        }
        if (e.isDirectory() && !e.isSymbolicLink()) stack.push(full);
      }
    }
    sendJson(res, 200, { hits, truncated: hits.length >= LIMITS.searchHits || seen > LIMITS.walk });
  });

  r.post('/api/files/upload', async (req, res) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin', 'developer');
    const { site: siteId, path: rel, contentBase64 } = await readJson(req, MAX_UPLOAD);
    const site = getSite(siteId);
    if (!site) throw new HttpError(404, 'site not found');
    if (!contentBase64) throw new HttpError(400, 'contentBase64 required');
    const buf = Buffer.from(contentBase64, 'base64');
    if (!buf.length) throw new HttpError(400, 'empty upload');
    const { root, target } = resolveInside(site, rel);
    const existed = fs.existsSync(target);
    mkdirs(root, path.dirname(target));
    fs.writeFileSync(target, buf);
    if (!existed) fs.chmodSync(target, 0o644);
    await logActivity({ type: 'file_uploaded', name: site.name, path: rel, size: buf.length, by: auth.user.username });
    sendJson(res, 200, { ok: true, size: buf.length });
  });

  // Zip/unzip use the system binaries (Termux provides both); no shell,
  // argument arrays only.
  r.post('/api/files/zip', async (req, res) => {
    const auth = await adminSite(req);
    const b = await readJson(req);
    const site = siteBody(b);
    const list = pathList(b);
    if (!list.length) throw new HttpError(400, 'nothing selected');
    const { root, target: destTarget } = resolveInside(site, b.dest);
    if (!/\.zip$/i.test(destTarget)) throw new HttpError(400, 'the zip name must end in .zip');
    if (fs.existsSync(destTarget) && !b.overwrite) throw Object.assign(new HttpError(409, `${path.basename(destTarget)} already exists`), { exists: [path.basename(destTarget)] });
    let total = 0;
    const rels = list.map((rel) => {
      const { target } = resolveInside(site, rel);
      if (!fs.existsSync(target)) throw new HttpError(404, `${rel} not found`);
      total += measure(target).bytes;
      return path.relative(root, target) || '.';
    });
    if (total > LIMITS.zipBytes) throw new HttpError(413, 'too big to zip (over 1 GB)');
    await ensurePkg('zip', 'zip'); // installs itself on Termux
    fs.rmSync(destTarget, { force: true });
    fs.mkdirSync(path.dirname(destTarget), { recursive: true });
    const tmpZip = destTarget + '.part';
    await run('zip', ['-r', '-q', '-y', tmpZip, ...rels.filter((x) => path.resolve(root, x) !== destTarget), '-x', path.relative(root, tmpZip)], root).catch((e) => { fs.rmSync(tmpZip, { force: true }); throw e; });
    fs.renameSync(tmpZip, destTarget);
    fs.chmodSync(destTarget, 0o644);
    await logActivity({ type: 'file_zipped', name: site.name, path: b.dest, by: auth.user.username });
    sendJson(res, 200, { ok: true, size: fs.statSync(destTarget).size });
  });

  // Unzip into a scratch folder first, refuse anything that would land outside, drop symlinks, then move in.
  r.post('/api/files/unzip', async (req, res) => {
    const auth = await adminSite(req);
    const b = await readJson(req);
    const site = siteBody(b);
    const { target } = resolveInside(site, b.path);
    const { target: destTarget } = resolveInside(site, b.dest || '/');
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) throw new HttpError(404, 'zip file not found');
    await ensurePkg('unzip', 'unzip');
    const names = (await run('unzip', ['-Z1', target])).split('\n').filter(Boolean);
    if (names.length > LIMITS.unzipEntries) throw new HttpError(413, 'zip has too many files');
    for (const n of names) {
      if (path.isAbsolute(n) || n.split(/[\\/]/).includes('..') || n.includes('\0')) throw new HttpError(400, `zip refused: unsafe path "${n.slice(0, 60)}"`);
    }
    const sizes = (await run('unzip', ['-l', target])).trim().split('\n').pop();
    const total = Number((/^\s*(\d+)/.exec(sizes) || [])[1] || 0);
    if (total > LIMITS.unzipBytes) throw new HttpError(413, 'zip would unpack to over 1 GB');
    const scratch = fs.mkdtempSync(path.join(path.dirname(path.resolve(site.root)), '.unzip-'));
    try {
      await run('unzip', ['-q', '-o', target, '-d', scratch]);
      const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, e.name);
          if (e.isSymbolicLink()) fs.rmSync(full, { force: true });
          else if (e.isDirectory()) walk(full);
        }
      };
      walk(scratch);
      const top = fs.readdirSync(scratch);
      const clash = top.filter((n) => fs.existsSync(path.join(destTarget, n)));
      if (clash.length && !b.overwrite) throw Object.assign(new HttpError(409, `already exists: ${clash.join(', ')}`), { exists: clash });
      fixModes(scratch, scratch);
      mkdirs(resolveInside(site, '/').root, destTarget);
      for (const n of top) fs.cpSync(path.join(scratch, n), path.join(destTarget, n), { recursive: true, force: true });
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true });
    }
    await logActivity({ type: 'file_unzipped', name: site.name, path: b.path, by: auth.user.username });
    sendJson(res, 200, { ok: true, files: names.length });
  });

  return r;
}
