// Release snapshots and rollback. After each good deploy the live artifact
// (dist/, app/ or www/) is copied to releases/<id>. Rollback copies one back.
import fs from 'node:fs';
import path from 'node:path';
import { stopSite, startSite } from './runner.js';
import { getSite, updateSite } from '../routes/sites.js';
import { logActivity } from '../activity.js';

const KEEP = 5;

export function liveDirName(site) {
  return site.type === 'react' ? 'dist' : site.type === 'node' ? 'app' : 'www';
}
const releasesDir = (site) => path.join(site.root, 'releases');

export function listReleases(siteId) {
  const site = getSite(siteId);
  if (!site) return [];
  let names = [];
  try { names = fs.readdirSync(releasesDir(site)); } catch { return []; }
  return names.sort().reverse().map((id) => {
    let meta = {};
    try { meta = JSON.parse(fs.readFileSync(path.join(releasesDir(site), id, '.release.json'), 'utf8')); } catch { /* none */ }
    return { id, commit: meta.commit || null, createdAt: meta.createdAt || null, current: site.currentRelease === id };
  });
}

export async function snapshotRelease(site, commit) {
  const live = path.join(site.root, liveDirName(site));
  if (!fs.existsSync(live)) return null;
  const id = new Date().toISOString().replace(/[:.]/g, '-') + (commit ? `_${commit}` : '');
  const dest = path.join(releasesDir(site), id);
  fs.mkdirSync(releasesDir(site), { recursive: true });
  fs.cpSync(live, dest, { recursive: true });
  fs.writeFileSync(path.join(dest, '.release.json'), JSON.stringify({ commit, createdAt: new Date().toISOString() }));
  for (const old of fs.readdirSync(releasesDir(site)).sort().reverse().slice(KEEP)) {
    fs.rmSync(path.join(releasesDir(site), old), { recursive: true, force: true });
  }
  await updateSite(site.id, { currentRelease: id });
  return id;
}

// Put a release back live. Without an id, go to the one before the current.
export async function rollback(siteId, id = null) {
  const site = getSite(siteId);
  if (!site) throw new Error('site not found');
  const list = listReleases(siteId);
  let target;
  if (id) target = list.find((r) => r.id === id);
  else {
    const i = list.findIndex((r) => r.current);
    target = list[i + 1] || (i === -1 ? list[0] : null);
  }
  if (!target) throw new Error('no earlier release to roll back to');
  await restoreRelease(site, target.id);
  await logActivity({ type: 'rollback', name: site.name, release: target.id });
  return { release: target.id };
}

export async function restoreRelease(site, id) {
  if (!/^[\w.-]+$/.test(id)) throw new Error('bad release id');
  const src = path.join(releasesDir(site), id);
  if (!fs.existsSync(src)) throw new Error('release not found');
  const wasRunning = site.desiredStatus === 'running';
  if (wasRunning) stopSite(site);
  const live = path.join(site.root, liveDirName(site));
  fs.rmSync(live, { recursive: true, force: true });
  fs.cpSync(src, live, { recursive: true, filter: (s) => path.basename(s) !== '.release.json' });
  await updateSite(site.id, { currentRelease: id });
  if (wasRunning) await startSite(getSite(site.id));
}
