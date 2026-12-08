import { Router, HttpError, sendJson, readJson } from '../http.js';
import { requireAuth, requireRole } from './auth.js';
import { listApps, startInstall, startService, stopService, serviceCredentials, uninstallApp, cancelInstall, refreshServiceStates } from '../services/apps.js';

export function appsRouter() {
  const r = new Router();
  const admin = async (req) => { const a = await requireAuth(req); requireRole(a, 'admin'); return a; };
  const fail = (e) => { throw new HttpError(400, e.message); };

  r.get('/api/apps', async (req, res) => { await requireAuth(req); await refreshServiceStates(); sendJson(res, 200, { apps: listApps() }); });
  r.post('/api/apps/:id/install', async (req, res, p) => {
    const a = await admin(req);
    const { name } = await readJson(req);
    try { sendJson(res, 202, { jobId: startInstall(p.id, { name, by: a.user.username }) }); } catch (e) { fail(e); }
  });
  r.post('/api/apps/:id/cancel', async (req, res, p) => { await admin(req); try { cancelInstall(p.id); sendJson(res, 200, { ok: true }); } catch (e) { fail(e); } });
  r.post('/api/apps/:id/start', async (req, res, p) => { await admin(req); try { await startService(p.id); sendJson(res, 200, { ok: true }); } catch (e) { fail(e); } });
  r.post('/api/apps/:id/stop', async (req, res, p) => { await admin(req); stopService(p.id); sendJson(res, 200, { ok: true }); });
  r.get('/api/apps/:id/credentials', async (req, res, p) => { await admin(req); try { sendJson(res, 200, serviceCredentials(p.id)); } catch (e) { fail(e); } });
  r.delete('/api/apps/:id', async (req, res, p) => { await admin(req); try { await uninstallApp(p.id); sendJson(res, 200, { ok: true }); } catch (e) { fail(e); } });
  return r;
}
