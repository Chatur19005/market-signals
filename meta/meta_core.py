"""Bot 5 core: a machine-learning "meta" bot that learns from the other bots and trades with LIMIT orders.

Two layers, both walk-forward (every prediction made by a model that had never seen that candle's result):
  1. Base layer (what the other bots know): Bot 1's indicator score and safety filters, recomputed for every past candle,
     plus Bot 2-style ML: long/short models predicting the result of a market-order trade.
  2. Meta layer (Bot 5): takes everything above (including the base models' predictions) and predicts the result of a
     LIMIT order placed 0.5 ATR better than the close, valid for 3 hours: filled or not, and how it ends.
Limit orders pay maker fees (0.02%) instead of taker fees (0.075%), and get a better entry when they fill.
Gold and Brent follow Bot 4's rules: no weekend holding, nothing new near the weekly close or the EIA report.
Markets (Gate USDT perpetuals): BTC, ETH, SOL, LINK, ADA, XAU, BZ. All pooled, so the model learns from ~60,000 candles.
"""
import math
import os
import sys
from datetime import datetime, timezone

import numpy as np

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'oil'))
import oil_core as oc  # noqa: E402  (indicators, calendar rules, model builder)

H = 3600_000
MARKETS = {'BTC': 'BTC_USDT', 'ETH': 'ETH_USDT', 'SOL': 'SOL_USDT', 'LINK': 'LINK_USDT', 'ADA': 'ADA_USDT', 'XAU': 'XAU_USDT', 'BZ': 'BZ_USDT'}
CLS = {'XAU': 1, 'BZ': 2}                       # 0 = crypto (24/7), 1 = gold, 2 = oil
STOP, TP1, TP2, HOLD = 1.5, 1.5, 3.0, 36        # ATR multiples, hours
OFFSET, WAIT = 0.5, 3                           # limit order: 0.5 ATR better than the close, valid 3 hours
MAKER, TAKER = 0.02, 0.075                      # fee % per side
START = 210

BASE = ['r1', 'r3', 'r6', 'r12', 'r24', 'r48', 'rsi14', 'rsi6', 'macdh', 'd20', 'd50', 'd200', 's20', 'atrp', 'atrRatio', 'bbPos', 'bbW',
        'adx', 'er20', 'vr1', 'vr5', 'wickU', 'wickD', 'body', 'hour', 'dow',
        'b1score', 'b1dir', 'b1weak', 'b1chop', 'b1spike', 'b1trend4h', 'cls', 'hWE', 'btc6', 'btc24']
META = BASE + ['bpL', 'bpS']
LABELS = {'b1score': 'Bot 1 score', 'b1dir': 'Bot 1 signal', 'b1weak': 'Bot 1: weak trend (ADX<20)', 'b1chop': 'Bot 1: choppy market',
          'b1spike': 'Bot 1: volume spike', 'b1trend4h': '4h trend (Bot 1 agree rule)', 'bpL': 'Bot 2-style ML: long', 'bpS': 'Bot 2-style ML: short',
          'cls': 'Market type', 'hWE': 'Hours to weekly close', 'btc6': 'BTC move 6h (%)', 'btc24': 'BTC move 24h (%)'}
for k, v in oc.LABELS.items():
    LABELS.setdefault(k, v)


def bot1(c, o, v, e20, e50, e200, hist, R14, up, lo):
    """Bot 1's score (-8..+8) for every candle, same rules as bot/signal-bot.mjs analyze()."""
    n = len(c)
    s = np.zeros(n)
    s += np.where(c > e200, 1, -1)
    s += np.where(e20 > e50, 1, -1)
    s += np.where(R14 < 30, 2, np.where(R14 > 70, -2, np.where(R14 >= 50, 1, -1)))
    mv = np.where(hist > 0, 1, -1).astype(float)
    for i in range(3, n):
        for j in (i - 2, i - 1, i):
            if hist[j - 1] <= 0 < hist[j]:
                mv[i] = 2
            if hist[j - 1] >= 0 > hist[j]:
                mv[i] = -2
    s += mv
    s += np.where(c < lo, 1, np.where(c > up, -1, 0))
    vavg = np.concatenate([[np.nan], oc.win_sum(v, 20)[:-1] / 20])
    spike = np.nan_to_num(v / np.where(vavg > 0, vavg, np.nan), nan=1.0) > 1.5
    s += np.where(spike, np.where(c >= o, 1, -1), 0)
    return s, spike


