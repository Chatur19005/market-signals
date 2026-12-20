# PC scalper for Binance Futures DEMO

Trades BTC on the **1-minute chart** in your **Binance Futures demo** account (virtual money) while your computer is on.
It uses the same signals as the app's 1-minute page and sends every trade to your Telegram bot.
It only connects to `demo-fapi.binance.com` (Binance's demo server). It cannot trade on the real exchange.

## What it does
- Checks BTC after every closed 1-minute candle.
- Takes Buy/Sell signals only when the 15-minute chart does not disagree, the signal is not "Strong" (those won less often on BTC),
  at least half of similar past signals reached TP1, those signals made money on average after fees, and fees would not eat more than half of the TP1 move.
- Size: loses 0.5% of the demo balance if the stop is hit. Isolated margin, up to 10x, and liquidation is kept far beyond the stop.
- Places the stop-loss, TP1 (half) and TP2 on Binance straight away, so they work even if your PC goes off.
- Moves the stop to entry when TP1 fills, or when price is 70% of the way to TP1.
- Closes early if the signal flips. Stops opening trades for the day after a 10% loss.
- Every 3 hours it retunes the stop and target sizes, keeping a new setting only if it also wins on recent data it was not tuned on.
- The window shows why each signal was taken or skipped.

## Setup (about 10 minutes)
1. **Install Node.js**: go to https://nodejs.org, download the **LTS** version (22 or newer) and install it with the default options.
2. **Download this folder**: open https://github.com/Chatur19005/market-signals, click **Code → Download ZIP**, unzip it, and open the `pc-trader` folder.
3. **Create a demo API key**: on https://demo.binance.com open **API Management → Create API**. Keep withdrawals off. Copy the API key and secret.
4. **Start it**
   - **Windows**: double-click `start-windows.bat`. The first time, Notepad opens `config.json`: paste the key and secret between the quotes, save and close Notepad.
   - **Mac**: right-click `start-mac.command` → **Open** (the first time Mac asks you to confirm). TextEdit opens `config.json`: paste the key and secret, save, go back to the black window and press Enter.
5. **Telegram (optional)**: put your bot token from @BotFather in `TELEGRAM_BOT_TOKEN`, send your bot any message, then start the program.

Keep the window open. To stop, close the window or press **Ctrl+C**. Open trades keep their stop and targets on Binance.

## Settings in config.json
| Setting | Meaning |
|---|---|
| `SYMBOLS` | Markets to trade, e.g. `["BTCUSDT","ETHUSDT"]` |
| `RISK_PCT` | % of the balance lost if a stop is hit (0.5 = half a percent) |
| `MAX_LEVERAGE` | Highest leverage it may use |
| `MAX_FEE_SHARE` | Skip trades where fees would eat more than this share of TP1 (0.5 = half) |
| `MIN_CHANCE` | Skip trades whose past success chance is below this (0.5 = 50%) |
| `DAILY_LOSS_LIMIT_PCT` | Stop opening trades for the day after losing this % |
| `SKIP_STRONG` | `true` skips "Strong" signals |
| `STRATEGY` | `pullback` (default): buy 1-minute dips inside a 15-minute uptrend, sell rallies in a downtrend. `signal`: the old 1-minute signal score |
| `LIMIT_ORDERS` | `true` (default): post-only limit entry and limit take-profits for lower fees; the stop is still a market stop |
| `ENTRY_WAIT_SEC` | seconds to wait for the entry limit order before cancelling it (default 60) |

Keep `config.json` private: it holds your demo key. Do not upload it anywhere.
