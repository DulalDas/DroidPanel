import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
process.env.PANEL_DATA_DIR = tmp('panel-t6-data-');
process.env.PANEL_SITES_DIR = tmp('panel-t6-sites-');
process.env.PANEL_BACKUPS_DIR = tmp('panel-t6-bk-');
process.env.PANEL_PORT_BASE = '18801';
process.env.PANEL_DEMO = '1';
process.env.PANEL_NO_WATCHDOG = '1';
const cloud = tmp('panel-t6-cloud-');
process.env.FAKE_RCLONE_ROOT = cloud;
process.env.PANEL_RCLONE_BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures/fake-rclone.sh');

const { startServer } = await import('../src/server.js');
const { paths } = await import('../src/config.js');
const { encryptFile, decryptFile } = await import('../src/services/offsite.js');

let server, base, cookie = '', csrf = '';
const call = (p, { method = 'GET', body, headers = {} } = {}) => fetch(base + p, {
  method, headers: { 'Content-Type': 'application/json', Cookie: cookie, ...(csrf ? { 'X-CSRF-Token': csrf } : {}), ...headers },
  body: typeof body === 'string' ? body : body ? JSON.stringify(body) : undefined,
});
const json = async (res) => ({ status: res.status, data: await res.json() });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitJob(siteId, id) {
  for (let i = 0; i < 100; i++) {
    const { data } = await json(await call(`/api/sites/${siteId}/deploys`));
    const j = (data.jobs || data.deploys || []).find((x) => x.id === id);
    if (j && j.status !== 'running') return j;
    await sleep(100);
  }
  throw new Error('deploy timeout');
}

