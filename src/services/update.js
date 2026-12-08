// Self-update from GitHub with automatic rollback.
// Flow: remember current commit -> fast-forward -> npm install if needed ->
// selfcheck. Any failure puts the old commit back. After the restart, the
// supervisor (bin/supervisor.js) rolls back too if the new version crashes.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { config } from '../config.js';
import { logActivity } from '../activity.js';

export const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const markerFile = () => path.join(config.dataDir, 'update-marker.json');

function run(cmd, args, cwd = APP_DIR, timeout = 10 * 60 * 1000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} ${args[0]} failed: ${String(stderr || err.message).slice(0, 300)}`));
      else resolve(stdout.trim());
    });
  });
}

export async function updateInfo() {
  if (!fs.existsSync(path.join(APP_DIR, '.git'))) return { managed: false, version: config.version };
  let commit;
  try { commit = await run('git', ['rev-parse', '--short', 'HEAD']); } catch { return { managed: false, version: config.version }; }
  let behind = null;
  try {
    await run('git', ['fetch', '--quiet', 'origin']);
    behind = Number(await run('git', ['rev-list', '--count', 'HEAD..@{u}']));
  } catch { /* offline or no upstream */ }
  return { managed: true, version: config.version, commit, behind };
}

export async function applyUpdate() {
  if (!fs.existsSync(path.join(APP_DIR, '.git'))) throw new Error('this copy is not a git checkout, so it cannot self-update');
  const dirty = await run('git', ['status', '--porcelain', '--untracked-files=no']);
  if (dirty) throw new Error('local changes in the panel folder; refusing to overwrite them');
  const prev = await run('git', ['rev-parse', 'HEAD']);
  await run('git', ['fetch', 'origin']);
  const next = await run('git', ['rev-parse', '@{u}']);
  if (next === prev) return { updated: false, message: 'already up to date' };
  try {
    await run('git', ['merge', '--ff-only', next]);
    const changed = await run('git', ['diff', '--name-only', prev, 'HEAD']);
    if (/package(-lock)?\.json/.test(changed)) await run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund']);
    await run(process.execPath, ['scripts/selfcheck.js'], APP_DIR, 60000);
  } catch (err) {
    await run('git', ['reset', '--hard', prev]).catch(() => {});
    await logActivity({ type: 'update_failed', error: String(err.message).slice(0, 200) });
    throw new Error(`update failed and was rolled back: ${err.message}`);
  }
  fs.mkdirSync(config.dataDir, { recursive: true });
  fs.writeFileSync(markerFile(), JSON.stringify({ prev, next, at: Date.now(), crashes: 0, verified: false }));
  await logActivity({ type: 'update_applied', from: prev.slice(0, 7), to: next.slice(0, 7) });
  return { updated: true, from: prev.slice(0, 7), to: next.slice(0, 7), restart: true };
}

export async function rollbackUpdate() {
  let m;
  try { m = JSON.parse(fs.readFileSync(markerFile(), 'utf8')); } catch { throw new Error('nothing to roll back to'); }
  await run('git', ['reset', '--hard', m.prev]);
  await run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund']).catch(() => {});
  fs.rmSync(markerFile(), { force: true });
  await logActivity({ type: 'update_rolled_back', to: m.prev.slice(0, 7) });
  return { restart: true };
}

// Called by the server once it has been up long enough to count as healthy.
export function markUpdateVerified() {
  try {
    const m = JSON.parse(fs.readFileSync(markerFile(), 'utf8'));
    if (!m.verified) { m.verified = true; fs.writeFileSync(markerFile(), JSON.stringify(m)); }
  } catch { /* no update pending */ }
}

// Supervisor hook: a crash within the first seconds after an unverified
// update counts against the new version. Returns true if it rolled back.
export async function supervisorCrashed() {
  try {
    const m = JSON.parse(fs.readFileSync(markerFile(), 'utf8'));
    if (m.verified) return false;
    m.crashes += 1;
    fs.writeFileSync(markerFile(), JSON.stringify(m));
    if (m.crashes >= 2) { await rollbackUpdate(); return true; }
  } catch { /* none */ }
  return false;
}
