// App store: one-click installs. Everything here is our own code: starter
// templates are written by the panel, WordPress and Adminer are downloaded
// from their official sites, n8n and code-server run as managed services.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { run } from './exec.js';
import { ensurePkg, ensureMariaDb, onTermux } from './prereq.js';
import { JsonStore } from '../store.js';
import { config } from '../config.js';
import { encryptSecret, decryptSecret } from '../crypto.js';
import { createSiteRecord, removeSiteRecord, listSites, updateSite, getSite } from '../routes/sites.js';
import http from 'node:http';
import { startProcess, stopProcess, isRunning, logFileFor } from './procs.js';
import { createDatabase } from './db.js';
import { logActivity } from '../activity.js';

const store = new JsonStore(path.join(config.dataDir, 'apps.json'), { apps: {} });
const jobs = new Map();
const APP_PORT_BASE = Number(process.env.PANEL_APP_PORT_BASE || 9101);

export const CATALOG = [
  { id: 'landing-page', name: 'Landing page starter', kind: 'site', siteType: 'static', blurb: 'A clean one-page site you can edit.' },
  { id: 'node-api', name: 'Node API starter', kind: 'site', siteType: 'node', blurb: 'A small JSON API with a health route.' },
  { id: 'adminer', name: 'Adminer', kind: 'site', siteType: 'php', blurb: 'Manage databases in the browser.' },
  { id: 'wordpress', name: 'WordPress', kind: 'site', siteType: 'php', blurb: 'The blog engine, with its own database.', needsDb: true },
  { id: 'n8n', name: 'n8n', kind: 'service', blurb: 'Workflow automation. Needs about 1 GB free RAM.', bin: 'n8n', ready: '/healthz/readiness', installCmds: [['npm', ['install', '-g', 'n8n', '--fetch-retries=5', '--fetch-retry-maxtimeout=120000', '--fetch-timeout=300000']]] },
  { id: 'code-server', name: 'VS Code in the browser', kind: 'service', blurb: 'A full code editor on your phone, from any browser.', bin: 'code-server', ready: '/healthz', installCmds: [['pkg', ['install', '-y', 'tur-repo']], ['pkg', ['update', '-y']], ['pkg', ['install', '-y', 'code-server']]] },
];

const binFor = (app) => process.env[`PANEL_${app.id.toUpperCase().replace(/-/g, '_')}_BIN`] || app.bin;
async function hasBin(bin) { try { await run(bin, ['--version'], { timeout: 20000 }); return true; } catch { return false; } }

// ---- service state: starting / running / crashed / stopped
const svc = new Map(); // appId -> { startedAt, exit: { code, signal, tail } | null, up: bool }
function logTail(key, n = 6) {
  try {
    const text = fs.readFileSync(logFileFor(key), 'utf8').replace(/\u001b\[[0-9;]*m/g, '');
    const lines = text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('---'));
    return lines.slice(-n).join('\n').slice(-500);
  } catch { return ''; }
}
function portOpen(port) {
  return new Promise((resolve) => {
    const sock = net.connect({ host: '127.0.0.1', port, timeout: 500 });
    sock.on('connect', () => { sock.destroy(); resolve(true); });
    sock.on('error', () => resolve(false));
    sock.on('timeout', () => { sock.destroy(); resolve(false); });
  });
}
// "Ready" means the app really answers its health URL with 200, not just that the port is open.
// A half-started n8n answers on the port but shows "Cannot GET /".
function probePort(port, urlPath = '/') {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: urlPath, timeout: 800 }, (res) => { res.resume(); resolve(res.statusCode >= 200 && res.statusCode < 400); });
    req.on('error', () => resolve(false));
    req.on('timeout', () => { req.destroy(); resolve(false); });
  });
}
export async function refreshServiceStates() {
  const installed = store.read().apps;
  await Promise.all(CATALOG.filter((a) => a.kind === 'service' && installed[a.id]).map(async (a) => {
    if (!svc.has(a.id)) svc.set(a.id, { startedAt: 0, exit: null, up: false, stopping: false });
    const st = svc.get(a.id);
    const up = isRunning(`app-${a.id}`) ? await probePort(installed[a.id].port, a.ready || '/') : false;
    if (svc.get(a.id) === st) st.up = up; // a newer start may have replaced it while we probed
  }));
}
function stateOf(a, rec) {
  if (a.kind !== 'service' || !rec) return { state: null, logTail: '' };
  const st = svc.get(a.id);
  if (isRunning(`app-${a.id}`)) return { state: st?.up ? 'running' : 'starting', logTail: '' };
  if (st?.exit) return { state: 'crashed', logTail: st.exit.tail };
  return { state: 'stopped', logTail: '' };
}

