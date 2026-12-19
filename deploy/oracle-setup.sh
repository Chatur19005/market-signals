#!/usr/bin/env bash
# Sets up the signal bot on an Ubuntu server (Oracle Cloud Always Free, Mumbai) and runs it every 15 minutes.
# Usage on the server:  bash <(curl -fsSL https://raw.githubusercontent.com/Chatur19005/market-signals/main/deploy/oracle-setup.sh)
# You type the keys yourself; they are saved only on this server in ~/.signal-bot.env (readable by you only).
set -e
echo "== Installing Node.js 22 and git =="
sudo apt-get update -y -q
sudo apt-get install -y -q git curl ca-certificates
if ! node -v 2>/dev/null | grep -q '^v2[2-9]'; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | sudo -E bash - >/dev/null
  sudo apt-get install -y -q nodejs
fi
cd ~
[ -d market-signals ] || git clone -q https://github.com/Chatur19005/market-signals.git
cd market-signals && git fetch -q origin main && git reset -q --hard origin/main

# Carry over the open trades from GitHub
if [ ! -f ~/bot-state.json ]; then
  curl -fsSL https://raw.githubusercontent.com/Chatur19005/market-signals/bot-state/state.json -o ~/bot-state.json || echo '{}' > ~/bot-state.json
fi

ENV=~/.signal-bot.env
if [ ! -f "$ENV" ]; then
  echo "== Keys (typing is hidden; paste and press Enter) =="
  read -rsp "Telegram bot token: " TG; echo
  read -rp  "Telegram chat ID (leave empty if unknown, then send any message to your bot): " CHAT
  read -rsp "Binance DEMO API key: " BK; echo
  read -rsp "Binance DEMO secret key: " BS; echo
  umask 077
  cat > "$ENV" <<E
TELEGRAM_BOT_TOKEN=$TG
TELEGRAM_CHAT_ID=$CHAT
BINANCE_DEMO_KEY=$BK
BINANCE_DEMO_SECRET=$BS
BOT_TIMEFRAME=1h
BOT_LONG_ONLY=false
SUMMARY_HOUR_LOCAL=8
TZ_OFFSET_MIN=330
BEST_MIN_SCORE=4
RISK_PCT=1
E
fi

cat > ~/run-bot.sh <<'R'
#!/usr/bin/env bash
cd ~/market-signals || exit 1
git fetch -q origin main && git reset -q --hard origin/main
cp ~/bot-state.json bot/state.json
set -a; . ~/.signal-bot.env; set +a
echo "== $(TZ=Asia/Colombo date '+%F %H:%M') ==" >> ~/bot.log
node bot/signal-bot.mjs >> ~/bot.log 2>&1 && cp bot/state.json ~/bot-state.json
tail -n 3000 ~/bot.log > ~/bot.log.tmp && mv ~/bot.log.tmp ~/bot.log
R
chmod +x ~/run-bot.sh
( crontab -l 2>/dev/null | grep -v run-bot.sh; echo "*/15 * * * * flock -n /tmp/signal-bot.lock $HOME/run-bot.sh" ) | crontab -
echo "== First run =="
~/run-bot.sh; tail -n 25 ~/bot.log
echo
echo "Done. The bot now runs every 15 minutes. Log: tail -f ~/bot.log"
