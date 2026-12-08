import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const here = path.dirname(fileURLToPath(import.meta.url));
const fx = (f) => path.join(here, 'fixtures', f);
process.env.PANEL_DATA_DIR = tmp('panel-t6d-data-');
process.env.PANEL_SITES_DIR = tmp('panel-t6d-sites-');
process.env.PANEL_BACKUPS_DIR = tmp('panel-t6d-bk-');
process.env.PANEL_PORT_BASE = '19101';
process.env.PANEL_APP_PORT_BASE = '19401';
process.env.PANEL_DEMO = '1';
process.env.PANEL_NO_WATCHDOG = '1';
process.env.PANEL_APP_MIRROR = path.join(here, 'fixtures');
process.env.PANEL_MYSQL_BIN = fx('fake-mysql.sh');
process.env.FAKE_DB_LOG = path.join(tmp('dblog-'), 'log');
process.env.PANEL_N8N_BIN = fx('fake-service.sh');
process.env.PANEL_CODE_SERVER_BIN = fx('fake-service.sh');
fs.writeFileSync(path.join(process.env.PANEL_DATA_DIR, 'db-root'), 'pw');

const { startServer } = await import('../src/server.js');
const { paths } = await import('../src/config.js');
const { stopProcess } = await import('../src/services/procs.js');

let server, base, cookie = '', csrf = '';
const call = (p, { method = 'GET', body } = {}) => fetch(base + p, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie, ...(csrf ? { 'X-CSRF-Token': csrf } : {}) }, body: body ? JSON.stringify(body) : undefined });
const json = async (res) => ({ status: res.status, data: await res.json() });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function installed(id) {
  for (let i = 0; i < 100; i++) {
    const a = (await json(await call('/api/apps'))).data.apps.find((x) => x.id === id);
    if (a.job && a.job.status !== 'running') return a;
    await sleep(100);
  }
  throw new Error('install timeout');
}

