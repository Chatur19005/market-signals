#!/usr/bin/env python3
"""Bot 5: meta machine-learning bot with LIMIT orders. Paper trades only, not financial advice.

Every cycle (15 minutes, GitHub Actions):
  * Once a day it re-learns everything (auto-learning): rebuilds 7 markets x ~14 months of hourly candles, recomputes
    Bot 1's score and filters for every candle, runs the Bot 2-style base models walk-forward, trains Bot 5 on the
    results of limit orders, and re-runs the walk-forward backtest for the web page.
  * On each new 1h candle it asks Bot 5 for every free market and places a paper LIMIT order 0.5 ATR better than the
    close when the better side is expected to make at least +TH R after fees (orders that don't fill count as 0).
  * Orders live 3 hours; fills and exits are checked on 5-minute candles. Max 3 orders/trades at a time, one per market.
"""
import json, os, pickle, time, urllib.request
from datetime import datetime, timezone, timedelta
import numpy as np
import meta_core as mc
import oil_core as oc
import oil_bot as ob

STATE_FILE = os.environ.get('META_STATE', 'meta/data/meta.json')
BOT_STATE_FILE = os.environ.get('BOT_STATE', 'meta/data/bot-state.json')
CACHE = os.path.join(os.environ.get('RUNNER_TEMP', '/tmp'), 'meta_models.pkl')
TG_TOKEN = os.environ.get('TELEGRAM_BOT_TOKEN', '').strip()
TH = float(os.environ.get('META_THRESHOLD', '0.15'))
RISK_PCT = float(os.environ.get('META_RISK_PCT', '2.5'))
WALLET_START = float(os.environ.get('META_WALLET', '100'))
MAX_OPEN, MAX_LEV, ENS, LEAF = 3, 20, 3, 200
TZ = timezone(timedelta(minutes=int(os.environ.get('TZ_OFFSET_MIN', '330'))))
H = mc.H
now_ms = int(time.time() * 1000)
log = ob.log
ob.BOT_STATE_FILE = BOT_STATE_FILE


def px(x):
    return format(x, ',.2f') if x >= 10 else format(x, ',.4f')


def money(x):
    return ('-' if x < 0 else '') + '$' + format(abs(x), ',.2f')


def notify(text):
    chat = ob.tg_chat()
    if not (TG_TOKEN and chat):
        log('[Telegram off]', text.replace('\n', ' | '))
        return
    try:
        body = json.dumps({'chat_id': chat, 'text': text + '\n\nBot 5 paper trade, not financial advice.', 'disable_web_page_preview': True}).encode()
        req = urllib.request.Request(f'https://api.telegram.org/bot{TG_TOKEN}/sendMessage', data=body, headers={'Content-Type': 'application/json'})
        urllib.request.urlopen(req, timeout=20).read()
    except Exception as ex:
        log('Telegram failed:', ex)


def tm(ms):
    return datetime.fromtimestamp(ms / 1000, TZ).strftime('%a %H:%M')


