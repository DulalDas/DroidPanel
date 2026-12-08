<p align="center">
  <img src="docs/banner.svg" alt="DroidPanel: a hosting control panel that runs on your Android phone" width="100%">
</p>

<p align="center">
  <b>Host websites, databases and apps from the phone in your pocket, and manage it all from any browser.</b>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License MIT" src="https://img.shields.io/badge/license-MIT-14b8a6?style=flat-square"></a>
  <img alt="Platform Android Termux" src="https://img.shields.io/badge/platform-Android%20%C2%B7%20Termux-0b1220?style=flat-square">
  <img alt="No root" src="https://img.shields.io/badge/root-not%20needed-6366f1?style=flat-square">
  <img alt="Node 18+" src="https://img.shields.io/badge/node-%E2%89%A518-0b1220?style=flat-square">
  <img alt="Zero runtime dependencies" src="https://img.shields.io/badge/runtime%20deps-0-14b8a6?style=flat-square">
</p>

<p align="center">
  <a href="#install">Install</a> &nbsp;·&nbsp; <a href="#features">Features</a> &nbsp;·&nbsp; <a href="#the-panel-command">panel command</a> &nbsp;·&nbsp; <a href="#security">Security</a> &nbsp;·&nbsp; <a href="#honest-limits">Honest limits</a>
</p>

---

## What is this?

An old Android phone in a drawer is a small, silent, battery-backed server. **DroidPanel** turns it into one with a single command. You get a hosting dashboard that runs on the phone itself, with **no root and no Docker**. Deploy a site from GitHub, put it on the internet with free HTTPS, watch the visitors, and get an alert if something breaks.

Built for students, hobbyists and makers who want to host portfolios, side projects, blogs, small APIs and demos on hardware they already own.

