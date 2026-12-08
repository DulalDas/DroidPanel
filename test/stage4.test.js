import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
process.env.PANEL_DATA_DIR = tmp('panel-t4-data-');
process.env.PANEL_SITES_DIR = tmp('panel-t4-sites-');
process.env.PANEL_BACKUPS_DIR = tmp('panel-t4-bk-');
process.env.PANEL_PORT_BASE = '18601';
process.env.PANEL_DEMO = '1';
process.env.PANEL_NO_WATCHDOG = '1';
process.env.PANEL_FAKE_BATTERY = JSON.stringify({ percentage: 12, status: 'DISCHARGING', temperature: 31 });

const { startServer } = await import('../src/server.js');
const { paths } = await import('../src/config.js');
const { parseCombinedLine } = await import('../src/services/monitor.js');

let server, base, cookie = '', csrf = '', sink, received = [];
const call = (p, { method = 'GET', body } = {}) => fetch(base + p, {
  method,
  headers: { 'Content-Type': 'application/json', Cookie: cookie, ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});
const json = async (res) => ({ status: res.status, data: await res.json() });

before(async () => {
  sink = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => (b += c)); req.on('end', () => { received.push({ url: req.url, body: b }); res.end('ok'); });
  });
  await new Promise((r) => sink.listen(0, '127.0.0.1', r));
  server = await startServer({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${server.address().port}`;
  const password = /Password: (\S+)/.exec(fs.readFileSync(paths.credentials(), 'utf8'))[1];
  const res = await fetch(base + '/api/auth/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password }),
  });
  cookie = res.headers.get('set-cookie').split(';')[0];
  csrf = (await res.json()).csrfToken;
});
after(() => { server.close(); sink.close(); });

test('parseCombinedLine reads nginx combined logs', () => {
  const r = parseCombinedLine('1.2.3.4 - - [10/Oct/2026:13:55:36 +0000] "GET /about HTTP/1.1" 200 512 "https://x.test/" "Mozilla/5.0 (iPhone)"');
  assert.equal(r.path, '/about');
  assert.equal(parseCombinedLine('garbage'), null);
});

test('alert channels: secrets masked, test-send reaches ntfy and discord', async () => {
  const sinkUrl = `http://127.0.0.1:${sink.address().port}`;
  const d = await json(await call('/api/alerts/channels', { method: 'POST', body: { type: 'discord', name: 'd', fields: { webhookUrl: `${sinkUrl}/hook/SECRETTOKEN` } } }));
  assert.equal(d.status, 201);
  const n = await json(await call('/api/alerts/channels', { method: 'POST', body: { type: 'ntfy', name: 'n', fields: { server: sinkUrl, topic: 'mytopic' } } }));
  assert.equal(n.status, 201);
  for (const c of [d.data.id, n.data.id]) {
    const t = await json(await call(`/api/alerts/channels/${c}/test`, { method: 'POST' }));
    assert.equal(t.data.ok, true);
  }
  assert.ok(received.some((r) => r.url.includes('/hook/SECRETTOKEN')));
  assert.ok(received.some((r) => r.url.includes('mytopic')));
  const listed = await call('/api/alerts/channels');
  const text = await listed.text();
  assert.ok(!text.includes('SECRETTOKEN'));
  const onDisk = fs.readdirSync(process.env.PANEL_DATA_DIR).map((f) => fs.readFileSync(path.join(process.env.PANEL_DATA_DIR, f), 'utf8')).join('\n');
  assert.ok(!onDisk.includes('SECRETTOKEN'), 'secret must be encrypted at rest');
});

test('rejects non-https webhook outside demo-local', async () => {
  const r = await call('/api/alerts/channels', { method: 'POST', body: { type: 'discord', name: 'bad', fields: { webhookUrl: 'http://evil.example/x' } } });
  assert.equal(r.status, 400);
});

test('uptime transition fires an alert', async () => {
  const sinkUrl = `http://127.0.0.1:${sink.address().port}`;
  const { data } = await json(await call('/api/sites', { method: 'POST', body: { name: 'upsite', type: 'static' } }));
  const id = data.site.id;
  await call(`/api/sites/${id}/start`, { method: 'POST' });
  await call('/api/monitor/check-now', { method: 'POST' });
  received.length = 0;
  await call(`/api/sites/${id}/stop`, { method: 'POST' });
  // force a down state: site desired running but unreachable
  const { updateSite } = await import('../src/routes/sites.js');
  await updateSite(id, { desiredStatus: 'running' });
  await call('/api/monitor/check-now', { method: 'POST' });
  const up = await json(await call('/api/monitor/uptime'));
  assert.ok(up.data.sites.find((s) => s.id === id));
  assert.ok(received.length >= 1, 'alert delivered');
  void sinkUrl;
});

test('health and analytics endpoints', async () => {
  const h = await json(await call('/api/monitor/health'));
  assert.equal(h.data.percentage, 12);
  const sites = (await json(await call('/api/sites'))).data.sites;
  const a = await json(await call(`/api/sites/${sites[0].id}/analytics?days=3`));
  assert.equal(a.status, 200);
});
