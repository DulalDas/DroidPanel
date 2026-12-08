// Stage 3 API: GitHub deploy, per-site .env editor, cron jobs, local backups.
import fs from 'node:fs';
import path from 'node:path';
import { Router, HttpError, sendJson, readJson } from '../http.js';
import { requireAuth, requireRole } from './auth.js';
import { getSite } from './sites.js';
import { startDeploy, listDeployJobs } from '../services/deploy.js';
import { schedulerStatus, listCronJobs, addCronJob, deleteCronJob, setCronEnabled, runCronJob, nextRun } from '../services/cron.js';
import {
  listBackups, createBackup, restoreBackup, deleteBackup,
  listBackupSchedules, setBackupSchedule, deleteBackupSchedule,
} from '../services/backup.js';
import { logActivity } from '../activity.js';

function siteOr404(id) {
  const site = getSite(id);
  if (!site) throw new HttpError(404, 'site not found');
  return site;
}

const ENV_LINE = /^[A-Za-z_][A-Za-z0-9_]*=.*$/;

export function toolsRouter() {
  const r = new Router();

  // ------------------------------------------------------------ deploy
  r.post('/api/sites/:id/deploy', async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin', 'developer');
    const site = siteOr404(params.id);
    const { repoUrl, branch } = await readJson(req);
    if (branch && !/^[A-Za-z0-9._/-]{1,100}$/.test(branch)) throw new HttpError(400, 'bad branch name');
    let jobId;
    try {
      jobId = startDeploy(site.id, repoUrl || site.repoUrl || '', branch || site.branch || undefined);
    } catch (err) {
      throw new HttpError(400, err.message);
    }
    await logActivity({ type: 'deploy_started', name: site.name, by: auth.user.username });
    sendJson(res, 202, { jobId });
  });

  r.get('/api/sites/:id/deploys', async (req, res, params) => {
    await requireAuth(req);
    siteOr404(params.id);
    sendJson(res, 200, { jobs: listDeployJobs(params.id) });
  });

  // --------------------------------------------------------------- env
  r.get('/api/sites/:id/env', async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin', 'developer');
    const site = siteOr404(params.id);
    let content = '';
    try { content = fs.readFileSync(path.join(site.root, '.env'), 'utf8'); } catch { /* none yet */ }
    sendJson(res, 200, { content });
  });

  r.put('/api/sites/:id/env', async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin', 'developer');
    const site = siteOr404(params.id);
    const { content } = await readJson(req);
    if (typeof content !== 'string' || content.length > 64 * 1024) throw new HttpError(400, 'content required (max 64 KB)');
    for (const line of content.split('\n')) {
      const t = line.trim();
      if (t && !t.startsWith('#') && !ENV_LINE.test(t)) throw new HttpError(400, `invalid line: ${t.slice(0, 40)}`);
    }
    fs.mkdirSync(site.root, { recursive: true });
    fs.writeFileSync(path.join(site.root, '.env'), content, { mode: 0o600 });
    // Never log values, only that it changed.
    await logActivity({ type: 'env_updated', name: site.name, by: auth.user.username });
    sendJson(res, 200, { ok: true });
  });

  // -------------------------------------------------------------- cron
  r.get('/api/cron', async (req, res) => {
    await requireAuth(req);
    sendJson(res, 200, { jobs: listCronJobs(), scheduler: schedulerStatus() });
  });

  r.post('/api/cron', async (req, res) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    const { name, schedule, command } = await readJson(req);
    try {
      const job = await addCronJob({ name, schedule, command });
      await logActivity({ type: 'cron_added', name: job.name, by: auth.user.username });
      sendJson(res, 201, { job, next: nextRun(schedule)?.toISOString() || null });
    } catch (err) {
      throw new HttpError(400, err.message);
    }
  });

  r.post('/api/cron/preview', async (req, res) => {
    await requireAuth(req);
    const { schedule } = await readJson(req);
    try {
      const runs = [];
      let from = new Date();
      for (let i = 0; i < 5; i++) {
        const n = nextRun(schedule, from);
        if (!n) break;
        runs.push(n.toISOString());
        from = n;
      }
      sendJson(res, 200, { runs });
    } catch (err) {
      throw new HttpError(400, err.message);
    }
  });

  r.post('/api/cron/:id/run', async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    const job = listCronJobs().find((j) => j.id === params.id);
    if (!job) throw new HttpError(404, 'job not found');
    const result = await runCronJob(job);
    sendJson(res, 200, result);
  });

  r.post('/api/cron/:id/toggle', async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    const body = await readJson(req).catch(() => ({}));
    const enabled = await setCronEnabled(params.id, typeof body?.enabled === 'boolean' ? body.enabled : undefined);
    if (enabled === null) throw new HttpError(404, 'job not found');
    sendJson(res, 200, { ok: true, enabled });
  });

  r.delete('/api/cron/:id', async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    await deleteCronJob(params.id);
    sendJson(res, 200, { ok: true });
  });

  // ----------------------------------------------------------- backups
  r.get('/api/sites/:id/backups', async (req, res, params) => {
    await requireAuth(req);
    siteOr404(params.id);
    const schedule = listBackupSchedules().find((s) => s.siteId === params.id) || null;
    sendJson(res, 200, { backups: listBackups(params.id), schedule });
  });

  r.post('/api/sites/:id/backups', async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin', 'developer');
    siteOr404(params.id);
    try {
      sendJson(res, 201, await createBackup(params.id));
    } catch (err) {
      throw new HttpError(400, err.message);
    }
  });

  r.post('/api/sites/:id/backups/restore', async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    siteOr404(params.id);
    const { name } = await readJson(req);
    try {
      sendJson(res, 200, await restoreBackup(params.id, name));
    } catch (err) {
      throw new HttpError(400, err.message);
    }
  });

  r.post('/api/sites/:id/backups/delete', async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    siteOr404(params.id);
    const { name } = await readJson(req);
    try { deleteBackup(params.id, name); } catch (err) { throw new HttpError(400, err.message); }
    sendJson(res, 200, { ok: true });
  });

  r.post('/api/sites/:id/backups/schedule', async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    siteOr404(params.id);
    const { intervalHours, retention, enabled } = await readJson(req);
    if (intervalHours === 0 || enabled === false) {
      await deleteBackupSchedule(params.id);
      return sendJson(res, 200, { schedule: null });
    }
    try {
      sendJson(res, 200, { schedule: await setBackupSchedule({ siteId: params.id, intervalHours: Number(intervalHours), retention: Number(retention) || 10 }) });
    } catch (err) {
      throw new HttpError(400, err.message);
    }
  });

  return r;
}
