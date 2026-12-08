// Alert channels: Telegram, Discord, ntfy, SMTP email.
// Channel secrets (bot tokens, webhook URLs, SMTP passwords) are encrypted
// at rest with AES-256-GCM and never returned by the API.
import net from 'node:net';
import tls from 'node:tls';
import crypto from 'node:crypto';
import path from 'node:path';
import { JsonStore } from '../store.js';
import { config } from '../config.js';
import { encryptSecret, decryptSecret } from '../crypto.js';

const store = new JsonStore(path.join(config.dataDir, 'alerts.json'), { channels: [], rules: { site_down: true, site_up: true, crash: true, low_battery: true, hot_phone: true, failed_logins: true } });

export const CHANNEL_TYPES = ['telegram', 'discord', 'ntfy', 'smtp'];

// Which fields are secret per type (encrypted, masked in the API).
const SECRET_FIELDS = {
  telegram: ['botToken'],
  discord: ['webhookUrl'],
  ntfy: ['token'],
  smtp: ['password'],
};

function httpsOrDemoLocal(url, label) {
  let u;
  try { u = new URL(url); } catch { throw new Error(`${label} must be a URL`); }
  const local = ['127.0.0.1', 'localhost'].includes(u.hostname);
  if (u.protocol === 'https:' || (config.demo && local && u.protocol === 'http:')) return u;
  throw new Error(`${label} must be an https URL`);
}

export function validateChannel(type, fields) {
  if (!CHANNEL_TYPES.includes(type)) throw new Error('unknown channel type');
  const f = fields || {};
  if (type === 'telegram') {
    if (!/^\d{5,}:[\w-]{20,}$/.test(f.botToken || '') && !config.demo) throw new Error('bot token looks wrong');
    if (!/^-?\d+$/.test(String(f.chatId || ''))) throw new Error('chatId must be a number');
  } else if (type === 'discord') {
    const u = httpsOrDemoLocal(f.webhookUrl || '', 'webhook URL');
    if (!config.demo && !/(^|\.)discord(app)?\.com$/.test(u.hostname)) throw new Error('webhook must be a discord.com URL');
  } else if (type === 'ntfy') {
    httpsOrDemoLocal(f.server || 'https://ntfy.sh', 'server');
    if (!/^[A-Za-z0-9_-]{3,64}$/.test(f.topic || '')) throw new Error('topic must be 3-64 letters, digits, - or _');
  } else if (type === 'smtp') {
    if (!f.host || !/^[\w.-]+$/.test(f.host)) throw new Error('smtp host required');
    if (!Number.isInteger(Number(f.port))) throw new Error('smtp port required');
    if (!/^[^@\s]+@[^@\s]+$/.test(f.to || '') || !/^[^@\s]+@[^@\s]+$/.test(f.from || '')) throw new Error('from and to must be email addresses');
    if (/[\r\n]/.test(`${f.host}${f.from}${f.to}${f.username || ''}`)) throw new Error('invalid characters');
  }
}

export function listChannels() {
  return store.read().channels.map((c) => {
    const pub = { id: c.id, type: c.type, name: c.name, enabled: c.enabled, fields: {}, secretsSet: [] };
    for (const [k, v] of Object.entries(c.fields)) {
      if (SECRET_FIELDS[c.type].includes(k)) { if (v) pub.secretsSet.push(k); } else pub.fields[k] = v;
    }
    return pub;
  });
}

export async function addChannel({ type, name, fields }) {
  validateChannel(type, fields);
  const stored = {};
  for (const [k, v] of Object.entries(fields)) {
    stored[k] = SECRET_FIELDS[type].includes(k) && v ? encryptSecret(v) : v;
  }
  const channel = { id: crypto.randomUUID(), type, name: String(name || type).slice(0, 40), enabled: true, fields: stored };
  await store.update((d) => { d.channels.push(channel); return d; });
  return channel.id;
}

export async function deleteChannel(id) {
  await store.update((d) => { d.channels = d.channels.filter((c) => c.id !== id); return d; });
}

export function getRules() { return store.read().rules; }
export async function setRules(rules) {
  await store.update((d) => { d.rules = { ...d.rules, ...Object.fromEntries(Object.entries(rules).map(([k, v]) => [k, Boolean(v)])) }; return d; });
}

function revealed(c) {
  const f = {};
  for (const [k, v] of Object.entries(c.fields)) f[k] = SECRET_FIELDS[c.type].includes(k) && v ? decryptSecret(v) : v;
  return f;
}

