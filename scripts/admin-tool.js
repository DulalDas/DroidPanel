// Offline account recovery, run from Termux by the `panel` command.
//   node scripts/admin-tool.js reset-password [username]
//   node scripts/admin-tool.js reset-2fa [username]
import crypto from 'node:crypto';
import fs from 'node:fs';
import { JsonStore } from '../src/store.js';
import { paths } from '../src/config.js';
import { hashPassword } from '../src/crypto.js';

const [cmd, nameArg] = process.argv.slice(2);
if (cmd === 'info') {
  // Read-only: what the panel has stored. No passwords or secrets are printed.
  const sites = new JsonStore(paths.sites(), { sites: [] }).read().sites;
  const apps = new JsonStore(`${paths.sites().replace(/sites\.json$/, '')}apps.json`, { apps: {} }).read().apps;
  console.log(`Sites in the registry (${sites.length}):`);
  for (const x of sites) console.log(`  ${x.name}  type=${x.type}  port=${x.port}  status=${x.desiredStatus}  folder=${x.root}`);
  console.log(`Apps installed (${Object.keys(apps).length}):`);
  for (const [id, a] of Object.entries(apps)) console.log(`  ${id}  kind=${a.kind}  site=${a.siteName || '-'}  port=${a.port || '-'}`);
  process.exit(0);
}
const store = new JsonStore(paths.users(), { users: [] });
const data = store.read();
const user = nameArg ? data.users.find((u) => u.username === nameArg) : data.users.find((u) => u.role === 'admin');
if (!user) { console.error('No such user.'); process.exit(1); }

if (cmd === 'reset-password') {
  const pw = crypto.randomBytes(9).toString('base64url');
  user.passwordHash = hashPassword(pw);
  fs.writeFileSync(paths.sessions(), JSON.stringify({ sessions: [] })); // sign everyone out
  await store.write(data);
  console.log(`New password for ${user.username}: ${pw}\nSign in, then change it under Security.`);
} else if (cmd === 'reset-2fa') {
  user.totp = null;
  await store.write(data);
  console.log(`Two-step login turned off for ${user.username}.`);
} else {
  console.error('Usage: admin-tool.js reset-password|reset-2fa [username]');
  process.exit(1);
}
