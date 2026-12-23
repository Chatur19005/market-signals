#!/usr/bin/env python3
"""Bot 4: Brent oil (Gate BZ_USDT perpetual) machine-learning bot. Paper trades only, not financial advice.

Every cycle (every 15 minutes on GitHub Actions):
  1. Downloads Brent (BZ), WTI (CL), gold and BTC hourly candles from Gate (Brent and WTI exist there since 30 Apr 2026).
  2. When a new 1h Brent candle has closed: rebuilds 50 measurements (price action, playbook levels, report timing,
     Brent-WTI spread, gold and BTC mood), retrains long and short models on every finished past trade of Brent
     and WTI, and opens a paper trade when the better side is expected to make at least +0.30R after fees.
  3. Playbook rules: no new trades from Friday 18:00 UTC to Sunday 23:00 UTC, none within an hour of the EIA report,
     open trades closed at Friday 20:00 UTC, at most 2 losing trades a day.
  4. Manages the open trade with 5-minute candles: stop 1.5 ATR, TP1 1.5 ATR (half, stop to entry), TP2 3 ATR,
     closed after 36 hours.
  5. Once a day re-runs the walk-forward backtest (3 months and since 1 Aug, $100, 2.5% risk) for the web page.
Writes everything to oil.json; Telegram alerts for trades.
"""
import json, math, os, time, urllib.request
from datetime import datetime, timezone, timedelta

import numpy as np
import oil_core as oc

STATE_FILE = os.environ.get('OIL_STATE', 'oil/data/oil.json')
BOT_STATE_FILE = os.environ.get('BOT_STATE', 'oil/data/bot-state.json')
TG_TOKEN = os.environ.get('TELEGRAM_BOT_TOKEN', '').strip()
TG_CHAT = os.environ.get('TELEGRAM_CHAT_ID', '').strip()
TH = float(os.environ.get('OIL_THRESHOLD', '0.3'))
RISK_PCT = float(os.environ.get('OIL_RISK_PCT', '2.5'))
WALLET_START = float(os.environ.get('OIL_WALLET', '100'))
MAX_LEV, LEAF, DAILY_LOSSES, ENS = 20, 60, 2, 5   # ENS: average of 5 models (walk-forward: steadier and better in both test periods)
TZ = timezone(timedelta(minutes=int(os.environ.get('TZ_OFFSET_MIN', '330'))))
G = 'https://api.gateio.ws/api/v4'
H = oc.H
now_ms = int(time.time() * 1000)


def log(*a):
    print(*a, flush=True)


def get_json(url, timeout=20):
    req = urllib.request.Request(url, headers={'User-Agent': 'market-signals-oil-bot', 'Accept': 'application/json'})
    for k in range(4):
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read().decode())
        except Exception as ex:
            log('retry', k + 1, url[:80], ex)
            time.sleep(2 + 2 * k)
    raise RuntimeError('fetch failed: ' + url)


