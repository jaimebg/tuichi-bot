#!/bin/bash
set -euo pipefail
VPS_HOST="${VPS_HOST:-tuichi-vps}"

echo "=== Running tests locally ==="
npm test

echo "=== Deploying to $VPS_HOST ==="
# The server-side command (scripts/tuichi-deploy.sh) pulls origin/main as the service user,
# installs dependencies and restarts the service.
ssh "$VPS_HOST" /usr/local/bin/tuichi-deploy

echo "=== Verifying health ==="
sleep 3
ssh "$VPS_HOST" "curl -sf http://localhost:9090/health && echo ' OK' || echo ' HEALTH CHECK FAILED'"

echo "=== Deploy complete ==="
