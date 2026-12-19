# Market signals: BTC, ETH, SOL, LINK, ADA, gold and Brent oil

- `index.html` is the live web app (signals, scanner, auto trades, spot buy/sell zones, forecasts, Elliott Waves): https://chatur19005.github.io/market-signals/
- `bot/signal-bot.mjs` is the alert bot that runs on GitHub Actions every 15 minutes, even when your computer is off.
- `.github/workflows/signals.yml` is the schedule that runs the bot.
- Open trades and history are saved on the `bot-state` branch, so the website is not republished on every run.

Alerts go to Telegram (bot @chatur_market_signals_bot). WhatsApp via CallMeBot is optional.
All trades are **paper trades**: nothing is ever bought or sold for you.

## Secrets used (Settings → Secrets and variables → Actions)

| Name | What it is |
|---|---|
| `TELEGRAM_BOT_TOKEN` | the token from @BotFather |
| `TELEGRAM_CHAT_ID` | your Telegram user ID (where alerts are sent) |
| `WHATSAPP_PHONE`, `CALLMEBOT_APIKEY` | optional, only if CallMeBot WhatsApp is set up |

---

The steps below are the original WhatsApp setup, kept for reference.

## 1. Get your free WhatsApp key (CallMeBot), about 2 minutes

1. Open https://www.callmebot.com/blog/free-api-whatsapp-messages/ and find the bot's current phone number.
2. Save that number in your phone contacts, then send it this WhatsApp message from **your own** WhatsApp number:
   `I allow callmebot to send me messages`
3. Wait for the reply "API Activated for your phone number. Your APIKEY is …". Keep that key private.
   If nothing arrives within 2 minutes, try again after 24 hours.

## 2. Put the files on GitHub

1. Sign in at https://github.com and click **New repository**.
2. Name it, for example `market-signals`, and choose **Public**. GitHub Pages and unlimited Actions minutes are free only for public repositories. Your phone number and key stay hidden as secrets.
3. Click **Create repository**, then **uploading an existing file**.
4. Drag in **everything inside** the unzipped folder: `index.html`, `README.md`, the `bot` folder and the `.github` folder. Then click **Commit changes**.
   On a Mac, press Cmd+Shift+. in Finder to see the `.github` folder.

## 3. Add your two secrets

In the repository, go to **Settings → Secrets and variables → Actions → New repository secret**, and add:

| Name | Value |
|---|---|
| `WHATSAPP_PHONE` | your WhatsApp number with country code, e.g. `+9471XXXXXXX` |
| `CALLMEBOT_APIKEY` | the key CallMeBot sent you |

## 4. Turn on the bot

1. Open the **Actions** tab. If GitHub asks, click **I understand my workflows, go ahead and enable them**.
2. Click **WhatsApp signals → Run workflow** to test it now.
3. Click the run to see its log. "Sources: …" shows where the prices came from, and "WhatsApp sent" means a message went out.
   If nothing is happening in the markets, the log says "No new messages this run", which is normal.

From then on it runs every 15 minutes by itself. GitHub sometimes starts scheduled runs a few minutes late.

## 5. Host the web app (GitHub Pages)

1. Go to **Settings → Pages**.
2. Under **Build and deployment**, choose **Deploy from a branch**, then **main** and **/ (root)**, and click **Save**.
3. After about a minute your app is live at `https://YOUR-USERNAME.github.io/market-signals/`. Open it on your phone or computer.

## What you will receive on WhatsApp

- 🟢🔴 **New trade**: market, long or short, entry, stop-loss, TP1, TP2 (1h chart; the 4h chart must not disagree)
- 🎯 **TP1 hit**: half is taken and the stop moves to the entry
- ✅❌ **Trade closed**: TP2, stop-loss or signal flip, with the result
- ⭐ **Best setup changed**: when the strongest setup across BTC, gold and Brent changes (scores of ±4 or more only)
- 📊 **Daily summary** at 8:00 Sri Lanka time

## Changing settings

Edit `.github/workflows/signals.yml` on GitHub (pencil icon) and change the `env:` values:

- `BOT_TIMEFRAME`: `15m`, `1h`, `4h` or `1d`
- `BOT_LONG_ONLY`: `'true'` for buy signals only
- `SUMMARY_HOUR_LOCAL`: the hour for the daily summary
- `BEST_MIN_SCORE`: raise to `5` for fewer "best setup" messages

## Good to know

- CallMeBot's free service is for personal use (messages to your own number) and can take a few seconds to deliver.
- GitHub pauses scheduled workflows in repositories with no activity for 60 days. The bot saves its state regularly, which normally keeps it active. If it ever stops, open Actions and enable it again.
- Gold and Brent futures do not trade at weekends, so expect no signals for them then.
- Signals come from indicator rules and can be wrong. Not financial advice: always use the stop-loss.

## Binance Futures demo trading (optional, virtual money)

The bot can copy every trade to a Binance Futures **demo** account (demo-fapi.binance.com, never the real exchange).

1. On binance.com open Demo Trading (Futures), then API Management, and create an API key (trading on, withdrawals off).
2. In this repo: Settings → Secrets and variables → Actions → add `BINANCE_DEMO_KEY` and `BINANCE_DEMO_SECRET`.

How trades are sized: each trade loses `RISK_PCT` (1%) of the demo balance if its stop is hit. Isolated margin.
Leverage is capped at 10x for BTC, ETH and gold and 5x for SOL, LINK and ADA, and lowered when the stop is wide so
liquidation stays at least 3 times further away than the stop. The stop, TP1 (half) and TP2 are placed on Binance
as conditional orders; after TP1 the stop moves to entry. Markets Binance does not list stay paper only.
