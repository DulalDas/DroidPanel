import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-rt-test-'));
const sitesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-rt-sites-'));
process.env.PANEL_DATA_DIR = dataDir;
process.env.PANEL_SITES_DIR = sitesDir;
process.env.PANEL_PORT_BASE = '18301';
process.env.PANEL_WATCHDOG_MS = '250';

const { startServer } = await import('../src/server.js');
const { paths } = await import('../src/config.js');

let server, base, cookie = '', csrf = '';

async function call(pathname, { method = 'GET', body } = {}) {
  const res = await fetch(base + pathname, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {}),
      ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return res;
}

const json = async (res) => ({ status: res.status, data: await res.json() });

before(async () => {
  server = await startServer({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${server.address().port}`;
  const creds = fs.readFileSync(paths.credentials(), 'utf8');
  const password = /Password: (\S+)/.exec(creds)[1];
  const res = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password }),
  });
  cookie = res.headers.get('set-cookie').split(';')[0];
  csrf = (await res.json()).csrfToken;
});

after(async () => {
  // Stop all sites so no listener outlives the test.
  const { data } = await json(await call('/api/sites'));
  for (const s of data.sites) await call(`/api/sites/${s.id}/stop`, { method: 'POST', body: {} });
  server.close();
});

test('static site: create, write a page, start, serve over HTTP', async () => {
  const { status, data } = await json(await call('/api/sites', { method: 'POST', body: { name: 'static-one', type: 'static' } }));
  assert.equal(status, 201);
  const site = data.site;

  const write = await json(await call('/api/files/write', {
    method: 'PUT',
    body: { site: site.id, path: '/www/index.html', content: '<h1>hello from static-one</h1>' },
  }));
  assert.equal(write.status, 200);

  const started = await json(await call(`/api/sites/${site.id}/start`, { method: 'POST', body: {} }));
  assert.equal(started.status, 200);

  const page = await fetch(`http://127.0.0.1:${site.port}/`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /hello from static-one/);

  const statusRes = await json(await call(`/api/sites/${site.id}/status`));
  assert.equal(statusRes.data.status, 'running');

  await call(`/api/sites/${site.id}/stop`, { method: 'POST', body: {} });
  await new Promise((r) => setTimeout(r, 100));
  await assert.rejects(fetch(`http://127.0.0.1:${site.port}/`));
});

test('file manager refuses path traversal', async () => {
  const { data } = await json(await call('/api/sites'));
  const site = data.sites[0];
  const res = await call('/api/files/write', {
    method: 'PUT',
    body: { site: site.id, path: '/../evil.txt', content: 'nope' },
  });
  assert.equal(res.status, 403);
  assert.ok(!fs.existsSync(path.join(sitesDir, 'evil.txt')));
});

test('node site runs as a child process and the watchdog restarts it', async () => {
  const { data } = await json(await call('/api/sites', { method: 'POST', body: { name: 'node-one', type: 'node' } }));
  const site = data.site;
  const app = `const http=require('http');http.createServer((req,res)=>{res.end('node app pid '+process.pid)}).listen(process.env.PORT);`;
  await json(await call('/api/files/write', { method: 'PUT', body: { site: site.id, path: '/app/server.js', content: app } }));

  await json(await call(`/api/sites/${site.id}/start`, { method: 'POST', body: {} }));
  // The child needs a moment to boot; poll until it answers.
  let pid1 = null;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    try {
      const t = await (await fetch(`http://127.0.0.1:${site.port}/`)).text();
      pid1 = Number(/pid (\d+)/.exec(t)[1]);
      if (pid1 > 0) break;
    } catch { /* still booting */ }
  }
  assert.ok(pid1 > 0);

  // Crash it: watchdog must restart it within a few seconds.
  process.kill(pid1, 'SIGKILL');
  let restarted = null;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 250));
    try {
      const t = await (await fetch(`http://127.0.0.1:${site.port}/`)).text();
      const pid2 = Number(/pid (\d+)/.exec(t)[1]);
      if (pid2 && pid2 !== pid1) { restarted = pid2; break; }
    } catch { /* still down */ }
  }
  assert.ok(restarted, 'watchdog restarted the app with a new pid');

  // A log file exists for the app.
  const logs = await json(await call('/api/logs'));
  assert.ok(logs.data.logs.some((l) => l.name === `site-${site.id}.log`));

  const logRead = await json(await call(`/api/logs/site-${site.id}.log?tail=10`));
  assert.equal(logRead.status, 200);
  assert.ok(logRead.data.lines.some((l) => l.includes('start')));

  await call(`/api/sites/${site.id}/stop`, { method: 'POST', body: {} });
});

test('file listing, upload and mkdir work', async () => {
  const { data } = await json(await call('/api/sites'));
  const site = data.sites[0];
  await json(await call('/api/files/mkdir', { method: 'POST', body: { site: site.id, path: '/www/assets' } }));
  const up = await json(await call('/api/files/upload', {
    method: 'POST',
    body: { site: site.id, path: '/www/assets/hello.txt', contentBase64: Buffer.from('hi there').toString('base64') },
  }));
  assert.equal(up.status, 200);
  const list = await json(await call(`/api/files/list?site=${site.id}&path=/www`));
  assert.ok(list.data.items.some((i) => i.name === 'assets' && i.type === 'dir'));
  const read = await json(await call(`/api/files/read?site=${site.id}&path=/www/assets/hello.txt`));
  assert.equal(read.data.content, 'hi there');
});