def relearn(raw, st):
    """Daily auto-learning: walk-forward base + meta, final models, backtest."""
    t0 = time.time()
    # long history: Coinbase hourly candles since 2019 for the crypto markets (cached for the rest of this run), Gate for gold/oil
    hist = dict(raw)
    for k in mc.CB:
        try:
            h = mc.coinbase_hist(k, int(datetime(2019, 1, 1, tzinfo=timezone.utc).timestamp() * 1000), now_ms, os.environ.get('RUNNER_TEMP', '/tmp'), log)
            if len(h) > len(raw.get(k, [])):
                hist[k] = h
        except Exception as ex:
            log('Coinbase history failed for', k, ex)
    ds = [mc.build(hist[k], k, hist['BTC']) for k in mc.MARKETS if len(hist.get(k, [])) > 1500]
    T = mc.stack(ds)
    first = int(T['t'][0])
    span = int(T['t'][-1]) - first
    base_from = first + min(365 * 86400_000, int(span * 0.3))
    meta_from = base_from + min(180 * 86400_000, int(span * 0.2))
    bp, q, XM = mc.walk_forward(T, base_from, meta_from, step_days=60 if span > 3 * 365 * 86400_000 else 14, ens=1, leaf=LEAF, log=log)
    okb = (T['emL'] <= now_ms) & (T['emS'] <= now_ms)
    bL, bS = mc.fit(T['X'][okb], T['mL'][okb], T['mS'][okb], LEAF, ENS)
    okm = (T['elL'] <= now_ms) & (T['elS'] <= now_ms) & ~np.isnan(bp[:, 0])
    qL, qS = mc.fit(XM[okm], T['lL'][okm], T['lS'][okm], LEAF, ENS)
    med = np.median(XM[okm], axis=0)
    with open(CACHE, 'wb') as f:
        pickle.dump({'at': now_ms, 'b': (bL, bS), 'q': (qL, qS), 'med': med, 'Xref': XM[okm][-20000:], 'rows': int(okm.sum())}, f)
    bt = {}
    for name, s in (('y1', now_ms - 365 * 86400_000), ('m3', now_ms - 91 * 86400_000), ('d30', now_ms - 30 * 86400_000)):
        r = mc.simulate(T, q, ds, max(s, meta_from), th=TH, risk_pct=RISK_PCT)
        r['list'] = r['list'][-150:]
        bt[name] = r
    full = mc.simulate(T, q, ds, meta_from, th=TH, risk_pct=RISK_PCT)
    years = {}
    for x in full['list']:
        if x['filled']:
            y = datetime.fromtimestamp(x['t'] / 1000, timezone.utc).year
            a = years.setdefault(y, [0, 0, 0.0])
            a[0] += 1; a[1] += x['R'] > 0; a[2] += x['R']
    bt['years'] = {str(y): {'trades': a[0], 'win': round(a[1] / a[0] * 100, 1), 'R': round(a[2], 1)} for y, a in sorted(years.items())}
    bt['allR'] = {'trades': full['filled'], 'win': full['win'], 'R': full['sumR'], 'avgR': full['avgR'], 'pf': full['pf'], 'byMarket': full['byMarket']}
    rb = mc.simulate(T, bp, ds, max(now_ms - 91 * 86400_000, meta_from), th=0.3, risk_pct=RISK_PCT, mode='market')
    st['backtest'] = {**bt, 'baseM3': {k: v for k, v in rb.items() if k not in ('list', 'equity')}, 'at': now_ms, 'secs': round(time.time() - t0),
                      'rows': int(len(T['t'])), 'trainRows': int(okm.sum()), 'from': meta_from, 'th': TH,
                      'note': 'Walk-forward: every two months the models were retrained only on trades that had already finished, '
                              'so each test order was decided by a model that had not seen its result. Limit orders: maker fee 0.02%, '
                              'stop and time exits taker 0.075%; a candle touching both stop and target counts as a stop; orders that '
                              'did not fill count as nothing.'}
    st['learned'] = {'at': now_ms, 'rows': int(len(T['t'])), 'trainRows': int(okm.sum()), 'secs': round(time.time() - t0),
                     'markets': {d['key']: int(d['rows']) for d in ds}}
    a, y1 = bt['allR'], bt['y1']
    st.setdefault('feed', []).insert(0, {'t': now_ms, 'kind': 'learn', 'text': f"Re-learned from {len(T['t']):,} candles across {len(ds)} markets in {round(time.time()-t0)}s. "
                                         f"Backtest since {datetime.fromtimestamp(meta_from/1000, timezone.utc):%b %Y}: {a['trades']} trades, {a['win']}% in profit, {a['R']:+.0f}R. "
                                         f"Last 12 months: $100 → {money(y1['end'])}."})
    log('relearn done in', round(time.time() - t0), 's')


def explain(models, x, med):
    (bL, bS), (qL, qS) = models['b'], models['q']
    pL, pS = float(qL.predict(x)[0]), float(qS.predict(x)[0])
    probe = np.repeat(x, len(mc.META), axis=0)
    probe[np.arange(len(mc.META)), np.arange(len(mc.META))] = med
    eL, eS = pL - qL.predict(probe), pS - qS.predict(probe)
    ref = models['Xref']
    feats = [{'k': k, 'name': mc.LABELS.get(k, k), 'v': round(float(x[0, i]), 3), 'pct': round(float((ref[:, i] < x[0, i]).mean() * 100)),
              'eL': round(float(eL[i]), 3), 'eS': round(float(eS[i]), 3)} for i, k in enumerate(mc.META)]
    return pL, pS, feats