def build(bars, key, btc=None):
    """bars: [t,o,h,l,c,v] 1h candles. Returns features (BASE), market-order labels (base layer) and limit-order labels (Bot 5)."""
    t, o, h, l, c, v = (bars[:, i].astype(float) for i in range(6))
    n = len(c)
    cls = CLS.get(key, 0)
    e20, e50, e200, e80 = oc.ema(c, 20), oc.ema(c, 50), oc.ema(c, 200), oc.ema(c, 80)
    mac = oc.ema(c, 12) - oc.ema(c, 26)
    hist = mac - oc.ema(mac, 9)
    A, A100 = oc.wilder_atr(h, l, c, 14), oc.wilder_atr(h, l, c, 100)
    R14, R6, X = oc.rsi(c, 14), oc.rsi(c, 6), oc.adx(h, l, c)
    s20, q20 = oc.win_sum(c, 20), oc.win_sum(c * c, 20)
    mu = s20 / 20
    sd = np.sqrt(np.maximum(0, q20 / 20 - mu * mu))
    up, lo = mu + 2 * sd, mu - 2 * sd
    absd = np.concatenate([[0.0], np.abs(np.diff(c))])
    p20 = oc.win_sum(absd, 20)
    v20prev = np.concatenate([[0.0], oc.win_sum(v, 20)[:-1]]) / 20
    v5, v50 = oc.win_sum(v, 5) / 5, oc.win_sum(v, 50) / 50
    b1, spike = bot1(c, o, v, e20, e50, e200, hist, R14, up, lo)
    btcc = oc.align(t, btc) if btc is not None else c
    dts = [datetime.fromtimestamp(x / 1000, timezone.utc) for x in t]
    hWE = np.array([(oc.friday_cut(x + H) - x - H) / H if cls else 168.0 for x in t])

    idx = np.arange(START, n)
    Ai = A[idx]
    lag = lambda k: (c[idx] - c[idx - k]) / Ai
    with np.errstate(divide='ignore', invalid='ignore'):
        er = np.where(p20[idx] > 0, np.abs(c[idx] - c[idx - 20]) / p20[idx], 0)
        vr1 = np.where(v20prev[idx] > 0, v[idx] / v20prev[idx], 1)
        cols = [lag(1), lag(3), lag(6), lag(12), lag(24), lag(48), R14[idx], R6[idx], hist[idx] / Ai,
                (c[idx] - e20[idx]) / Ai, (c[idx] - e50[idx]) / Ai, (c[idx] - e200[idx]) / Ai, (e20[idx] - e20[idx - 5]) / Ai,
                Ai / c[idx] * 100, Ai / np.where(A100[idx] > 0, A100[idx], Ai),
                np.where(up[idx] > lo[idx], (c[idx] - lo[idx]) / (up[idx] - lo[idx]), 0.5), (up[idx] - lo[idx]) / c[idx] * 100,
                X[idx], er, vr1, np.where(v50[idx] > 0, v5[idx] / v50[idx], 1),
                (h[idx] - np.maximum(o[idx], c[idx])) / Ai, (np.minimum(o[idx], c[idx]) - l[idx]) / Ai, (c[idx] - o[idx]) / Ai,
                np.array([dts[i].hour for i in idx], float), np.array([dts[i].weekday() for i in idx], float),
                b1[idx], np.sign(np.where(np.abs(b1[idx]) >= 2, b1[idx], 0)), (X[idx] < 20).astype(float), (er < 0.2).astype(float),
                spike[idx].astype(float), np.where(e80[idx] > e200[idx], 1.0, -1.0), np.full(len(idx), float(cls)), hWE[idx],
                oc.pct(btcc, 6)[idx], oc.pct(btcc, 24)[idx]]
    Xm = np.nan_to_num(np.column_stack(cols).astype(float), nan=0.0, posinf=0.0, neginf=0.0)

    rows = n - START
    out = {k: np.zeros(rows) for k in ('mL', 'mS', 'lL', 'lS', 'fL', 'fS')}
    ex = {k: np.full(rows, 2.0 ** 62) for k in ('mL', 'mS', 'lL', 'lS')}
    why = {k: [''] * rows for k in ('lL', 'lS')}
    fillAt = {k: np.full(rows, -1) for k in ('lL', 'lS')}
    for r in range(rows):
        i = r + START
        a = A[i]
        cut = oc.friday_cut(t[i] + H) if cls else 2 ** 62
        for d, km, kl, kf in ((1, 'mL', 'lL', 'fL'), (-1, 'mS', 'lS', 'fS')):
            # base layer: market order at the close, taker fees (what Bot 2 does)
            R, j, w = trade(h, l, c, t, i, i + 1, c[i], d, a, cut, n)
            if j is not None:
                out[km][r] = R - 2 * TAKER / (STOP * a / c[i] * 100)
                ex[km][r] = t[j] + H
            # Bot 5: limit order 0.5 ATR better, valid WAIT candles
            L = c[i] - d * OFFSET * a
            filled = None
            for f in range(i + 1, min(n, i + 1 + WAIT)):
                if t[f] + H > cut:
                    break
                if (l[f] <= L) if d > 0 else (h[f] >= L):
                    filled = f
                    break
            if filled is None:
                last = min(n - 1, i + WAIT)
                if i + WAIT < n:
                    out[kl][r], ex[kl][r], why[kl][r] = 0.0, t[last] + H, 'not filled'
                continue
            sl = L - d * STOP * a
            if (l[filled] <= sl) if d > 0 else (h[filled] >= sl):          # stopped inside the candle it filled in
                R, j, w = -1.0, filled, 'stop'
            else:
                R, j, w = trade(h, l, c, t, filled, filled + 1, L, d, a, cut, n)
            if j is None:
                continue
            fee = MAKER + (MAKER if w == 'TP2' else (0.5 * MAKER + 0.5 * TAKER) if w == 'TP1 then entry' else TAKER)
            out[kl][r] = R - fee / (STOP * a / L * 100)
            out[kf][r] = 1
            ex[kl][r], why[kl][r], fillAt[kl][r] = t[j] + H, w, filled - START
    return dict(X=Xm, t=t[idx], c=c[idx], atr=A[idx], rows=rows, key=key, cls=cls, why=why, fillAt=fillAt,
                **out, **{'e' + k: ex[k] for k in ex})


