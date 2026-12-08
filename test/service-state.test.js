import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
process.env.PANEL_DATA_DIR = tmp('panel-ts-data-');
process.env.PANEL_SITES_DIR = tmp('panel-ts-sites-');
process.env.PANEL_APP_PORT_BASE = '19401';
const bin = path.join(tmp('panel-ts-bin-'), 'fake-n8n');
fs.writeFileSync(bin, `#!/bin/sh
[ "$1" = "--version" ] && echo 2.0.0 && exit 0
if [ -f "$N8N_USER_FOLDER/crash" ]; then echo "boom: something broke" >&2; exit 1; fi
exec node -e "setTimeout(()=>require('http').createServer((q,s)=>{s.statusCode=q.url==='/healthz/readiness'?200:404;s.end('x')}).listen(+process.env.N8N_PORT,'127.0.0.1'),800)"
`, { mode: 0o755 });
process.env.PANEL_N8N_BIN = bin;

const apps = await import('../src/services/apps.js');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const state = async () => { await apps.refreshServiceStates(); return apps.listApps().find((a) => a.id === 'n8n'); };

after(() => apps.stopService('n8n'));

test('a service goes starting, then running only when its port answers', async () => {
  apps.startInstall('n8n', { by: 't' });
  for (let i = 0; i < 50; i++) { await wait(100); const j = apps.listApps().find((a) => a.id === 'n8n').job; if (j && j.status !== 'running') break; }
  await apps.startService('n8n');
  assert.equal((await state()).state, 'starting');
  let a;
  for (let i = 0; i < 40; i++) { await wait(250); a = await state(); if (a.state === 'running') break; }
  assert.equal(a.state, 'running');
});

test('a crash shows the last log lines, and stop clears it', async () => {
  apps.stopService('n8n');
  await wait(300);
  assert.equal((await state()).state, 'stopped');
  fs.mkdirSync(path.join(process.env.PANEL_DATA_DIR, 'apps', 'n8n'), { recursive: true });
  fs.writeFileSync(path.join(process.env.PANEL_DATA_DIR, 'apps', 'n8n', 'crash'), '1');
  await apps.startService('n8n');
  let a;
  for (let i = 0; i < 20; i++) { await wait(200); a = await state(); if (a.state === 'crashed') break; }
  assert.equal(a.state, 'crashed');
  assert.match(a.logTail, /boom: something broke/);
  apps.stopService('n8n');
  assert.equal((await state()).state, 'stopped');
});
