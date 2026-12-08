// Local backups: tar.gz archives of site roots in ~/backups, with
// retention, one-click restore and hourly scheduled sweeps.
// Encrypted off-device copies (rclone) land in stage 6.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { JsonStore } from '../store.js';
import { config } from '../config.js';
import { getSite } from '../routes/sites.js';
import { stopSite, startSite } from './runner.js';
import { logActivity } from '../activity.js';

const schedulesStore = new JsonStore(path.join(config.dataDir, 'backup-schedules.json'), { schedules: [] });

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 15 * 60 * 1000, ...opts }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} failed: ${stderr || err.message}`));
      else resolve(stdout);
    });
  });
}

function siteBackupDir(site) {
  return path.join(config.backupsDir, site.name);
}

export function listBackups(siteId) {
  const site = getSite(siteId);
  if (!site) return [];
  let files = [];
  try {
    files = fs.readdirSync(siteBackupDir(site));
  } catch {
    return [];
  }
  return files
    .filter((f) => f.endsWith('.tar.gz'))
    .map((f) => {
      const st = fs.statSync(path.join(siteBackupDir(site), f));
      return { name: f, size: st.size, createdAt: st.mtime.toISOString() };
    })
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function createBackup(siteId, { retention = 10 } = {}) {
  const site = getSite(siteId);
  if (!site) throw new Error('site not found');
  if (!fs.existsSync(site.root)) throw new Error('site has no files yet');
  const dir = siteBackupDir(site);
  fs.mkdirSync(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const name = `${stamp}.tar.gz`;
  const target = path.join(dir, name);
  // tar -C <parent> <dirname>: archive contents relative to the parent.
  await run('tar', ['-czf', target, '-C', path.dirname(site.root), path.basename(site.root)]);
  await pruneBackups(site, retention);
  await logActivity({ type: 'backup_created', name: site.name, file: name });
  import('./offsite.js').then((m) => m.afterLocalBackup(siteId, name)).catch(() => {});
  return { name, size: fs.statSync(target).size };
}

async function pruneBackups(site, retention) {
  const backups = listBackups(site.id);
  for (const old of backups.slice(Math.max(1, retention))) {
    fs.rmSync(path.join(siteBackupDir(site), old.name), { force: true });
  }
}

export async function restoreBackup(siteId, name) {
  const site = getSite(siteId);
  if (!site) throw new Error('site not found');
  if (!/^[\w.-]+\.tar\.gz$/.test(name)) throw new Error('bad backup name');
  const file = path.join(siteBackupDir(site), name);
  if (!fs.existsSync(file)) throw new Error('backup not found');
  const wasRunning = site.desiredStatus === 'running';
  stopSite(site);
  fs.rmSync(site.root, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(site.root), { recursive: true });
  await run('tar', ['-xzf', file, '-C', path.dirname(site.root)]);
  if (wasRunning) await startSite(getSite(siteId));
  await logActivity({ type: 'backup_restored', name: site.name, file: name });
  return { ok: true };
}

export function deleteBackup(siteId, name) {
  const site = getSite(siteId);
  if (!site) throw new Error('site not found');
  if (!/^[\w.-]+\.tar\.gz$/.test(name)) throw new Error('bad backup name');
  fs.rmSync(path.join(siteBackupDir(site), name), { force: true });
}

// ---------------------------------------------------------- schedules

export function listBackupSchedules() {
  return schedulesStore.read().schedules;
}

export async function setBackupSchedule({ siteId, intervalHours, retention = 10, enabled = true }) {
  if (!getSite(siteId)) throw new Error('site not found');
  if (!Number.isFinite(intervalHours) || intervalHours < 1) throw new Error('interval must be at least 1 hour');
  const schedule = {
    id: crypto.randomUUID(),
    siteId,
    intervalHours,
    retention,
    enabled,
    lastRunAt: null,
    createdAt: new Date().toISOString(),
  };
  await schedulesStore.update((data) => {
    data.schedules = data.schedules.filter((s) => s.siteId !== siteId); // one per site
    data.schedules.push(schedule);
    return data;
  });
  return schedule;
}

export async function deleteBackupSchedule(siteId) {
  await schedulesStore.update((data) => {
    data.schedules = data.schedules.filter((s) => s.siteId !== siteId);
    return data;
  });
}

let timer = null;

export function startBackupScheduler() {
  if (timer) return timer;
  timer = setInterval(async () => {
    for (const sched of schedulesStore.read().schedules) {
      if (!sched.enabled) continue;
      const due = !sched.lastRunAt ||
        Date.now() - new Date(sched.lastRunAt).getTime() >= sched.intervalHours * 3600 * 1000;
      if (!due) continue;
      try {
        await createBackup(sched.siteId, { retention: sched.retention });
        await schedulesStore.update((data) => {
          const s = data.schedules.find((x) => x.id === sched.id);
          if (s) s.lastRunAt = new Date().toISOString();
          return data;
        });
      } catch (err) {
        await logActivity({ type: 'backup_failed', siteId: sched.siteId, error: String(err.message || err) });
      }
    }
  }, 60 * 60 * 1000);
  timer.unref();
  return timer;
}
