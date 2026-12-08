// Uptime monitor (1 check per minute per running site), phone health
// (battery/temperature via Termux:API when present) and visitor analytics
// (computed from access hits and nginx-style logs; no tracking scripts).
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { JsonStore } from '../store.js';
import { config } from '../config.js';
import { listSites } from '../routes/sites.js';
import { notify } from './alerts.js';
import { logActivity } from '../activity.js';

const uptimeStore = new JsonStore(path.join(config.dataDir, 'uptime.json'), { sites: {} });
const analyticsStore = new JsonStore(path.join(config.dataDir, 'analytics.json'), { hits: [] });

const MAX_SAMPLES = 1440; // 24h at 1/min
export const CHECK_MS = Number(process.env.PANEL_CHECK_MS || 60000);

// ------------------------------------------------------------- uptime
export async function checkSite(site) {
  const started = Date.now();
  try {
    const res = await fetch(`http://127.0.0.1:${site.port}/`, { signal: AbortSignal.timeout(8000), redirect: 'manual' });
    return { ts: started, up: res.status < 500, ms: Date.now() - started, code: res.status };
  } catch {
    return { ts: started, up: false, ms: Date.now() - started, code: 0 };
  }
}

export async function runChecks() {
  for (const site of listSites()) {
    if (site.desiredStatus !== 'running') continue;
    const sample = await checkSite(site);
    let transition = null;
    await uptimeStore.update((d) => {
      const rec = d.sites[site.id] || { samples: [], lastUp: null };
      if (rec.lastUp !== null && rec.lastUp !== sample.up) transition = sample.up ? 'up' : 'down';
      rec.lastUp = sample.up;
      rec.samples.push(sample);
      if (rec.samples.length > MAX_SAMPLES) rec.samples = rec.samples.slice(-MAX_SAMPLES);
      d.sites[site.id] = rec;
      return d;
    });
    if (transition) {
      await logActivity({ type: transition === 'down' ? 'site_down' : 'site_up', name: site.name });
      await notify(transition === 'down' ? 'site_down' : 'site_up', `Site ${transition}: ${site.name}`, `${site.name} is ${transition} (port ${site.port}).`);
    }
  }
}

// 24 hourly buckets for the status strip + average response time.
export function uptimeSummary(siteId, now = Date.now()) {
  const rec = uptimeStore.read().sites[siteId];
  const buckets = Array.from({ length: 24 }, () => ({ up: 0, down: 0 }));
  if (!rec) return { buckets: buckets.map(() => null), uptimePct: null, avgMs: null, samples: 0 };
  let up = 0, total = 0, msSum = 0;
  for (const s of rec.samples) {
    const age = now - s.ts;
    if (age < 0 || age >= 24 * 3600 * 1000) continue;
    const idx = 23 - Math.floor(age / 3600000);
    buckets[idx][s.up ? 'up' : 'down'] += 1;
    total += 1; if (s.up) { up += 1; msSum += s.ms; }
  }
  return {
    buckets: buckets.map((b) => (b.up + b.down === 0 ? null : b.down === 0 ? 'up' : b.up === 0 ? 'down' : 'partial')),
    uptimePct: total ? Math.round((up / total) * 1000) / 10 : null,
    avgMs: up ? Math.round(msSum / up) : null,
    samples: total,
  };
}

// ------------------------------------------------------- phone health
function execJson(cmd) {
  return new Promise((resolve) => {
    execFile(cmd, [], { timeout: 5000 }, (err, stdout) => {
      if (err) return resolve(null);
      try { resolve(JSON.parse(stdout)); } catch { resolve(null); }
    });
  });
}

export async function phoneHealth() {
  const demo = process.env.PANEL_FAKE_BATTERY;
  const b = demo ? JSON.parse(demo) : await execJson('termux-battery-status');
  if (!b) return { available: false, reason: 'Termux:API not installed or not a phone' };
  return { available: true, percentage: b.percentage, temperature: b.temperature, status: b.status, plugged: b.plugged };
}

const lastHealthAlert = { battery: 0, heat: 0 };
export async function checkHealth() {
  const h = await phoneHealth();
  if (!h.available) return h;
  const now = Date.now();
  const cooldown = 30 * 60 * 1000;
  if (h.percentage <= 15 && h.plugged === 'UNPLUGGED' && now - lastHealthAlert.battery > cooldown) {
    lastHealthAlert.battery = now;
    await notify('low_battery', 'Low battery', `Phone battery is at ${h.percentage}%. Plug it in.`);
  }
  if (h.temperature >= 41 && now - lastHealthAlert.heat > cooldown) {
    lastHealthAlert.heat = now;
    await notify('hot_phone', 'Phone is hot', `Battery temperature is ${h.temperature} C (limit 41).`);
  }
  return h;
}

// ---------------------------------------------------------- analytics
export async function recordHit({ siteId, path: p, referrer, ua }) {
  await analyticsStore.update((d) => {
    d.hits.push({ ts: Date.now(), siteId, path: String(p).slice(0, 200), ref: referrerHost(referrer), device: deviceOf(ua) });
    if (d.hits.length > 20000) d.hits = d.hits.slice(-20000);
    return d;
  });
}

function referrerHost(r) { try { return r ? new URL(r).hostname : ''; } catch { return ''; } }
export function deviceOf(ua = '') {
  if (/bot|crawl|spider/i.test(ua)) return 'bot';
  if (/tablet|ipad/i.test(ua)) return 'tablet';
  if (/mobi|android|iphone/i.test(ua)) return 'mobile';
  return ua ? 'desktop' : 'unknown';
}

// Parse nginx "combined" access-log lines so nginx-served sites count too.
export function parseCombinedLine(line) {
  const m = /^(\S+) \S+ \S+ \[[^\]]+\] "(?:GET|POST|HEAD) (\S+)[^"]*" (\d{3}) \S+ "([^"]*)" "([^"]*)"/.exec(line);
  if (!m) return null;
  return { path: m[2].split('?')[0], status: Number(m[3]), referrer: m[4] === '-' ? '' : m[4], ua: m[5] };
}

export function analyticsSummary(siteId, days = 7) {
  const since = Date.now() - days * 86400000;
  const hits = analyticsStore.read().hits.filter((h) => h.siteId === siteId && h.ts >= since && h.device !== 'bot');
  const top = (key) => {
    const c = {};
    for (const h of hits) if (h[key]) c[h[key]] = (c[h[key]] || 0) + 1;
    return Object.entries(c).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([name, count]) => ({ name, count }));
  };
  return { total: hits.length, pages: top('path'), referrers: top('ref'), devices: top('device'), countries: null, countriesNote: 'Country needs a GeoIP database, not bundled (no external lookups, to protect visitors).' };
}

// ------------------------------------------------------------ schedule
const timers = [];
export function startMonitors() {
  if (timers.length) return;
  timers.push(setInterval(() => runChecks().catch((e) => console.error('[uptime]', e)), CHECK_MS));
  timers.push(setInterval(() => checkHealth().catch(() => {}), 5 * 60 * 1000));
  timers.forEach((t) => t.unref());
}