async function postJson(url, body, headers = {}) {
  const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(10000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
}

// ---- minimal SMTP client (STARTTLS or implicit TLS, AUTH PLAIN/LOGIN)
function smtpSend(f, subject, text) {
  return new Promise((resolve, reject) => {
    const port = Number(f.port);
    const implicit = port === 465;
    let sock;
    let buf = '';
    let waiter = null;
    const fail = (e) => { try { sock.destroy(); } catch { /* */ } reject(e instanceof Error ? e : new Error(String(e))); };
    const onData = (d) => {
      buf += d.toString();
      const lines = buf.split('\r\n');
      // A reply is complete when its last line has "NNN " (space).
      for (let i = 0; i < lines.length - 1; i++) {
        if (/^\d{3} /.test(lines[i]) && waiter) { const w = waiter; waiter = null; buf = lines.slice(i + 1).join('\r\n'); w(lines[i]); return; }
      }
    };
    const read = () => new Promise((r) => { waiter = r; onData(Buffer.alloc(0)); });
    const send = async (line, expect) => {
      sock.write(line + '\r\n');
      const reply = await read();
      if (!reply.startsWith(String(expect))) throw new Error(`SMTP: ${reply}`);
    };
    const run = async () => {
      const g = await read();
      if (!g.startsWith('220')) throw new Error(`SMTP: ${g}`);
      await send('EHLO phone-panel', 250);
      if (!implicit && f.starttls !== false) {
        await send('STARTTLS', 220);
        sock.removeAllListeners('data');
        sock = tls.connect({ socket: sock, servername: f.host });
        await new Promise((r, j) => { sock.once('secureConnect', r); sock.once('error', j); });
        sock.on('data', onData);
        buf = '';
        await send('EHLO phone-panel', 250);
      }
      if (f.username) {
        const plain = Buffer.from(`\0${f.username}\0${f.password || ''}`).toString('base64');
        await send(`AUTH PLAIN ${plain}`, 235);
      }
      await send(`MAIL FROM:<${f.from}>`, 250);
      await send(`RCPT TO:<${f.to}>`, 250);
      await send('DATA', 354);
      const safeSubject = String(subject).replace(/[\r\n]/g, ' ');
      const body = String(text).replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
      await send(`From: ${f.from}\r\nTo: ${f.to}\r\nSubject: ${safeSubject}\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${body}\r\n.`, 250);
      await send('QUIT', 221);
    };
    const start = () => run().then(() => { sock.end(); resolve(); }).catch(fail);
    if (implicit) sock = tls.connect({ host: f.host, port, servername: f.host }, () => { sock.on('data', onData); start(); });
    else sock = net.connect({ host: f.host, port }, () => { sock.on('data', onData); start(); });
    sock.on('error', fail);
    sock.setTimeout(20000, () => fail(new Error('SMTP timeout')));
  });
}

async function sendOne(c, title, message) {
  const f = revealed(c);
  if (c.type === 'telegram') {
    const api = config.demo && process.env.PANEL_TELEGRAM_API ? process.env.PANEL_TELEGRAM_API : 'https://api.telegram.org';
    await postJson(`${api}/bot${f.botToken}/sendMessage`, { chat_id: f.chatId, text: `${title}\n${message}` });
  } else if (c.type === 'discord') {
    await postJson(f.webhookUrl, { content: `**${title}**\n${message}` });
  } else if (c.type === 'ntfy') {
    const server = (f.server || 'https://ntfy.sh').replace(/\/$/, '');
    const res = await fetch(`${server}/${f.topic}`, {
      method: 'POST', body: message,
      headers: { Title: title.replace(/[^\x20-\x7e]/g, ''), ...(f.token ? { Authorization: `Bearer ${f.token}` } : {}) },
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } else if (c.type === 'smtp') {
    await smtpSend(f, title, message);
  }
}

// kind is a rule key (site_down, crash, ...). Failures in one channel never
// block the others; errors are returned, never thrown or logged with secrets.
export async function notify(kind, title, message) {
  const data = store.read();
  if (kind && data.rules[kind] === false) return [];
  const results = [];
  for (const c of data.channels.filter((x) => x.enabled)) {
    try { await sendOne(c, title, message); results.push({ id: c.id, ok: true }); }
    catch (err) { results.push({ id: c.id, ok: false, error: String(err.message || err).slice(0, 120) }); }
  }
  return results;
}

export async function testChannel(id) {
  const c = store.read().channels.find((x) => x.id === id);
  if (!c) throw new Error('channel not found');
  try { await sendOne(c, 'DroidPanel test', 'If you can read this, alerts work.'); return { ok: true }; }
  catch (err) { return { ok: false, error: String(err.message || err).slice(0, 120) }; }
}
