import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const here = path.dirname(fileURLToPath(import.meta.url));
process.env.PANEL_DATA_DIR = tmp('panel-t7-data-');
process.env.PANEL_SITES_DIR = tmp('panel-t7-sites-');
process.env.PANEL_BACKUPS_DIR = tmp('panel-t7-bk-');
process.env.PANEL_PORT_BASE = '18951';
process.env.PANEL_DEMO = '1';
process.env.PANEL_NO_WATCHDOG = '1';
process.env.PANEL_PHP_BIN = path.join(here, 'fixtures/fake-php.sh');

const { startServer } = await import('../src/server.js');
const { paths } = await import('../src/config.js');

let server, base, cookie = '', csrf = '';
const call = (p, { method = 'GET', body } = {}) => fetch(base + p, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie, ...(csrf ? { 'X-CSRF-Token': csrf } : {}) }, body: body ? JSON.stringify(body) : undefined });
const json = async (res) => ({ status: res.status, data: await res.json() });

before(async () => {
  server = await startServer({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${server.address().port}`;
  const password = /Password: (\S+)/.exec(fs.readFileSync(paths.credentials(), 'utf8'))[1];
  const res = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password }) });
  cookie = res.headers.get('set-cookie').split(';')[0];
  csrf = (await res.json()).csrfToken;
});
after(async () => {
  for (const x of (await json(await call('/api/sites'))).data.sites) await call(`/api/sites/${x.id}/stop`, { method: 'POST' });
  server.close();
});

test('a PHP site is served through PHP, and stops cleanly', async () => {
  const { data } = await json(await call('/api/sites', { method: 'POST', body: { name: 'phpsite', type: 'php' } }));
  const site = data.site;
  fs.mkdirSync(path.join(process.env.PANEL_SITES_DIR, 'phpsite', 'www'), { recursive: true });
  fs.writeFileSync(path.join(process.env.PANEL_SITES_DIR, 'phpsite', 'www', 'index.php'), '<?php echo 1;');
  const st = await call(`/api/sites/${site.id}/start`, { method: 'POST' });
  assert.equal(st.status, 200);
  await new Promise((r) => setTimeout(r, 600));
  const page = await fetch(`http://127.0.0.1:${site.port}/`);
  assert.equal(page.status, 200);
  assert.equal(await page.text(), 'php-ran:index.php');
  const status = await json(await call(`/api/sites/${site.id}/status`));
  assert.equal(status.data.status, 'running');
  await call(`/api/sites/${site.id}/stop`, { method: 'POST' });
  await new Promise((r) => setTimeout(r, 300));
  await assert.rejects(fetch(`http://127.0.0.1:${site.port}/`));
});

test('starting a PHP site without PHP gives a clear message', async () => {
  const keep = process.env.PANEL_PHP_BIN;
  process.env.PANEL_PHP_BIN = '/nonexistent/php';
  const { data } = await json(await call('/api/sites', { method: 'POST', body: { name: 'nophp', type: 'php' } }));
  const r = await call(`/api/sites/${data.site.id}/start`, { method: 'POST' });
  process.env.PANEL_PHP_BIN = keep;
  assert.ok(r.status >= 400);
  assert.match(JSON.stringify(await r.json()), /pkg install -y php/);
});
