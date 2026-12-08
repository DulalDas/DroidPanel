// Run a command with streaming output, a timeout and a useful error message.
import { spawn } from 'node:child_process';

// Keep the real error, not the warnings npm prints first: prefer "error" lines, else the last lines.
function errorTail(err, code) {
  const lines = String(err).split(/\r?\n/).map((l) => l.replace(/^npm /, '').trim()).filter(Boolean);
  const errs = lines.filter((l) => /^error\b/i.test(l));
  const pick = (errs.length ? errs : lines.filter((l) => !/^warn\b/i.test(l))).slice(-4).join(' | ');
  return (pick || `exit ${code}`).slice(-300);
}

export const run = (cmd, args, { onLine, onChild, timeout = 30 * 60 * 1000, ...opts } = {}) => new Promise((resolve, reject) => {
  let out = ''; let err = ''; let done = false;
  const finish = (fn, v) => { if (!done) { done = true; clearTimeout(timer); fn(v); } };
  let child;
  try { child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'], detached: !!onChild, ...opts }); if (onChild) onChild(child); } catch (e) { return reject(new Error(`${cmd} failed: ${e.message}`)); }
  const timer = setTimeout(() => { child.kill('SIGKILL'); finish(reject, new Error(`${cmd} failed: timed out`)); }, timeout);
  const feed = (buf, which) => {
    const t = buf.toString();
    if (which === 'o') out = (out + t).slice(-1024 * 1024); else err = (err + t).slice(-8192);
    if (onLine) { const last = t.split(/[\r\n]+/).map((x) => x.trim()).filter(Boolean).pop(); if (last) onLine(last.slice(0, 160)); }
  };
  child.stdout.on('data', (d) => feed(d, 'o'));
  child.stderr.on('data', (d) => feed(d, 'e'));
  child.on('error', (e) => finish(reject, new Error(`${cmd} failed: ${e.message}`)));
  child.on('close', (code) => { if (code === 0) finish(resolve, out); else finish(reject, new Error(`${cmd} failed: ${errorTail(err, code)}`)); });
});
