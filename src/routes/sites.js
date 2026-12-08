// Sites registry. Stage 1 keeps metadata + port allocation; process
// management (serve/build/deploy) lands in later stages.
import crypto from 'node:crypto';
import { JsonStore } from '../store.js';
import { config, paths } from '../config.js';
import { Router, HttpError, sendJson, readJson } from '../http.js';
import { requireAuth, requireRole } from './auth.js';
import { logActivity } from '../activity.js';

const store = new JsonStore(paths.sites(), { sites: [] });

const SITE_TYPES = ['static', 'node', 'php', 'react'];
function nextPort(sites) {
  const used = new Set(sites.map((s) => s.port));
  for (let p = config.portBase; p <= config.portBase + 900; p++) {
    if (!used.has(p)) return p;
  }
  throw new HttpError(409, 'no free ports left');
}

export function listSites() {
  return store.read().sites;
}

// Never send password hashes to the browser.
export function publicSite(site) {
  if (!site.extras?.auth) return site;
  const { auth, ...rest } = site.extras;
  return { ...site, extras: { ...rest, protected: true, username: auth.username } };
}

export function getSite(id) {
  return listSites().find((s) => s.id === id) || null;
}

export async function updateSite(id, patch) {
  return store.update((data) => {
    const site = data.sites.find((s) => s.id === id);
    if (!site) throw new HttpError(404, 'site not found');
    Object.assign(site, patch);
    return data;
  }).then(() => getSite(id));
}

export async function createSiteRecord({ name, type, createdBy }) {
  if (!/^[a-z0-9][a-z0-9-]{1,62}$/.test(String(name || ''))) {
    throw new HttpError(400, 'site name must be lowercase letters, digits and dashes');
  }
  if (!SITE_TYPES.includes(type)) throw new HttpError(400, `type must be one of ${SITE_TYPES.join(', ')}`);
  const data = store.read();
  if (data.sites.some((s) => s.name === name)) throw new HttpError(409, 'a site with that name exists');
  const site = {
    id: crypto.randomUUID(),
    name,
    type,
    port: nextPort(data.sites),
    root: `${config.sitesDir}/${name}`,
    status: 'stopped',
    desiredStatus: 'stopped',
    createdAt: new Date().toISOString(),
    createdBy,
  };
  data.sites.push(site);
  await store.write(data);
  await logActivity({ type: 'site_created', name, siteType: type, by: createdBy });
  return site;
}

// Used to undo a half-finished app install, so the name can be used again.
export async function removeSiteRecord(id) {
  const data = store.read();
  data.sites = data.sites.filter((x) => x.id !== id);
  await store.write(data);
}

export function sitesRouter() {
  const r = new Router();

  r.get('/api/sites', async (req, res) => {
    await requireAuth(req);
    sendJson(res, 200, { sites: listSites().map(publicSite) });
  });

  r.post('/api/sites', async (req, res) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin', 'developer');
    const { name, type } = await readJson(req);
    const site = await createSiteRecord({ name, type, createdBy: auth.user.username });
    sendJson(res, 201, { site });
  });

  r.delete('/api/sites/:id', async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin', 'developer');
    const data = store.read();
    const site = data.sites.find((s) => s.id === params.id);
    if (!site) throw new HttpError(404, 'site not found');
    const { stopSite } = await import('../services/runner.js');
    stopSite(site);
    data.sites = data.sites.filter((s) => s.id !== params.id);
    await store.write(data);
    await logActivity({ type: 'site_deleted', name: site.name, by: auth.user.username });
    sendJson(res, 200, { ok: true });
  });

  r.post('/api/sites/:id/start', async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin', 'developer');
    const site = getSite(params.id);
    if (!site) throw new HttpError(404, 'site not found');
    const { startSite, siteStatus } = await import('../services/runner.js');
    try { await startSite(site); } catch (e) { throw new HttpError(400, String(e.message || e)); }
    await updateSite(site.id, { desiredStatus: 'running', status: 'running' });
    await logActivity({ type: 'site_started', name: site.name, by: auth.user.username });
    sendJson(res, 200, siteStatus(site));
  });

  r.post('/api/sites/:id/stop', async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin', 'developer');
    const site = getSite(params.id);
    if (!site) throw new HttpError(404, 'site not found');
    const { stopSite } = await import('../services/runner.js');
    stopSite(site);
    await updateSite(site.id, { desiredStatus: 'stopped', status: 'stopped' });
    await logActivity({ type: 'site_stopped', name: site.name, by: auth.user.username });
    sendJson(res, 200, { status: 'stopped' });
  });

  r.get('/api/sites/:id/status', async (req, res, params) => {
    await requireAuth(req);
    const site = getSite(params.id);
    if (!site) throw new HttpError(404, 'site not found');
    const { siteStatus } = await import('../services/runner.js');
    sendJson(res, 200, { ...siteStatus(site), desiredStatus: site.desiredStatus });
  });

  return r;
}
