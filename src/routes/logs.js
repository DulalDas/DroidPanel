// Log viewer API: list service logs, read with search, live tail over SSE.
import fs from 'node:fs';
import path from 'node:path';
import { Router, HttpError, sendJson } from '../http.js';
import { requireAuth } from './auth.js';
import { logsDir } from '../services/procs.js';

const MAX_LOG_READ = 512 * 1024;

function logPath(name) {
  if (!/^[a-zA-Z0-9_.-]+$/.test(name)) throw new HttpError(400, 'bad log name');
  const dir = logsDir();
  const file = path.resolve(dir, name + (name.endsWith('.log') ? '' : '.log'));
  if (!file.startsWith(path.resolve(dir) + path.sep)) throw new HttpError(403, 'forbidden');
  return file;
}

export function logsRouter() {
  const r = new Router();

  r.get('/api/logs', async (req, res) => {
    await requireAuth(req);
    let files = [];
    try {
      files = fs.readdirSync(logsDir()).filter((f) => f.endsWith('.log')).map((f) => {
        const st = fs.statSync(path.join(logsDir(), f));
        return { name: f, size: st.size, mtime: st.mtime.toISOString() };
      });
    } catch { /* no logs yet */ }
    sendJson(res, 200, { logs: files });
  });

  r.get('/api/logs/:name', async (req, res, params, query) => {
    await requireAuth(req);
    const file = logPath(params.name);
    let text = '';
    try {
      const st = fs.statSync(file);
      const start = Math.max(0, st.size - MAX_LOG_READ);
      const fd = fs.openSync(file, 'r');
      const buf = Buffer.alloc(Math.min(st.size, MAX_LOG_READ));
      fs.readSync(fd, buf, 0, buf.length, start);
      fs.closeSync(fd);
      text = buf.toString('utf8');
    } catch {
      throw new HttpError(404, 'log not found');
    }
    let lines = text.split('\n');
    const q = query.get('q');
    if (q) lines = lines.filter((l) => l.toLowerCase().includes(q.toLowerCase()));
    const tail = Math.min(Number(query.get('tail') || 200), 2000);
    sendJson(res, 200, { lines: lines.slice(-tail), truncated: text.length >= MAX_LOG_READ });
  });

  // Live mode: Server-Sent Events, follows the file like tail -f.
  r.get('/api/logs/:name/stream', async (req, res, params) => {
    await requireAuth(req);
    const file = logPath(params.name);
    if (!fs.existsSync(file)) throw new HttpError(404, 'log not found');
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    let position = fs.statSync(file).size;
    const watcher = fs.watch(file, () => {
      try {
        const size = fs.statSync(file).size;
        if (size < position) position = 0; // rotated/truncated
        if (size === position) return;
        const fd = fs.openSync(file, 'r');
        const buf = Buffer.alloc(size - position);
        fs.readSync(fd, buf, 0, buf.length, position);
        fs.closeSync(fd);
        position = size;
        for (const line of buf.toString('utf8').split('\n')) {
          if (line) res.write(`data: ${line}\n\n`);
        }
      } catch { /* file churn; next event recovers */ }
    });
    res.write('data: --- live mode ---\n\n');
    req.on('close', () => watcher.close());
  });

  return r;
}
