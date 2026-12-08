// Encrypted off-device backups through rclone (Google Drive, S3, Backblaze B2...).
// Archives are encrypted on the phone with AES-256-GCM (key from a passphrase
// via scrypt) BEFORE rclone sees them, so the cloud only holds ciphertext.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { pipeline } from 'node:stream/promises';
import { JsonStore } from '../store.js';
import { config } from '../config.js';
import { encryptSecret, decryptSecret } from '../crypto.js';
import { getSite } from '../routes/sites.js';
import { listBackups, restoreBackup } from './backup.js';
import { logActivity } from '../activity.js';
import { notify } from './alerts.js';
import { ensurePkg } from './prereq.js';

const store = new JsonStore(path.join(config.dataDir, 'offsite.json'), { remote: null, passphrase: null, uploadAfter: true, lastTest: null });
const MAGIC = Buffer.from('PPB1');
const rcloneBin = () => process.env.PANEL_RCLONE_BIN || 'rclone';

function run(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 30 * 60 * 1000, maxBuffer: 8 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${path.basename(cmd)} failed: ${String(stderr || err.message).slice(0, 300)}`));
      else resolve(stdout);
    });
  });
}

// ---------------------------------------------------------- encryption
export async function encryptFile(src, dest, passphrase) {
  const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(passphrase, salt, 32);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const out = fs.createWriteStream(dest, { mode: 0o600 });
  out.write(Buffer.concat([MAGIC, salt, iv]));
  await pipeline(fs.createReadStream(src), cipher, out, { end: false });
  out.end(cipher.getAuthTag());
  await new Promise((r) => out.on('finish', r));
}

export async function decryptFile(src, dest, passphrase) {
  const size = fs.statSync(src).size;
  if (size < 4 + 16 + 12 + 16) throw new Error('not an encrypted backup');
  const fd = fs.openSync(src, 'r');
  const head = Buffer.alloc(32), tag = Buffer.alloc(16);
  fs.readSync(fd, head, 0, 32, 0);
  fs.readSync(fd, tag, 0, 16, size - 16);
  fs.closeSync(fd);
  if (!head.subarray(0, 4).equals(MAGIC)) throw new Error('not an encrypted backup');
  const key = crypto.scryptSync(passphrase, head.subarray(4, 20), 32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, head.subarray(20, 32));
  decipher.setAuthTag(tag);
  try {
    await pipeline(fs.createReadStream(src, { start: 32, end: size - 17 }), decipher, fs.createWriteStream(dest, { mode: 0o600 }));
  } catch {
    fs.rmSync(dest, { force: true });
    throw new Error('wrong passphrase or damaged backup');
  }
}

// -------------------------------------------------------------- config
export function offsiteStatus() {
  const d = store.read();
  return { configured: Boolean(d.remote && d.passphrase), remote: d.remote, uploadAfter: d.uploadAfter, lastTest: d.lastTest };
}

export async function configureOffsite({ remote, passphrase, uploadAfter = true }) {
  if (!/^[A-Za-z0-9_.-]+:[A-Za-z0-9_./ -]*$/.test(String(remote || ''))) throw new Error('remote looks like  gdrive:panel-backups  (name set up in rclone, a colon, a folder)');
  if (typeof passphrase !== 'string' || passphrase.length < 10) throw new Error('passphrase must be at least 10 characters. Write it down: without it the backups cannot be opened.');
  await ensurePkg('rclone', 'rclone'); // installs itself on Termux
  await store.update((d) => { d.remote = remote; d.passphrase = encryptSecret(passphrase); d.uploadAfter = Boolean(uploadAfter); return d; });
}

export async function clearOffsite() {
  await store.update((d) => { d.remote = null; d.passphrase = null; return d; });
}

function need() {
  const d = store.read();
  if (!d.remote || !d.passphrase) throw new Error('off-device backup is not set up');
  return { remote: d.remote, passphrase: decryptSecret(d.passphrase) };
}
const remotePath = (remote, site, name) => `${remote.replace(/\/$/, '')}/${site.name}/${name}`;
const tmpFile = (n) => path.join(os.tmpdir(), `panel-${crypto.randomBytes(6).toString('hex')}-${n}`);

// ------------------------------------------------------------- actions
export async function uploadBackup(siteId, name) {
  const site = getSite(siteId);
  if (!site) throw new Error('site not found');
  if (!/^[\w.-]+\.tar\.gz$/.test(name)) throw new Error('bad backup name');
  const { remote, passphrase } = need();
  const src = path.join(config.backupsDir, site.name, name);
  if (!fs.existsSync(src)) throw new Error('backup not found');
  const tmp = tmpFile(`${name}.enc`);
  try {
    await encryptFile(src, tmp, passphrase);
    await run(rcloneBin(), ['copyto', tmp, remotePath(remote, site, `${name}.enc`)]);
  } finally { fs.rmSync(tmp, { force: true }); }
  await logActivity({ type: 'offsite_uploaded', name: site.name, file: name });
  return { ok: true };
}

export async function listRemote(siteId) {
  const site = getSite(siteId);
  if (!site) throw new Error('site not found');
  const { remote } = need();
  const out = await run(rcloneBin(), ['lsjson', `${remote.replace(/\/$/, '')}/${site.name}`]).catch(() => '[]');
  return JSON.parse(out || '[]').filter((f) => f.Name.endsWith('.tar.gz.enc')).map((f) => ({ name: f.Name.replace(/\.enc$/, ''), size: f.Size, modTime: f.ModTime })).sort((a, b) => b.name.localeCompare(a.name));
}

async function fetchAndDecrypt(site, name, dest) {
  const { remote, passphrase } = need();
  const enc = tmpFile(`${name}.enc`);
  try {
    await run(rcloneBin(), ['copyto', remotePath(remote, site, `${name}.enc`), enc]);
    await decryptFile(enc, dest, passphrase);
  } finally { fs.rmSync(enc, { force: true }); }
}

// One-click restore: download, decrypt, then the normal local restore.
export async function restoreFromRemote(siteId, name) {
  const site = getSite(siteId);
  if (!site) throw new Error('site not found');
  if (!/^[\w.-]+\.tar\.gz$/.test(name)) throw new Error('bad backup name');
  const dir = path.join(config.backupsDir, site.name);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, name);
  await fetchAndDecrypt(site, name, dest);
  await restoreBackup(siteId, name);
  return { ok: true };
}

// Restore test: prove the newest cloud copy can be downloaded, decrypted and
// read, WITHOUT touching the live site.
export async function restoreTest(siteId) {
  const site = getSite(siteId);
  if (!site) throw new Error('site not found');
  const result = { ts: new Date().toISOString(), site: site.name, ok: false };
  const tmp = tmpFile('test.tar.gz');
  try {
    const list = await listRemote(siteId);
    if (!list.length) throw new Error('no off-device backup found for this site');
    await fetchAndDecrypt(site, list[0].name, tmp);
    const listing = await run('tar', ['-tzf', tmp]);
    const entries = listing.split('\n').filter(Boolean);
    result.entries = entries.length; // files and folders
    result.files = entries.filter((e) => !e.endsWith('/')).length; // files only
    result.backup = list[0].name;
    result.ok = result.files > 0;
    if (!result.ok) result.error = 'archive is empty';
  } catch (err) { result.error = String(err.message || err); }
  finally { fs.rmSync(tmp, { force: true }); }
  await store.update((d) => { d.lastTest = result; return d; });
  await logActivity({ type: result.ok ? 'restore_test_ok' : 'restore_test_failed', name: site.name });
  if (!result.ok) notify('backup_failed', `Restore test failed: ${site.name}`, result.error || 'unknown error').catch(() => {});
  return result;
}

// Called after every local backup.
export async function afterLocalBackup(siteId, name) {
  const d = store.read();
  if (!d.remote || !d.passphrase || !d.uploadAfter) return;
  try { await uploadBackup(siteId, name); }
  catch (err) { notify('backup_failed', 'Off-device backup failed', String(err.message).slice(0, 200)).catch(() => {}); }
}

export function newestLocal(siteId) { return listBackups(siteId)[0] || null; }