def trade(h, l, c, t, i0, j0, p, d, a, cut, n):
    """Stop 1.5 ATR, TP1 1.5 ATR (half, stop to entry), TP2 3 ATR, HOLD hours, weekly close for gold/oil. Stop first if both touch."""
    sl, t1 = p - d * STOP * a, False
    j = j0
    for j in range(j0, min(n, j0 + HOLD)):
        if (l[j] <= sl) if d > 0 else (h[j] >= sl):
            return (0.5 if t1 else -1.0), j, ('TP1 then entry' if t1 else 'stop')
        if not t1 and ((h[j] >= p + d * TP1 * a) if d > 0 else (l[j] <= p + d * TP1 * a)):
            t1, sl = True, p
        if (h[j] >= p + d * TP2 * a) if d > 0 else (l[j] <= p + d * TP2 * a):
            return 0.5 * TP1 / STOP + 0.5 * TP2 / STOP, j, 'TP2'
        if t[j] + H >= cut:
            break
    if j0 + HOLD > n - 1 and not (t[min(j, n - 1)] + H >= cut):
        return None, None, None                                       # still running: not a finished example yet
    j = min(j, n - 1)
    rr = d * (c[j] - p) / (STOP * a)
    return (0.5 * TP1 / STOP + 0.5 * rr if t1 else rr), j, ('weekly close' if t[j] + H >= cut else 'time limit')


