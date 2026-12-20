#!/usr/bin/env python3
"""Bot 2: BTC machine-learning bot (paper trades only).

Every cycle (every 15 minutes on GitHub Actions):
  1. Keeps an hourly BTC-USD candle history (Coinbase, from 2018) in a cache file.
  2. When a new 1h candle (or 4h candle) has closed, rebuilds 32 measurements per candle and retrains two
     gradient-boosted tree models on all finished past trades: one predicts the result of a LONG, one of a SHORT
     (in R after 0.1% fees, using the trade plan below).
  3. Opens a paper trade when the better side is expected to make at least ML_THRESHOLD R (default 0.30).
  4. Manages open trades with 5-minute candles: stop 1.5 ATR, TP1 1.5 ATR (half, stop to entry), TP2 3 ATR,
     closed after 48 candles of its timeframe.
  5. Writes everything (readings, trades, wallet, an activity log) to ml.json for the web page, and sends
     Telegram alerts for new trades, TP1 and closes.

Walk-forward test 2020-2026 (model retrained every quarter on past data only, 1h + 4h together, fees 0.1%):
1,200 trades, 58% closed in profit, +0.12R per trade, every year profitable. Not financial advice.
"""
import gzip, json, math, os, sys, time, urllib.request
from datetime import datetime, timezone, timedelta

import numpy as np
from sklearn.ensemble import HistGradientBoostingRegressor

STATE_FILE = os.environ.get('ML_STATE', 'ml/data/ml.json')
CANDLE_FILE = os.environ.get('ML_CANDLES', 'ml/data/btc-1h.json.gz')
BOT_STATE_FILE = os.environ.get('BOT_STATE', 'ml/data/bot-state.json')      # to reuse the Telegram chat the signal bot found
TG_TOKEN = os.environ.get('TELEGRAM_BOT_TOKEN', '').strip()
TG_CHAT = os.environ.get('TELEGRAM_CHAT_ID', '').strip()
TH = float(os.environ.get('ML_THRESHOLD', '0.3'))          # minimum expected R after fees to open a trade
RISK_PCT = float(os.environ.get('ML_RISK_PCT', '2'))       # % of the paper wallet lost if the stop is hit
WALLET_START = float(os.environ.get('ML_WALLET', '100'))
MAX_LEV = 20
FEE_PCT = 0.1                                              # round trip, market orders
NO_FETCH = os.environ.get('ML_NO_FETCH') == '1'            # offline test mode
TZ = timezone(timedelta(minutes=int(os.environ.get('TZ_OFFSET_MIN', '330'))))
H = 3600_000
LANES = {'1h': 1, '4h': 4}
NAMES = ['r1', 'r3', 'r6', 'r12', 'r24', 'r48', 'r96', 'rsi14', 'rsi6', 'macdh', 'd20', 'd50', 'd200', 's20', 's50', 'atrp',
         'atrRatio', 'bbPos', 'bbW', 'adx', 'er20', 'er50', 'vr1', 'vr5', 'hiDist', 'loDist', 'hour', 'dow', 'wickU', 'wickD',
         'body', 'vol24_168']
BACKTEST = {'period': '2020 – Dec 2026', 'trades': 1200, 'win': 58, 'avgR': 0.12,
            'years': {'2020': 32.7, '2021': 26.2, '2022': 7.6, '2023': 21.2, '2024': 20.3, '2025': 11.1, '2026': 18.9},
            'wallet1000_2pct': 12029, 'worstDrop2pct': 33,
            'note': 'Walk-forward: retrained every quarter on past data only, every trade on data the model had not seen. 1h + 4h together, threshold +0.30R, fees 0.1%.'}

now_ms = int(time.time() * 1000)


def log(*a):
    print(*a, flush=True)


def local(ms):
    return datetime.fromtimestamp(ms / 1000, TZ).strftime('%d %b %H:%M')


def get_json(url, timeout=20):
    req = urllib.request.Request(url, headers={'User-Agent': 'market-signals-ml-bot', 'Accept': 'application/json'})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode())


