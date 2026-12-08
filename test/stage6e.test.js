import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
process.env.PANEL_DATA_DIR = tmp('panel-t6e-data-');
process.env.PANEL_SITES_DIR = tmp('panel-t6e-sites-');
process.env.PANEL_BACKUPS_DIR = tmp('panel-t6e-bk-');
process.env.PANEL_DEMO = '1';
process.env.PANEL_NO_WATCHDOG = '1';
process.env.PANEL_TERMINAL_SHELL = '/bin/sh';

const { startServer } = await import('../src/server.js');
const { paths } = await import('../src/config.js');
let server, base, cookie = '';

before(async () => {
  server = await startServer({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${server.address().port}`;
  const password = /Password: (\S+)/.exec(fs.readFileSync(paths.credentials(), 'utf8'))[1];
  const res = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password }) });
  cookie = res.headers.get('set-cookie').split(';')[0];
});
after(() => { server.closeAllConnections(); server.close(); });

const open = (headers) => new Promise((resolve) => {
  const ws = new WebSocket(base.replace('http', 'ws') + '/api/terminal', { headers });
  ws.onopen = () => resolve({ ws });
  ws.onerror = () => resolve({ error: true });
});

// The global WebSocket client only exists on Node 22+; the server side works on every supported version.
test('terminal: refuses no cookie and wrong origin, runs commands for an admin', { skip: typeof WebSocket === 'undefined' && 'needs the global WebSocket client (Node 22+)' }, async () => {
  assert.equal((await open({ Origin: base })).error, true);
  assert.equal((await open({ Cookie: cookie, Origin: 'http://evil.example' })).error, true);
  const { ws, error } = await open({ Cookie: cookie, Origin: base });
  assert.ok(!error);
  const out = await new Promise((resolve, reject) => {
    let acc = '';
    const t = setTimeout(() => reject(new Error('no output: ' + acc)), 8000);
    ws.onmessage = (e) => { acc += JSON.parse(e.data).d; if (acc.includes('panel-ok-42')) { clearTimeout(t); resolve(acc); } };
    ws.send(JSON.stringify({ t: 'i', d: 'echo panel-$((40+2))-ok\n'.replace('-ok', '') + 'echo panel-ok-42\n' }));
  });
  assert.match(out, /panel-ok-42/);
  ws.close();
});

test('static assets always revalidate and index carries a build stamp', async () => {
  const idx = await fetch(base + '/');
  assert.equal(idx.headers.get('cache-control'), 'no-cache');
  const html = await idx.text();
  assert.ok(!html.includes('__BUILD__'));
  assert.match(html, /app\.js\?v=0\.\d+\.\d+-\w+/);
  const js = await fetch(base + '/app.js?v=x');
  assert.equal(js.headers.get('cache-control'), 'no-cache');
  const again = await fetch(base + '/app.js', { headers: { 'If-None-Match': js.headers.get('etag') } });
  assert.equal(again.status, 304);
});
