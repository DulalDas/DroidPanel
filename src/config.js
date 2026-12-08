// Central configuration. Everything user-owned lives in the data directory,
// never inside the code folder, so self-updates stay safe.
import os from 'node:os';
import path from 'node:path';

const home = os.homedir();

export const config = {
  host: process.env.PANEL_HOST || '127.0.0.1',
  port: Number(process.env.PANEL_PORT || 8000),
  demo: process.env.PANEL_DEMO === '1',
  // Where the panel keeps its own state (users, sessions, settings...).
  dataDir: process.env.PANEL_DATA_DIR || path.join(home, 'panel-data'),
  // Where hosted websites live.
  sitesDir: process.env.PANEL_SITES_DIR || path.join(home, 'sites'),
  // Where local backups live (off-device backups are a separate module).
  backupsDir: process.env.PANEL_BACKUPS_DIR || path.join(home, 'backups'),
  // Appended to cookies when the panel is served over HTTPS (e.g. via tunnel).
  secureCookies: process.env.PANEL_SECURE_COOKIES === '1',
  sessionTtlMs: 1000 * 60 * 60 * 24 * 30, // 30 days, persistent sessions
  // First site port. Sites get 8101, 8102, ... on the device.
  portBase: Number(process.env.PANEL_PORT_BASE || 8101),
  // Watchdog sweep interval (tests lower this).
  watchdogMs: Number(process.env.PANEL_WATCHDOG_MS || 15000),
  version: '0.1.35',
};

export const paths = {
  users: () => path.join(config.dataDir, 'users.json'),
  sessions: () => path.join(config.dataDir, 'sessions.json'),
  sites: () => path.join(config.dataDir, 'sites.json'),
  activity: () => path.join(config.dataDir, 'activity.json'),
  settings: () => path.join(config.dataDir, 'settings.json'),
  throttle: () => path.join(config.dataDir, 'throttle.json'),
  secret: () => path.join(config.dataDir, 'secret.key'),
  credentials: () => path.join(config.dataDir, 'credentials.txt'),
  tokens: () => path.join(config.dataDir, 'tokens.json'),
};