export function listApps() {
  const installed = store.read().apps;
  return CATALOG.map((a) => {
    const rec = installed[a.id];
    const site = rec?.kind === 'site' ? listSites().find((x) => x.id === rec.siteId) || null : null;
    return {
      sitePort: site ? site.port : null,
      siteMissing: Boolean(rec?.kind === 'site' && !site),
      id: a.id, name: a.name, kind: a.kind, blurb: a.blurb,
      installed: Boolean(rec),
      siteName: rec?.siteName || null,
      port: rec?.port || site?.port || null,
      running: a.kind === 'service' && rec ? isRunning(`app-${a.id}`) : null,
      ...stateOf(a, rec),
      job: [...jobs.entries()].filter(([, j]) => j.appId === a.id).map(([id, j]) => ({ id, status: j.status, error: j.error, step: j.step, log: j.log || '', startedAt: j.startedAt })).pop() || null,
    };
  });
}

// Each file has several sources, tried in order. A download only counts when it looks right.
const SOURCES = {
  'wordpress.tar.gz': ['https://wordpress.org/latest.tar.gz', 'https://wordpress.org/wordpress-6.8.tar.gz'],
  'adminer.php': ['https://www.adminer.org/latest-mysql.php', 'https://www.adminer.org/latest.php', 'github:vrana/adminer'],
};
const looksRight = (file, dest) => {
  const size = fs.statSync(dest).size;
  const head = fs.readFileSync(dest).subarray(0, 8);
  if (file.endsWith('.php')) return size > 100000 && head.toString().startsWith('<?php');
  return size > 1000000 && head[0] === 0x1f && head[1] === 0x8b; // gzip
};
async function githubAdminerUrl() {
  const out = await run('curl', ['-fsSL', '--max-time', '30', 'https://api.github.com/repos/vrana/adminer/releases/latest']);
  const urls = [...out.matchAll(/"browser_download_url":\s*"([^"]+)"/g)].map((m) => m[1]);
  const hit = urls.find((u) => /adminer-[\d.]+-mysql\.php$/.test(u)) || urls.find((u) => /adminer-[\d.]+\.php$/.test(u));
  if (!hit) throw new Error('no Adminer file in the latest GitHub release');
  return hit;
}

export async function download(file, dest) {
  const mirror = process.env.PANEL_APP_MIRROR;
  if (mirror) { fs.copyFileSync(path.join(mirror, file), dest); return; }
  const errors = [];
  for (const src of SOURCES[file]) {
    try {
      const url = src === 'github:vrana/adminer' ? await githubAdminerUrl() : src;
      await run('curl', ['-fsSL', '--retry', '2', '--connect-timeout', '20', '--max-time', '600', '-o', dest, url]);
      if (looksRight(file, dest)) return;
      errors.push(`${src}: file looked wrong`);
    } catch (e) { errors.push(`${src}: ${String(e.message).split('\n')[0]}`); }
    fs.rmSync(dest, { force: true });
  }
  throw new Error(`Could not download ${file}. Check the phone's internet and try again. Tried: ${errors.join(' | ')}`);
}

