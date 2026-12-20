#!/usr/bin/env bash
# Server-side deploy command. Installed on the VPS as /usr/local/bin/tuichi-deploy (by setup-vps.sh).
#
# The CI deploy key is restricted to this command in the login user's authorized_keys:
#   restrict,command="/usr/local/bin/tuichi-deploy" ssh-ed25519 AAAA... github-actions-tuichi
# so whatever the client sends is NOT executed. That key can only
#   (a) deploy origin/main into /opt/tuichi-bot and restart the service, or
#   (b) read the local /health endpoint (when the requested command mentions "health" and not "git").
#
# It runs as the login user (who needs sudo); git and npm run as the unprivileged service user.
set -euo pipefail
APP=/opt/tuichi-bot
RUN_AS=tuichi
SERVICE=tuichi-bot
orig="${SSH_ORIGINAL_COMMAND:-}"
cd /

if [[ "$orig" == *health* && "$orig" != *git* ]]; then
  curl -sf http://localhost:9090/health && echo ' OK' || echo ' HEALTH CHECK FAILED'
  exit 0
fi

as_app() { sudo -u "$RUN_AS" env HOME="$APP" "$@"; }
as_app git -C "$APP" pull --ff-only
as_app npm --prefix "$APP" install --omit=dev --no-audit --no-fund
sudo systemctl restart "$SERVICE"
echo "deployed $(as_app git -C "$APP" rev-parse --short HEAD)"
