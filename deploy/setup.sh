#!/usr/bin/env bash
# Installs the Fredict bot as an always-on service on a fresh Debian/Ubuntu VM.
# Run it on the VM as a user with sudo:
#   curl -fsSL https://raw.githubusercontent.com/armand418/fredict/main/deploy/setup.sh | bash
# Then copy bot/.env and bot/data/ from your computer (see deploy/README.md) and start the service.
set -euo pipefail

APP_DIR=/opt/fredict
REPO=https://github.com/armand418/fredict.git

echo "==> Installing Node.js 22 and git"
if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash -
  sudo apt-get install -y nodejs
fi
sudo apt-get install -y git

echo "==> Adding 1 GB of swap (small free VMs run out of memory during npm install)"
if ! sudo swapon --show | grep -q /swapfile; then
  sudo fallocate -l 1G /swapfile && sudo chmod 600 /swapfile && sudo mkswap /swapfile && sudo swapon /swapfile
  echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab >/dev/null
fi

echo "==> Creating the fredict user and fetching the code"
id fredict >/dev/null 2>&1 || sudo useradd --system --create-home --home-dir /home/fredict --shell /usr/sbin/nologin fredict
if [ -d "$APP_DIR/.git" ]; then
  sudo -u fredict git -C "$APP_DIR" pull --ff-only
else
  sudo mkdir -p "$APP_DIR" && sudo chown fredict:fredict "$APP_DIR"
  sudo -u fredict git clone "$REPO" "$APP_DIR"
fi
sudo -u fredict mkdir -p "$APP_DIR/bot/data"
(cd "$APP_DIR/bot" && sudo -u fredict npm ci --no-audit --no-fund)

echo "==> Installing the systemd service"
sudo cp "$APP_DIR/deploy/fredict-bot.service" /etc/systemd/system/fredict-bot.service
sudo systemctl daemon-reload
sudo systemctl enable fredict-bot

if [ -f "$APP_DIR/bot/.env" ] && [ -f "$APP_DIR/bot/data/treasury.json" ]; then
  sudo systemctl restart fredict-bot
  echo "==> Started. Logs: sudo journalctl -u fredict-bot -f"
else
  echo "==> Installed. Now copy bot/.env and bot/data/ to $APP_DIR/bot/ (see deploy/README.md),"
  echo "    then run: sudo systemctl start fredict-bot"
fi