CB = {'BTC': 'BTC-USD', 'ETH': 'ETH-USD', 'SOL': 'SOL-USD', 'LINK': 'LINK-USD', 'ADA': 'ADA-USD'}


def coinbase_hist(key, start_ms, end_ms, cache_dir=None, log=print):
    """Long hourly history for a crypto market from Coinbase (300 candles per call), cached on disk."""
    import gzip, json, time, urllib.request
    path = os.path.join(cache_dir, f'cb_{key}.json.gz') if cache_dir else None
    m = {}
    if path and os.path.exists(path):
        with gzip.open(path, 'rt') as f:
            m = {int(r[0]): r for r in json.load(f)}
        start_ms = max(start_ms, max(m) - 3 * H) if m else start_ms
    s, step = start_ms, 3600 * 300 * 1000
    while s < end_ms:
        e = min(end_ms, s + step)
        url = (f'https://api.exchange.coinbase.com/products/{CB[key]}/candles?granularity=3600&start='
               f'{datetime.fromtimestamp(s / 1000, timezone.utc).isoformat()}&end={datetime.fromtimestamp(e / 1000, timezone.utc).isoformat()}')
        for a in range(5):
            try:
                req = urllib.request.Request(url, headers={'User-Agent': 'market-signals-bot5'})
                with urllib.request.urlopen(req, timeout=20) as r:
                    j = json.loads(r.read().decode())
                if isinstance(j, list):
                    for x in j:
                        t = int(x[0]) * 1000
                        m[t] = [t, float(x[3]), float(x[2]), float(x[1]), float(x[4]), float(x[5])]
                break
            except Exception as ex:
                time.sleep(1.5 * (a + 1))
        s = e
        time.sleep(0.11)
    rows = sorted((r for r in m.values() if r[0] + H <= end_ms), key=lambda r: r[0])
    if path:
        with gzip.open(path, 'wt') as f:
            json.dump(rows, f, separators=(',', ':'))
    return np.array(rows, float) if rows else np.zeros((0, 6))


def entry_ok(key, close_ms):
    if CLS.get(key, 0):
        return not oc.entry_block(close_ms)
    return True


def stack(ds):
    """Join every market into one table (rows sorted by time)."""
    X = np.vstack([d['X'] for d in ds])
    cat = lambda k: np.concatenate([d[k] for d in ds])
    order = np.argsort(cat('t'), kind='stable')
    T = {k: cat(k)[order] for k in ('t', 'c', 'atr', 'mL', 'mS', 'lL', 'lS', 'fL', 'fS', 'emL', 'emS', 'elL', 'elS')}
    T['X'] = X[order]
    T['mk'] = np.concatenate([np.full(d['rows'], i) for i, d in enumerate(ds)])[order]
    T['ri'] = np.concatenate([np.arange(d['rows']) for d in ds])[order]
    T['keys'] = [d['key'] for d in ds]
    return T


def fit(X, yL, yS, leaf, k):
    return oc.fit_ens(X, yL, yS, leaf, k)


def walk_forward(T, base_from, meta_from, step_days=14, leaf=200, ens=3, log=print):
    """Base predictions (bpL/bpS) for every row from base_from, then Bot 5 predictions (qL/qS) from meta_from.
    Every model is trained only on rows whose trades had finished before its window starts."""
    n = len(T['t'])
    bp = np.full((n, 2), np.nan)
    q = np.full((n, 2), np.nan)
    step = step_days * 86400_000
    s = base_from
    while s < T['t'][-1] + H:
        ok = (T['emL'] <= s) & (T['emS'] <= s)
        win = (T['t'] >= s) & (T['t'] < s + step)
        if ok.sum() > 2000 and win.any():
            mL, mS = fit(T['X'][ok], T['mL'][ok], T['mS'][ok], leaf, ens)
            bp[win, 0], bp[win, 1] = mL.predict(T['X'][win]), mS.predict(T['X'][win])
        s += step
    XM = np.column_stack([T['X'], np.nan_to_num(bp)])
    s = meta_from
    models = None
    while s < T['t'][-1] + H:
        ok = (T['elL'] <= s) & (T['elS'] <= s) & ~np.isnan(bp[:, 0])
        win = (T['t'] >= s) & (T['t'] < s + step) & ~np.isnan(bp[:, 0])
        if ok.sum() > 2000 and win.any():
            mL, mS = fit(XM[ok], T['lL'][ok], T['lS'][ok], leaf, ens)
            q[win, 0], q[win, 1] = mL.predict(XM[win]), mS.predict(XM[win])
            models = (mL, mS, int(ok.sum()))
        s += step
    log(f'walk-forward done: base preds {int((~np.isnan(bp[:, 0])).sum())}, meta preds {int((~np.isnan(q[:, 0])).sum())}')
    return bp, q, XM


