// Server entry point: wires the HTTP layer, routers, static UI and the
// CSRF guard into one process.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Router, HttpError, sendJson, createServer, serveStatic, parseCookies, checkOrigin } from './http.js';
import { config } from './config.js';
import { authRouter, ensureOwner, requireAuth, SESSION_COOKIE } from './routes/auth.js';
import { systemRouter } from './routes/system.js';
import { sitesRouter } from './routes/sites.js';
import { filesRouter } from './routes/files.js';
import { logsRouter } from './routes/logs.js';
import { toolsRouter } from './routes/tools.js';
import { monitorRouter } from './routes/monitor.js';
import { accountRouter } from './routes/account.js';
import { deliveryRouter } from './routes/delivery.js';
import { platformRouter } from './routes/platform.js';
import { databasesRouter } from './routes/databases.js';
import { appsRouter } from './routes/apps.js';
import { listActivity } from './activity.js';
import { validateSession } from './auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

export function buildHandler() {
  const routers = [authRouter(), systemRouter(), sitesRouter(), filesRouter(), logsRouter(), toolsRouter(), monitorRouter(), accountRouter(), deliveryRouter(), platformRouter(), databasesRouter(), appsRouter()];

  // Admin-only activity log.
  const extra = new Router();
  extra.get('/api/activity', async (req, res) => {
    await requireAuth(req);
    sendJson(res, 200, { events: listActivity() });
  });
  routers.push(extra);

  const staticHandler = serveStatic(PUBLIC_DIR);

  const PRE_AUTH = new Set(['/api/auth/login', '/api/auth/login/2fa', '/api/auth/passkey/options', '/api/auth/passkey/verify']);
  return async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = url.pathname;

    // CSRF: every mutating API request needs Origin match + session token.
    if (MUTATING.has(req.method) && pathname.startsWith('/api/')) {
      if (!checkOrigin(req)) throw new HttpError(403, 'bad origin');
      // Login is exempt from the CSRF header (there is no session yet) but
      // is still throttled + Origin-checked.
      if (!PRE_AUTH.has(pathname) && !pathname.startsWith('/api/hooks/')) {
        const cookies = parseCookies(req);
        const auth = await validateSession(req, cookies[SESSION_COOKIE]);
        const header = req.headers['x-csrf-token'];
        if (!auth || header !== auth.session.csrf) throw new HttpError(403, 'bad csrf token');
      }
    }

    if (pathname.startsWith('/api/')) {
      const found = routers.map((r) => r.match(req.method, pathname)).find(Boolean);
      if (!found) throw new HttpError(404, 'not found');
      await found.handler(req, res, found.params, url.searchParams);
      return;
    }

    const served = staticHandler(req, res, pathname);
    if (!served) {
      // SPA fallback: unknown non-API paths get the app shell.
      if (req.method === 'GET' && !path.extname(pathname)) {
        const done = staticHandler(req, res, '/');
        if (done) return;
      }
      throw new HttpError(404, 'not found');
    }
  };
}

export function startServer({ host = config.host, port = config.port } = {}) {
  // Termux defaults to 077, which makes everything private (600/700). Web files need to be readable: 644 / 755.
  // Secrets are written with explicit 0600 modes, so they stay private.
  process.umask(0o022);
  if (process.env.PANEL_TZ) process.env.TZ = process.env.PANEL_TZ; // Termux often runs in UTC; cron uses this clock
  ensureOwner();
  const server = createServer(buildHandler());
  server.on('upgrade', (req, socket) => import('./services/terminal.js').then((m) => m.handleUpgrade(req, socket)));
  return new Promise((resolve) => {
    server.listen(port, host, async () => {
      const address = server.address();
      console.log(`DroidPanel ${config.version} listening on http://${host}:${address.port}`);
      if (!process.env.PANEL_NO_WATCHDOG) {
        const { startWatchdog } = await import('./services/runner.js');
        startWatchdog();
        (await import('./services/apps.js')).resumeServices().catch(() => {});
        const { startCronScheduler } = await import('./services/cron.js');
        const { startBackupScheduler } = await import('./services/backup.js');
        startCronScheduler();
        startBackupScheduler();
        const { startMonitors } = await import('./services/monitor.js');
        startMonitors();
        const { resumeTunnels } = await import('./services/tunnel.js');
        resumeTunnels();
        const { markUpdateVerified } = await import('./services/update.js');
        setTimeout(markUpdateVerified, 30000).unref();
      }
      resolve(server);
    });
  });
}

// Run directly: node src/server.js
if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  startServer();
  // On a normal stop, take the apps down with the panel so no orphan keeps its port. They come back on the next start.
  for (const sig of ['SIGTERM', 'SIGINT']) {
    process.on(sig, async () => { (await import('./services/procs.js')).stopAllProcesses(); setTimeout(() => process.exit(0), 300); });
  }
}