def main():
    try:
        with open(STATE_FILE) as f:
            st = json.load(f)
    except Exception:
        st = {}
    st.setdefault('wallet', {'start': WALLET_START, 'balance': WALLET_START, 'peak': WALLET_START})
    st.setdefault('orders', {})      # market -> pending limit order
    st.setdefault('open', {})        # market -> filled trade
    st.setdefault('hist', [])
    st.setdefault('feed', [])
    st.setdefault('reads', {})
    st.setdefault('lastEval', 0)
    msgs = []

    def event(kind, text, **kw):
        st['feed'].insert(0, {'t': now_ms, 'kind': kind, 'text': text, **kw})
        st['feed'] = st['feed'][:250]
        log(f'[{kind}] {text}')

    # 1) pending orders and open trades, on 5-minute candles
    for k in list(st['orders'].keys()) + list(st['open'].keys()):
        o = st['orders'].get(k) or st['open'].get(k)
        if not o:
            continue
        fine = ob.gate(mc.MARKETS[k], '5m', o['last'])
        price = float(fine[-1, 4]) if len(fine) else None
        for b in fine:
            bt_, bh, bl, bc = int(b[0]), b[2], b[3], b[4]
            if bt_ < o['last']:
                continue
            o['last'] = bt_ + 300_000
            d = o['side']
            if k in st['orders']:
                if bt_ >= o['expires']:
                    break
                if (bl <= o['limit']) if d > 0 else (bh >= o['limit']):
                    o['filledAt'] = bt_ + 300_000
                    st['open'][k] = o
                    del st['orders'][k]
                    event('fill', f"{k} limit {'buy' if d > 0 else 'sell'} filled at {px(o['limit'])}", mk=k)
                    msgs.append(f"🤝 BOT 5 {k}: limit {'BUY' if d > 0 else 'SELL'} filled at {px(o['limit'])}\nStop {px(o['sl'])} · TP1 {px(o['tp1'])} · TP2 {px(o['tp2'])}")
                    if (bl <= o['sl']) if d > 0 else (bh >= o['sl']):
                        close(st, k, o, o['sl'], 'Stop-loss (same 5m candle)', event, msgs)
                        break
                    continue
            else:
                if (bl <= o['sl']) if d > 0 else (bh >= o['sl']):
                    close(st, k, o, o['sl'], 'TP1, then stop at entry' if o['tp1Hit'] else 'Stop-loss', event, msgs); break
                if not o['tp1Hit'] and ((bh >= o['tp1']) if d > 0 else (bl <= o['tp1'])):
                    o['tp1Hit'], o['sl'] = True, o['limit']
                    event('tp1', f"{k} TP1 hit at {px(o['tp1'])}: half closed, stop moved to entry", mk=k)
                    msgs.append(f"🎯 BOT 5 {k}: TP1 hit at {px(o['tp1'])}. Half closed, stop moved to entry.")
                if (bh >= o['tp2']) if d > 0 else (bl <= o['tp2']):
                    close(st, k, o, o['tp2'], 'TP2', event, msgs); break
                if o.get('cut') and bt_ + 300_000 >= o['cut']:
                    close(st, k, o, bc, 'Weekly close (no weekend holding)', event, msgs); break
                if bt_ + 300_000 - o['filledAt'] >= mc.HOLD * H:
                    close(st, k, o, bc, f'Time limit ({mc.HOLD}h)', event, msgs); break
        if k in st['orders'] and now_ms >= st['orders'][k]['expires']:
            o = st['orders'].pop(k)
            event('expire', f"{k} limit {'buy' if o['side'] > 0 else 'sell'} at {px(o['limit'])} not filled in {mc.WAIT}h, cancelled", mk=k)
            st['hist'].insert(0, {**o, 'closed': now_ms, 'why': 'not filled', 'R': 0, 'pnl': 0})

    # 2) data + daily re-learning
    btc = ob.gate('BTC_USDT')
    last_t = int(btc[-1, 0]) if len(btc) else 0
    need_learn = True
    models = None
    if os.path.exists(CACHE):
        with open(CACHE, 'rb') as f:
            models = pickle.load(f)
        need_learn = now_ms - models['at'] > 24 * H
    if st.get('lastEval') == last_t and not need_learn:
        return save(st, msgs)
    raw = {'BTC': btc}
    for k, c in mc.MARKETS.items():
        if k != 'BTC':
            raw[k] = ob.gate(c)
    if need_learn:
        relearn(raw, st)
        with open(CACHE, 'rb') as f:
            models = pickle.load(f)

    # 3) new candle: read every market and place limit orders
    if st.get('lastEval') != last_t:
        st['lastEval'] = last_t
        busy = len(st['orders']) + len(st['open'])
        cands = []
        for k in mc.MARKETS:
            b = raw.get(k)
            if b is None or len(b) < 400:
                continue
            d = mc.build(b[-700:], k, raw['BTC'][-900:])
            x0 = d['X'][-1:]
            bL, bS = models['b']
            bp = np.array([[float(bL.predict(x0)[0]), float(bS.predict(x0)[0])]])
            x = np.column_stack([x0, bp])
            pL, pS, feats = explain(models, x, models['med'])
            ce = int(b[-1, 0]) + H
            price, atr = float(b[-1, 4]), float(d['atr'][-1])
            f = dict(zip(mc.META, x[0]))
            reason = ''
            if k in st['orders'] or k in st['open']:
                reason = 'already has an order or trade'
            elif not mc.entry_ok(k, ce):
                reason = oc.entry_block(ce)
            elif max(pL, pS) < TH:
                reason = f'below +{TH:.2f}R'
            st['reads'][k] = {'t': ce, 'pL': round(pL, 3), 'pS': round(pS, 3), 'price': price, 'atr': round(atr, 6), 'b1': int(f['b1score']),
                              'bpL': round(f['bpL'], 3), 'bpS': round(f['bpS'], 3), 'decision': reason or 'place order',
                              'top': sorted(feats, key=lambda z: -abs(z['eL'] if pL >= pS else z['eS']))[:6]}
            if not reason:
                cands.append((max(pL, pS), k, 1 if pL >= pS else -1, price, atr, ce, f))
        for exp, k, side, price, atr, ce, f in sorted(cands, reverse=True):
            if busy >= MAX_OPEN:
                st['reads'][k]['decision'] = 'max 3 orders/trades open'
                continue
            limit = price - side * mc.OFFSET * atr
            sz = oc.size_trade(st['wallet']['balance'], limit, mc.STOP * atr, RISK_PCT, MAX_LEV)
            o = {'mk': k, 'side': side, 'limit': limit, 'sl': limit - side * mc.STOP * atr, 'sl0': limit - side * mc.STOP * atr,
                 'tp1': limit + side * mc.TP1 * atr, 'tp2': limit + side * mc.TP2 * atr, 'tp1Hit': False, 'placed': now_ms, 'last': ce,
                 'expires': ce + mc.WAIT * H, 'exp': round(exp, 3), 'risk': round(sz['risk'], 4), 'notional': round(sz['notional'], 2),
                 'lev': sz['lev'], 'margin': round(sz['margin'], 2), 'qty': sz['notional'] / limit, 'b1': int(f['b1score']),
                 'bpL': round(f['bpL'], 3), 'bpS': round(f['bpS'], 3), 'cut': oc.friday_cut(ce) if mc.CLS.get(k) else None}
            st['orders'][k] = o
            busy += 1
            st['reads'][k]['decision'] = 'limit order placed'
            event('order', f"{k} limit {'BUY' if side > 0 else 'SELL'} at {px(limit)} (now {px(price)}), valid until {tm(o['expires'])} · expects {exp:+.2f}R", mk=k)
            b1t = 'buy' if f['b1score'] >= 2 else 'sell' if f['b1score'] <= -2 else 'neutral'
            msgs.append(f"🧠 BOT 5 (learns from all bots) {k} LIMIT {'BUY 🟢' if side > 0 else 'SELL 🔴'}\n"
                        f"Limit {px(limit)} (now {px(price)}), valid until {tm(o['expires'])} (cancelled if not filled)\n"
                        f"Stop {px(o['sl'])} · TP1 {px(o['tp1'])} (half, then stop to entry) · TP2 {px(o['tp2'])}\n"
                        f"Expects {exp:+.2f}R after fees, counting the chance it doesn't fill\n"
                        f"Bot 1 score {int(f['b1score']):+d} ({b1t}) · ML long {f['bpL']:+.2f}R / short {f['bpS']:+.2f}R\n"
                        f"💼 Bot 5 wallet {money(st['wallet']['balance'])}: {sz['lev']}x, size {money(sz['notional'])}, loses {money(sz['risk'])} ({RISK_PCT:g}%) if stopped")
        event('check', f"1h candle closed: read {len(st['reads'])} markets, {len(st['orders'])} orders waiting, {len(st['open'])} trades open.")

    if not st.get('welcomed'):
        st['welcomed'] = True
        msgs.insert(0, "🧠 Bot 5 is live: a machine-learning bot that learns from Bot 1's signals and Bot 2-style ML, and trades with LIMIT orders on "
                       "BTC, ETH, SOL, LINK, ADA, gold and Brent. It re-learns every day.\n"
                       f"Paper wallet {money(st['wallet']['balance'])}, risk {RISK_PCT:g}% per trade, max 3 at a time.")
    save(st, msgs)


