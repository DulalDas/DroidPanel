// Stage 6 API: site extras, domains (Cloudflare Tunnel), self-update.
import { Router, HttpError, sendJson, readJson } from '../http.js';
import { requireAuth, requireRole } from './auth.js';
import { getSite } from './sites.js';
import { setExtras, setProtection, publicExtras } from '../services/siteext.js';
import { riskySiteIds } from '../services/apps.js';
import { startQuickTunnelBg, tunnelStatus, startQuickTunnel, stopQuickTunnel, connectNamedTunnel, disconnectNamedTunnel } from '../services/tunnel.js';
import { updateInfo, applyUpdate, rollbackUpdate } from '../services/update.js';
import { startSite } from '../services/runner.js';
import { logActivity } from '../activity.js';

function siteOr404(id) {
  const s = getSite(id);
  if (!s) throw new HttpError(404, 'site not found');
  return s;
}
// Give the response time to flush, then let the supervisor restart us.
function restartSoon() {
  if (process.env.PANEL_NO_EXIT) return;
  setTimeout(() => process.exit(0), 600).unref();
}

export function platformRouter() {
  const r = new Router();

  // ---------------------------------------------------- site extras
  r.get('/api/sites/:id/extras', async (req, res, params) => {
    await requireAuth(req);
    sendJson(res, 200, publicExtras(siteOr404(params.id)));
  });

  // Ask the site itself, without any password, what it answers. 401 means protection is really active.
  r.get('/api/sites/:id/protection-check', async (req, res, params) => {
    await requireAuth(req);
    const site = siteOr404(params.id);
    let status = null;
    try { status = (await fetch(`http://127.0.0.1:${site.port}/`, { redirect: 'manual', signal: AbortSignal.timeout(4000) })).status; } catch { /* not answering */ }
    sendJson(res, 200, { status, configured: Boolean(site.extras?.auth), answeringWithoutPassword: status !== null && status !== 401 && status !== 403 });
  });

  r.put('/api/sites/:id/extras', async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin', 'developer');
    const site = siteOr404(params.id);
    const b = await readJson(req);
    try {
      if (b.redirects !== undefined || b.notFound !== undefined) await setExtras(site, b);
      if (b.protect !== undefined) await setProtection(getSite(site.id), b.protect || {});
    } catch (e) { throw new HttpError(400, e.message); }
    const fresh = getSite(site.id);
    if (fresh.desiredStatus === 'running') await startSite(fresh); // re-render config
    await logActivity({ type: 'site_extras_changed', name: site.name, by: auth.user.username });
    sendJson(res, 200, publicExtras(fresh));
  });

  // ---------------------------------------------------- domains
  r.get('/api/domains', async (req, res) => {
    await requireAuth(req);
    sendJson(res, 200, { ...tunnelStatus(), risky: riskySiteIds() });
  });

  r.post('/api/sites/:id/public-link', async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    siteOr404(params.id);
    const body = await readJson(req).catch(() => ({}));
    if (riskySiteIds().includes(params.id) && !(body && body.confirmDbTool)) throw new HttpError(409, 'This site is a database tool. Public access would let anyone try to log in to your databases. Confirm to continue.');
    if (body && body.background) { startQuickTunnelBg(params.id); return sendJson(res, 200, { started: true }); }
    try { sendJson(res, 200, await startQuickTunnel(params.id)); } catch (e) { throw new HttpError(400, e.message); }
  });

  r.delete('/api/sites/:id/public-link', async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    await stopQuickTunnel(params.id);
    sendJson(res, 200, { ok: true });
  });

  r.post('/api/domains/tunnel', async (req, res) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    const { token } = await readJson(req);
    try { await connectNamedTunnel(token); } catch (e) { throw new HttpError(400, e.message); }
    sendJson(res, 200, tunnelStatus());
  });

  r.delete('/api/domains/tunnel', async (req, res) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    await disconnectNamedTunnel();
    sendJson(res, 200, { ok: true });
  });

  // ---------------------------------------------------- updates
  r.get('/api/update', async (req, res) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    sendJson(res, 200, await updateInfo());
  });

  r.post('/api/update', async (req, res) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    try {
      const out = await applyUpdate();
      sendJson(res, 200, out);
      if (out.updated) restartSoon();
    } catch (e) { throw new HttpError(400, e.message); }
  });

  r.post('/api/update/rollback', async (req, res) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    try { const out = await rollbackUpdate(); sendJson(res, 200, out); restartSoon(); } catch (e) { throw new HttpError(400, e.message); }
  });

  return r;
}
