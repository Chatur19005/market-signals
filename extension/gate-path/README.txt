Trade Path for Gate (works with the market-signals bots)

Install (Chrome, about 1 minute):
1. Unzip this folder somewhere you will keep it (for example Documents\gate-path).
2. Open chrome://extensions and turn on "Developer mode" (top right).
3. Click "Load unpacked" and choose the gate-path folder.
4. Open a Gate futures page, for example https://www.gate.com/futures/USDT/ETH_USDT
   The "Trade path" panel appears on the right. Drag it by its title, hide it with the X.

What it shows:
- Your open position for that market, read from Gate's Positions panel (side, size, entry, TP/SL, leverage).
- A fan of 1,500 simulated price paths built from the last 3 days of real 5-minute moves, with the
  "typical path" (red line), the middle (dashed) and the 50% / 80% ranges.
- Odds that TP or SL is hit first and the usual time, money at TP and SL, and a warning when the SL loss is a large part
  of your margin balance or the leverage is very high.
- 15m and 1h trend and RSI.
- What your bots say about the same market: Bot 1 trades and learning trades (all its markets),
  Bot 2 ML (BTC), Bot 4 oil ML (BZ). Bot levels are drawn as purple dashed lines.

Safety: it only reads the page and public data (Gate public API, your bots' public state files on GitHub).
It never asks for keys or passwords and never clicks, places or changes orders.
The simulated paths have no up/down bias: they show how far price usually moves, not where it will go.
Not financial advice.