before(async () => {
  server = await startServer({ host: '127.0.0.1', port: 0 });
  base = `http://127.0.0.1:${server.address().port}`;
  const password = /Password: (\S+)/.exec(fs.readFileSync(paths.credentials(), 'utf8'))[1];
  const res = await fetch(base + '/api/auth/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'admin', password }) });
  cookie = res.headers.get('set-cookie').split(';')[0];
  csrf = (await res.json()).csrfToken;
});
after(() => server.close());

test('encrypted file round trip; wrong passphrase and tampering fail', async () => {
  const d = tmp('enc-');
  fs.writeFileSync(path.join(d, 'a'), crypto.randomBytes(200000));
  await encryptFile(path.join(d, 'a'), path.join(d, 'a.enc'), 'correct horse battery');
  await decryptFile(path.join(d, 'a.enc'), path.join(d, 'b'), 'correct horse battery');
  assert.ok(fs.readFileSync(path.join(d, 'a')).equals(fs.readFileSync(path.join(d, 'b'))));
  await assert.rejects(decryptFile(path.join(d, 'a.enc'), path.join(d, 'c'), 'wrong passphrase!!'));
  const buf = fs.readFileSync(path.join(d, 'a.enc')); buf[1000] ^= 1; fs.writeFileSync(path.join(d, 'a.enc'), buf);
  await assert.rejects(decryptFile(path.join(d, 'a.enc'), path.join(d, 'd'), 'correct horse battery'));
  assert.ok(!fs.existsSync(path.join(d, 'd')), 'no plaintext left after failed decrypt');
});

test('deploy twice, webhook triggers a deploy, rollback restores the first release', async () => {
  const repo = tmp('repo-');
  const git = (...a) => execFileSync('git', ['-C', repo, '-c', 'user.email=t@t', '-c', 'user.name=t', ...a]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  fs.writeFileSync(path.join(repo, 'index.html'), 'version one');
  git('add', '.'); git('commit', '-qm', 'one');
  const { data } = await json(await call('/api/sites', { method: 'POST', body: { name: 'relsite', type: 'static' } }));
  const id = data.site.id;
  const dep = await json(await call(`/api/sites/${id}/deploy`, { method: 'POST', body: { repoUrl: repo, branch: 'main' } }));
  assert.equal((await waitJob(id, dep.data.jobId)).status, 'ok');
  await sleep(1100);
  fs.writeFileSync(path.join(repo, 'index.html'), 'version two');
  git('commit', '-qam', 'two');

  // webhook: bad signature rejected, good one deploys
  const hook = await json(await call(`/api/sites/${id}/webhook`, { method: 'POST', body: { branch: 'main' } }));
  const payload = JSON.stringify({ ref: 'refs/heads/main', after: 'abcdef1234' });
  const sig = (s, b) => 'sha256=' + crypto.createHmac('sha256', s).update(b).digest('hex');
  const bad = await fetch(base + hook.data.path, { method: 'POST', headers: { 'X-GitHub-Event': 'push', 'X-Hub-Signature-256': sig('nope', payload), 'Content-Type': 'application/json' }, body: payload });
  assert.equal(bad.status, 401);
  const other = JSON.stringify({ ref: 'refs/heads/dev' });
  const ign = await fetch(base + hook.data.path, { method: 'POST', headers: { 'X-GitHub-Event': 'push', 'X-Hub-Signature-256': sig(hook.data.secret, other), 'Content-Type': 'application/json' }, body: other });
  assert.ok((await ign.json()).ignored);
  const good = await fetch(base + hook.data.path, { method: 'POST', headers: { 'X-GitHub-Event': 'push', 'X-GitHub-Delivery': 'd1', 'X-Hub-Signature-256': sig(hook.data.secret, payload), 'Content-Type': 'application/json' }, body: payload });
  assert.equal(good.status, 202);
  const dupe = await fetch(base + hook.data.path, { method: 'POST', headers: { 'X-GitHub-Event': 'push', 'X-GitHub-Delivery': 'd1', 'X-Hub-Signature-256': sig(hook.data.secret, payload), 'Content-Type': 'application/json' }, body: payload });
  assert.ok((await dupe.json()).ignored);
  await waitJob(id, (await good.json()).jobId);

  const live = path.join(process.env.PANEL_SITES_DIR, 'relsite', 'www', 'index.html');
  assert.equal(fs.readFileSync(live, 'utf8'), 'version two');
  const rel = await json(await call(`/api/sites/${id}/releases`));
  assert.equal(rel.data.releases.length, 2);
  const rb = await call(`/api/sites/${id}/rollback`, { method: 'POST', body: {} });
  assert.equal(rb.status, 200);
  assert.equal(fs.readFileSync(live, 'utf8'), 'version one');
});

test('off-device backup: upload encrypted, list, restore test, restore', async () => {
  const sites = (await json(await call('/api/sites'))).data.sites;
  const site = sites.find((s) => s.name === 'relsite');
  const cfg = await call('/api/offsite', { method: 'PUT', body: { remote: 'gdrive:panel-backups', passphrase: 'a long passphrase 123' } });
  assert.equal(cfg.status, 200);
  const status = await json(await call('/api/offsite'));
  assert.ok(!JSON.stringify(status.data).includes('passphrase 123'));
  const bk = await json(await call(`/api/sites/${site.id}/backups`, { method: 'POST' }));
  await sleep(1500); // upload runs after the local backup
  const remote = await json(await call(`/api/sites/${site.id}/offsite/list`, { method: 'POST', body: {} }));
  assert.equal(remote.data.backups.length, 1);
  const stored = fs.readFileSync(path.join(cloud, 'panel-backups', 'relsite', `${bk.data.name}.enc`));
  assert.ok(!stored.includes('version one'), 'cloud copy is ciphertext');
  const t = await json(await call(`/api/sites/${site.id}/offsite/test`, { method: 'POST', body: {} }));
  assert.equal(t.data.ok, true);
  assert.ok(t.data.files > 0);
  // wreck the site, then one-click restore from the cloud copy
  fs.rmSync(path.join(process.env.PANEL_SITES_DIR, 'relsite', 'www'), { recursive: true });
  fs.rmSync(path.join(process.env.PANEL_BACKUPS_DIR, 'relsite'), { recursive: true });
  const rs = await call(`/api/sites/${site.id}/offsite/restore`, { method: 'POST', body: { name: bk.data.name } });
  assert.equal(rs.status, 200);
  assert.equal(fs.readFileSync(path.join(process.env.PANEL_SITES_DIR, 'relsite', 'www', 'index.html'), 'utf8'), 'version one');
});
