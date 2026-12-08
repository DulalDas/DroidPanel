// Deploy sites from GitHub: clone/pull, install, build, restart.
// Deploys run in the background; status is polled via the deploys API.
// Releases and rollback live in releases.js; webhooks in routes/webhook.js.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import { config } from '../config.js';
import { getSite, updateSite } from '../routes/sites.js';
import { startSite } from './runner.js';
import { logsDir } from './procs.js';
import { logActivity } from '../activity.js';
import { snapshotRelease, listReleases, restoreRelease } from './releases.js';
import { notify } from './alerts.js';

const jobs = new Map(); // jobId -> { siteId, status, startedAt, finishedAt, error }

function run(cmd, args, { cwd, timeoutMs = 10 * 60 * 1000, log } = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { cwd, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (log) {
        fs.appendFileSync(log, `\n$ ${cmd} ${args.join(' ')}\n${stdout || ''}${stderr || ''}`);
      }
      if (err) reject(new Error(`${cmd} ${args.join(' ')} failed: ${stderr || err.message}`));
      else resolve(stdout);
    });
  });
}

// Only ordinary https GitHub repo URLs (optionally with .git). In demo mode
// a local path is allowed too, which is how the test suite deploys without
// touching the network.
export function validateRepoUrl(url) {
  if (/^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(\.git)?\/?$/.test(url)) return url;
  if (config.demo && path.isAbsolute(url) && fs.existsSync(url)) return url;
  throw new Error('repo must be a https://github.com/<owner>/<repo> URL');
}

export function listDeployJobs(siteId) {
  return [...jobs.entries()]
    .filter(([, j]) => j.siteId === siteId)
    .map(([id, j]) => ({ id, ...j }))
    .sort((a, b) => b.startedAt - a.startedAt);
}

function deployLog(site) {
  fs.mkdirSync(logsDir(), { recursive: true });
  return path.join(logsDir(), `deploy-${site.id}.log`);
}

async function runDeploy(site, repoUrl, branch, job) {
  const log = deployLog(site);
  fs.appendFileSync(log, `\n=== deploy ${new Date().toISOString()} repo=${repoUrl} branch=${branch || 'default'}\n`);

  const repoDir = path.join(site.root, 'repo');
  fs.mkdirSync(site.root, { recursive: true });

  if (fs.existsSync(path.join(repoDir, '.git'))) {
    await run('git', ['-C', repoDir, 'fetch', '--depth', '1', 'origin', ...(branch ? [branch] : [])], { log });
    await run('git', ['-C', repoDir, 'reset', '--hard', branch ? `origin/${branch}` : 'FETCH_HEAD'], { log });
  } else {
    fs.rmSync(repoDir, { recursive: true, force: true });
    const args = ['clone', '--depth', '1'];
    if (branch) args.push('--branch', branch);
    args.push(repoUrl, repoDir);
    await run('git', args, { log });
  }

  const commit = (await run('git', ['-C', repoDir, 'rev-parse', '--short', 'HEAD'], { log })).trim();

  // Apply the panel-managed .env into the app.
  const panelEnv = path.join(site.root, '.env');
  const hasEnv = fs.existsSync(panelEnv);

  const pkgFile = path.join(repoDir, 'package.json');
  const hasPkg = fs.existsSync(pkgFile);

  if (site.type === 'react') {
    if (!hasPkg) throw new Error('a React/Vite site needs a package.json');
    if (hasEnv) fs.copyFileSync(panelEnv, path.join(repoDir, '.env'));
    await run('npm', ['install', '--no-audit', '--no-fund'], { cwd: repoDir, log });
    await run('npm', ['run', 'build'], { cwd: repoDir, log });
    const dist = path.join(repoDir, 'dist');
    if (!fs.existsSync(dist)) throw new Error('build finished but dist/ is missing');
    fs.rmSync(path.join(site.root, 'dist'), { recursive: true, force: true });
    fs.cpSync(dist, path.join(site.root, 'dist'), { recursive: true });
  } else if (site.type === 'node') {
    const appDir = path.join(site.root, 'app');
    fs.rmSync(appDir, { recursive: true, force: true });
    fs.cpSync(repoDir, appDir, { recursive: true, filter: (src) => !src.includes(`${path.sep}.git`) });
    if (hasEnv) fs.copyFileSync(panelEnv, path.join(appDir, '.env'));
    if (hasPkg) await run('npm', ['install', '--omit=dev', '--no-audit', '--no-fund'], { cwd: appDir, log });
  } else {
    // static/php: copy the repo as-is into www/
    const www = path.join(site.root, 'www');
    fs.rmSync(www, { recursive: true, force: true });
    fs.cpSync(repoDir, www, { recursive: true, filter: (src) => !src.includes(`${path.sep}.git`) });
  }

  await updateSite(site.id, {
    repoUrl,
    branch: branch || null,
    lastDeploy: { ts: new Date().toISOString(), commit, status: 'ok' },
  });

  await snapshotRelease(getSite(site.id), commit);
  const fresh = getSite(site.id);
  if (fresh.desiredStatus === 'running') await startSite(fresh);
  await logActivity({ type: 'deploy_ok', name: site.name, commit });
  return { commit };
}

export function startDeploy(siteId, repoUrl, branch) {
  const site = getSite(siteId);
  if (!site) throw new Error('site not found');
  const url = validateRepoUrl(repoUrl);
  const id = crypto.randomUUID();
  const job = { siteId, status: 'running', startedAt: Date.now(), finishedAt: null, error: null };
  jobs.set(id, job);
  (async () => {
    try {
      await runDeploy(site, url, branch, job);
      job.status = 'ok';
    } catch (err) {
      job.status = 'failed';
      job.error = String(err.message || err);
      await updateSite(site.id, { lastDeploy: { ts: new Date().toISOString(), status: 'failed', error: job.error } }).catch(() => {});
      await logActivity({ type: 'deploy_failed', name: site.name, error: job.error });
      // A half-built deploy must not leave the site broken: put the last good release back.
      try {
        const cur = getSite(site.id);
        const last = listReleases(site.id).find((r) => r.current) || listReleases(site.id)[0];
        if (last) { await restoreRelease(cur, last.id); job.rolledBack = last.id; }
      } catch { /* nothing to restore */ }
      notify('deploy_failed', `Deploy failed: ${site.name}`, `${job.error.slice(0, 200)}${job.rolledBack ? ' The previous release was restored.' : ''}`).catch(() => {});
    } finally {
      job.finishedAt = Date.now();
    }
  })();
  return id;
}
