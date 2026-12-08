// Stage 6 API: releases and rollback, GitHub push webhook, off-device backups.
import crypto from 'node:crypto';
import { Router, HttpError, sendJson, readJson, readBody } from '../http.js';
import { requireAuth, requireRole } from './auth.js';
import { getSite } from './sites.js';
import { JsonStore } from '../store.js';
import { paths } from '../config.js';
import path from 'node:path';
import { config } from '../config.js';
import { encryptSecret, decryptSecret } from '../crypto.js';
import { startDeploy } from '../services/deploy.js';
import { listReleases, rollback } from '../services/releases.js';
import {
  offsiteStatus, configureOffsite, clearOffsite, uploadBackup, listRemote, restoreFromRemote, restoreTest,
} from '../services/offsite.js';
import { logActivity } from '../activity.js';

void paths;
const hooks = new JsonStore(path.join(config.dataDir, 'webhooks.json'), { hooks: {} });
const seenDeliveries = new Set();

function siteOr404(id) {
  const s = getSite(id);
  if (!s) throw new HttpError(404, 'site not found');
  return s;
}

export function deliveryRouter() {
  const r = new Router();

  // -------------------------------------------------------- releases
  r.get('/api/sites/:id/releases', async (req, res, params) => {
    await requireAuth(req);
    siteOr404(params.id);
    sendJson(res, 200, { releases: listReleases(params.id) });
  });

  r.post('/api/sites/:id/rollback', async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin', 'developer');
    siteOr404(params.id);
    const { release } = await readJson(req);
    try { sendJson(res, 200, await rollback(params.id, release || null)); }
    catch (e) { throw new HttpError(400, e.message); }
  });

  // --------------------------------------------------------- webhook
  r.get('/api/sites/:id/webhook', async (req, res, params) => {
    await requireAuth(req);
    siteOr404(params.id);
    const h = hooks.read().hooks[params.id];
    sendJson(res, 200, { enabled: Boolean(h), path: h ? `/api/hooks/github/${params.id}` : null, branch: h?.branch || null });
  });

  // Creates (or rotates) the secret. It is shown once; GitHub needs it pasted in.
  r.post('/api/sites/:id/webhook', async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin', 'developer');
    const site = siteOr404(params.id);
    const { branch } = await readJson(req);
    if (branch && !/^[A-Za-z0-9._/-]{1,100}$/.test(branch)) throw new HttpError(400, 'bad branch name');
    const secret = crypto.randomBytes(24).toString('hex');
    await hooks.update((d) => { d.hooks[site.id] = { secret: encryptSecret(secret), branch: branch || site.branch || 'main' }; return d; });
    await logActivity({ type: 'webhook_enabled', name: site.name, by: auth.user.username });
    sendJson(res, 200, { path: `/api/hooks/github/${site.id}`, secret, contentType: 'application/json', event: 'push only' });
  });

  r.delete('/api/sites/:id/webhook', async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin', 'developer');
    await hooks.update((d) => { delete d.hooks[params.id]; return d; });
    sendJson(res, 200, { ok: true });
  });

  // Called by GitHub. No session; the HMAC signature is the credential.
  r.post('/api/hooks/github/:id', async (req, res, params) => {
    const body = await readBody(req, 512 * 1024);
    const h = hooks.read().hooks[params.id];
    const site = getSite(params.id);
    if (!h || !site) throw new HttpError(404, 'not found');
    const given = String(req.headers['x-hub-signature-256'] || '');
    const expected = 'sha256=' + crypto.createHmac('sha256', decryptSecret(h.secret)).update(body).digest('hex');
    const a = Buffer.from(given), b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      await logActivity({ type: 'webhook_rejected', name: site.name });
      throw new HttpError(401, 'bad signature');
    }
    const event = req.headers['x-github-event'];
    if (event === 'ping') return sendJson(res, 200, { ok: true, pong: true });
    if (event !== 'push') return sendJson(res, 200, { ignored: `event ${event}` });
    const delivery = String(req.headers['x-github-delivery'] || '');
    if (delivery) {
      if (seenDeliveries.has(delivery)) return sendJson(res, 200, { ignored: 'duplicate delivery' });
      seenDeliveries.add(delivery);
      if (seenDeliveries.size > 500) seenDeliveries.delete(seenDeliveries.values().next().value);
    }
    let payload;
    try { payload = JSON.parse(body.toString('utf8')); } catch { throw new HttpError(400, 'bad json'); }
    if (payload.ref !== `refs/heads/${h.branch}`) return sendJson(res, 200, { ignored: `branch ${payload.ref}` });
    // Deploy from the repo the site is already linked to, never from the payload.
    if (!site.repoUrl) throw new HttpError(400, 'site has no linked repo yet; deploy once manually');
    const jobId = startDeploy(site.id, site.repoUrl, h.branch);
    await logActivity({ type: 'webhook_deploy', name: site.name, commit: String(payload.after || '').slice(0, 7) });
    sendJson(res, 202, { jobId });
  });

  // ---------------------------------------------- off-device backups
  r.get('/api/offsite', async (req, res) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    sendJson(res, 200, offsiteStatus());
  });

  r.put('/api/offsite', async (req, res) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    try { await configureOffsite(await readJson(req)); } catch (e) { throw new HttpError(400, e.message); }
    await logActivity({ type: 'offsite_configured', by: auth.user.username });
    sendJson(res, 200, offsiteStatus());
  });

  r.delete('/api/offsite', async (req, res) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    await clearOffsite();
    sendJson(res, 200, { ok: true });
  });

  const wrap = (fn) => async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    siteOr404(params.id);
    try { sendJson(res, 200, await fn(params.id, await readJson(req).catch(() => ({})), req, auth)); }
    catch (e) { throw new HttpError(400, e.message); }
  };
  r.post('/api/sites/:id/offsite/upload', wrap((id, b) => uploadBackup(id, b.name)));
  r.post('/api/sites/:id/offsite/list', wrap(async (id) => ({ backups: await listRemote(id) })));
  r.post('/api/sites/:id/offsite/restore', wrap((id, b) => restoreFromRemote(id, b.name)));
  r.post('/api/sites/:id/offsite/test', wrap((id) => restoreTest(id)));

  return r;
}