// ----------------------------------------------------------- templates
const LANDING = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>My site</title>
<style>
:root{color-scheme:light dark}
body{margin:0;font:16px/1.6 system-ui,sans-serif;display:grid;min-height:100vh;place-items:center;background:#0f1412;color:#e8efe9}
main{max-width:34rem;padding:2rem;text-align:center}
h1{font-size:2.4rem;margin:0 0 .5rem}
p{opacity:.8}
a.btn{display:inline-block;margin-top:1rem;padding:.7rem 1.2rem;border-radius:.6rem;background:#3cc4a8;color:#062018;text-decoration:none;font-weight:600}
</style></head>
<body><main>
<h1>Hello, world</h1>
<p>This page is served from a phone. Edit <code>www/index.html</code> in the file manager to make it yours.</p>
<a class="btn" href="#">Get in touch</a>
</main></body></html>
`;
const NODE_API = `import http from 'node:http';
const port = Number(process.env.PORT || 3000);
http.createServer((req, res) => {
  const url = new URL(req.url, 'http://x');
  const send = (code, body) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
  if (url.pathname === '/health') return send(200, { ok: true });
  if (url.pathname === '/api/hello') return send(200, { message: 'Hello from my phone', name: url.searchParams.get('name') || 'world' });
  send(404, { error: 'not found' });
}).listen(port, () => console.log('listening on', port));
`;

// WordPress otherwise redirects to the address it was installed on (localhost). Follow the address
// the visitor used instead, so the local URL and a public tunnel link both work.
export const WP_HOST_SNIPPET = `// droidpanel-host
if (!empty($_SERVER['HTTP_HOST'])) {
  $dp_https = (!empty($_SERVER['HTTP_X_FORWARDED_PROTO']) && strtolower($_SERVER['HTTP_X_FORWARDED_PROTO']) === 'https') || (!empty($_SERVER['HTTPS']) && $_SERVER['HTTPS'] !== 'off');
  if ($dp_https) $_SERVER['HTTPS'] = 'on';
  $dp_host = preg_replace('/[^A-Za-z0-9.:\\[\\]-]/', '', $_SERVER['HTTP_HOST']);
  define('WP_HOME', ($dp_https ? 'https://' : 'http://') . $dp_host);
  define('WP_SITEURL', WP_HOME);
}
// /droidpanel-host`;

export function patchWpConfig(file) {
  if (!fs.existsSync(file)) return false;
  const t = fs.readFileSync(file, 'utf8');
  if (t.includes('droidpanel-host')) return false;
  const i = t.indexOf("require_once ABSPATH");
  if (i < 0) return false;
  fs.writeFileSync(file, t.slice(0, i) + WP_HOST_SNIPPET + '\n' + t.slice(i), { mode: 0o600 });
  return true;
}

function wpConfig(db) {
  const salt = () => crypto.randomBytes(32).toString('base64').replace(/['\\\\]/g, 'x');
  const keys = ['AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY', 'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT'];
  return `<?php
define('DB_NAME', '${db.name}');
define('DB_USER', '${db.user}');
define('DB_PASSWORD', '${db.password}');
define('DB_HOST', '127.0.0.1');
define('DB_CHARSET', 'utf8mb4');
define('DB_COLLATE', '');
${keys.map((k) => `define('${k}', '${salt()}');`).join('\n')}
$table_prefix = 'wp_';
define('WP_DEBUG', false);
${WP_HOST_SNIPPET}
if (!defined('ABSPATH')) define('ABSPATH', __DIR__ . '/');
require_once ABSPATH . 'wp-settings.php';
`;
}

async function siteFor(app, name, by) {
  // A leftover from an earlier failed install (no app record, no files) is replaced, not blocked on.
  const leftover = listSites().find((x) => x.name === name);
  if (leftover) {
    const owned = Object.values(store.read().apps).some((a) => a.siteId === leftover.id);
    const www = path.join(leftover.root, 'www');
    const empty = !fs.existsSync(www) || fs.readdirSync(www).length === 0;
    if (!owned && empty) await removeSiteRecord(leftover.id);
  }
  const site = await createSiteRecord({ name, type: app.siteType, createdBy: by });
  fs.mkdirSync(site.root, { recursive: true });
  return site;
}

async function installSite(app, name, by, job) {
  const site = await siteFor(app, name, by);
  job.siteId = site.id;
  const www = path.join(site.root, 'www');
  fs.mkdirSync(www, { recursive: true });
  // Install what the app needs first, so the user never has to type pkg commands.
  if (app.siteType === 'php') await ensurePkg(process.env.PANEL_PHP_BIN ? 'true' : 'php', 'php', job);
  if (app.needsDb) await ensureMariaDb(job);
  job.step = 'writing files';
  if (app.id === 'landing-page') fs.writeFileSync(path.join(www, 'index.html'), LANDING);
  if (app.id === 'node-api') {
    const appDir = path.join(site.root, 'app');
    fs.mkdirSync(appDir, { recursive: true });
    fs.writeFileSync(path.join(appDir, 'package.json'), JSON.stringify({ name, version: '1.0.0', type: 'module', scripts: { start: 'node index.js' } }, null, 2));
    fs.writeFileSync(path.join(appDir, 'index.js'), NODE_API);
  }
  if (app.id === 'adminer') {
    job.step = 'downloading Adminer';
    await download('adminer.php', path.join(www, 'adminer.php'));
    // Default the Server field to 127.0.0.1: "localhost" makes MariaDB look for a socket file, which Termux does not have.
    fs.writeFileSync(path.join(www, 'index.php'), "<?php\nif (!$_GET && $_SERVER['REQUEST_METHOD'] === 'GET') { header('Location: ?server=127.0.0.1'); exit; }\nrequire __DIR__ . '/adminer.php';\n");
  }
  if (app.id === 'wordpress') {
    job.step = 'downloading WordPress';
    const tgz = path.join(site.root, 'wp.tar.gz');
    await download('wordpress.tar.gz', tgz);
    await run('tar', ['-xzf', tgz, '-C', www, '--strip-components=1']);
    fs.rmSync(tgz, { force: true });
    job.step = 'creating the database';
    const db = await createDatabase(`wp_${name.replace(/[^a-z0-9]/g, '_')}`.slice(0, 32));
    fs.writeFileSync(path.join(www, 'wp-config.php'), wpConfig(db), { mode: 0o600 });
  }
  await store.update((d) => { d.apps[app.id] = { kind: 'site', siteName: name, siteId: site.id, at: new Date().toISOString() }; return d; });
  // Start it so the Open button works right away. If it cannot start, the site is still there to start by hand.
  try {
    const { startSite } = await import('./runner.js');
    await startSite(getSite(site.id));
    await updateSite(site.id, { desiredStatus: 'running', status: 'running' });
  } catch { /* leave it stopped */ }
}

async function installService(app, job) {
  const bin = binFor(app);
  if (!(await hasBin(bin))) {
    // Keep the phone awake while installing (ignored if termux-wake-lock is missing), and retry once on a network drop.
    await run('termux-wake-lock', [], { timeout: 5000 }).catch(() => {});
    try {
      for (const [cmd, args] of app.installCmds) {
        job.step = `${cmd} ${args.join(' ').slice(0, 60)}`;
        const go = () => run(cmd, args, { onLine: (l) => { job.log = l; }, onChild: (c) => { job.child = c; } });
        try { await go(); } catch (e) {
          if (job.cancelled || !/ECONNABORTED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|network|socket hang up/i.test(e.message)) throw e;
          job.log = 'network dropped, retrying once...';
          await go();
        }
      }
      if (app.id === 'n8n' && onTermux()) await buildN8nSqlite(job);
    } finally { await run('termux-wake-unlock', [], { timeout: 5000 }).catch(() => {}); }
    if (!(await hasBin(bin))) throw new Error(`${app.name} did not install correctly`);
  }
  const used = new Set(Object.values(store.read().apps).map((a) => a.port));
  let port = APP_PORT_BASE; while (used.has(port)) port++;
  const password = crypto.randomBytes(12).toString('base64url');
  await store.update((d) => { d.apps[app.id] = { kind: 'service', port, password: encryptSecret(password), at: new Date().toISOString() }; return d; });
}

// On Termux, n8n's SQLite module has no prebuilt Android file, so compile it once after the install.
async function buildN8nSqlite(job) {
  const prefix = process.env.PREFIX;
  const onLine = (l) => { job.log = l; };
  const onChild = (c) => { job.child = c; };
  const root = String(await run('npm', ['root', '-g'], { timeout: 30000 })).trim();
  const dir = path.join(root, 'n8n');
  const has = (d) => { try { return fs.readdirSync(d, { recursive: true }).some((f) => String(f).endsWith('node_sqlite3.node')); } catch { return false; } };
  const mod = path.join(dir, 'node_modules', 'sqlite3');
  if (!fs.existsSync(mod) || has(mod)) return;
  for (const pkg of ['clang', 'make', 'python', 'libsqlite', 'pkg-config']) {
    job.step = `pkg install ${pkg}`;
    await run('pkg', ['install', '-y', pkg], { onLine, onChild });
  }
  job.step = 'building the SQLite module for n8n';
  // Newer npm blocks install scripts, so "npm rebuild" can quietly build nothing. Run node-gyp directly.
  const env = { ...process.env, GYP_DEFINES: "android_ndk_path=''" };
  // The recipe proven on a real phone: npx node-gyp rebuild --sqlite=$PREFIX. npm's bundled node-gyp is the fallback.
  const gypJs = path.join(root, 'npm', 'node_modules', 'node-gyp', 'bin', 'node-gyp.js');
  const gypArgs = ['rebuild', `--sqlite=${prefix}`];
  try { await run('npx', ['--yes', 'node-gyp', ...gypArgs], { cwd: mod, onLine, onChild, env }); } catch (e) {
    if (job.cancelled || !fs.existsSync(gypJs)) throw e;
    await run(process.execPath, [gypJs, ...gypArgs], { cwd: mod, onLine, onChild, env });
  }
  if (!has(mod)) throw new Error('could not build the SQLite module for n8n');
}

export function startInstall(appId, { name, by } = {}) {
  const app = CATALOG.find((a) => a.id === appId);
  if (!app) throw new Error('unknown app');
  if (store.read().apps[appId]) throw new Error('already installed');
  if (app.kind === 'site' && !/^[a-z0-9][a-z0-9-]{1,62}$/.test(name || '')) throw new Error('give the site a name (lowercase letters, digits, dashes)');
  if ([...jobs.values()].some((j) => j.appId === appId && j.status === 'running')) throw new Error('already installing');
  const id = crypto.randomUUID();
  const job = { appId, status: 'running', step: 'starting', error: null, log: '', startedAt: Date.now() };
  jobs.set(id, job);
  (async () => {
    try {
      if (app.kind === 'site') await installSite(app, name, by, job); else await installService(app, job);
      job.status = 'ok'; job.step = 'done';
      await logActivity({ type: 'app_installed', name: app.name, by });
    } catch (err) {
      job.status = job.cancelled ? 'cancelled' : 'failed'; job.error = job.cancelled ? 'cancelled' : String(err.message || err).slice(0, 300);
      if (job.siteId) { try { await removeSiteRecord(job.siteId); } catch { /* ignore */ } }
      await logActivity({ type: job.cancelled ? 'app_install_cancelled' : 'app_install_failed', name: app.name });
    }
  })();
  return id;
}

export function cancelInstall(appId) {
  const job = [...jobs.values()].reverse().find((j) => j.appId === appId && j.status === 'running');
  if (!job) throw new Error('no install is running');
  job.cancelled = true;
  const c = job.child;
  if (c && c.pid) { try { process.kill(-c.pid, 'SIGTERM'); } catch { try { c.kill('SIGTERM'); } catch { /* gone */ } } setTimeout(() => { try { process.kill(-c.pid, 'SIGKILL'); } catch { /* gone */ } }, 3000).unref(); }
  job.step = 'cancelling';
}

// ------------------------------------------------------------- services
// isolated-vm (the sandboxed engine) does not build for Android, so n8n on Termux uses its deprecated 'legacy' expression engine.
function launch(app, rec) {
  const prev = svc.get(app.id); if (prev) prev.stopping = true; // its exit is not a crash
  const me = { startedAt: Date.now(), exit: null, up: false, stopping: false };
  svc.set(app.id, me);
  const onExit = (code, signal) => {
    const st = me;
    if (!st.stopping) st.exit = { code, signal, tail: logTail(`app-${app.id}`) || `exited (code ${code})` };
  };
  const bin = binFor(app);
  const host = config.host === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1';
  const dir = path.join(config.dataDir, 'apps', app.id);
  fs.mkdirSync(dir, { recursive: true });
  if (app.id === 'n8n') {
    startProcess(`app-${app.id}`, bin, ['start'], { onExit, env: { N8N_PORT: String(rec.port), N8N_HOST: host, N8N_USER_FOLDER: dir, N8N_SECURE_COOKIE: 'false', N8N_DIAGNOSTICS_ENABLED: 'false', ...(onTermux() ? { N8N_EXPRESSION_ENGINE: 'legacy' } : {}) } });
  } else {
    startProcess(`app-${app.id}`, bin, ['--bind-addr', `${host}:${rec.port}`, '--auth', 'password', '--user-data-dir', path.join(dir, 'data')], { onExit, env: { PASSWORD: decryptSecret(rec.password) } });
  }
}

export async function startService(appId) {
  const app = CATALOG.find((a) => a.id === appId && a.kind === 'service');
  const rec = store.read().apps[appId];
  if (!app || !rec) throw new Error('not installed');
  if (!isRunning(`app-${appId}`) && (await portOpen(rec.port))) throw new Error(`Port ${rec.port} is already in use. An old copy of ${app.name} may still be running. In Termux run: pkill -f ${app.bin}   then tap Start again.`);
  launch(app, rec);
  store.update((d) => { if (d.apps[appId]) d.apps[appId].wantRunning = true; return d; }).catch(() => {});
}
// After a panel restart, bring back service apps (n8n, VS Code) that were running.
export async function resumeServices() {
  for (const [id, rec] of Object.entries(store.read().apps)) {
    const app = CATALOG.find((a) => a.id === id && a.kind === 'service');
    if (app && rec.wantRunning && !isRunning(`app-${id}`)) { try { await startService(id); } catch (e) { svc.set(id, { startedAt: Date.now(), exit: { code: null, signal: null, tail: String(e.message) }, up: false, stopping: false }); } }
  }
}
export function stopService(appId) { store.update((d) => { if (d.apps[appId]) d.apps[appId].wantRunning = false; return d; }).catch(() => {}); const st = svc.get(appId); if (st) { st.stopping = true; st.exit = null; } stopProcess(`app-${appId}`); }

export function serviceCredentials(appId) {
  const rec = store.read().apps[appId];
  if (!rec || rec.kind !== 'service') throw new Error('not installed');
  return { port: rec.port, password: appId === 'code-server' ? decryptSecret(rec.password) : null };
}

export function servicePort(appId) { return store.read().apps[appId]?.port || null; }

export async function uninstallApp(appId) {
  const rec = store.read().apps[appId];
  if (!rec) throw new Error('not installed');
  if (rec.kind === 'service') stopProcess(`app-${appId}`);
  await store.update((d) => { delete d.apps[appId]; return d; });
  await logActivity({ type: 'app_removed', name: appId });
  // Sites made by the store stay as normal sites; the user decides to delete the files.
}

// Sites that hold database tools: exposing them publicly is risky.
export function riskySiteIds() { return Object.entries(store.read().apps).filter(([id, r]) => id === 'adminer' && r.siteId).map(([, r]) => r.siteId); }
