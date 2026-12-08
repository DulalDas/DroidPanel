#!/usr/bin/env bash
# DroidPanel installer for Termux. Safe to run again: it picks up where it stopped
# and keeps your data. Usage:  curl -fsSL <raw install.sh url> | bash
set -euo pipefail

REPO_URL="${DROIDPANEL_REPO:-https://github.com/DulalDas/DroidPanel.git}"
APP_DIR="${DROIDPANEL_DIR:-$HOME/droidpanel}"
DATA_DIR="${PANEL_DATA_DIR:-$HOME/panel-data}"
LOG="$HOME/droidpanel-install.log"
exec > >(tee -a "$LOG") 2>&1

step() { printf '\n[%s/9] %s\n' "$1" "$2"; }
have() { command -v "$1" >/dev/null 2>&1; }

if [ -z "${PREFIX:-}" ] || [ ! -d "$PREFIX" ]; then
  echo "This installer is for Termux on Android. (On a PC, run: npm run dev)"; exit 1
fi

step 1 "Updating Termux packages"
pkg update -y && pkg upgrade -y

step 2 "Installing the basics (Node.js, git, zip, curl)"
pkg install -y nodejs git zip unzip curl tar openssl-tool util-linux iproute2 net-tools procps
for b in node npm git zip unzip curl tar; do
  have "$b" || { echo "Missing '$b' after install. Run: pkg install -y $b   then run this installer again."; exit 1; }
done

step 3 "Installing PHP, MariaDB and nginx (one by one)"
for p in php mariadb nginx; do pkg install -y "$p" || echo "Could not install $p. Later, run: pkg install -y $p"; done

step 4 "Installing optional helpers (rclone, cloudflared, termux-api)"
for p in rclone cloudflared termux-api; do pkg install -y "$p" || echo "Skipped $p. You can add it later."; done

step 5 "Choosing where you open the panel from"
echo
echo "    1) Tailscale  (recommended) - open it from your own PC/phone anywhere."
echo "    2) Wi-Fi      - anyone on the same Wi-Fi can reach the login page."
echo "    3) This phone only - safest; open it in the phone's browser."
echo
MODE="${DROIDPANEL_MODE:-}"
if [ -z "$MODE" ]; then
  if [ -r /dev/tty ]; then read -r -p "  ? Choose 1, 2 or 3 [1]: " MODE </dev/tty || true; fi
  MODE="${MODE:-1}"
fi
case "$MODE" in
  1) BIND="0.0.0.0" ;;   # reachable on the Tailscale address (and Wi-Fi unless you firewall it)
  2) BIND="0.0.0.0" ;;
  *) BIND="127.0.0.1" ;;
esac

step 6 "Getting DroidPanel"
if [ -d "$APP_DIR/.git" ]; then git -C "$APP_DIR" pull --ff-only
elif [ -f "$APP_DIR/package.json" ]; then echo "Using the copy already in $APP_DIR (no download)."
else git clone --depth 1 "$REPO_URL" "$APP_DIR"; fi
(cd "$APP_DIR" && npm install --omit=dev --no-audit --no-fund)

step 7 "Setting up the database"
mkdir -p "$DATA_DIR"
if have mariadbd-safe && [ ! -f "$DATA_DIR/db-root" ]; then
  [ -d "$PREFIX/var/lib/mysql/mysql" ] || mariadb-install-db >/dev/null 2>&1 || true
  pgrep -x mariadbd >/dev/null 2>&1 || { (mariadbd-safe --bind-address=127.0.0.1 >/dev/null 2>&1 &) ; sleep 8; }
  DBPW="$(node -e "process.stdout.write(require('crypto').randomBytes(16).toString('hex'))")"
  mariadb -u root -e "ALTER USER 'root'@'localhost' IDENTIFIED BY '$DBPW'; FLUSH PRIVILEGES;" 2>/dev/null \
    && { umask 077; printf '%s' "$DBPW" > "$DATA_DIR/db-root"; } || echo "Could not secure MariaDB automatically. Databases need a manual root password in $DATA_DIR/db-root."
fi

step 8 "Installing the panel command and settings"
mkdir -p "$PREFIX/bin"
install -m 755 "$APP_DIR/bin/panel" "$PREFIX/bin/panel"
mkdir -p "$HOME/.termux/boot"
cat > "$HOME/.termux/boot/droidpanel" <<BOOT
#!/data/data/com.termux/files/usr/bin/sh
termux-wake-lock
export PANEL_HOST=$BIND
panel start
BOOT
chmod +x "$HOME/.termux/boot/droidpanel"
grep -q 'PANEL_HOST' "$HOME/.bashrc" 2>/dev/null || echo "export PANEL_HOST=$BIND" >> "$HOME/.bashrc"
export PANEL_HOST="$BIND"

step 9 "Starting DroidPanel"
panel start
sleep 2
echo
echo "  Username: admin"
echo "  Password: see below (also: panel password)"
cat "$DATA_DIR/credentials.txt" 2>/dev/null || true
echo
echo "  Change the password after the first sign-in (Security section)."
echo "  Keep it running: Android Settings > Apps > Termux > Battery > Unrestricted."
