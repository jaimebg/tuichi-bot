#!/bin/bash
set -euo pipefail

# One-time provisioning. Run it as a sudo-capable user; the bot itself is installed under
# /opt/tuichi-bot and runs as the dedicated unprivileged user `tuichi`.
APP=/opt/tuichi-bot
RUN_AS=tuichi

echo "=== Tuichi Bot VPS Setup ==="
echo "This script sets up the bot on a fresh Oracle Cloud Free Tier instance."
echo ""

# Check if Node.js 22+ is installed
if ! command -v node &> /dev/null || [[ $(node -v | cut -d. -f1 | tr -d 'v') -lt 22 ]]; then
  echo "Installing Node.js 22..."
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi

echo "Node.js version: $(node -v)"

# Dedicated service user: no login shell, no sudo
if ! id "$RUN_AS" &> /dev/null; then
  sudo useradd --system --home-dir "$APP" --shell /usr/sbin/nologin "$RUN_AS"
fi
as_app() { sudo -u "$RUN_AS" env HOME="$APP" "$@"; }

# Clone if not present (use an https:// URL: the service user has no SSH key)
if [ ! -d "$APP/.git" ]; then
  echo "Enter your git repository URL:"
  read -r REPO_URL
  sudo install -d -o "$RUN_AS" -g "$RUN_AS" -m 750 "$APP"
  as_app git clone "$REPO_URL" "$APP"
fi

as_app npm --prefix "$APP" install --omit=dev

# .env setup
if ! sudo test -f "$APP/.env"; then
  echo ""
  echo "=== .env file not found ==="
  echo "Create $APP/.env (owner $RUN_AS, mode 600) with your credentials before starting the bot."
  echo "Required variables: TWITCH_USERNAME, TWITCH_CHANNEL, TWITCH_OAUTH_TOKEN,"
  echo "  TWITCH_API_TOKEN, TWITCH_REFRESH_TOKEN, TWITCH_CLIENT_ID,"
  echo "  TWITCH_CLIENT_SECRET, GROQ_API_KEY"
  echo "Optional: HEALTH_PORT=9090, HEALTH_API_KEY=your-secret-key"
else
  sudo chmod 600 "$APP/.env"
fi

# Install systemd service and the deploy command
echo "Installing systemd service..."
sudo install -m 644 "$APP/tuichi-bot.service" /etc/systemd/system/tuichi-bot.service
sudo install -m 755 "$APP/scripts/tuichi-deploy.sh" /usr/local/bin/tuichi-deploy
sudo systemctl daemon-reload
sudo systemctl enable tuichi-bot
echo "Service installed. Start with: sudo systemctl start tuichi-bot"

# Setup backup cron (as the service user, logging next to the data it backs up)
echo "Setting up daily backup cron at 04:00..."
CRON_CMD="0 4 * * * $APP/scripts/backup-db.sh $APP >> $APP/data/backup.log 2>&1"
(sudo crontab -u "$RUN_AS" -l 2>/dev/null | grep -v 'backup-db.sh' || true; echo "$CRON_CMD") | sudo crontab -u "$RUN_AS" -
echo "Crontab updated."

echo ""
echo "=== Setup complete ==="
echo "1. Create/edit $APP/.env with your credentials"
echo "2. Start: sudo systemctl start tuichi-bot"
echo "3. Logs: journalctl -u tuichi-bot -f"
echo "4. Health: curl http://localhost:9090/health"
echo "5. Later updates: /usr/local/bin/tuichi-deploy"
