// Cloudflare Tunnel manager: instant public links and own-domain tunnels.
// Uses the cloudflared binary (installed by the installer). The tunnel token
// is stored encrypted and handed to cloudflared through the environment, never
// on the command line where `ps` would show it.
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { JsonStore } from '../store.js';
import { config } from '../config.js';
import { encryptSecret, decryptSecret } from '../crypto.js';
import { startProcess, stopProcess, isRunning, logFileFor } from './procs.js';
import { getSite } from '../routes/sites.js';
import { patchWpConfig } from './apps.js';
import { logActivity } from '../activity.js';
import { ensurePkg } from './prereq.js';

const store = new JsonStore(path.join(config.dataDir, 'tunnels.json'), { quick: {}, named: null });
const bin = () => process.env.PANEL_CLOUDFLARED_BIN || 'cloudflared';
const URL_RE = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Per-site progress of links being created: phase installing|starting|waiting|ready|failed.
const progress = new Map();
const setPhase = (id, phase, extra = {}) => progress.set(id, { phase, at: Date.now(), ...extra });

export function startQuickTunnelBg(siteId) {
  if (progress.get(siteId) && ['installing', 'starting', 'waiting'].includes(progress.get(siteId).phase)) return;
  setPhase(siteId, 'installing');
  startQuickTunnel(siteId).then((r) => setPhase(siteId, r.ready ? 'ready' : 'notready', { url: r.url }), (e) => setPhase(siteId, 'failed', { error: e.message }));
}

export function tunnelStatus() {
  const d = store.read();
  return {
    quick: Object.fromEntries(Object.entries(d.quick).map(([id, v]) => [id, { url: v.url, running: isRunning(`tunnel-${id}`) }])),
    progress: Object.fromEntries(progress),
    named: d.named ? { running: isRunning('tunnel-named') } : null,
  };
}

function logTail(key, n = 6) {
  let t = '';
  try { t = fs.readFileSync(logFileFor(key), 'utf8'); } catch { return ''; }
  const lines = t.replace(/\x1b\[[0-9;]*m/g, '').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('---'));
  return lines.slice(-n).join(' | ').slice(-600);
}

let cooldownUntil = 0;
function failReason(key, fallback) {
  const tail = logTail(key);
  if (/429|1015|too many requests|rate.?limit/i.test(tail)) { cooldownUntil = Date.now() + 5 * 60000; return `Cloudflare is limiting free links (too many created recently). Wait 5-10 minutes and try again. Log: ${tail}`; }
  return tail ? `${fallback} Last log lines: ${tail}` : fallback;
}

// Kill leftover cloudflared processes for this port (e.g. from before a panel restart).
function killOrphans(port) {
  try { spawnSync('pkill', ['-f', `cloudflared.*--url http://127.0.0.1:${port}`], { stdio: 'ignore' }); } catch { /* pkill missing */ }
}

export async function startQuickTunnel(siteId, { waitMs = 30000 } = {}) {
  const site = getSite(siteId);
  if (!site) throw new Error('site not found');
  if (Date.now() < cooldownUntil && !process.env.PANEL_CLOUDFLARED_BIN) throw new Error(`Cloudflare limited free links a moment ago. Try again in about ${Math.ceil((cooldownUntil - Date.now()) / 60000)} min.`);
  await ensurePkg('cloudflared', 'cloudflared'); // installs itself on Termux
  setPhase(siteId, 'starting');
  try { patchWpConfig(path.join(site.root, 'www', 'wp-config.php')); } catch { /* not a WordPress site */ }
  const key = `tunnel-${siteId}`;
  stopProcess(key);
  if (!process.env.PANEL_CLOUDFLARED_BIN) killOrphans(site.port);
  try { fs.rmSync(logFileFor(key), { force: true }); } catch { /* none */ }
  startProcess(key, bin(), ['tunnel', '--no-autoupdate', '--url', `http://127.0.0.1:${site.port}`]);
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    await sleep(250);
    let log = '';
    try { log = fs.readFileSync(logFileFor(key), 'utf8'); } catch { /* not yet */ }
    const m = URL_RE.exec(log);
    if (m) {
      await store.update((d) => { d.quick[siteId] = { url: m[0], at: new Date().toISOString() }; return d; });
      await logActivity({ type: 'tunnel_started', name: site.name });
      // DNS for a fresh link can lag; wait until it answers (up to 60 s), but still return the link.
      setPhase(siteId, 'waiting', { url: m[0] });
      let ready = false;
      const until = Date.now() + (process.env.PANEL_CLOUDFLARED_BIN ? 0 : 60000);
      while (Date.now() < until && isRunning(key)) {
        try { const r = await fetch(m[0], { signal: AbortSignal.timeout(5000) }); if (r.status < 530) { ready = true; break; } } catch { /* not resolving yet */ }
        await sleep(2000);
      }
      return { url: m[0], ready };
    }
    if (!isRunning(key)) { await sleep(300); throw new Error(failReason(key, 'cloudflared stopped right after starting.')); }
  }
  stopProcess(key);
  throw new Error(failReason(key, 'No public link appeared in 30 s.'));
}

export async function stopQuickTunnel(siteId) {
  stopProcess(`tunnel-${siteId}`);
  progress.delete(siteId);
  const st = getSite(siteId);
  if (st && !process.env.PANEL_CLOUDFLARED_BIN) killOrphans(st.port);
  await store.update((d) => { delete d.quick[siteId]; return d; });
}

export async function connectNamedTunnel(token) {
  await ensurePkg('cloudflared', 'cloudflared');
  if (typeof token !== 'string' || !/^[A-Za-z0-9=_-]{40,2000}$/.test(token.trim())) throw new Error('that does not look like a tunnel token');
  await store.update((d) => { d.named = { token: encryptSecret(token.trim()) }; return d; });
  runNamed();
  await logActivity({ type: 'tunnel_connected' });
}

function runNamed() {
  const d = store.read();
  if (!d.named) return;
  startProcess('tunnel-named', bin(), ['tunnel', '--no-autoupdate', 'run'], { env: { TUNNEL_TOKEN: decryptSecret(d.named.token) } });
}

export async function disconnectNamedTunnel() {
  stopProcess('tunnel-named');
  await store.update((d) => { d.named = null; return d; });
}

// Bring saved tunnels back after a panel restart.
export function resumeTunnels() {
  if (store.read().named) runNamed();
}
