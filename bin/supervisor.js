#!/usr/bin/env node
// Keeps the panel alive (the job pm2 does elsewhere) with backoff, and rolls an
// update back if the new version keeps crashing right after the update.
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { supervisorCrashed } from '../src/services/update.js';

const server = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'server.js');
let delay = 1000;
let stopping = false;
let child;

function start() {
  const startedAt = Date.now();
  child = spawn(process.execPath, [server], { stdio: 'inherit' });
  child.on('exit', async (code) => {
    if (stopping) process.exit(0);
    const quick = Date.now() - startedAt < 20000;
    if (code !== 0 && quick) await supervisorCrashed();
    delay = quick ? Math.min(delay * 2, 30000) : 1000;
    console.log(`[supervisor] panel exited (${code}); restarting in ${delay / 1000}s`);
    setTimeout(start, delay);
  });
}
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stopping = true; child?.kill(sig); });
start();
