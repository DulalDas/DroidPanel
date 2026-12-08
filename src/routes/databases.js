// Databases API (admin only; these are the keys to the data).
import { Router, HttpError, sendJson, readJson, readBody } from '../http.js';
import { requireAuth, requireRole } from './auth.js';
import * as db from '../services/db.js';
import { startDbSetup, dbSetupJob } from '../services/prereq.js';

export function databasesRouter() {
  const r = new Router();
  const guard = async (req) => { const a = await requireAuth(req); requireRole(a, 'admin'); return a; };
  const fail = (e) => { throw new HttpError(400, e.message); };

  r.get('/api/databases', async (req, res) => {
    await guard(req);
    const st = await db.dbAvailable();
    if (!st.available) return sendJson(res, 200, { available: false, reason: st.reason, databases: [], setup: dbSetupJob() });
    sendJson(res, 200, { available: true, databases: await db.listDatabases() });
  });
  r.post('/api/databases/setup', async (req, res) => { await guard(req); try { startDbSetup(); sendJson(res, 202, { ok: true }); } catch (e) { fail(e); } });
  r.post('/api/databases', async (req, res) => {
    await guard(req);
    const { name } = await readJson(req);
    try { sendJson(res, 201, await db.createDatabase(name)); } catch (e) { fail(e); }
  });
  r.delete('/api/databases/:name', async (req, res, p) => {
    await guard(req);
    try { await db.dropDatabase(p.name); sendJson(res, 200, { ok: true }); } catch (e) { fail(e); }
  });
  r.post('/api/databases/:name/password', async (req, res, p) => {
    await guard(req);
    try { sendJson(res, 200, await db.resetDbPassword(p.name)); } catch (e) { fail(e); }
  });
  r.post('/api/databases/:name/export', async (req, res, p) => {
    await guard(req);
    try { sendJson(res, 200, await db.exportDatabase(p.name)); } catch (e) { fail(e); }
  });
  r.get('/api/databases/:name/backups', async (req, res, p) => {
    await guard(req);
    sendJson(res, 200, { backups: db.listDbBackups(p.name) });
  });
  r.post('/api/databases/:name/import', async (req, res, p) => {
    await guard(req);
    const body = (await readBody(req, 64 * 1024 * 1024)).toString('utf8');
    try { await db.importDatabase(p.name, body); sendJson(res, 200, { ok: true }); } catch (e) { fail(e); }
  });
  r.post('/api/databases/:name/restore', async (req, res, p) => {
    await guard(req);
    const { file } = await readJson(req);
    try { await db.importFromBackup(p.name, file); sendJson(res, 200, { ok: true }); } catch (e) { fail(e); }
  });
  r.post('/api/databases/:name/query', async (req, res, p) => {
    await guard(req);
    const { query } = await readJson(req);
    try { sendJson(res, 200, await db.runQuery(p.name, query)); } catch (e) { fail(e); }
  });
  return r;
}