def simulate(T, q, ds, start_ms, th=0.15, wallet=100.0, risk_pct=2.5, max_open=3, max_lev=20, mode='limit'):
    """Portfolio test: at each candle close, each free market may place one order when the better side is expected >= th R.
    mode 'limit' uses Bot 5's limit labels; 'market' uses the market-order labels with the same predictions source."""
    n = len(T['t'])
    bal, peak, dd = wallet, wallet, 0.0
    busy = {}           # market -> time it frees up
    openq = []          # (free_time, market)
    trades = []
    for r in range(n):
        if T['t'][r] < start_ms or np.isnan(q[r, 0]):
            continue
        ce = int(T['t'][r]) + H
        openq = [x for x in openq if x[0] > ce]
        m = int(T['mk'][r])
        if busy.get(m, 0) > ce or len(openq) >= max_open:
            continue
        key = T['keys'][m]
        if not entry_ok(key, ce):
            continue
        pL, pS = q[r]
        side = 1 if pL >= pS else -1
        if max(pL, pS) < th:
            continue
        if mode == 'limit':
            y, e, f = (T['lL'][r], T['elL'][r], T['fL'][r]) if side > 0 else (T['lS'][r], T['elS'][r], T['fS'][r])
        else:
            y, e, f = (T['mL'][r], T['emL'][r], 1) if side > 0 else (T['mS'][r], T['emS'][r], 1)
        if e >= 2 ** 61:
            continue
        price, a = T['c'][r], T['atr'][r]
        entry = price - side * OFFSET * a if mode == 'limit' else price
        sz = oc.size_trade(bal, entry, STOP * a, risk_pct, max_lev)
        pnl = y * sz['risk'] if f else 0.0
        bal += pnl
        peak = max(peak, bal)
        dd = max(dd, (peak - bal) / peak * 100)
        busy[m] = e
        openq.append((e, m))
        d = ds[m]
        ri = int(T['ri'][r])
        w = d['why']['lL' if side > 0 else 'lS'][ri] if mode == 'limit' else ''
        trades.append({'t': ce, 'exitT': int(e), 'mk': key, 'side': side, 'price': round(float(price), 6), 'entry': round(float(entry), 6),
                       'filled': int(f), 'R': round(float(y), 3), 'pnl': round(float(pnl), 2), 'bal': round(float(bal), 2), 'lev': sz['lev'],
                       'why': w, 'exp': round(float(max(pL, pS)), 3)})
    filled = [x for x in trades if x['filled']]
    wins = sum(1 for x in filled if x['pnl'] > 0)
    gp = sum(x['pnl'] for x in filled if x['pnl'] > 0)
    gl = -sum(x['pnl'] for x in filled if x['pnl'] < 0)
    return {'from': start_ms, 'start': wallet, 'end': round(bal, 2), 'orders': len(trades), 'filled': len(filled), 'wins': wins,
            'win': round(wins / len(filled) * 100, 1) if filled else 0, 'sumR': round(sum(x['R'] for x in filled), 2),
            'avgR': round(sum(x['R'] for x in filled) / len(filled), 3) if filled else 0, 'pf': round(gp / gl, 2) if gl else None,
            'maxDD': round(dd, 1), 'list': trades, 'equity': [[x['exitT'], x['bal']] for x in trades if x['filled']],
            'byMarket': {k: [sum(1 for x in filled if x['mk'] == k), round(sum(x['R'] for x in filled if x['mk'] == k), 2)] for k in T['keys']}}
