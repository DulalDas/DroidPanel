import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
process.env.PANEL_DATA_DIR = tmp('panel-tc-data-');
process.env.PANEL_SITES_DIR = tmp('panel-tc-sites-');
const bin = tmp('panel-tc-bin-');
fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\necho "fetching stuff"\nsleep 30\n', { mode: 0o755 });
process.env.PATH = `${bin}:${process.env.PATH}`;

const { startInstall, cancelInstall, listApps } = await import('../src/services/apps.js');
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('a running install can be cancelled and shows the last output line', async () => {
  startInstall('n8n', { by: 'tester' });
  await wait(600);
  let job = listApps().find((a) => a.id === 'n8n').job;
  assert.equal(job.status, 'running');
  assert.match(job.log, /fetching stuff/);
  cancelInstall('n8n');
  for (let i = 0; i < 30 && job.status === 'running'; i++) { await wait(100); job = listApps().find((a) => a.id === 'n8n').job; }
  assert.equal(job.status, 'cancelled');
  assert.throws(() => cancelInstall('n8n'), /no install is running/);
});
