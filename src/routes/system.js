// System stats from /proc and fs.statfs — works on Termux and any Linux.
import fs from 'node:fs';
import os from 'node:os';
import { Router, sendJson } from '../http.js';
import { requireAuth } from './auth.js';

function memoryStats() {
  try {
    const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
    const get = (key) => {
      const m = new RegExp(`^${key}:\\s+(\\d+) kB`, 'm').exec(meminfo);
      return m ? Number(m[1]) * 1024 : 0;
    };
    const total = get('MemTotal');
    const available = get('MemAvailable');
    return { total, used: total - available, available };
  } catch {
    const total = os.totalmem();
    const free = os.freemem();
    return { total, used: total - free, available: free };
  }
}

function diskStats(dir) {
  try {
    const s = fs.statfsSync(dir);
    return { total: s.blocks * s.bsize, free: s.bavail * s.bsize };
  } catch {
    return { total: 0, free: 0 };
  }
}

export function systemStats() {
  const mem = memoryStats();
  const disk = diskStats(os.homedir());
  return {
    cpu: { cores: os.cpus().length, loadavg: os.loadavg() },
    memory: mem,
    disk,
    uptimeSeconds: os.uptime(),
    platform: os.platform(),
    node: process.version,
  };
}

export function systemRouter() {
  const r = new Router();

  r.get('/api/system/stats', async (req, res) => {
    await requireAuth(req);
    sendJson(res, 200, systemStats());
  });

  return r;
}
