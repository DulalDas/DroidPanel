// Cron expressions (5 fields: minute hour day-of-month month day-of-week)
// with a next-run calculator, plus the scheduler that runs due jobs.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { JsonStore } from '../store.js';
import { config } from '../config.js';
import { logsDir } from './procs.js';
import { logActivity } from '../activity.js';

function parseField(field, min, max) {
  const values = new Set();
  for (const part of field.split(',')) {
    const stepMatch = /^(.+)\/(\d+)$/.exec(part);
    const range = stepMatch ? stepMatch[1] : part;
    const step = stepMatch ? Number(stepMatch[2]) : 1;
    let lo, hi;
    if (range === '*') { lo = min; hi = max; }
    else if (/^\d+$/.test(range)) { lo = hi = Number(range); }
    else {
      const m = /^(\d+)-(\d+)$/.exec(range);
      if (!m) throw new Error(`bad cron field: ${field}`);
      lo = Number(m[1]); hi = Number(m[2]);
    }
    if (lo < min || hi > max || lo > hi) throw new Error(`cron value out of range: ${field}`);
    for (let v = lo; v <= hi; v += step) values.add(v);
  }
  return values;
}

export function parseCron(expr) {
  const fields = String(expr).trim().split(/\s+/);
  if (fields.length !== 5) throw new Error('cron expression needs 5 fields');
  return {
    minute: parseField(fields[0], 0, 59),
    hour: parseField(fields[1], 0, 23),
    dom: parseField(fields[2], 1, 31),
    month: parseField(fields[3], 1, 12),
    dow: parseField(fields[4], 0, 6),
  };
}

export function nextRun(expr, from = new Date()) {
  const parsed = parseCron(expr);
  // Scan forward minute by minute, up to one year ahead.
  const t = new Date(from.getTime());
  t.setSeconds(0, 0);
  t.setMinutes(t.getMinutes() + 1);
  for (let i = 0; i < 366 * 24 * 60; i++) {
    if (
      parsed.minute.has(t.getMinutes()) &&
      parsed.hour.has(t.getHours()) &&
      parsed.dom.has(t.getDate()) &&
      parsed.month.has(t.getMonth() + 1) &&
      parsed.dow.has(t.getDay())
    ) return t;
    t.setMinutes(t.getMinutes() + 1);
  }
  return null;
}

// -------------------------------------------------------------- scheduler

const store = new JsonStore(path.join(config.dataDir, 'cron.json'), { jobs: [] });

export function listCronJobs() {
  return store.read().jobs.map((j) => ({ ...j, next: safeNext(j.schedule) }));
}

function safeNext(schedule) {
  try {
    return nextRun(schedule)?.toISOString() || null;
  } catch {
    return null;
  }
}

export async function addCronJob({ name, schedule, command }) {
  parseCron(schedule); // validates
  if (!command || typeof command !== 'string') throw new Error('command required');
  const job = {
    id: crypto.randomUUID(),
    name: name || command.slice(0, 40),
    schedule,
    command,
    enabled: true,
    lastRunAt: null,
    createdAt: new Date().toISOString(),
  };
  await store.update((data) => { data.jobs.push(job); return data; });
  return job;
}

export async function deleteCronJob(id) {
  await store.update((data) => {
    data.jobs = data.jobs.filter((j) => j.id !== id);
    return data;
  });
}

// enabled undefined = flip the current state. Returns the new state, or null when the job does not exist.
export async function setCronEnabled(id, enabled) {
  let result = null;
  await store.update((data) => {
    const job = data.jobs.find((j) => j.id === id);
    if (job) { job.enabled = typeof enabled === 'boolean' ? enabled : !job.enabled; result = job.enabled; }
    return data;
  });
  return result;
}

export function runCronJob(job, source = 'manual') {
  fs.mkdirSync(logsDir(), { recursive: true });
  const log = path.join(logsDir(), `cron-${job.id}.log`);
  return new Promise((resolve) => {
    execFile('/bin/sh', ['-c', job.command], { timeout: 30 * 60 * 1000, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      const out = `${stdout || ''}${stderr || ''}${err ? `\nexit: ${err.message}` : ''}`;
      fs.appendFileSync(log, `\n--- run ${new Date().toISOString()} (${source})\n${out}`);
      store.update((data) => {
        const j = data.jobs.find((x) => x.id === job.id);
        if (j) {
          j.lastRunAt = new Date().toISOString();
          j.lastOk = !err;
          j.lastSource = source;
          j.lastOutput = out.trim().slice(-300);
          j.runCount = (j.runCount || 0) + 1;
        }
        return data;
      }).then(() => resolve({ ok: !err, output: out.trim().slice(-300) }));
    });
  });
}

// Does the schedule fire in the minute that contains `date` (panel local time)?
export function matchesNow(expr, date = new Date()) {
  const c = parseCron(expr);
  return c.minute.has(date.getMinutes()) && c.hour.has(date.getHours()) && c.dom.has(date.getDate()) && c.month.has(date.getMonth() + 1) && c.dow.has(date.getDay());
}

const minuteKey = (d) => Math.floor(d.getTime() / 60000);
const ran = new Map(); // jobId -> minute key of its last scheduled start
const status = { startedAt: null, lastTickAt: null, ticks: 0, lastStarted: null };

export function schedulerStatus() {
  return {
    running: Boolean(timer),
    startedAt: status.startedAt,
    lastTickAt: status.lastTickAt,
    ticks: status.ticks,
    lastStarted: status.lastStarted,
    now: new Date().toString(),
    timezone: Intl.DateTimeFormat().resolvedOptions().timeZone || 'unknown',
    offsetMinutes: -new Date().getTimezoneOffset(),
  };
}

// One scheduler pass. Starts every enabled job whose schedule matches this minute and that has not started in it.
export function cronTick(now = new Date()) {
  status.lastTickAt = now.toISOString();
  status.ticks += 1;
  const started = [];
  for (const job of store.read().jobs) {
    if (!job.enabled) continue;
    let hit = false;
    try { hit = matchesNow(job.schedule, now); } catch { hit = false; }
    if (!hit) continue;
    const key = minuteKey(now);
    if (ran.get(job.id) === key) continue;
    if (job.lastRunAt && minuteKey(new Date(job.lastRunAt)) === key) continue;
    ran.set(job.id, key);
    started.push(job.id);
    status.lastStarted = { id: job.id, name: job.name, at: now.toISOString() };
    logActivity({ type: 'cron_run', name: job.name }).catch(() => {});
    runCronJob(job, 'schedule').catch(() => {});
  }
  return started;
}

let timer = null;

export function startCronScheduler() {
  if (timer) return timer;
  status.startedAt = new Date().toISOString();
  timer = setInterval(() => { try { cronTick(); } catch (e) { console.error('[cron]', e); } }, 15000);
  timer.unref();
  cronTick();
  return timer;
}
