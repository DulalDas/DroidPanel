// Stage 4 API: uptime, phone health, analytics, alert channels.
import { Router, HttpError, sendJson, readJson } from '../http.js';
import { requireAuth, requireRole } from './auth.js';
import { getSite, listSites } from './sites.js';
import { uptimeSummary, analyticsSummary, phoneHealth, runChecks } from '../services/monitor.js';
import { listChannels, addChannel, deleteChannel, testChannel, getRules, setRules } from '../services/alerts.js';
import { logActivity } from '../activity.js';

export function monitorRouter() {
  const r = new Router();

  r.get('/api/monitor/uptime', async (req, res) => {
    await requireAuth(req);
    sendJson(res, 200, { sites: listSites().map((s) => ({ id: s.id, name: s.name, running: s.desiredStatus === 'running', ...uptimeSummary(s.id) })) });
  });

  r.post('/api/monitor/check-now', async (req, res) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin', 'developer');
    await runChecks();
    sendJson(res, 200, { ok: true });
  });

  r.get('/api/monitor/health', async (req, res) => {
    await requireAuth(req);
    sendJson(res, 200, await phoneHealth());
  });

  r.get('/api/sites/:id/analytics', async (req, res, params) => {
    await requireAuth(req);
    if (!getSite(params.id)) throw new HttpError(404, 'site not found');
    const days = Math.min(90, Math.max(1, Number(new URL(req.url, 'http://x').searchParams.get('days') || 7)));
    sendJson(res, 200, analyticsSummary(params.id, days));
  });

  r.get('/api/alerts/channels', async (req, res) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    sendJson(res, 200, { channels: listChannels(), rules: getRules() });
  });

  r.post('/api/alerts/channels', async (req, res) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    const { type, name, fields } = await readJson(req);
    try {
      const id = await addChannel({ type, name, fields });
      await logActivity({ type: 'alert_channel_added', name: type, by: auth.user.username });
      sendJson(res, 201, { id });
    } catch (err) { throw new HttpError(400, err.message); }
  });

  r.post('/api/alerts/channels/:id/test', async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    try { sendJson(res, 200, await testChannel(params.id)); } catch (err) { throw new HttpError(404, err.message); }
  });

  r.delete('/api/alerts/channels/:id', async (req, res, params) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    await deleteChannel(params.id);
    sendJson(res, 200, { ok: true });
  });

  r.put('/api/alerts/rules', async (req, res) => {
    const auth = await requireAuth(req);
    requireRole(auth, 'admin');
    await setRules(await readJson(req));
    sendJson(res, 200, { rules: getRules() });
  });

  return r;
}