before(async () => {
  server = await startServer({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${server.address().port}`;
  const password = /Password: (\S+)/.exec(fs.readFileSync(paths.credentials(), 'utf8'))[1];
  const res = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password }) });
  cookie = res.headers.get('set-cookie').split(';')[0];
  csrf = (await res.json()).csrfToken;
});
after(async () => {
  stopProcess('app-n8n'); stopProcess('app-code-server');
  for (const x of (await json(await call('/api/sites'))).data.sites) await call(`/api/sites/${x.id}/stop`, { method: 'POST' });
  server.close();
});

test('catalog lists all six apps including n8n and VS Code', async () => {
  const { data } = await json(await call('/api/apps'));
  assert.deepEqual(data.apps.map((a) => a.id).sort(), ['adminer', 'code-server', 'landing-page', 'n8n', 'node-api', 'wordpress']);
});

test('landing page and node API starters install as real sites', async () => {
  await call('/api/apps/landing-page/install', { method: 'POST', body: { name: 'portfolio' } });
  assert.equal((await installed('landing-page')).job.status, 'ok');
  assert.match(fs.readFileSync(path.join(process.env.PANEL_SITES_DIR, 'portfolio/www/index.html'), 'utf8'), /Hello, world/);
  await call('/api/apps/node-api/install', { method: 'POST', body: { name: 'myapi' } });
  assert.equal((await installed('node-api')).job.status, 'ok');
  const sites = (await json(await call('/api/sites'))).data.sites;
  assert.ok(sites.find((s) => s.name === 'myapi' && s.type === 'node'));
  const bad = await call('/api/apps/node-api/install', { method: 'POST', body: { name: 'x' } });
  assert.equal(bad.status, 400);
});

test('WordPress: downloads, creates a database and a locked-down wp-config', async () => {
  await call('/api/apps/wordpress/install', { method: 'POST', body: { name: 'blog-wp' } });
  const a = await installed('wordpress');
  assert.equal(a.job.status, 'ok', a.job.error);
  const www = path.join(process.env.PANEL_SITES_DIR, 'blog-wp/www');
  assert.ok(fs.existsSync(path.join(www, 'wp-settings.php')));
  const cfg = fs.readFileSync(path.join(www, 'wp-config.php'), 'utf8');
  assert.match(cfg, /DB_NAME', 'wp_blog_wp'/);
  assert.match(cfg, /AUTH_KEY', '/);
  assert.equal((fs.statSync(path.join(www, 'wp-config.php')).mode & 0o777), 0o600);
  assert.match(fs.readFileSync(process.env.FAKE_DB_LOG, 'utf8'), /CREATE DATABASE `wp_blog_wp`/);
});

test('Adminer installs', async () => {
  await call('/api/apps/adminer/install', { method: 'POST', body: { name: 'adminer' } });
  assert.equal((await installed('adminer')).job.status, 'ok');
  assert.match(fs.readFileSync(path.join(process.env.PANEL_SITES_DIR, 'adminer/www/index.php'), 'utf8'), /adminer/);
});

test('n8n and code-server run as services; password never on argv', async () => {
  for (const id of ['n8n', 'code-server']) {
    await call(`/api/apps/${id}/install`, { method: 'POST', body: {} });
    assert.equal((await installed(id)).job.status, 'ok');
    assert.equal((await call(`/api/apps/${id}/start`, { method: 'POST' })).status, 200);
  }
  await sleep(500);
  const cs = (await json(await call('/api/apps/code-server/credentials'))).data;
  assert.ok(cs.password.length >= 12);
  const log = fs.readFileSync(path.join(process.env.PANEL_DATA_DIR, 'logs/app-code-server.log'), 'utf8');
  assert.match(log, /args:--bind-addr 127\.0\.0\.1:\d+ --auth password/);
  assert.ok(!/args:.*--password/.test(log));
  const n8nLog = fs.readFileSync(path.join(process.env.PANEL_DATA_DIR, 'logs/app-n8n.log'), 'utf8');
  assert.match(n8nLog, /port:194\d\d/);
  const disk = fs.readFileSync(path.join(process.env.PANEL_DATA_DIR, 'apps.json'), 'utf8');
  assert.ok(!disk.includes(cs.password), 'stored encrypted');
  await call('/api/apps/n8n/stop', { method: 'POST' });
  assert.equal((await call('/api/apps/n8n', { method: 'DELETE' })).status, 200);
});

test('a failed site install is cleaned up so the name can be reused', async () => {
  const keep = process.env.PANEL_APP_MIRROR;
  await call('/api/apps/adminer', { method: 'DELETE' });
  process.env.PANEL_APP_MIRROR = '/nonexistent-mirror';
  const before = (await json(await call('/api/sites'))).data.sites.length;
  const r = await json(await call('/api/apps/adminer/install', { method: 'POST', body: { name: 'failing-adm' } }));
  for (let i = 0; i < 50; i++) { const a = (await json(await call('/api/apps'))).data.apps.find((x) => x.id === 'adminer'); if (a.job && a.job.status !== 'running') break; await new Promise((x) => setTimeout(x, 100)); }
  process.env.PANEL_APP_MIRROR = keep;
  assert.ok(r.data.jobId);
  const after = (await json(await call('/api/sites'))).data.sites;
  assert.equal(after.length, before);
  assert.ok(!after.some((x) => x.name === 'failing-adm'));
});

test('an empty leftover site with the same name is replaced by a new install', async () => {
  await call('/api/apps/adminer', { method: 'DELETE' });
  const left = await json(await call('/api/sites', { method: 'POST', body: { name: 'leftover-adm', type: 'php' } }));
  assert.ok(left.data.site);
  const r = await json(await call('/api/apps/adminer/install', { method: 'POST', body: { name: 'leftover-adm' } }));
  assert.ok(r.data.jobId);
  for (let i = 0; i < 50; i++) { const a = (await json(await call('/api/apps'))).data.apps.find((x) => x.id === 'adminer'); if (a.job && a.job.status !== 'running') { assert.equal(a.job.status, 'ok', a.job.error); break; } await new Promise((x) => setTimeout(x, 100)); }
  const sites = (await json(await call('/api/sites'))).data.sites.filter((x) => x.name === 'leftover-adm');
  assert.equal(sites.length, 1);
});

test('installed site apps show their port and a stale record is flagged', async () => {
  const mirror = process.env.PANEL_APP_MIRROR;
  assert.ok(mirror);
  await call('/api/apps/adminer', { method: 'DELETE' });
  await call('/api/apps/adminer/install', { method: 'POST', body: { name: 'adm-open' } });
  for (let i = 0; i < 50; i++) { const a = (await json(await call('/api/apps'))).data.apps.find((x) => x.id === 'adminer'); if (a.installed) break; await new Promise((x) => setTimeout(x, 100)); }
  let a = (await json(await call('/api/apps'))).data.apps.find((x) => x.id === 'adminer');
  assert.ok(a.installed && a.port && !a.siteMissing);
  const site = (await json(await call('/api/sites'))).data.sites.find((x) => x.name === 'adm-open');
  assert.equal(site.port, a.port);
  await call(`/api/sites/${site.id}`, { method: 'DELETE' });
  a = (await json(await call('/api/apps'))).data.apps.find((x) => x.id === 'adminer');
  assert.equal(a.siteMissing, true);
});
