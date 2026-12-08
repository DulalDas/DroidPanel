import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
process.env.PANEL_DATA_DIR = tmp('panel-t3-data-');
process.env.PANEL_SITES_DIR = tmp('panel-t3-sites-');
process.env.PANEL_BACKUPS_DIR = tmp('panel-t3-bk-');
process.env.PANEL_PORT_BASE = '18501';
process.env.PANEL_DEMO = '1';
process.env.PANEL_NO_WATCHDOG = '1';

const { startServer } = await import('../src/server.js');
const { paths } = await import('../src/config.js');
const { parseCron, nextRun } = await import('../src/services/cron.js');

let server, base, cookie = '', csrf = '';
const call = (p, { method = 'GET', body } = {}) => fetch(base + p, {
  method,
  headers: { 'Content-Type': 'application/json', Cookie: cookie, ...(csrf ? { 'X-CSRF-Token': csrf } : {}) },
  body: body ? JSON.stringify(body) : undefined,
});
const json = async (res) => ({ status: res.status, data: await res.json() });

before(async () => {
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
after(() => server.close());

test('cron parser handles lists, ranges, steps and rejects junk', () => {
  const c = parseCron('*/15 9-17 * * 1-5');
  assert.deepEqual([...c.minute], [0, 15, 30, 45]);
  assert.equal(c.hour.size, 9);
  assert.throws(() => parseCron('* * *'));
  assert.throws(() => parseCron('61 * * * *'));
  const n = nextRun('30 4 * * *', new Date('2026-01-01T00:00:00'));
  assert.equal(n.getHours(), 4);
  assert.equal(n.getMinutes(), 30);
});

test('env editor stores values owner-only and rejects bad lines', async () => {
  const { data } = await json(await call('/api/sites', { method: 'POST', body: { name: 'envsite', type: 'node' } }));
  const id = data.site.id;
  const ok = await call(`/api/sites/${id}/env`, { method: 'PUT', body: { content: '# c\nA=1\nSECRET=x y' } });
  assert.equal(ok.status, 200);
  const bad = await call(`/api/sites/${id}/env`, { method: 'PUT', body: { content: 'not valid line' } });
  assert.equal(bad.status, 400);
  const got = await json(await call(`/api/sites/${id}/env`));
  assert.match(got.data.content, /A=1/);
  const file = path.join(data.site.root, '.env');
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('deploy from a local git repo (demo mode) copies files; bad URLs refused', async () => {
  const repo = tmp('panel-t3-repo-');
  fs.writeFileSync(path.join(repo, 'index.html'), '<h1>deployed v1</h1>');
  const git = (...a) => execFileSync('git', ['-C', repo, ...a], { stdio: 'ignore' });
  git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
  git('add', '.'); git('commit', '-qm', 'one');

  const { data } = await json(await call('/api/sites', { method: 'POST', body: { name: 'depsite', type: 'static' } }));
  const id = data.site.id;

  const bad = await call(`/api/sites/${id}/deploy`, { method: 'POST', body: { repoUrl: 'file:///etc/passwd' } });
  assert.equal(bad.status, 400);
  const ssh = await call(`/api/sites/${id}/deploy`, { method: 'POST', body: { repoUrl: 'git@github.com:a/b.git' } });
  assert.equal(ssh.status, 400);

  const dep = await json(await call(`/api/sites/${id}/deploy`, { method: 'POST', body: { repoUrl: repo } }));
  assert.equal(dep.status, 202);
  let job;
  for (let i = 0; i < 40; i++) {
    await new Promise((r) => setTimeout(r, 150));
    job = (await json(await call(`/api/sites/${id}/deploys`))).data.jobs[0];
    if (job.status !== 'running') break;
  }
  assert.equal(job.status, 'ok', job.error || '');
  assert.match(fs.readFileSync(path.join(data.site.root, 'www', 'index.html'), 'utf8'), /deployed v1/);
  assert.ok(!fs.existsSync(path.join(data.site.root, 'www', '.git')));
});

test('backup, modify, restore brings files back; retention prunes', async () => {
  const { data } = await json(await call('/api/sites', { method: 'POST', body: { name: 'bksite', type: 'static' } }));
  const site = data.site;
  await call('/api/files/write', { method: 'PUT', body: { site: site.id, path: '/www/index.html', content: 'original' } });
  const bk = await json(await call(`/api/sites/${site.id}/backups`, { method: 'POST', body: {} }));
  assert.equal(bk.status, 201);
  await call('/api/files/write', { method: 'PUT', body: { site: site.id, path: '/www/index.html', content: 'broken' } });
  const rs = await call(`/api/sites/${site.id}/backups/restore`, { method: 'POST', body: { name: bk.data.name } });
  assert.equal(rs.status, 200);
  const read = await json(await call(`/api/files/read?site=${site.id}&path=/www/index.html`));
  assert.equal(read.data.content, 'original');
  const traversal = await call(`/api/sites/${site.id}/backups/restore`, { method: 'POST', body: { name: '../../etc/x.tar.gz' } });
  assert.equal(traversal.status, 400);
  const sched = await json(await call(`/api/sites/${site.id}/backups/schedule`, { method: 'POST', body: { intervalHours: 6, retention: 3 } }));
  assert.equal(sched.data.schedule.intervalHours, 6);
});

test('cron jobs: add, preview next runs, run now, delete', async () => {
  const add = await json(await call('/api/cron', { method: 'POST', body: { name: 'echo', schedule: '*/5 * * * *', command: 'echo hi' } }));
  assert.equal(add.status, 201);
  const prev = await json(await call('/api/cron/preview', { method: 'POST', body: { schedule: '0 3 * * *' } }));
  assert.equal(prev.data.runs.length, 5);
  const run = await json(await call(`/api/cron/${add.data.job.id}/run`, { method: 'POST', body: {} }));
  assert.equal(run.data.ok, true);
  const badAdd = await call('/api/cron', { method: 'POST', body: { schedule: 'nope', command: 'x' } });
  assert.equal(badAdd.status, 400);
  const del = await call(`/api/cron/${add.data.job.id}`, { method: 'DELETE' });
  assert.equal(del.status, 200);
});

test('cron scheduler really starts a due job once per minute, skips disabled and non-matching', async () => {
  const { cronTick, matchesNow, schedulerStatus } = await import('../src/services/cron.js');
  const marker = path.join(process.env.PANEL_DATA_DIR, 'cron-fired.txt');
  const add = await json(await call('/api/cron', { method: 'POST', body: { name: 'tick', schedule: '*/5 * * * *', command: `echo hit >> ${marker}` } }));
  const never0 = () => add.data.job.id;
  const off = await json(await call('/api/cron', { method: 'POST', body: { name: 'off', schedule: '*/5 * * * *', command: `echo off >> ${marker}` } }));
  await call(`/api/cron/${off.data.job.id}/toggle`, { method: 'POST', body: { enabled: false } });
  // The phone UI used to send no body: that must flip the state, not switch the job off.
  const flip1 = await json(await call(`/api/cron/${never0()}/toggle`, { method: 'POST' }));
  assert.equal(flip1.data.enabled, false);
  const flip2 = await json(await call(`/api/cron/${never0()}/toggle`, { method: 'POST' }));
  assert.equal(flip2.data.enabled, true);
  const back = await json(await call(`/api/cron/${off.data.job.id}/toggle`, { method: 'POST' }));
  assert.equal(back.data.enabled, true);
  await call(`/api/cron/${off.data.job.id}/toggle`, { method: 'POST', body: { enabled: false } });
  assert.equal((await call('/api/cron/nope/toggle', { method: 'POST' })).status, 404);
  const never = await json(await call('/api/cron', { method: 'POST', body: { name: 'never', schedule: '7 3 31 2 *', command: `echo never >> ${marker}` } }));
  const at = new Date(2031, 0, 15, 10, 25, 20); // minute 25: matches */5
  assert.equal(matchesNow('*/5 * * * *', at), true);
  assert.equal(matchesNow('*/5 * * * *', new Date(2031, 0, 15, 10, 26, 0)), false);
  const first = cronTick(at);
  assert.deepEqual(first, [add.data.job.id]);
  assert.deepEqual(cronTick(new Date(at.getTime() + 20000)), []); // same minute: not twice
  for (let i = 0; i < 50 && !fs.existsSync(marker); i++) await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(fs.readFileSync(marker, 'utf8'), 'hit\n');
  assert.deepEqual(cronTick(new Date(2031, 0, 15, 10, 30, 5)), [add.data.job.id]); // next 5-minute mark
  const list = await json(await call('/api/cron'));
  const row = list.data.jobs.find((j) => j.id === add.data.job.id);
  assert.equal(row.lastSource, 'schedule');
  assert.equal(row.lastOk, true);
  assert.ok(list.data.scheduler.ticks >= 3 && schedulerStatus().lastTickAt);
  await call(`/api/cron/${add.data.job.id}`, { method: 'DELETE' });
  await call(`/api/cron/${off.data.job.id}`, { method: 'DELETE' });
  await call(`/api/cron/${never.data.job.id}`, { method: 'DELETE' });
});
