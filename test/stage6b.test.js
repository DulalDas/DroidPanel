import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const here = path.dirname(fileURLToPath(import.meta.url));
process.env.PANEL_DATA_DIR = tmp('panel-t6b-data-');
process.env.PANEL_SITES_DIR = tmp('panel-t6b-sites-');
process.env.PANEL_BACKUPS_DIR = tmp('panel-t6b-bk-');
process.env.PANEL_PORT_BASE = '18901';
process.env.PANEL_DEMO = '1';
process.env.PANEL_NO_WATCHDOG = '1';
process.env.PANEL_NO_EXIT = '1';
process.env.PANEL_CLOUDFLARED_BIN = path.join(here, 'fixtures/fake-cloudflared.sh');

const { startServer } = await import('../src/server.js');
const { paths } = await import('../src/config.js');
const { stopProcess } = await import('../src/services/procs.js');

let server, base, cookie = '', csrf = '';
const call = (p, { method = 'GET', body, headers = {} } = {}) => fetch(base + p, {
  method, headers: { 'Content-Type': 'application/json', Cookie: cookie, ...(csrf ? { 'X-CSRF-Token': csrf } : {}), ...headers },
  body: body ? JSON.stringify(body) : undefined,
});
const json = async (res) => ({ status: res.status, data: await res.json() });

