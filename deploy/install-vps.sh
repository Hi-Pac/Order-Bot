#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# Order & Transfer Bot V2 — One-Shot Ubuntu VPS Installer + Free HTTPS (Caddy)
# Target VPS: 92.5.19.52 -> Permanent Free HTTPS: https://92-5-19-52.sslip.io
# ==============================================================================

REPO_URL="${REPO_URL:-https://github.com/Hi-Pac/Order-Bot.git}"
APP_DIR="${APP_DIR:-$HOME/order-tracking-v2}"
DOMAIN="${DOMAIN:-92-5-19-52.sslip.io}"
WORKER_PORT="${WORKER_PORT:-3000}"

echo "============================================================"
echo "🚀 Installing Order & Transfer Bot Worker V2 + Caddy HTTPS"
echo "   Domain: https://${DOMAIN}"
echo "============================================================"

# 1. Inspect & safely stop legacy V1 bot (PM2 / Docker / systemd)
echo "🔍 Checking existing V1 processes..."
if command -v pm2 >/dev/null 2>&1; then
  echo "--- Current PM2 processes ---"
  pm2 list || true
  pm2 stop all || true
fi

if command -v docker >/dev/null 2>&1; then
  V1_CONTAINERS=$(docker ps --format '{{.Names}}' | grep -iE 'order|bot|whatsapp' || true)
  if [ -n "$V1_CONTAINERS" ]; then
    echo "Stopping legacy Docker containers: $V1_CONTAINERS"
    docker stop $V1_CONTAINERS || true
  fi
fi

# 2. Ensure Node.js 20+ & PM2 are installed
if ! command -v node >/dev/null 2>&1 || [ "$(node -v | sed 's/v//' | cut -d. -f1)" -lt 20 ]; then
  echo "📦 Installing Node.js 20 LTS..."
  curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi

if ! command -v pm2 >/dev/null 2>&1; then
  echo "📦 Installing PM2..."
  sudo npm install -g pm2
fi

# 3. Clone or update repository
if [ -d "$APP_DIR/.git" ]; then
  echo "🔄 Updating existing repo in $APP_DIR..."
  git -C "$APP_DIR" fetch origin
  git -C "$APP_DIR" reset --hard origin/main
else
  echo "📥 Cloning repository into $APP_DIR..."
  git clone "$REPO_URL" "$APP_DIR"
fi

# 4. Verify worker/.env exists
if [ ! -f "$APP_DIR/worker/.env" ]; then
  echo ""
  echo "⚠️  FILE MISSING: $APP_DIR/worker/.env"
  echo "   Please create $APP_DIR/worker/.env first (copy from worker/.env.example and paste your keys), then re-run this script!"
  exit 1
fi

# 5. Install & Build Worker V2
echo "🔨 Installing dependencies & building Worker V2..."
cd "$APP_DIR/worker"
npm ci --no-audit --no-fund
npm run build

# 6. Start Worker V2 under PM2
echo "🚀 Starting order-bot-v2 via PM2..."
pm2 delete order-bot-v2 2>/dev/null || true
pm2 start dist/index.js --name order-bot-v2 --time --max-memory-restart 500M
pm2 save
pm2 startup systemd -u "$USER" --hp "$HOME" 2>/dev/null || true

# 7. Install & Configure Caddy for automatic FREE HTTPS on https://92-5-19-52.sslip.io
if ! command -v caddy >/dev/null 2>&1; then
  echo "🔒 Installing Caddy for automatic Let's Encrypt HTTPS..."
  sudo apt-get update -y
  sudo apt-get install -y debian-keyring debian-archive-keyring apt-transport-https curl
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | sudo gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' | sudo tee /etc/apt/sources.list.d/caddy-stable.list >/dev/null
  sudo apt-get update -y
  sudo apt-get install -y caddy
fi

echo "📝 Writing /etc/caddy/Caddyfile for https://${DOMAIN} -> 127.0.0.1:${WORKER_PORT}..."
sudo tee /etc/caddy/Caddyfile >/dev/null <<EOF
${DOMAIN} {
    encode gzip zstd
    reverse_proxy 127.0.0.1:${WORKER_PORT}
}
EOF

# Open HTTP/HTTPS firewall ports if UFW is active
if command -v ufw >/dev/null 2>&1 && sudo ufw status | grep -q "Status: active"; then
  sudo ufw allow 80/tcp || true
  sudo ufw allow 443/tcp || true
fi

sudo systemctl enable caddy
sudo systemctl restart caddy

sleep 4
echo ""
echo "============================================================"
echo "🩺 Verifying local & HTTPS health endpoints..."
curl -fsS "http://127.0.0.1:${WORKER_PORT}/health" && echo ""
curl -fsS "https://${DOMAIN}/health" && echo "" || echo "⏳ SSL certificate provisioning in progress (wait 15s and test https://${DOMAIN}/health)"
echo "============================================================"
echo "✅ DONE! Now set VITE_WORKER_API_URL in Cloudflare to:"
echo "   https://${DOMAIN}"
echo "============================================================"