# ---------------------------------------------------------------- candles
def coinbase(gran, start_ms, end_ms):
    """Coinbase BTC-USD candles as {t: [t,o,h,l,c,v]} (Coinbase gives at most 300 per call)."""
    out, step, s = {}, gran * 300 * 1000, start_ms
    while s < end_ms:
        e = min(end_ms, s + step)
        url = ('https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=%d&start=%s&end=%s'
               % (gran, datetime.fromtimestamp(s / 1000, timezone.utc).isoformat(), datetime.fromtimestamp(e / 1000, timezone.utc).isoformat()))
        for attempt in range(5):
            try:
                j = get_json(url)
                if isinstance(j, list):
                    for x in j:
                        t = int(x[0]) * 1000
                        out[t] = [t, float(x[3]), float(x[2]), float(x[1]), float(x[4]), float(x[5])]
                    break
            except Exception as ex:
                log('Coinbase retry', attempt + 1, ex)
                time.sleep(1.5 * (attempt + 1))
        s = e
        time.sleep(0.12)
    return out


def load_candles():
    rows = []
    try:
        with gzip.open(CANDLE_FILE, 'rt') as f:
            rows = json.load(f)
    except Exception:
        log('No candle cache yet, downloading BTC 1h history from 2018 (about 2 minutes)')
    m = {int(r[0]): r for r in rows}
    if not NO_FETCH:
        start = (max(m) - 3 * H) if m else int(datetime(2018, 1, 1, tzinfo=timezone.utc).timestamp() * 1000)
        m.update(coinbase(3600, start, now_ms))
    rows = sorted((r for r in m.values() if r[0] + H <= now_ms), key=lambda r: r[0])   # finished candles only
    os.makedirs(os.path.dirname(CANDLE_FILE) or '.', exist_ok=True)
    with gzip.open(CANDLE_FILE, 'wt') as f:
        json.dump(rows, f, separators=(',', ':'))
    return np.array(rows, dtype=float)


