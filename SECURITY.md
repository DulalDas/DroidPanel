# Security policy

DroidPanel runs on a phone and can start programs, edit files and manage databases, so security reports are taken seriously.

## Report a problem privately

Please do **not** open a public issue for a security bug.

Use GitHub private vulnerability reporting instead:

1. Open the **Security** tab of this repository.
2. Choose **Report a vulnerability**.
3. Describe what you found, how to reproduce it, and what it could let someone do.

You will get a reply within a few days. Fixes ship as a normal panel update, and you will be credited in the release notes unless you prefer not to be.

## Supported versions

Only the latest release gets security fixes. Run `panel update` to get it.

## What the panel already does

- Passwords are hashed with scrypt. Sessions are HttpOnly, SameSite=Strict cookies tied to the browser they were created in.
- Every state-changing request needs a CSRF token and a matching Origin header.
- Logins are throttled per user and per IP, with backoff.
- Optional two-step login (TOTP with recovery codes) and passkeys.
- Tokens and secrets (alerts, tunnel token, off-device backup passphrase) are encrypted on disk and never sent back to the browser.
- Off-device backups are encrypted on the phone before upload.
- The web terminal and database tools are admin-only.
- GitHub webhooks are accepted only with a valid HMAC signature.
- Nothing is exposed to the internet unless you choose it.

## Out of scope

- Attacks that need root or physical access to an unlocked phone.
- Problems in third-party tools the app store installs (WordPress, n8n, code-server). Report those upstream.
