import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const here = path.dirname(fileURLToPath(import.meta.url));
process.env.PANEL_DATA_DIR = tmp('panel-t6c-data-');
process.env.PANEL_SITES_DIR = tmp('panel-t6c-sites-');
process.env.PANEL_BACKUPS_DIR = tmp('panel-t6c-bk-');
process.env.PANEL_PORT_BASE = '19001';
process.env.PANEL_DEMO = '1';
process.env.PANEL_NO_WATCHDOG = '1';
process.env.PANEL_MYSQL_BIN = path.join(here, 'fixtures/fake-mysql.sh');
process.env.PANEL_MYSQLDUMP_BIN = path.join(here, 'fixtures/fake-mysqldump.sh');
process.env.FAKE_DB_LOG = path.join(tmp('dblog-'), 'log');
fs.writeFileSync(path.join(process.env.PANEL_DATA_DIR, 'db-root'), 'rootpw-secret');

const { startServer } = await import('../src/server.js');
const { paths } = await import('../src/config.js');

let server, base, cookie = '', csrf = '';
const call = (p, { method = 'GET', body, raw } = {}) => fetch(base + p, {
  method, headers: { 'Content-Type': 'application/json', Cookie: cookie, ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
  body: raw ?? (body ? JSON.stringify(body) : undefined),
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
after(() => server.close());

test('databases: list hides system dbs, create returns creds once, root pw not on argv', async () => {
  const list = await json(await call('/api/databases'));
  assert.deepEqual(list.data.databases.map((d) => d.name), ['blog', 'shop']);
  const c = await json(await call('/api/databases', { method: 'POST', body: { name: 'myapp' } }));
  assert.equal(c.status, 201);
  assert.equal(c.data.password.length, 32);
  const log = fs.readFileSync(process.env.FAKE_DB_LOG, 'utf8');
  assert.match(log, /CREATE DATABASE `myapp`/);
  assert.match(log, /PWD=rootpw-secret/); // delivered via env
  assert.ok(!/ARGS=.*rootpw-secret/.test(log), 'root password never in argv');
  for (const bad of ['Robert; DROP DATABASE x', 'mysql', '1abc', "a'b"]) {
    assert.equal((await call('/api/databases', { method: 'POST', body: { name: bad } })).status, 400, bad);
  }
});

test('databases: export, import, query runner, drop', async () => {
  const ex = await json(await call('/api/databases/blog/export', { method: 'POST', body: {} }));
  assert.match(ex.data.file, /^blog-.*\.sql$/);
  const bl = await json(await call('/api/databases/blog/backups'));
  assert.equal(bl.data.backups.length, 1);
  assert.equal((await call('/api/databases/blog/restore', { method: 'POST', body: { file: bl.data.backups[0].name } })).status, 200);
  assert.equal((await call('/api/databases/blog/restore', { method: 'POST', body: { file: '../../etc/passwd' } })).status, 400);
  assert.equal((await call('/api/databases/blog/import', { method: 'POST', raw: 'CREATE TABLE x (id int);' })).status, 200);
  const q = await json(await call('/api/databases/blog/query', { method: 'POST', body: { query: 'SELECT * FROM users' } }));
  assert.deepEqual(q.data.columns, ['id', 'name']);
  assert.equal(q.data.rows.length, 2);
  assert.equal((await call('/api/databases/blog', { method: 'DELETE' })).status, 200);
});

test('databases need admin', async () => {
  const mk = await call('/api/users', { method: 'POST', body: { username: 'dev1', password: 'longpassword1', role: 'developer' } });
  assert.equal(mk.status, 201);
  const l = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'dev1', password: 'longpassword1' }) });
  const c = l.headers.get('set-cookie').split(';')[0];
  assert.equal((await fetch(base + '/api/databases', { headers: { Cookie: c } })).status, 403);
});