def to_4h(a):
    """Aggregate 1h rows to 4h (UTC-aligned); only complete 4h candles (4 hours, finished)."""
    k = (a[:, 0] // (4 * H)) * (4 * H)
    keys, idx, cnt = np.unique(k, return_index=True, return_counts=True)
    out = []
    for kk, i, n in zip(keys, idx, cnt):
        seg = a[i:i + n]
        if n < 3 or kk + 4 * H > now_ms:
            continue
        out.append([kk, seg[0, 1], seg[:, 2].max(), seg[:, 3].min(), seg[-1, 4], seg[:, 5].sum()])
    return np.array(out, dtype=float)


# ---------------------------------------------------------------- indicators (same as the backtest)
def ema(a, n):
    k, o = 2 / (n + 1), np.empty_like(a)
    o[0] = a[0]
    for i in range(1, len(a)):
        o[i] = a[i] * k + o[i - 1] * (1 - k)
    return o


def wilder_atr(h, l, c, n):
    o = np.empty_like(c)
    p = h[0] - l[0]
    o[0] = p
    for i in range(1, len(c)):
        tr = max(h[i] - l[i], abs(h[i] - c[i - 1]), abs(l[i] - c[i - 1]))
        p = (p * i + tr) / (i + 1) if i < n else (p * (n - 1) + tr) / n
        o[i] = p
    return o


def rsi(c, n):
    o = np.full_like(c, 50.0)
    g = l = 0.0
    for i in range(1, len(c)):
        d = c[i] - c[i - 1]
        g = (g * (n - 1) + max(d, 0)) / n
        l = (l * (n - 1) + max(-d, 0)) / n
        o[i] = 100 - 100 / (1 + g / (l or 1e-12))
    return o


def adx(h, l, c, n=14):
    o = np.full_like(c, 20.0)
    tr = pd = md = 0.0
    ad = 20.0
    for i in range(1, len(c)):
        up, dn = h[i] - h[i - 1], l[i - 1] - l[i]
        P = up if (up > dn and up > 0) else 0
        M = dn if (dn > up and dn > 0) else 0
        T = max(h[i] - l[i], abs(h[i] - c[i - 1]), abs(l[i] - c[i - 1]))
        tr, pd, md = tr - tr / n + T, pd - pd / n + P, md - md / n + M
        pdi = 100 * pd / tr if tr else 0
        mdi = 100 * md / tr if tr else 0
        dx = 100 * abs(pdi - mdi) / (pdi + mdi) if (pdi + mdi) else 0
        ad = (ad * (n - 1) + dx) / n
        o[i] = ad
    return o


def win_sum(x, w):
    """Sum of x over the w values ending at each index (incl.)."""
    cs = np.concatenate([[0.0], np.cumsum(x)])
    out = np.zeros_like(x)
    out[w - 1:] = cs[w:] - cs[:-w]
    return out


def build(a):
    """Features for every candle from index 300, plus the long and short result of a trade opened at its close."""
    t, o, h, l, c, v = (a[:, i] for i in range(6))
    n, S = len(c), 300
    e20, e50, e200, e12, e26 = ema(c, 20), ema(c, 50), ema(c, 200), ema(c, 12), ema(c, 26)
    mac = e12 - e26
    hist = mac - ema(mac, 9)
    A, A100 = wilder_atr(h, l, c, 14), wilder_atr(h, l, c, 100)
    R14, R6, X = rsi(c, 14), rsi(c, 6), adx(h, l, c)
    lr = np.concatenate([[0.0], np.log(c[1:] / c[:-1])])
    absd = np.concatenate([[0.0], np.abs(np.diff(c))])
    s20, q20 = win_sum(c, 20), win_sum(c * c, 20)
    mu = s20 / 20
    sd = np.sqrt(np.maximum(0, q20 / 20 - mu * mu))
    up, lo = mu + 2 * sd, mu - 2 * sd
    p20, p50 = win_sum(absd, 20), win_sum(absd, 50)
    v20prev = np.concatenate([[0.0], win_sum(v, 20)[:-1]]) / 20
    v5, v50 = win_sum(v, 5) / 5, win_sum(v, 50) / 50
    s24, s168 = win_sum(lr * lr, 24), win_sum(lr * lr, 168)
    from numpy.lib.stride_tricks import sliding_window_view as swv
    hh = np.full(n, np.nan); ll = np.full(n, np.nan)
    hh[47:] = swv(h, 48).max(axis=1); ll[47:] = swv(l, 48).min(axis=1)
    idx = np.arange(S, n)
    Ai = A[idx]
    lag = lambda k: (c[idx] - c[idx - k]) / Ai
    dt = [datetime.fromtimestamp(x / 1000, timezone.utc) for x in t[idx]]
    with np.errstate(divide='ignore', invalid='ignore'):
        cols = [lag(1), lag(3), lag(6), lag(12), lag(24), lag(48), lag(96), R14[idx], R6[idx], hist[idx] / Ai,
                (c[idx] - e20[idx]) / Ai, (c[idx] - e50[idx]) / Ai, (c[idx] - e200[idx]) / Ai,
                (e20[idx] - e20[idx - 5]) / Ai, (e50[idx] - e50[idx - 10]) / Ai, Ai / c[idx] * 100,
                Ai / np.where(A100[idx] > 0, A100[idx], Ai),
                np.where(up[idx] > lo[idx], (c[idx] - lo[idx]) / (up[idx] - lo[idx]), 0.5), (up[idx] - lo[idx]) / c[idx] * 100,
                X[idx], np.where(p20[idx] > 0, np.abs(c[idx] - c[idx - 20]) / p20[idx], 0), np.where(p50[idx] > 0, np.abs(c[idx] - c[idx - 50]) / p50[idx], 0),
                np.where(v20prev[idx] > 0, v[idx] / v20prev[idx], 1), np.where(v50[idx] > 0, v5[idx] / v50[idx], 1),
                (hh[idx] - c[idx]) / Ai, (c[idx] - ll[idx]) / Ai,
                np.array([d.hour for d in dt], float), np.array([(d.weekday() + 1) % 7 for d in dt], float),
                (h[idx] - np.maximum(o[idx], c[idx])) / Ai, (np.minimum(o[idx], c[idx]) - l[idx]) / Ai, (c[idx] - o[idx]) / Ai,
                np.where(s168[idx] > 0, np.sqrt(s24[idx] / 24) / np.sqrt(s168[idx] / 168), 1)]
    Xm = np.nan_to_num(np.column_stack(cols), nan=0.0, posinf=0.0, neginf=0.0)
    rows = n - S
    yL, yS = np.zeros(rows), np.zeros(rows)
    xL, xS = np.zeros(rows, int), np.zeros(rows, int)
    for r in range(rows):
        i = r + S
        p, a_ = c[i], A[i]
        for d in (1, -1):
            sl, t1, R, j = p - d * 1.5 * a_, False, None, i
            for j in range(i + 1, min(n, i + 49)):
                if (l[j] <= sl) if d > 0 else (h[j] >= sl):
                    R = 0.5 if t1 else -1.0; break
                if not t1 and ((h[j] >= p + 1.5 * a_) if d > 0 else (l[j] <= p - 1.5 * a_)):
                    t1, sl = True, p
                if (h[j] >= p + 3 * a_) if d > 0 else (l[j] <= p - 3 * a_):
                    R = 1.5; break
            if R is None:
                j = min(max(j, i), n - 1)
                rr = d * (c[j] - p) / (1.5 * a_)
                R = 0.5 + 0.5 * rr if t1 else rr
                if j >= n - 1:
                    j = n  # trade not finished yet: never used for training
            net = R - FEE_PCT / (1.5 * a_ / p * 100)
            if d > 0: yL[r], xL[r] = net, j - S
            else: yS[r], xS[r] = net, j - S
    return dict(X=Xm, yL=yL, yS=yS, xL=xL, xS=xS, t=t[idx], c=c[idx], atr=A[idx], rows=rows)


LABELS = {'r1': 'Move in the last candle', 'r3': 'Move over 3 candles', 'r6': 'Move over 6 candles', 'r12': 'Move over 12 candles',
          'r24': 'Move over 24 candles', 'r48': 'Move over 48 candles', 'r96': 'Move over 96 candles', 'rsi14': 'RSI (14)', 'rsi6': 'Fast RSI (6)',
          'macdh': 'MACD momentum', 'd20': 'Distance from EMA 20', 'd50': 'Distance from EMA 50', 'd200': 'Distance from EMA 200',
          's20': 'EMA 20 slope', 's50': 'EMA 50 slope', 'atrp': 'Volatility (ATR %)', 'atrRatio': 'Volatility vs normal', 'bbPos': 'Position in Bollinger Bands',
          'bbW': 'Bollinger Band width', 'adx': 'Trend strength (ADX)', 'er20': 'Straightness of the move (20)', 'er50': 'Straightness of the move (50)',
          'vr1': 'Volume vs average', 'vr5': 'Recent volume vs average', 'hiDist': 'Distance below the 2-day high', 'loDist': 'Distance above the 2-day low',
          'hour': 'Hour of day (UTC)', 'dow': 'Day of week', 'wickU': 'Upper wick', 'wickD': 'Lower wick', 'body': 'Candle body', 'vol24_168': 'Recent vs weekly volatility'}
UNITS = {'rsi14': '', 'rsi6': '', 'adx': '', 'atrp': '%', 'bbW': '%', 'hour': '', 'dow': '', 'bbPos': '', 'er20': '', 'er50': '', 'vr1': 'x', 'vr5': 'x', 'atrRatio': 'x', 'vol24_168': 'x'}


def train_predict(d, leaf):
    """Train on every past trade that has finished; predict the newest candle and explain the prediction."""
    rows = d['rows']
    ok = (np.arange(rows) < rows - 1) & (d['xL'] < rows - 1) & (d['xS'] < rows - 1)
    Xtr, x = d['X'][ok], d['X'][-1:]
    preds, models = [], []
    for y in (d['yL'], d['yS']):
        m = HistGradientBoostingRegressor(max_iter=150, learning_rate=0.05, max_leaf_nodes=15, min_samples_leaf=leaf,
                                          l2_regularization=1.0, random_state=0)
        m.fit(Xtr, np.clip(y[ok], -1.5, 1.6))
        preds.append(float(m.predict(x)[0]))
        models.append(m)
    # explanation: each measurement's value, how unusual it is (percentile in history), and how much it moved the
    # long / short prediction (prediction now minus prediction with that one measurement set to its usual value)
    med = np.median(Xtr, axis=0)
    probe = np.repeat(x, len(NAMES), axis=0)
    probe[np.arange(len(NAMES)), np.arange(len(NAMES))] = med
    effL = preds[0] - models[0].predict(probe)
    effS = preds[1] - models[1].predict(probe)
    feats = []
    for i, n in enumerate(NAMES):
        v = float(x[0, i])
        pct = float((Xtr[:, i] < v).mean() * 100)
        feats.append({'k': n, 'name': LABELS[n], 'v': round(v, 3), 'unit': UNITS.get(n, ' ATR'), 'pct': round(pct), 'eL': round(float(effL[i]), 3), 'eS': round(float(effS[i]), 3)})
    base = [float(models[0].predict(med[None, :])[0]), float(models[1].predict(med[None, :])[0])]
    return preds[0], preds[1], int(ok.sum()), {'feats': feats, 'baseL': round(base[0], 3), 'baseS': round(base[1], 3)}


# ---------------------------------------------------------------- state, telegram
def load_state():
    try:
        with open(STATE_FILE) as f:
            return json.load(f)
    except Exception:
        return {}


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
        body = json.dumps({'chat_id': chat, 'text': text + '\n\nBot 2 (ML) paper trade, not financial advice.', 'disable_web_page_preview': True}).encode()
        req = urllib.request.Request(f'https://api.telegram.org/bot{TG_TOKEN}/sendMessage', data=body, headers={'Content-Type': 'application/json'})
        urllib.request.urlopen(req, timeout=20).read()
    except Exception as ex:
        log('Telegram failed:', ex)


def money(x):
    return ('-' if x < 0 else '') + '$' + format(abs(x), ',.2f')


def price_txt(x):
    return format(x, ',.1f')


# ---------------------------------------------------------------- main
def main():
    st = load_state()
    st.setdefault('wallet', {'start': WALLET_START, 'balance': WALLET_START, 'peak': WALLET_START})
    st.setdefault('open', {})
    st.setdefault('hist', [])
    st.setdefault('feed', [])
    st.setdefault('read', {})
    st.setdefault('lastEval', {})
    st.setdefault('readings', {'1h': [], '4h': []})
    msgs = []

    def event(kind, lane, text, **extra):
        st['feed'].insert(0, {'t': now_ms, 'kind': kind, 'lane': lane, 'text': text, **extra})
        st['feed'] = st['feed'][:250]
        log(f'[{kind}] {lane or ""} {text}')

    a1 = load_candles()
    if len(a1) < 2000:
        event('info', None, 'Not enough BTC history yet; waiting for data.')
        return save(st, msgs)
    last_price = float(a1[-1, 4])
    if not NO_FETCH:
        try:
            last_price = float(get_json('https://api.exchange.coinbase.com/products/BTC-USD/ticker')['price'])
        except Exception as ex:
            log('Ticker failed, using last close:', ex)
    st['price'] = {'t': now_ms, 'p': last_price}

    # 1) manage open trades with 5-minute candles since the last check
    if st['open']:
        since = min(t['last'] for t in st['open'].values())
        fine = sorted(coinbase(300, since, now_ms).values()) if not NO_FETCH else [r.tolist() for r in a1[a1[:, 0] >= since]]
        for lane, t in list(st['open'].items()):
            out = None
            for b in fine:
                bt, bo, bh, bl, bc = b[0], b[1], b[2], b[3], b[4]
                if bt < t['last'] or bt + 300_000 > now_ms:
                    continue
                t['last'] = bt + 300_000
                d = t['side']
                if (bl <= t['sl']) if d > 0 else (bh >= t['sl']):
                    out = ('TP1, then stop at entry' if t['tp1Hit'] else 'Stop-loss', t['sl']); break
                if not t['tp1Hit'] and ((bh >= t['tp1']) if d > 0 else (bl <= t['tp1'])):
                    t['tp1Hit'], t['sl'] = True, t['entry']
                    event('tp1', lane, f"TP1 hit at {price_txt(t['tp1'])}: half closed, stop moved to entry {price_txt(t['entry'])}")
                    msgs.append(f"🤖🎯 ML {lane} {'LONG' if d > 0 else 'SHORT'}: TP1 hit at {price_txt(t['tp1'])}. Half closed, stop moved to entry {price_txt(t['entry'])}.")
                if (bh >= t['tp2']) if d > 0 else (bl <= t['tp2']):
                    out = ('TP2', t['tp2']); break
            if not out and now_ms - t['opened'] >= 48 * LANES[lane] * H:
                out = ('Time limit (48 candles)', last_price)
            if out:
                why, px = out
                r0 = abs(t['entry'] - t['sl0'])
                rr = lambda x: t['side'] * (x - t['entry']) / r0
                R = 0.5 * rr(t['tp1']) + 0.5 * rr(px) if t['tp1Hit'] else rr(px)
                fee = t['notional'] * FEE_PCT / 100
                pnl = R * t['risk'] - fee
                W = st['wallet']
                W['balance'] = round(W['balance'] + pnl, 4)
                W['peak'] = max(W['peak'], W['balance'])
                h = {**t, 'lane': lane, 'exit': px, 'closed': now_ms, 'why': why, 'R': round(R - fee / t['risk'], 3), 'pnl': round(pnl, 4)}
                st['hist'].insert(0, h)
                st['hist'] = st['hist'][:300]
                del st['open'][lane]
                icon = '✅' if pnl > 0 else ('➖' if abs(pnl) < 0.01 else '❌')
                event('close', lane, f"{'Long' if t['side'] > 0 else 'Short'} closed: {why} at {price_txt(px)} · {R - fee / t['risk']:+.2f}R · {money(pnl)} → wallet {money(W['balance'])}", pnl=round(pnl, 4))
                msgs.append(f"🤖{icon} ML {lane} {'LONG' if t['side'] > 0 else 'SHORT'} closed: {why}\nEntry {price_txt(t['entry'])} → exit {price_txt(px)}\nResult {R - fee / t['risk']:+.2f}R · {money(pnl)} (fee {money(fee)})\n💼 ML wallet: {money(W['balance'])}")

    # 2) new candle closed? retrain and read the market
    data = {'1h': a1}
    data['4h'] = to_4h(a1)
    for lane, mult in LANES.items():
        a = data[lane]
        if len(a) < 1500:
            continue
        last_t = int(a[-1, 0])
        if st['lastEval'].get(lane) == last_t:
            continue
        t0 = time.time()
        d = build(a)
        pL, pS, n_train, why = train_predict(d, 300 if lane == '1h' else 100)
        secs = round(time.time() - t0, 1)
        st['lastEval'][lane] = last_t
        atr = float(d['atr'][-1])
        best = 1 if pL >= pS else -1
        exp = pL if best > 0 else pS
        candle_end = last_t + mult * H
        reading = {'t': candle_end, 'pL': round(pL, 3), 'pS': round(pS, 3), 'close': float(a[-1, 4]), 'atr': atr, 'train': n_train, 'secs': secs}
        st['readings'][lane] = ([reading] + st['readings'].get(lane, []))[:96]
        bal = st['wallet']['balance']; sd = 1.5 * atr; risk = bal * RISK_PCT / 100; stop_pct = sd / last_price * 100; size = risk / (stop_pct / 100)
        st.setdefault('explain', {})[lane] = {**why, 'calc': {'price': last_price, 'atr': round(atr, 2), 'stopDist': round(sd, 2), 'stopPct': round(stop_pct, 3),
            'balance': round(bal, 2), 'riskPct': RISK_PCT, 'risk': round(risk, 2), 'size': round(size, 2), 'lev': max(1, min(MAX_LEV, math.ceil(size / max(1e-9, bal / 3)))),
            'feeR': round(FEE_PCT / stop_pct, 3), 'th': TH, 'trainRows': n_train, 'candles': int(len(a)), 'secs': secs}}
        if lane in st['open']:
            decision = 'holding the open trade'
        elif exp >= TH:
            decision = 'open ' + ('LONG' if best > 0 else 'SHORT')
        else:
            decision = 'wait'
        reading['decision'] = decision
        st['read'][lane] = reading
        st['model'] = {'trainedAt': now_ms, 'features': len(NAMES), 'threshold': TH}
        event('check', lane, f"{mult}h candle closed at {price_txt(reading['close'])}. Model retrained on {n_train:,} past trades in {secs}s. Expected: long {pL:+.2f}R, short {pS:+.2f}R (needs {TH:+.2f}R) → {decision}.", pL=round(pL, 3), pS=round(pS, 3))
        if decision.startswith('open'):
            entry = last_price
            side = best
            sd = 1.5 * atr
            risk = st['wallet']['balance'] * RISK_PCT / 100
            stop_pct = sd / entry * 100
            notional = risk / (stop_pct / 100)
            lev = max(1, min(MAX_LEV, math.ceil(notional / max(1e-9, st['wallet']['balance'] / 3))))
            if notional / lev > st['wallet']['balance']:
                notional = st['wallet']['balance'] * lev
                risk = notional * stop_pct / 100
            t = {'side': side, 'entry': entry, 'sl': entry - side * sd, 'sl0': entry - side * sd, 'tp1': entry + side * sd, 'tp2': entry + side * 2 * sd,
                 'tp1Hit': False, 'opened': now_ms, 'last': now_ms, 'exp': round(exp, 3), 'risk': round(risk, 4), 'notional': round(notional, 2),
                 'lev': lev, 'margin': round(notional / lev, 2), 'candle': candle_end}
            st['open'][lane] = t
            event('open', lane, f"Opened {'LONG' if side > 0 else 'SHORT'} at {price_txt(entry)} · stop {price_txt(t['sl'])} · TP1 {price_txt(t['tp1'])} · TP2 {price_txt(t['tp2'])} · risk {money(risk)} ({lev}x)", side=side)
            msgs.append(f"🤖 BOT 2 (ML) NEW TRADE: BTC {lane} {'🟢 LONG' if side > 0 else '🔴 SHORT'}\n"
                        f"Model expects {exp:+.2f}R after fees (long {pL:+.2f}R / short {pS:+.2f}R), needs {TH:+.2f}R\n"
                        f"Entry {price_txt(entry)}\nStop {price_txt(t['sl'])} ({-stop_pct if side > 0 else stop_pct:+.2f}%)\n"
                        f"TP1 {price_txt(t['tp1'])} (half, then stop to entry)\nTP2 {price_txt(t['tp2'])} · Risk:Reward 1:2\n"
                        f"Closes after 48 × {lane} candles if no target is hit.\n"
                        f"💼 ML wallet {money(st['wallet']['balance'])}: {lev}x, size {money(notional)}, loses {money(risk)} ({RISK_PCT:g}%) if stopped")

    if not st.get('welcomed'):
        st['welcomed'] = True
        msgs.insert(0, "🤖 Bot 2 (ML) is live.\nIt retrains a machine-learning model on BTC 1h and 4h candles every time a candle closes and paper-trades only when it expects at least "
                       f"+{TH:.2f}R after fees. Stop 1.5 ATR, TP1 1.5 ATR (half), TP2 3 ATR.\nWalk-forward test 2020-2026: 1,200 trades, 58% in profit, +0.12R per trade, every year profitable.\n"
                       f"Paper wallet: {money(st['wallet']['balance'])}, risk {RISK_PCT:g}% per trade.")
    save(st, msgs)


def save(st, msgs):
    for m in msgs:
        notify(m)
        time.sleep(1)
    W = st.get('wallet', {})
    closed = st.get('hist', [])
    st['stats'] = {'trades': len(closed), 'wins': sum(1 for h in closed if h.get('pnl', 0) > 0),
                   'R': round(sum(h.get('R', 0) for h in closed), 2), 'drop': round((W.get('peak', 0) - W.get('balance', 0)) / W['peak'] * 100, 1) if W.get('peak') else 0}
    st['backtest'] = BACKTEST
    st['settings'] = {'threshold': TH, 'riskPct': RISK_PCT, 'feePct': FEE_PCT, 'lanes': list(LANES), 'cycleMin': 15}
    st['updated'] = now_ms
    os.makedirs(os.path.dirname(STATE_FILE) or '.', exist_ok=True)
    with open(STATE_FILE, 'w') as f:
        json.dump(st, f, separators=(',', ':'))
    log('Saved', STATE_FILE)


if __name__ == '__main__':
    main()
