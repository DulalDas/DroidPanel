import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmp = (p) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const bin = tmp('panel-tp-bin-');
process.env.PANEL_DATA_DIR = tmp('panel-tp-data-');
process.env.PREFIX = path.join(tmp('panel-tp-'), 'data', 'data', 'com.termux', 'files', 'usr');
process.env.PATH = `${bin}:${process.env.PATH}`;
// A stand-in "pkg" that creates the command it was asked to install.
fs.writeFileSync(path.join(bin, 'pkg'), `#!/bin/sh\necho "Installing $3"\nprintf '#!/bin/sh\\necho ok\\n' > ${bin}/$3\nchmod +x ${bin}/$3\n`, { mode: 0o755 });

const { ensurePkg, hasCmd } = await import('../src/services/prereq.js');

test('ensurePkg installs a missing package once and reports progress', async () => {
  assert.equal(await hasCmd('fakeutil'), false);
  const job = {};
  await ensurePkg('fakeutil', 'fakeutil', job);
  assert.equal(await hasCmd('fakeutil'), true);
  assert.match(job.step, /installing fakeutil/);
  assert.match(job.log, /Installing fakeutil/);
  const job2 = {};
  await ensurePkg('fakeutil', 'fakeutil', job2);
  assert.equal(job2.step, undefined);
});
