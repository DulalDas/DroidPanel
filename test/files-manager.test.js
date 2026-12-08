import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const here = path.dirname(fileURLToPath(import.meta.url));
process.env.PANEL_DATA_DIR = tmp('panel-fm-data-');
process.env.PANEL_SITES_DIR = tmp('panel-fm-sites-');
process.env.PANEL_BACKUPS_DIR = tmp('panel-fm-bk-');
process.env.PANEL_PORT_BASE = '19101';
process.env.PANEL_NO_WATCHDOG = '1';
process.env.PANEL_NO_EXIT = '1';

process.umask(0o077); // like Termux: the panel must override it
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
after(() => { server.close(); });

const fpost = async (p, body) => json(await call(p, { method: 'POST', body }));
const read = async (site, rel) => fs.readFileSync(path.join(site.root, rel.replace(/^\//, '')), 'utf8');

test('file manager: rename, copy, move, bulk delete, zip, unzip, chmod, search, size, download, safety', async () => {
  const { data } = await json(await call('/api/sites', { method: 'POST', body: { name: 'fm', type: 'static' } }));
  const id = data.site.id;
  const site = { root: data.site.root };
  const w = (p, content) => call('/api/files/write', { method: 'PUT', body: { site: id, path: p, content } });
  await w('/www/a.txt', 'AAA');
  await w('/www/b.txt', 'BBB');
  await json(await call('/api/files/mkdir', { method: 'POST', body: { site: id, path: '/www/dir' } }));
  await w('/www/dir/inner.txt', 'inner');

  // binary files are never returned as text; images get a raw preview; new files are 644 / dirs 755
  fs.writeFileSync(path.join(site.root, 'www', 'pic.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 255, 254]));
  const bin = await json(await call(`/api/files/read?site=${id}&path=/www/pic.png`));
  assert.equal(bin.data.binary, true);
  assert.equal(bin.data.type, 'image/png');
  assert.equal((await json(await call(`/api/files/read?site=${id}&path=/www/a.txt`))).data.content, 'AAA');
  const raw = await call(`/api/files/raw?site=${id}&path=/www/pic.png`);
  assert.equal(raw.status, 200);
  assert.equal(raw.headers.get('content-type'), 'image/png');
  assert.match(raw.headers.get('content-security-policy'), /sandbox/);
  assert.equal((await call(`/api/files/raw?site=${id}&path=/www/a.txt`)).status, 400);
  const part = await call(`/api/files/raw?site=${id}&path=/www/pic.png`, { headers: { Range: 'bytes=0-3' } });
  assert.equal(part.status, 206);
  assert.equal((await part.arrayBuffer()).byteLength, 4);
  const modeOf = (p) => (fs.statSync(path.join(site.root, p)).mode & 0o777).toString(8);
  assert.equal(modeOf('www/a.txt'), '644');
  assert.equal(modeOf('www/dir'), '755');
  const up = await fpost('/api/files/upload', { site: id, path: '/www/deep/new/up.txt', contentBase64: Buffer.from('u').toString('base64') });
  assert.equal(up.status, 200);
  assert.equal(modeOf('www/deep/new/up.txt'), '644');
  assert.equal(modeOf('www/deep/new'), '755');
  assert.equal(modeOf('www/deep'), '755');

  // rename (+ clash needs overwrite)
  assert.equal((await fpost('/api/files/rename', { site: id, path: '/www/a.txt', newName: 'c.txt' })).status, 200);
  assert.equal(await read(site, '/www/c.txt'), 'AAA');
  const clash = await fpost('/api/files/rename', { site: id, path: '/www/c.txt', newName: 'b.txt' });
  assert.equal(clash.status, 409);
  assert.deepEqual(clash.data.exists, ['b.txt']);
  assert.equal((await fpost('/api/files/rename', { site: id, path: '/www/c.txt', newName: '../x' })).status, 400);
  assert.equal((await fpost('/api/files/rename', { site: id, path: '/www/c.txt', newName: 'b.txt', overwrite: true })).status, 200);
  assert.equal(await read(site, '/www/b.txt'), 'AAA');

  // copy and move
  assert.equal((await fpost('/api/files/copy', { site: id, paths: ['/www/b.txt', '/www/dir'], destDir: '/' })).status, 200);
  assert.equal(await read(site, '/b.txt'), 'AAA');
  assert.equal(await read(site, '/dir/inner.txt'), 'inner');
  assert.equal((await fpost('/api/files/move', { site: id, paths: ['/b.txt'], destDir: '/www/dir' })).status, 200);
  assert.ok(!fs.existsSync(path.join(site.root, 'b.txt')) && fs.existsSync(path.join(site.root, 'www/dir/b.txt')));
  assert.equal((await fpost('/api/files/move', { site: id, paths: ['/www/dir'], destDir: '/www/dir' })).status, 400);
  assert.equal((await fpost('/api/files/move', { site: id, paths: ['/www/b.txt'], destDir: '/../..' })).status, 403);

  // chmod
  assert.equal((await fpost('/api/files/chmod', { site: id, paths: ['/www/b.txt'], mode: '600' })).status, 200);
  assert.equal(fs.statSync(path.join(site.root, 'www/b.txt')).mode & 0o777, 0o600);
  assert.equal((await fpost('/api/files/chmod', { site: id, paths: ['/www/b.txt'], mode: '4755' })).status, 400);
  const list = await json(await call(`/api/files/list?site=${id}&path=/www`));
  assert.equal(list.data.items.find((i) => i.name === 'b.txt').mode, '600');

  // search, size, download
  const found = await json(await call(`/api/files/search?site=${id}&path=/&q=INNER`));
  assert.ok(found.data.hits.some((h) => h.path === '/www/dir/inner.txt'));
  const size = await json(await call(`/api/files/size?site=${id}&path=/www`));
  assert.ok(size.data.bytes >= 6 && size.data.items >= 3);
  const dl = await call(`/api/files/download?site=${id}&path=/www/b.txt`);
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get('content-disposition'), /attachment; filename="b.txt"/);
  assert.equal(await dl.text(), 'AAA');
  assert.equal((await call(`/api/files/download?site=${id}&path=/www`)).status, 400);

  // zip then unzip elsewhere
  assert.equal((await fpost('/api/files/zip', { site: id, paths: ['/www/dir', '/www/b.txt'], dest: '/pack.zip' })).status, 200);
  assert.equal((await fpost('/api/files/zip', { site: id, paths: ['/www/dir'], dest: '/pack.zip' })).status, 409);
  assert.equal((await fpost('/api/files/unzip', { site: id, path: '/pack.zip', dest: '/out' })).status, 200);
  assert.equal(await read(site, '/out/www/dir/inner.txt'), 'inner');
  assert.equal(modeOf('out/www/dir/inner.txt'), '644');
  assert.equal(modeOf('out/www/dir'), '755');
  assert.equal(modeOf('pack.zip'), '644');
  assert.equal((await fpost('/api/files/unzip', { site: id, path: '/pack.zip', dest: '/out' })).status, 409);
  assert.equal((await fpost('/api/files/unzip', { site: id, path: '/pack.zip', dest: '/out', overwrite: true })).status, 200);

  // zip-slip: a zip holding ../evil.txt is refused
  const evil = tmp('panel-fm-evil-');
  fs.mkdirSync(path.join(evil, 'a'), { recursive: true });
  fs.writeFileSync(path.join(evil, 'evil.txt'), 'x');
  execFileSync('zip', ['-q', path.join(site.root, 'slip.zip'), '../evil.txt'], { cwd: path.join(evil, 'a') });
  const slip = await fpost('/api/files/unzip', { site: id, path: '/slip.zip', dest: '/' });
  assert.equal(slip.status, 400);
  assert.match(slip.data.error, /unsafe path/);
  assert.ok(!fs.existsSync(path.join(path.dirname(site.root), 'evil.txt')));

  // symlink out of the site is refused
  fs.symlinkSync(os.tmpdir(), path.join(site.root, 'www', 'escape'));
  assert.equal((await call(`/api/files/list?site=${id}&path=/www/escape`)).status, 403);

  // bulk delete, root protected
  assert.equal((await fpost('/api/files/delete', { site: id, paths: ['/out', '/pack.zip'] })).status, 200);
  assert.ok(!fs.existsSync(path.join(site.root, 'out')));
  assert.equal((await fpost('/api/files/delete', { site: id, paths: ['/'] })).status, 400);
});
