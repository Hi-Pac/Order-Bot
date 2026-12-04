#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${APP_DIR:-$HOME/order-tracking-v2}"
echo "🔄 Pulling latest code from GitHub and restarting order-bot-v2..."
git -C "$APP_DIR" fetch origin
git -C "$APP_DIR" reset --hard origin/main
cd "$APP_DIR/worker"
npm ci --no-audit --no-fund
npm run build
pm2 restart order-bot-v2
echo "✅ Worker V2 updated and restarted cleanly!"
