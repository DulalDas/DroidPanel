// Process manager for user apps (Node sites and similar long-running
// commands). Children log to ~/panel-data/logs/<key>.log and can be
// restarted by the watchdog with backoff.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { config } from '../config.js';

export function logsDir() {
  return path.join(config.dataDir, 'logs');
}

export function logFileFor(key) {
  return path.join(logsDir(), `${key}.log`);
}

const procs = new Map(); // key -> { child, info }

export function startProcess(key, command, args = [], { cwd, env, onExit } = {}) {
  stopProcess(key);
  fs.mkdirSync(logsDir(), { recursive: true });
  const out = fs.openSync(logFileFor(key), 'a');
  fs.writeSync(out, `\n--- start ${new Date().toISOString()} :: ${command} ${args.join(' ')}\n`);
  const child = spawn(command, args, {
    cwd,
    env: { ...process.env, ...env },
    stdio: ['ignore', out, out],
  });
  fs.closeSync(out);
  const entry = { child, command, args, cwd, env };
  procs.set(key, entry);
  child.on('exit', (code, signal) => {
    const logFd = fs.openSync(logFileFor(key), 'a');
    fs.writeSync(logFd, `--- exit ${new Date().toISOString()} code=${code} signal=${signal}\n`);
    fs.closeSync(logFd);
    if (procs.get(key) === entry) procs.delete(key);
    onExit?.(code, signal);
  });
  return child;
}

export function stopProcess(key) {
  const entry = procs.get(key);
  procs.delete(key);
  if (entry && entry.child.exitCode === null && !entry.child.killed) {
    entry.child.kill('SIGTERM');
    // SIGKILL if it ignores SIGTERM for 5s.
    setTimeout(() => {
      try { if (entry.child.exitCode === null) entry.child.kill('SIGKILL'); } catch { /* gone */ }
    }, 5000).unref();
  }
}

export function isRunning(key) {
  const entry = procs.get(key);
  return Boolean(entry && entry.child.exitCode === null && !entry.child.killed);
}

export function processInfo(key) {
  const entry = procs.get(key);
  if (!entry) return null;
  return { pid: entry.child.pid, command: entry.command, args: entry.args };
}

// Stop every child the panel started (used when the panel itself is stopped, so nothing is left running as an orphan).
export function stopAllProcesses() {
  for (const key of [...procs.keys()]) {
    const entry = procs.get(key);
    procs.delete(key);
    try { if (entry.child.exitCode === null) entry.child.kill('SIGTERM'); } catch { /* gone */ }
  }
}