> **Created by [Dulal Das](https://www.facebook.com/share/1CJkZsQtna/)**

## Features

### <img src="docs/icons/globe.svg" width="22" height="22" align="top" alt=""> Hosting
- **Websites:** static, React/Vite, PHP and Node.js, each on its own port
- **GitHub deploy:** clone, build and go live. A push webhook deploys on every commit
- **Releases and rollback:** the last 5 releases are kept; roll back in one click, and a failed deploy restores the last good one by itself
- **Domains and HTTPS:** an instant public link, or your own domain through a Cloudflare Tunnel
- **Environment variables:** a `.env` editor per site
- **Site extras:** password-protect a site, add redirects, set a custom 404 page
- **Databases:** MariaDB with one-click database and user, import, export, restore and a query runner
- **App store:** WordPress, Adminer, n8n, VS Code in the browser (code-server), a Node API starter and a landing-page starter

### <img src="docs/icons/chart.svg" width="22" height="22" align="top" alt=""> Monitoring
- **Live dashboard:** memory, storage, CPU, uptime
- **Uptime monitor:** a check every minute, a 24 hour status strip, response times
- **Visitor analytics:** pages, referrers and devices, with no tracking scripts
- **Phone health:** battery and temperature, with alerts before it overheats
- **Alerts:** Telegram, Discord, ntfy and email (SMTP) for site down, crash, failed deploy, failed backup, low battery and repeated failed logins
- **Watchdog:** restarts crashed services automatically

### <img src="docs/icons/sliders.svg" width="22" height="22" align="top" alt=""> Tools
- **File manager:** upload, edit, zip and unzip
- **Web terminal:** a real shell in your browser (admin only)
- **Cron jobs:** schedules with a next-run preview
- **Backups:** per site, on a schedule, with retention
- **Encrypted off-device backups:** sent to Google Drive, S3 or Backblaze through rclone, encrypted on the phone first, with one-click restore and a restore test
- **Logs:** every log in one place, with search
- **Self-update:** updates from GitHub, with automatic rollback if the new version does not start

### <img src="docs/icons/shield.svg" width="22" height="22" align="top" alt=""> Security and comfort
- **Multi-user:** admin, developer and viewer roles
- **Two-step login (TOTP)** with recovery codes, and **passkeys**
- **Activity log**, signed-in devices, sign out any device
- Secure cookies, CSRF tokens, Origin checks, per-user and per-IP login throttling
- **Light, dark or system** theme, six accent colours, a `Ctrl K` command menu, installable as an app (PWA)
- Nothing is exposed to the internet unless **you** choose it

## What you need

| | App | Needed? | Why |
|:-:|---|:-:|---|
| <img src="docs/icons/terminal.svg" width="22" height="22" align="top" alt=""> | **Termux** from [F-Droid](https://f-droid.org/packages/com.termux/) or [GitHub](https://github.com/termux/termux-app/releases) | Yes | The Linux environment the panel runs in |
| <img src="docs/icons/lock.svg" width="22" height="22" align="top" alt=""> | **Tailscale** | Recommended | Open the panel privately from your PC, anywhere. Free |
| <img src="docs/icons/activity.svg" width="22" height="22" align="top" alt=""> | **Termux:API** | Optional | Battery and temperature |
| <img src="docs/icons/refresh.svg" width="22" height="22" align="top" alt=""> | **Termux:Boot** | Optional | Start everything after the phone restarts |

Android 7 or newer, about 2 GB RAM and 1.5 GB of free storage. Install Termux, Termux:API and Termux:Boot from the **same store**.

## Install

### <img src="docs/icons/download.svg" width="22" height="22" align="top" alt=""> In 3 steps

1. On the phone: install **Termux** and open it once. Install **Tailscale**, sign in and switch it on (skip this if you only use the panel on the phone or your home Wi-Fi).
2. In Termux, paste one command:

   ```bash
   curl -fsSL https://raw.githubusercontent.com/DulalDas/DroidPanel/main/install.sh | bash
   ```

   It takes 10 to 15 minutes the first time and asks one question: how you open the panel (Tailscale, Wi-Fi, or this phone only).
3. Open the link it prints in your browser, sign in as `admin`, and change the password under **Security**.

> **Keep it running:** Android Settings, Apps, Termux, Battery, **Unrestricted**.

## The `panel` command

| Command | What it does |
|---|---|
| `panel` | Start the panel and show the link |
| `panel status` / `stop` / `restart` | Check, stop or restart |
| `panel logs` | Live logs (Ctrl+C to exit) |
| `panel password` | Show the first-login password |
| `panel update` | Get the newest version |
| `panel reset-password` | New password for the owner account |
| `panel reset-2fa` | Turn off two-step login if you lost your authenticator |
| `panel uninstall` | Remove the panel (asks before deleting any data) |

## <img src="docs/icons/cloud.svg" width="22" height="22" align="top" alt=""> Put a site on the internet

**Instant link, no account:** Domains, pick a site, *Create public link*. You get an `https://...trycloudflare.com` address in seconds.

**Your own domain:** add the domain to a free Cloudflare account, create a tunnel (type *Cloudflared*), copy its token, paste it under **Domains**, then add a Public Hostname in Cloudflare that points to `127.0.0.1:PORT`. Only the sites you map become public. The panel itself never is.

## <img src="docs/icons/branch.svg" width="22" height="22" align="top" alt=""> Auto-deploy from GitHub

1. Deploy the site once from its repo under **Site tools**.
2. Under **Site delivery**, click *Enable GitHub auto-deploy*. You get a URL and a secret (shown once).
3. In GitHub: Settings, Webhooks, Add webhook. Paste the URL and secret, content type `application/json`, push events only.

Every push to your branch now deploys. Bad signatures are rejected. If a deploy fails, the previous release is put back.

## <img src="docs/icons/database.svg" width="22" height="22" align="top" alt=""> Encrypted off-device backups

Set a remote name you created with `rclone config` (for example `gdrive:droidpanel`) and a passphrase. Each backup is encrypted on the phone with AES-256-GCM before it leaves, so the cloud only stores ciphertext. **Write the passphrase down.** Without it nobody can open the backups, including you. Run a *restore test* any time to prove the newest cloud copy can be downloaded and read.

## How it works

```mermaid
flowchart LR
  PC["Your PC or phone<br/>browser"] -- Tailscale --> Panel
  Visitors["Visitors"] -- "Cloudflare Tunnel (HTTPS)" --> Sites
  subgraph Phone["Android phone, Termux, no root"]
    Panel["DroidPanel<br/>Node.js :8000"]
    Sup["supervisor<br/>keeps it alive"]
    Sites["nginx or built-in server<br/>sites :8101+"]
    DB[("MariaDB")]
    Apps["n8n, code-server,<br/>Node apps"]
    Sup --> Panel
    Panel --> Sites & DB & Apps
  end
```

- No framework and no build step. Plain Node.js with **zero runtime dependencies**, and a vanilla JS interface.
- Your data lives in `~/sites`, `~/backups` and `~/panel-data`, never inside the code folder, so updates are safe.

## <img src="docs/icons/shield.svg" width="22" height="22" align="top" alt=""> Security

- Passwords use scrypt. Sessions are HttpOnly, SameSite=Strict cookies tied to the browser that made them.
- Every change needs a CSRF token and a matching Origin. Logins are throttled with backoff.
- Secrets (alert tokens, tunnel token, backup passphrase) are encrypted on disk and never sent back to the browser.
- The web terminal and database tools are admin-only.
- Found a problem? See [SECURITY.md](SECURITY.md). Please report it privately through GitHub's private vulnerability reporting.

## Honest limits

- Early release (v0.1). Tested on Linux; please report Termux issues.
- Passkeys need HTTPS or `localhost`, so use them through a Cloudflare Tunnel or Tailscale HTTPS. Only ES256 passkeys are supported.
- Visitor analytics has no country data, because that needs a GeoIP database and a lookup that would expose visitors.
- The web terminal is a simple line terminal. Full-screen programs like `vim` will not draw correctly.
- n8n needs about 1 GB of free RAM. On Android 12 or newer you may need to switch off the phantom-process limit for big installs.
- The Hindi interface is partial for now. English is the default.

## Develop

```bash
git clone https://github.com/DulalDas/DroidPanel.git && cd DroidPanel
npm install          # dev tools only (ESLint)
npm run dev          # demo mode on http://127.0.0.1:8000
npm test             # node:test, no network needed
npm run lint
```

The first-login password is written to `~/panel-data/credentials.txt`. CI runs lint and tests on Node 18, 20 and 22.

## <img src="docs/icons/heart.svg" width="22" height="22" align="top" alt=""> Author

**Created by [Dulal Das](https://www.facebook.com/share/1CJkZsQtna/).**

If DroidPanel helps you, a star on the repo means a lot.

## License

[MIT](LICENSE) &copy; 2026 Dulal Das. DroidPanel is not affiliated with Termux, Tailscale, Cloudflare, WordPress, n8n or code-server. Their names belong to their owners.