def close(st, k, o, xp, why, event, msgs):
    r0 = abs(o['limit'] - o['sl0'])
    rr = lambda x: o['side'] * (x - o['limit']) / r0
    R = 0.5 * rr(o['tp1']) + 0.5 * rr(xp) if o['tp1Hit'] else rr(xp)
    fee_pct = mc.MAKER + (mc.MAKER if why == 'TP2' else (0.5 * mc.MAKER + 0.5 * mc.TAKER) if o['tp1Hit'] else mc.TAKER)
    fee = o['notional'] * fee_pct / 100
    pnl = R * o['risk'] - fee
    W = st['wallet']
    W['balance'] = round(W['balance'] + pnl, 4)
    W['peak'] = max(W['peak'], W['balance'])
    netR = pnl / o['risk'] if o['risk'] else 0
    st['hist'].insert(0, {**o, 'exit': xp, 'closed': now_ms, 'why': why, 'R': round(netR, 3), 'pnl': round(pnl, 4)})
    st['hist'] = st['hist'][:300]
    st['open'].pop(k, None)
    icon = '✅' if pnl > 0 else ('➖' if abs(pnl) < 0.01 else '❌')
    event('close', f"{k} {'long' if o['side'] > 0 else 'short'} closed: {why} at {px(xp)} · {netR:+.2f}R · {money(pnl)} → wallet {money(W['balance'])}", mk=k, pnl=round(pnl, 4))
    msgs.append(f"{icon} BOT 5 {k} {'LONG' if o['side'] > 0 else 'SHORT'} closed: {why}\nEntry {px(o['limit'])} → exit {px(xp)}\n"
                f"Result {netR:+.2f}R · {money(pnl)} (fees {money(fee)})\n💼 Bot 5 wallet: {money(W['balance'])}")


