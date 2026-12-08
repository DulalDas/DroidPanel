import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'panel-api-test-'));
process.env.PANEL_DATA_DIR = dataDir;
process.env.PANEL_DEMO = '1';

const { startServer } = await import('../src/server.js');
const { paths } = await import('../src/config.js');

let server;
let base;
let cookie = '';
let csrf = '';

function call(pathname, { method = 'GET', body, headers = {} } = {}) {
  return fetch(base + pathname, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(cookie ? { Cookie: cookie } : {}),
      ...(csrf ? { 'X-CSRF-Token': csrf } : {}),
      ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
}

before(async () => {
  server = await startServer({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

test('first run writes owner credentials to a 0600 file', () => {
  const creds = fs.readFileSync(paths.credentials(), 'utf8');
  assert.match(creds, /Username: admin/);
  const mode = fs.statSync(paths.credentials()).mode & 0o777;
  assert.equal(mode, 0o600);
});

test('unauthenticated API calls are refused', async () => {
  const res = await fetch(base + '/api/system/stats');
  assert.equal(res.status, 401);
});

test('static UI is served without auth', async () => {
  const res = await fetch(base + '/');
  assert.equal(res.status, 200);
  assert.match(await res.text(), /DroidPanel/);
  assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
  assert.ok(res.headers.get('content-security-policy'));
});

test('wrong password is rejected with the same message for unknown users', async () => {
  const badUser = await call('/api/auth/login', { method: 'POST', body: { username: 'ghost', password: 'whatever-123' } });
  const badPass = await call('/api/auth/login', { method: 'POST', body: { username: 'admin', password: 'whatever-123' } });
  assert.equal(badUser.status, 401);
  assert.equal(badPass.status, 401);
  assert.equal((await badUser.json()).error, (await badPass.json()).error);
});

test('repeated failures trigger throttling', async () => {
  // First 3 misses are free; backoff starts after that (2s, 4s, 8s...).
  // The 5th attempt lands inside the 4s window created by the 4th miss.
  for (let i = 1; i <= 5; i++) {
    const res = await call('/api/auth/login', { method: 'POST', body: { username: 'brute', password: 'nope-nope-nope' } });
    assert.equal(res.status, i < 5 ? 401 : 429);
  }
});

test('login with owner credentials works and returns a CSRF token', async () => {
  const creds = fs.readFileSync(paths.credentials(), 'utf8');
  const password = /Password: (\S+)/.exec(creds)[1];
  const res = await fetch(base + '/api/auth/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password }),
  });
  assert.equal(res.status, 200);
  cookie = res.headers.get('set-cookie').split(';')[0];
  assert.match(cookie, /^pp_session=/);
  const data = await res.json();
  assert.equal(data.user.username, 'admin');
  assert.equal(data.user.role, 'admin');
  assert.ok(data.csrfToken);
  csrf = data.csrfToken;
});

test('stats require auth and return memory/disk/cpu', async () => {
  const res = await call('/api/system/stats');
  assert.equal(res.status, 200);
  const s = await res.json();
  assert.ok(s.memory.total > 0);
  assert.ok(s.cpu.cores > 0);
});

test('mutating without CSRF token is refused', async () => {
  const res = await fetch(base + '/api/sites', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ name: 'nocsrf', type: 'static' }),
  });
  assert.equal(res.status, 403);
});

test('site CRUD works with session + CSRF', async () => {
  const create = await call('/api/sites', { method: 'POST', body: { name: 'my-site', type: 'static' } });
  assert.equal(create.status, 201);
  const { site } = await create.json();
  assert.equal(site.port, 8101);

  const dup = await call('/api/sites', { method: 'POST', body: { name: 'my-site', type: 'static' } });
  assert.equal(dup.status, 409);

  const list = await call('/api/sites');
  assert.equal((await list.json()).sites.length, 1);

  const del = await call(`/api/sites/${site.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
  assert.equal((await (await call('/api/sites')).json()).sites.length, 0);
});

test('activity log records logins and site changes', async () => {
  const res = await call('/api/activity');
  const { events } = await res.json();
  const types = events.map((e) => e.type);
  assert.ok(types.includes('login_success'));
  assert.ok(types.includes('login_failed'));
  assert.ok(types.includes('site_created'));
});

test('logout invalidates the session', async () => {
  const res = await call('/api/auth/logout', { method: 'POST' });
  assert.equal(res.status, 200);
  const after1 = await call('/api/system/stats');
  assert.equal(after1.status, 401);
});
