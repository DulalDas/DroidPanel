// Installs what a feature needs, on demand, instead of asking the user to type pkg commands.
// Only acts on Termux (PREFIX contains com.termux). Elsewhere it reports what is missing.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { run } from './exec.js';
import { config } from '../config.js';

export const onTermux = () => /com\.termux/.test(process.env.PREFIX || '');

export async function hasCmd(cmd) {
  try { await run('sh', ['-c', `command -v ${cmd}`], { timeout: 5000 }); return true; } catch { return false; }
}

// Make sure `cmd` exists, installing the Termux package `pkg` if not. Reports progress through job.
export async function ensurePkg(cmd, pkg, job = {}) {
  if (await hasCmd(cmd)) return;
  if (!onTermux()) return; // not a phone: the step that needs it reports its own error
  job.step = `installing ${pkg}`;
  await run('pkg', ['install', '-y', pkg], { onLine: (l) => { job.log = l; }, onChild: (c) => { job.child = c; } });
  if (!(await hasCmd(cmd))) throw new Error(`${pkg} did not install correctly`);
}

const rootFile = () => path.join(config.dataDir, 'db-root');
const mysqlBin = () => process.env.PANEL_MYSQL_BIN || 'mariadb';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function dbUp(pw) {
  try { await run(mysqlBin(), ['-u', 'root', '-e', 'SELECT 1'], { timeout: 8000, env: { ...process.env, MYSQL_PWD: pw } }); return true; } catch { return false; }
}

// Start the MariaDB server if it is installed but not running (for example after a phone restart).
export async function startMariaDb() {
  if (!onTermux() || !(await hasCmd('mariadbd-safe'))) return false;
  let pw = ''; try { pw = fs.readFileSync(rootFile(), 'utf8').trim(); } catch { /* none yet */ }
  if (await dbUp(pw)) return true;
  const child = spawn('mariadbd-safe', ['--bind-address=127.0.0.1'], { detached: true, stdio: 'ignore' });
  child.unref();
  for (let i = 0; i < 30; i++) { await sleep(1000); if (await dbUp(pw)) return true; }
  return false;
}

// Full first-time setup: package, data folder, server, root password saved to ~/panel-data/db-root.
export async function ensureMariaDb(job = {}) {
  await ensurePkg('mariadbd-safe', 'mariadb', job);
  if (!onTermux()) return;
  const dataDir = path.join(process.env.PREFIX, 'var', 'lib', 'mysql', 'mysql');
  if (!fs.existsSync(dataDir)) { job.step = 'preparing the database folder'; await run('mariadb-install-db', [], { onLine: (l) => { job.log = l; } }).catch(() => {}); }
  job.step = 'starting MariaDB';
  if (!(await startMariaDb())) throw new Error('MariaDB did not start. Run mariadbd-safe in Termux to see why.');
  if (!fs.existsSync(rootFile())) {
    job.step = 'securing MariaDB';
    const pw = crypto.randomBytes(16).toString('hex');
    await run(mysqlBin(), ['-u', 'root', '-e', `ALTER USER 'root'@'localhost' IDENTIFIED BY '${pw}'; FLUSH PRIVILEGES;`]);
    fs.mkdirSync(config.dataDir, { recursive: true });
    fs.writeFileSync(rootFile(), pw, { mode: 0o600 });
  }
}

// Background job for the "Set up MariaDB" button.
let dbJob = null;
export function dbSetupJob() { return dbJob && { status: dbJob.status, step: dbJob.step, log: dbJob.log, error: dbJob.error, startedAt: dbJob.startedAt }; }
export function startDbSetup() {
  if (dbJob && dbJob.status === 'running') throw new Error('already setting up');
  const job = { status: 'running', step: 'starting', log: '', error: null, startedAt: Date.now() };
  dbJob = job;
  ensureMariaDb(job).then(() => { job.status = 'ok'; job.step = 'done'; }, (e) => { job.status = 'failed'; job.error = String(e.message).slice(0, 300); });
}
