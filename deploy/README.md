# Deploy the bot on a Linux VM

The bot is a single long-running Node.js process (Telegram long polling, no web server),
so it needs a machine that stays on. Any small Debian/Ubuntu VM works, for example a free
Google Cloud `e2-micro` or an Oracle Cloud Always Free instance.

The bot keeps its state on disk in `bot/data/` (the treasury key, every user's devnet wallet
and the markets it follows), so the host needs a persistent disk: PaaS free tiers that wipe the
filesystem on each deploy would lose the wallets.

## 1. Install

SSH into the VM and run:

```bash
curl -fsSL https://raw.githubusercontent.com/armand418/fredict/main/deploy/setup.sh | bash
```

It installs Node.js 22, clones the repo into `/opt/fredict`, installs the dependencies and
registers the `fredict-bot` systemd service (restarts on crash and on reboot).

## 2. Move the bot's state

Stop the bot on your computer first: two copies polling the same bot token conflict, and
their `store.json` files would drift apart.

From the repo folder on your computer:

```bash
scp bot/.env user@VM_IP:/tmp/fredict.env
scp -r bot/data user@VM_IP:/tmp/fredict-data
```

Then on the VM:

```bash
sudo mv /tmp/fredict.env /opt/fredict/bot/.env
sudo cp -r /tmp/fredict-data/. /opt/fredict/bot/data/ && rm -rf /tmp/fredict-data
sudo chown -R fredict:fredict /opt/fredict/bot/.env /opt/fredict/bot/data
sudo chmod 600 /opt/fredict/bot/.env /opt/fredict/bot/data/*.json
sudo systemctl start fredict-bot
```

## 3. Operate

```bash
sudo journalctl -u fredict-bot -f        # live logs
sudo systemctl restart fredict-bot       # after editing .env
cd /opt/fredict && sudo -u fredict git pull && (cd bot && sudo -u fredict npm ci) && sudo systemctl restart fredict-bot   # update
```