def gate(contract, interval='1h', since_ms=None):
    """Gate futures candles [t_ms, o, h, l, c, v], finished candles only."""
    sec = {'1h': 3600, '5m': 300}[interval]
    to, out = int(time.time()), {}
    floor = (since_ms // 1000) if since_ms else 0
    for _ in range(5):
        frm = max(floor, to - sec * 1999)
        j = get_json(f'{G}/futures/usdt/candlesticks?contract={contract}&interval={interval}&from={frm}&to={to}')
        if not isinstance(j, list) or not j:
            break
        for r in j:
            t = int(r['t']) * 1000
            out[t] = [t, float(r['o']), float(r['h']), float(r['l']), float(r['c']), float(r.get('sum') or r.get('v') or 0)]
        if frm <= floor:
            break
        to = frm - sec
        time.sleep(0.3)
    rows = [v for k, v in sorted(out.items()) if k + sec * 1000 <= now_ms]
    return np.array(rows, float) if rows else np.zeros((0, 6))


def local(ms):
    return datetime.fromtimestamp(ms / 1000, TZ).strftime('%a %d %b %H:%M')


def money(x):
    return ('-' if x < 0 else '') + '$' + format(abs(x), ',.2f')


def px(x):
    return format(x, ',.2f')


def tg_chat():
    if TG_CHAT:
        return TG_CHAT
    try:
        with open(BOT_STATE_FILE) as f:
            return json.load(f).get('tgChat') or ''
    except Exception:
        return ''


def notify(text):
    chat = tg_chat()
    if not (TG_TOKEN and chat):
        log('[Telegram off]', text.replace('\n', ' | '))
        return
    try:
        body = json.dumps({'chat_id': chat, 'text': text + '\n\nBot 4 (oil ML) paper trade, not financial advice.', 'disable_web_page_preview': True}).encode()
        req = urllib.request.Request(f'https://api.telegram.org/bot{TG_TOKEN}/sendMessage', data=body, headers={'Content-Type': 'application/json'})
        urllib.request.urlopen(req, timeout=20).read()
    except Exception as ex:
        log('Telegram failed:', ex)


def load_state():
    try:
        with open(STATE_FILE) as f:
            return json.load(f)
    except Exception:
        return {}


def slim_bt(r):
    keep = ['from', 'to', 'start', 'end', 'trades', 'wins', 'win', 'sumR', 'avgR', 'pf', 'maxDD', 'tp2', 'stops', 'longs', 'avgLev']
    o = {k: (float(r[k]) if isinstance(r[k], (np.floating,)) else r[k]) for k in keep}
    o['equity'] = [[int(a), float(b)] for a, b in r['equity']]
    o['list'] = [{k: (float(v) if isinstance(v, np.floating) else v) for k, v in x.items()} for x in r['list']][-120:]
    return o


def main():
    st = load_state()
    st.setdefault('wallet', {'start': WALLET_START, 'balance': WALLET_START, 'peak': WALLET_START})
    st.setdefault('open', None)
    st.setdefault('hist', [])
    st.setdefault('feed', [])
    st.setdefault('readings', [])
    st.setdefault('dayLoss', {})
    msgs = []

    def event(kind, text, **extra):
        st['feed'].insert(0, {'t': now_ms, 'kind': kind, 'text': text, **extra})
        st['feed'] = st['feed'][:250]
        log(f'[{kind}] {text}')

    bz = gate('BZ_USDT')
    if len(bz) < 1500:
        event('info', 'Not enough Brent history yet.')
        return save(st, msgs)
    try:
        tk = get_json(f'{G}/futures/usdt/tickers?contract=BZ_USDT')[0]
        price = float(tk['last'])
        st['ticker'] = {'p': price, 'chg': float(tk.get('change_percentage') or 0), 'fund': float(tk.get('funding_rate') or 0), 't': now_ms}
    except Exception as ex:
        log('ticker failed', ex)
        price = float(bz[-1, 4])
    st['price'] = {'t': now_ms, 'p': price}

    # 1) manage the open trade on 5-minute candles
    t = st['open']
    if t:
        fine = gate('BZ_USDT', '5m', t['last'])
        out = None
        cut = oc.friday_cut(t['opened'])
        for b in fine:
            bt_, bh, bl, bc = b[0], b[2], b[3], b[4]
            if bt_ < t['last']:
                continue
            t['last'] = int(bt_ + 300_000)
            d = t['side']
            if (bl <= t['sl']) if d > 0 else (bh >= t['sl']):
                out = ('TP1, then stop at entry' if t['tp1Hit'] else 'Stop-loss', t['sl']); break
            if not t['tp1Hit'] and ((bh >= t['tp1']) if d > 0 else (bl <= t['tp1'])):
                t['tp1Hit'], t['sl'] = True, t['entry']
                event('tp1', f"TP1 hit at {px(t['tp1'])}: half closed, stop moved to entry {px(t['entry'])}")
                msgs.append(f"🛢🎯 OIL {'LONG' if d > 0 else 'SHORT'}: TP1 hit at {px(t['tp1'])}. Half closed, stop moved to entry.")
            if (bh >= t['tp2']) if d > 0 else (bl <= t['tp2']):
                out = ('TP2', t['tp2']); break
            if bt_ + 300_000 >= cut:
                out = ('Friday close (no weekend holding)', bc); break
        if not out and now_ms - t['opened'] >= oc.MAX_BARS * H:
            out = (f'Time limit ({oc.MAX_BARS}h)', price)
        if out:
            why, xp = out
            r0 = abs(t['entry'] - t['sl0'])
            rr = lambda x: t['side'] * (x - t['entry']) / r0
            R = 0.5 * rr(t['tp1']) + 0.5 * rr(xp) if t['tp1Hit'] else rr(xp)
            fee = t['notional'] * oc.FEE_PCT / 100
            pnl = R * t['risk'] - fee
            W = st['wallet']
            W['balance'] = round(W['balance'] + pnl, 4)
            W['peak'] = max(W['peak'], W['balance'])
            netR = R - fee / t['risk']
            st['hist'].insert(0, {**t, 'exit': xp, 'closed': now_ms, 'why': why, 'R': round(netR, 3), 'pnl': round(pnl, 4)})
            st['hist'] = st['hist'][:300]
            st['open'] = None
            if pnl < 0:
                k = str(now_ms // 86400_000)
                st['dayLoss'][k] = st['dayLoss'].get(k, 0) + 1
            icon = '✅' if pnl > 0 else ('➖' if abs(pnl) < 0.01 else '❌')
            event('close', f"{'Long' if t['side'] > 0 else 'Short'} closed: {why} at {px(xp)} · {netR:+.2f}R · {money(pnl)} → wallet {money(W['balance'])}", pnl=round(pnl, 4))
            msgs.append(f"🛢{icon} OIL {'LONG' if t['side'] > 0 else 'SHORT'} closed: {why}\nEntry {px(t['entry'])} → exit {px(xp)}\n"
                        f"Result {netR:+.2f}R · {money(pnl)} (fee {money(fee)})\n💼 Oil wallet: {money(W['balance'])}")

    # upcoming reports for the page
    eia, api, bh = oc.events_around(now_ms + 5 * 86400_000)
    st['events'] = {'eia': next((e for e in eia if e > now_ms - 3 * H), None), 'api': next((e for e in api if e > now_ms - 3 * H), None),
                    'bh': next((e for e in bh if e > now_ms - 3 * H), None), 'fridayCut': oc.friday_cut(now_ms)}

    last_t = int(bz[-1, 0])
    need_bt = now_ms - st.get('btAt', 0) > 20 * H or not st.get('backtest') or st['backtest'].get('ens') != ENS
    if st.get('lastEval') == last_t and not need_bt:
        return save(st, msgs)

    cl, xau, btc = gate('CL_USDT'), gate('XAU_USDT', since_ms=int(bz[0, 0]) - 400 * H), gate('BTC_USDT', since_ms=int(bz[0, 0]) - 400 * H)
    t0 = time.time()
    D = oc.build(bz, cl, xau, btc)
    DC = oc.build(cl, bz, xau, btc) if len(cl) > 1500 else None

    # 2) a new Brent candle closed: retrain and read it
    if st.get('lastEval') != last_t:
        st['lastEval'] = last_t
        ce = last_t + H
        Xt, Lt, St_ = oc.train_set(D, ce, DC)
        mL, mS = oc.fit_ens(Xt, Lt, St_, LEAF, ENS)
        pL, pS, why = oc.explain(mL, mS, Xt, D['X'][-1:])
        secs = round(time.time() - t0, 1)
        atr = float(D['atr'][-1])
        best = 1 if pL >= pS else -1
        exp = max(pL, pS)
        block = oc.entry_block(now_ms)
        dl = st['dayLoss'].get(str(now_ms // 86400_000), 0)
        sz = oc.size_trade(st['wallet']['balance'], price, oc.STOP_ATR * atr, RISK_PCT, MAX_LEV)
        if st['open']:
            decision = 'holding the open trade'
        elif block:
            decision = 'wait: ' + block
        elif dl >= DAILY_LOSSES:
            decision = f'wait: {dl} losing trades today (daily limit)'
        elif exp >= TH:
            decision = 'open ' + ('LONG' if best > 0 else 'SHORT')
        else:
            decision = 'wait'
        reading = {'t': ce, 'pL': round(pL, 3), 'pS': round(pS, 3), 'close': float(bz[-1, 4]), 'atr': round(atr, 3), 'train': int(len(Lt)), 'secs': secs, 'decision': decision}
        st['read'] = reading
        st['readings'] = ([reading] + st['readings'])[:96]
        st['explain'] = {**why, 'calc': {'price': price, 'atr': round(atr, 3), 'stopDist': round(oc.STOP_ATR * atr, 3), 'stopPct': round(sz['stopPct'], 3),
                         'balance': round(st['wallet']['balance'], 2), 'riskPct': RISK_PCT, 'risk': round(sz['risk'], 2), 'size': round(sz['notional'], 2),
                         'lev': sz['lev'], 'margin': round(sz['margin'], 2), 'liqPct': round(sz['liqPct'], 1), 'feeR': round(oc.FEE_PCT / sz['stopPct'], 3),
                         'th': TH, 'trainRows': int(len(Lt)), 'candles': int(len(bz)), 'secs': secs}}
        st['model'] = {'trainedAt': now_ms, 'features': len(oc.NAMES), 'threshold': TH, 'models': ENS}
        event('check', f"1h candle closed at {px(reading['close'])}. Retrained 5 models on {len(Lt):,} past Brent+WTI trades in {secs}s. "
                       f"Expected: long {pL:+.2f}R, short {pS:+.2f}R (needs {TH:+.2f}R) → {decision}.", pL=round(pL, 3), pS=round(pS, 3))
        if decision.startswith('open'):
            side, sd = best, oc.STOP_ATR * atr
            tr = {'side': side, 'entry': price, 'sl': price - side * sd, 'sl0': price - side * sd, 'tp1': price + side * oc.TP1_ATR * atr,
                  'tp2': price + side * oc.TP2_ATR * atr, 'tp1Hit': False, 'opened': now_ms, 'last': now_ms, 'exp': round(exp, 3),
                  'risk': round(sz['risk'], 4), 'notional': round(sz['notional'], 2), 'lev': sz['lev'], 'margin': round(sz['margin'], 2),
                  'qty': round(sz['notional'] / price, 2), 'candle': ce}
            st['open'] = tr
            event('open', f"Opened {'LONG' if side > 0 else 'SHORT'} at {px(price)} · stop {px(tr['sl'])} · TP1 {px(tr['tp1'])} · TP2 {px(tr['tp2'])} · risk {money(sz['risk'])} ({sz['lev']}x)", side=side)
            top = sorted(why['feats'], key=lambda f: -abs(f['eL'] if side > 0 else f['eS']))[:3]
            msgs.append(f"🛢 BOT 4 (OIL ML) NEW TRADE: Brent BZ {'🟢 LONG' if side > 0 else '🔴 SHORT'}\n"
                        f"Model expects {exp:+.2f}R after fees (long {pL:+.2f}R / short {pS:+.2f}R)\n"
                        f"Entry {px(price)}\nStop {px(tr['sl'])} ({-sz['stopPct'] if side > 0 else sz['stopPct']:+.2f}%)\n"
                        f"TP1 {px(tr['tp1'])} (half, then stop to entry)\nTP2 {px(tr['tp2'])} · Risk:Reward 1:2\n"
                        f"Main reasons: " + ', '.join(f['name'] for f in top) + "\n"
                        f"Closes by Friday 20:00 UTC or after {oc.MAX_BARS}h.\n"
                        f"💼 Oil wallet {money(st['wallet']['balance'])}: {sz['lev']}x, size {money(sz['notional'])} ({tr['qty']} bbl), "
                        f"margin {money(sz['margin'])}, loses {money(sz['risk'])} ({RISK_PCT:g}%) if stopped")

    # 3) daily walk-forward backtest for the page (same code as the live bot)
    if need_bt:
        t1 = time.time()
        ms3 = now_ms - 91 * 86400_000
        b3 = oc.backtest(D, ms3, th=TH, leaf=LEAF, risk_pct=RISK_PCT, wallet=100.0, extra=DC, ens=ENS)
        bA = oc.backtest(D, int(datetime(2026, 8, 1, tzinfo=timezone.utc).timestamp() * 1000), th=TH, leaf=LEAF, risk_pct=RISK_PCT, wallet=100.0, extra=DC, ens=ENS)
        rule = oc.backtest(D, ms3, risk_pct=RISK_PCT, wallet=100.0, rule=oc.sweep_rule)
        st['backtest'] = {'m3': slim_bt(b3), 'aug': slim_bt(bA), 'rule3': {k: v for k, v in slim_bt(rule).items() if k != 'list'},
                          'secs': round(time.time() - t1, 1), 'at': now_ms, 'ens': ENS,
                          'note': 'Walk-forward, average of 5 models: retrained every week only on trades that had already finished; every trade is on data the model had not seen. '
                                  'Fees 0.15% (Gate taker, both sides), stop-first when a candle touches both stop and target. Brent contract only exists since 30 Apr 2026, so this is a short test.'}
        st['btAt'] = now_ms
        event('backtest', f"Backtest refreshed: last 3 months {b3['trades']} trades, {b3['win']}% in profit, $100 → {money(b3['end'])} (worst drop {b3['maxDD']}%).")

    if not st.get('welcomed'):
        st['welcomed'] = True
        msgs.insert(0, "🛢 Bot 4 (Brent oil ML) is live.\nIt retrains on Brent and WTI hourly candles every hour and paper-trades Gate BZ_USDT only when it expects at least "
                       f"+{TH:.2f}R after fees. No weekend holding, no new trades around the EIA report, max 2 losses a day.\n"
                       f"Paper wallet {money(st['wallet']['balance'])}, risk {RISK_PCT:g}% per trade.")
    save(st, msgs)


def save(st, msgs):
    for m in msgs:
        notify(m)
        time.sleep(1)
    W = st['wallet']
    closed = st['hist']
    st['stats'] = {'trades': len(closed), 'wins': sum(1 for h in closed if h.get('pnl', 0) > 0), 'R': round(sum(h.get('R', 0) for h in closed), 2),
                   'drop': round((W['peak'] - W['balance']) / W['peak'] * 100, 1) if W.get('peak') else 0}
    st['settings'] = {'threshold': TH, 'riskPct': RISK_PCT, 'feePct': oc.FEE_PCT, 'maxLev': MAX_LEV, 'dailyLosses': DAILY_LOSSES,
                      'stopATR': oc.STOP_ATR, 'tp1ATR': oc.TP1_ATR, 'tp2ATR': oc.TP2_ATR, 'maxHours': oc.MAX_BARS, 'cycleMin': 15}
    cutoff = str(now_ms // 86400_000 - 7)
    st['dayLoss'] = {k: v for k, v in st.get('dayLoss', {}).items() if k >= cutoff}
    st['updated'] = now_ms
    os.makedirs(os.path.dirname(STATE_FILE) or '.', exist_ok=True)
    with open(STATE_FILE, 'w') as f:
        json.dump(st, f, separators=(',', ':'))
    log('Saved', STATE_FILE)


if __name__ == '__main__':
    main()
