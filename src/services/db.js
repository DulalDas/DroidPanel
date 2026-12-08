// MariaDB management through the mariadb/mysql command line (no npm driver).
// Identifiers are validated to [a-z0-9_] and passwords are generated hex, so
// nothing user-typed ever reaches SQL unquoted. Root password lives in
// ~/panel-data/db-root (0600, written by the installer) and is passed through
// the MYSQL_PWD environment variable, not the command line.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { config } from '../config.js';
import { logActivity } from '../activity.js';
import { startMariaDb } from './prereq.js';

const bin = () => process.env.PANEL_MYSQL_BIN || 'mariadb';
const dumpBin = () => process.env.PANEL_MYSQLDUMP_BIN || 'mariadb-dump';
const ID = /^[a-z][a-z0-9_]{1,31}$/;
const RESERVED = new Set(['mysql', 'information_schema', 'performance_schema', 'sys', 'root']);

function rootPassword() {
  try { return fs.readFileSync(path.join(config.dataDir, 'db-root'), 'utf8').trim(); } catch { return ''; }
}

function exec(cmd, args, { input } = {}) {
  return new Promise((resolve, reject) => {
    const child = execFile(cmd, args, { env: { ...process.env, MYSQL_PWD: rootPassword() }, timeout: 120000, maxBuffer: 16 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(String(stderr || err.message).slice(0, 300)));
      else resolve(stdout);
    });
    child.stdin.on("error", () => {}); // a client that exits early closes the pipe
    child.stdin.end(input || "");
  });
}
const sql = (statement) => exec(bin(), ['-u', 'root', '--batch', '--skip-column-names', '-e', statement]);

export async function dbAvailable() {
  try { await sql('SELECT 1'); return { available: true }; }
  catch (first) {
    // Installed but not running (for example after a phone restart): start it once and retry.
    if (/2002|Can't connect|connect to local/i.test(first.message) && (await startMariaDb())) { try { await sql('SELECT 1'); return { available: true }; } catch { /* fall through */ } }
    const e = first; return { available: false, reason: /ENOENT|EACCES|not found/i.test(e.message) ? 'MariaDB is not installed on this device yet (tap Set up MariaDB)' : e.message }; }
}

export async function listDatabases() {
  const out = await sql('SHOW DATABASES');
  const names = out.split('\n').filter((n) => n && !RESERVED.has(n));
  return names.map((name) => ({ name }));
}

export async function createDatabase(name) {
  if (!ID.test(name || '') || RESERVED.has(name)) throw new Error('name: lowercase letters, digits, underscores; start with a letter');
  const password = crypto.randomBytes(16).toString('hex');
  const user = name.slice(0, 32);
  await sql(`CREATE DATABASE \`${name}\` CHARACTER SET utf8mb4; CREATE USER '${user}'@'localhost' IDENTIFIED BY '${password}'; GRANT ALL PRIVILEGES ON \`${name}\`.* TO '${user}'@'localhost'; FLUSH PRIVILEGES;`);
  await logActivity({ type: 'db_created', name });
  return { name, user, password, host: '127.0.0.1' }; // password is shown once
}

export async function dropDatabase(name) {
  if (!ID.test(name || '') || RESERVED.has(name)) throw new Error('bad name');
  await sql(`DROP DATABASE \`${name}\`; DROP USER IF EXISTS '${name.slice(0, 32)}'@'localhost'; FLUSH PRIVILEGES;`);
  await logActivity({ type: 'db_dropped', name });
}

export async function resetDbPassword(name) {
  if (!ID.test(name || '')) throw new Error('bad name');
  const password = crypto.randomBytes(16).toString('hex');
  await sql(`ALTER USER '${name.slice(0, 32)}'@'localhost' IDENTIFIED BY '${password}'; FLUSH PRIVILEGES;`);
  return { password };
}

const dbBackupDir = () => path.join(config.backupsDir, '_databases');

export async function exportDatabase(name) {
  if (!ID.test(name || '')) throw new Error('bad name');
  fs.mkdirSync(dbBackupDir(), { recursive: true });
  const file = path.join(dbBackupDir(), `${name}-${new Date().toISOString().replace(/[:.]/g, '-')}.sql`);
  const dump = await exec(dumpBin(), ['-u', 'root', '--single-transaction', name]);
  fs.writeFileSync(file, dump, { mode: 0o600 });
  for (const old of listDbBackups(name).slice(10)) fs.rmSync(path.join(dbBackupDir(), old.name), { force: true });
  await logActivity({ type: 'db_exported', name });
  return { file: path.basename(file), size: dump.length };
}

export function listDbBackups(name) {
  try {
    return fs.readdirSync(dbBackupDir()).filter((f) => f.startsWith(`${name}-`) && f.endsWith('.sql'))
      .map((f) => ({ name: f, size: fs.statSync(path.join(dbBackupDir(), f)).size })).sort((a, b) => b.name.localeCompare(a.name));
  } catch { return []; }
}

export async function importDatabase(name, sqlText) {
  if (!ID.test(name || '')) throw new Error('bad name');
  if (typeof sqlText !== 'string' || !sqlText.trim()) throw new Error('empty file');
  await exec(bin(), ['-u', 'root', name], { input: sqlText });
  await logActivity({ type: 'db_imported', name });
}

export async function importFromBackup(name, file) {
  if (!/^[\w.-]+\.sql$/.test(file) || !file.startsWith(`${name}-`)) throw new Error('bad backup name');
  return importDatabase(name, fs.readFileSync(path.join(dbBackupDir(), file), 'utf8'));
}

// Query runner for admins. Output is a plain table; limited to 200 rows.
export async function runQuery(name, query) {
  if (!ID.test(name || '')) throw new Error('bad name');
  if (typeof query !== 'string' || !query.trim() || query.length > 20000) throw new Error('query required (max 20 KB)');
  const out = await exec(bin(), ['-u', 'root', '--batch', name, '-e', query]);
  const lines = out.split('\n').filter(Boolean);
  const [head, ...rows] = lines;
  return { columns: head ? head.split('\t') : [], rows: rows.slice(0, 200).map((l) => l.split('\t')), truncated: rows.length > 200 };
}