before(async () => {
  server = await startServer({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${server.address().port}`;
  const password = /Password: (\S+)/.exec(fs.readFileSync(paths.credentials(), 'utf8'))[1];
  const res = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password }) });
  cookie = res.headers.get('set-cookie').split(';')[0];
  csrf = (await res.json()).csrfToken;
});
after(() => { stopProcess('tunnel-named'); server.close(); });

test('site extras: password protect, redirect, custom 404 (and hash never leaks)', async () => {
  const { data } = await json(await call('/api/sites', { method: 'POST', body: { name: 'extras', type: 'static' } }));
  const id = data.site.id, port = data.site.port;
  await call(`/api/sites/${id}/start`, { method: 'POST' });
  fs.writeFileSync(path.join(process.env.PANEL_SITES_DIR, 'extras', 'www', 'oops.html'), '<h1>custom missing</h1>');
  const put = await json(await call(`/api/sites/${id}/extras`, { method: 'PUT', body: { redirects: [{ from: '/old', to: '/new', code: 301 }], notFound: 'oops.html', protect: { username: 'bob', password: 'hunter22' } } }));
  assert.equal(put.status, 200);
  assert.equal(put.data.protected, true);
  const site = `http://127.0.0.1:${port}`;
  assert.equal((await fetch(site + '/')).status, 401);
  const auth = { Authorization: 'Basic ' + Buffer.from('bob:hunter22').toString('base64') };
  assert.equal((await fetch(site + '/', { headers: auth })).status, 200);
  assert.equal((await fetch(site + '/', { headers: { Authorization: 'Basic ' + Buffer.from('bob:bad').toString('base64') } })).status, 401);
  const rd = await fetch(site + '/old', { headers: auth, redirect: 'manual' });
  assert.equal(rd.status, 301);
  assert.equal(rd.headers.get('location'), '/new');
  const nf = await fetch(site + '/missing', { headers: auth });
  assert.equal(nf.status, 404);
  assert.match(await nf.text(), /custom missing/);
  const chk = await json(await call(`/api/sites/${id}/protection-check`));
  assert.equal(chk.data.status, 401);
  // survives a reload: re-read from the API and from disk
  const again = await json(await call(`/api/sites/${id}/extras`));
  assert.equal(again.data.protected, true);
  assert.equal(again.data.redirects.length, 1);
  assert.equal(again.data.notFound, 'oops.html');
  const disk = JSON.parse(fs.readFileSync(path.join(process.env.PANEL_DATA_DIR, 'sites.json'), 'utf8'));
  const onDisk = disk.sites.find((x) => x.id === id);
  assert.ok(onDisk.extras.auth && onDisk.extras.redirects.length === 1 && onDisk.extras.notFound === 'oops.html');
  const listed = await (await call('/api/sites')).text();
  assert.ok(!listed.includes('scrypt$') && !listed.includes('SSHA'));
  const bad = await call(`/api/sites/${id}/extras`, { method: 'PUT', body: { redirects: [{ from: '/a', to: 'javascript:alert(1)' }] } });
  assert.equal(bad.status, 400);
  await call(`/api/sites/${id}/stop`, { method: 'POST' });
});

test('nginx config carries auth, redirects and 404 page', async () => {
  const { renderNginxConfig } = await import('../src/services/runner.js');
  const conf = renderNginxConfig([{ id: 'x', name: 'x', type: 'static', port: 8999, root: '/s/x', extras: { auth: { htpasswd: 'a:b' }, redirects: [{ from: '/old', to: '/new', code: 301 }], notFound: 'oops.html' } }]);
  assert.match(conf, /auth_basic_user_file/);
  assert.match(conf, /location = \/old \{ return 301 \/new; \}/);
  assert.match(conf, /error_page 404 \/oops\.html/);
});

test('tunnel: quick public link and named tunnel token via env only', async () => {
  const { data } = await json(await call('/api/sites', { method: 'POST', body: { name: 'tun', type: 'static' } }));
  const link = await json(await call(`/api/sites/${data.site.id}/public-link`, { method: 'POST' }));
  assert.equal(link.data.url, 'https://fake-demo-words.trycloudflare.com');
  assert.equal((await json(await call('/api/domains'))).data.quick[data.site.id].running, true);
  await call(`/api/sites/${data.site.id}/public-link`, { method: 'DELETE' });
  const badTok = await call('/api/domains/tunnel', { method: 'POST', body: { token: 'short' } });
  assert.equal(badTok.status, 400);
  const token = 'eyJ' + 'a'.repeat(60);
  assert.equal((await call('/api/domains/tunnel', { method: 'POST', body: { token } })).status, 200);
  const onDisk = fs.readdirSync(process.env.PANEL_DATA_DIR).filter((f) => f.endsWith('.json')).map((f) => fs.readFileSync(path.join(process.env.PANEL_DATA_DIR, f), 'utf8')).join('');
  assert.ok(!onDisk.includes(token), 'token encrypted at rest');
  await new Promise((r) => setTimeout(r, 500));
  const log = fs.readFileSync(path.join(process.env.PANEL_DATA_DIR, 'logs', 'tunnel-named.log'), 'utf8');
  assert.match(log, /token-seen:63/);
  assert.ok(!log.includes(token));
});

test('self-update: fast-forward, bad update rolls back automatically', async () => {
  const root = tmp('upd-');
  const origin = path.join(root, 'origin'), work = path.join(root, 'work');
  const g = (d, ...a) => execFileSync('git', ['-C', d, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a], { encoding: 'utf8' });
  execFileSync('git', ['init', '-q', '-b', 'main', origin]);
  fs.mkdirSync(path.join(origin, 'src'), { recursive: true }); fs.mkdirSync(path.join(origin, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(origin, 'src/server.js'), 'export function buildHandler(){}\n');
  fs.writeFileSync(path.join(origin, 'scripts/selfcheck.js'), "import('../src/server.js').then(m=>{m.buildHandler();console.log('ok');process.exit(0)})\n");
  fs.writeFileSync(path.join(origin, 'package.json'), '{"type":"module"}');
  g(origin, 'add', '.'); g(origin, 'commit', '-qm', 'v1');
  execFileSync('git', ['clone', '-q', origin, work]);
  // Point the update service at the clone by loading a copy of it inside the clone.
  fs.mkdirSync(path.join(work, 'svc'), { recursive: true });
  const src = fs.readFileSync(path.join(here, '../src/services/update.js'), 'utf8')
    .replace("import { config } from '../config.js';", "const config = { version: 't', dataDir: process.env.PANEL_DATA_DIR };")
    .replace("import { logActivity } from '../activity.js';", 'const logActivity = async () => {};')
    .replace("path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..')", `'${work}'`);
  fs.writeFileSync(path.join(root, 'update-copy.mjs'), src);
  const upd = await import(path.join(root, 'update-copy.mjs'));
  g(work, 'config', 'user.email', 't@t');

  assert.equal((await upd.applyUpdate()).updated, false);
  fs.writeFileSync(path.join(origin, 'src/server.js'), 'export function buildHandler(){}\n// v2\n');
  g(origin, 'commit', '-qam', 'v2');
  const ok = await upd.applyUpdate();
  assert.equal(ok.updated, true);
  assert.match(fs.readFileSync(path.join(work, 'src/server.js'), 'utf8'), /v2/);

  fs.writeFileSync(path.join(origin, 'src/server.js'), 'throw new Error("broken release")\n');
  g(origin, 'commit', '-qam', 'broken');
  await assert.rejects(upd.applyUpdate(), /rolled back/);
  assert.match(fs.readFileSync(path.join(work, 'src/server.js'), 'utf8'), /v2/, 'working tree back on v2');

  // manual rollback to the pre-update commit
  await upd.rollbackUpdate();
  assert.ok(!/v2/.test(fs.readFileSync(path.join(work, 'src/server.js'), 'utf8')));
  void upd;
});