def save(st, msgs):
    for m in msgs:
        notify(m)
        time.sleep(1)
    W = st['wallet']
    closed = [h for h in st['hist'] if h.get('why') != 'not filled']
    st['stats'] = {'trades': len(closed), 'wins': sum(1 for h in closed if h.get('pnl', 0) > 0), 'R': round(sum(h.get('R', 0) for h in closed), 2),
                   'unfilled': sum(1 for h in st['hist'] if h.get('why') == 'not filled')}
    st['settings'] = {'threshold': TH, 'riskPct': RISK_PCT, 'maxOpen': MAX_OPEN, 'maxLev': MAX_LEV, 'offsetATR': mc.OFFSET, 'waitH': mc.WAIT,
                      'stopATR': mc.STOP, 'tp1ATR': mc.TP1, 'tp2ATR': mc.TP2, 'holdH': mc.HOLD, 'maker': mc.MAKER, 'taker': mc.TAKER,
                      'markets': list(mc.MARKETS), 'models': ENS}
    st['updated'] = now_ms
    os.makedirs(os.path.dirname(STATE_FILE) or '.', exist_ok=True)
    with open(STATE_FILE, 'w') as f:
        json.dump(st, f, separators=(',', ':'), default=float)
    log('Saved', STATE_FILE)


if __name__ == '__main__':
    main()
