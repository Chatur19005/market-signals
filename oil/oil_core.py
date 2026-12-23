"""Bot 4 core: Brent oil (Gate BZ_USDT perpetual) machine-learning model.

Used by the live bot (oil_bot.py) and by the walk-forward backtest (same code, so the test is honest).
Only numpy + scikit-learn. All times UTC.

Ideas come from the BZ playbook and from Bots 1-3:
  * playbook: prior-day high/low liquidity sweeps, Asia range, London / New York opening ranges, fair value gaps,
    VWAP (daily and weekly anchored), sessions, EIA (Wed) / API (Tue) / Baker Hughes (Fri) report timing,
    stand aside right before EIA, no weekend holding, daily loss limit.
  * research: on EIA days the 30 minutes after the release carry intraday momentum (Wen et al., Energy Journal 2023);
    on other days the overnight move + first half-hour lead the close (Wen et al., Economic Modelling 2021).
  * Bot 2: walk-forward gradient-boosted trees, separate long/short models predicting net R after fees.
  * cross-market: WTI (CL) for the Brent-WTI spread, gold (XAU) and BTC as risk mood.
"""
import math
from datetime import datetime, timezone, timedelta

import numpy as np
from sklearn.ensemble import HistGradientBoostingRegressor

H = 3600_000
FEE_PCT = 0.15          # Gate taker 0.075% each side, market orders
STOP_ATR, TP1_ATR, TP2_ATR, MAX_BARS = 1.5, 1.5, 3.0, 36
START = 210             # first candle with full history (EMA 200)

NAMES = ['r1', 'r3', 'r6', 'r12', 'r24', 'r48', 'rsi14', 'rsi6', 'macdh', 'd20', 'd50', 'd200', 's20', 'atrp', 'atrRatio',
         'bbPos', 'bbW', 'adx', 'er20', 'vr1', 'vr5', 'wickU', 'wickD', 'body',
         'hour', 'dow', 'hEIA', 'sEIA', 'hAPI', 'sAPI', 'hWE',
         'pdH', 'pdL', 'swH', 'swL', 'asH', 'asL', 'orL', 'orN', 'dayRng', 'vwD', 'vwW', 'fvgB', 'fvgS',
         'spr', 'spr24', 'cl6', 'xau24', 'btc6', 'btc24']
LABELS = {'r1': 'Move in the last hour', 'r3': 'Move over 3 hours', 'r6': 'Move over 6 hours', 'r12': 'Move over 12 hours',
          'r24': 'Move over 24 hours', 'r48': 'Move over 2 days', 'rsi14': 'RSI (14)', 'rsi6': 'Fast RSI (6)', 'macdh': 'MACD momentum',
          'd20': 'Distance from EMA 20', 'd50': 'Distance from EMA 50', 'd200': 'Distance from EMA 200', 's20': 'EMA 20 slope',
          'atrp': 'Volatility (ATR %)', 'atrRatio': 'Volatility vs normal', 'bbPos': 'Position in Bollinger Bands', 'bbW': 'Bollinger width',
          'adx': 'Trend strength (ADX)', 'er20': 'Straightness of the move', 'vr1': 'Volume vs average', 'vr5': 'Recent volume vs average',
          'wickU': 'Upper wick', 'wickD': 'Lower wick', 'body': 'Candle body', 'hour': 'Hour (UTC)', 'dow': 'Day of week',
          'hEIA': 'Hours to EIA report', 'sEIA': 'Hours since EIA report', 'hAPI': 'Hours to API report', 'sAPI': 'Hours since API report',
          'hWE': 'Hours to Friday close', 'pdH': 'Distance to prior-day high', 'pdL': 'Distance to prior-day low',
          'swH': 'Prior-day high swept & rejected', 'swL': 'Prior-day low swept & reclaimed', 'asH': 'Distance to Asia high', 'asL': 'Distance to Asia low',
          'orL': 'London opening-range breakout', 'orN': 'New York opening-range breakout', 'dayRng': "Today's range so far",
          'vwD': 'Distance from daily VWAP', 'vwW': 'Distance from weekly VWAP', 'fvgB': 'Distance to bullish fair value gap',
          'fvgS': 'Distance to bearish fair value gap', 'spr': 'Brent-WTI spread ($)', 'spr24': 'Brent-WTI spread change 24h',
          'cl6': 'Brent vs WTI move 6h (%)', 'xau24': 'Gold move 24h (%)', 'btc6': 'BTC move 6h (%)', 'btc24': 'BTC move 24h (%)'}
UNITS = {'rsi14': '', 'rsi6': '', 'adx': '', 'atrp': '%', 'bbW': '%', 'hour': '', 'dow': '', 'bbPos': '', 'er20': '', 'vr1': 'x', 'vr5': 'x',
         'atrRatio': 'x', 'hEIA': 'h', 'sEIA': 'h', 'hAPI': 'h', 'sAPI': 'h', 'hWE': 'h', 'swH': '', 'swL': '', 'spr': '$', 'spr24': '$',
         'cl6': '%', 'xau24': '%', 'btc6': '%', 'btc24': '%'}


# ---------------------------------------------------------------- calendar (US Eastern time for EIA/API/Baker Hughes)
def us_dst(d):
    """True when US daylight saving time is on at UTC datetime d (2nd Sunday March 7:00 UTC .. 1st Sunday Nov 6:00 UTC)."""
    y = d.year
    m = datetime(y, 3, 8, 7, tzinfo=timezone.utc)
    m += timedelta(days=(6 - m.weekday()) % 7)
    n = datetime(y, 11, 1, 6, tzinfo=timezone.utc)
    n += timedelta(days=(6 - n.weekday()) % 7)
    return m <= d < n


def et_to_utc(day, hh, mm):
    """UTC datetime of hh:mm New York time on the given date."""
    base = datetime(day.year, day.month, day.day, hh, mm, tzinfo=timezone.utc)
    return base + timedelta(hours=4 if us_dst(base + timedelta(hours=5)) else 5)


# weeks where a US holiday moves the EIA report (Wed 10:30 ET -> Thu, usually 11:00 or 12:00 ET)
EIA_MOVED = {'2026-01-21': ('2026-01-22', 12, 0), '2026-02-18': ('2026-02-19', 12, 0), '2026-05-27': ('2026-05-28', 12, 0),
             '2026-06-24': ('2026-06-24', 10, 30), '2026-07-08': ('2026-07-09', 11, 0), '2026-09-09': ('2026-09-10', 12, 0),
             '2026-10-14': ('2026-10-15', 12, 0), '2026-11-11': ('2026-11-12', 12, 0), '2026-11-25': ('2026-11-25', 10, 30),
             '2026-12-30': ('2026-12-31', 11, 0)}


def events_around(ms):
    """Release times (ms) of EIA, API and Baker Hughes in the 3 weeks around ms."""
    d0 = datetime.fromtimestamp(ms / 1000, timezone.utc) - timedelta(days=10)
    eia, api, bh = [], [], []
    for k in range(22):
        d = (d0 + timedelta(days=k)).date()
        wd = d.weekday()
        if wd == 2:
            key = d.isoformat()
            if key in EIA_MOVED:
                dd, hh, mm = EIA_MOVED[key]
                eia.append(et_to_utc(datetime.fromisoformat(dd), hh, mm))
            else:
                eia.append(et_to_utc(d, 10, 30))
        elif wd == 1:
            api.append(et_to_utc(d, 16, 30))
        elif wd == 4:
            bh.append(et_to_utc(d, 13, 0))
    f = lambda xs: [int(x.timestamp() * 1000) for x in xs]
    return f(eia), f(api), f(bh)


def friday_cut(ms):
    """Friday 20:00 UTC at or after ms (end of the trading week for this bot: ICE Brent stops at 21:00/22:00 UTC)."""
    d = datetime.fromtimestamp(ms / 1000, timezone.utc)
    f = datetime(d.year, d.month, d.day, 20, tzinfo=timezone.utc) + timedelta(days=(4 - d.weekday()) % 7)
    if f.timestamp() * 1000 < ms:
        f += timedelta(days=7)
    return int(f.timestamp() * 1000)


def entry_block(close_ms):
    """Reason not to open a trade at this candle close, or ''. Playbook: no weekend, stand aside before EIA."""
    d = datetime.fromtimestamp(close_ms / 1000, timezone.utc)
    wd, hr = d.weekday(), d.hour
    if (wd == 4 and hr >= 18) or wd == 5 or wd == 6:
        return 'weekend (oil market closed or about to close)'
    if wd == 0 and hr < 2:
        return 'weekly reopen (prices can jump in the first hours)'
    if friday_cut(close_ms) - close_ms < 3 * H:
        return 'too close to the Friday close'
    eia, _, _ = events_around(close_ms)
    for e in eia:
        if -60 * 60_000 <= close_ms - e < 0 or 0 <= e - close_ms <= 60 * 60_000:
            return 'EIA inventory report within the hour'
    return ''


# ---------------------------------------------------------------- indicators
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
    cs = np.concatenate([[0.0], np.cumsum(x)])
    out = np.zeros_like(x)
    out[w - 1:] = cs[w:] - cs[:-w]
    return out


def align(base_t, other):
    """Close of another market at each base candle time (last known value, no look-ahead)."""
    if other is None or len(other) == 0:
        return np.full(len(base_t), np.nan)
    ot, oc = other[:, 0], other[:, 4]
    k = np.searchsorted(ot, base_t, side='right') - 1
    out = np.where(k >= 0, oc[np.clip(k, 0, None)], np.nan)
    return out


def pct(x, k):
    o = np.full_like(x, np.nan)
    o[k:] = (x[k:] / x[:-k] - 1) * 100
    return o


# ---------------------------------------------------------------- features + labels
def build(bz, cl=None, xau=None, btc=None, plan=None):
    """bz: array [t,o,h,l,c,v] of 1h candles (t = open time, ms). Returns features for every candle from START plus the
    long / short result (net R after fees) of a trade opened at that candle's close."""
    STOP_ATR, TP1_ATR, TP2_ATR, MAX_BARS = plan or (globals()['STOP_ATR'], globals()['TP1_ATR'], globals()['TP2_ATR'], globals()['MAX_BARS'])
    t, o, h, l, c, v = (bz[:, i].astype(float) for i in range(6))
    n = len(c)
    e20, e50, e200 = ema(c, 20), ema(c, 50), ema(c, 200)
    mac = ema(c, 12) - ema(c, 26)
    hist = mac - ema(mac, 9)
    A, A100 = wilder_atr(h, l, c, 14), wilder_atr(h, l, c, 100)
    R14, R6, X = rsi(c, 14), rsi(c, 6), adx(h, l, c)
    absd = np.concatenate([[0.0], np.abs(np.diff(c))])
    s20, q20 = win_sum(c, 20), win_sum(c * c, 20)
    mu = s20 / 20
    sd = np.sqrt(np.maximum(0, q20 / 20 - mu * mu))
    up, lo = mu + 2 * sd, mu - 2 * sd
    p20 = win_sum(absd, 20)
    v20prev = np.concatenate([[0.0], win_sum(v, 20)[:-1]]) / 20
    v5, v50 = win_sum(v, 5) / 5, win_sum(v, 50) / 50

    # day / week structure (UTC days, weeks start Monday)
    dts = [datetime.fromtimestamp(x / 1000, timezone.utc) for x in t]
    day = np.array([d.toordinal() for d in dts])
    hour = np.array([d.hour for d in dts])
    wk = np.array([d.isocalendar()[0] * 100 + d.isocalendar()[1] for d in dts])
    pdH = np.full(n, np.nan); pdL = np.full(n, np.nan); dH = np.full(n, np.nan); dL = np.full(n, np.nan)
    asH = np.full(n, np.nan); asL = np.full(n, np.nan); orL = np.zeros(n); orN = np.zeros(n)
    vwD = np.full(n, np.nan); vwW = np.full(n, np.nan)
    tp = (h + l + c) / 3
    prev = None; cur_h = cur_l = None; a_h = a_l = None; lo_rng = ny_rng = None; pv = vv = 0.0; wpv = wvv = 0.0; cur_wk = None
    for i in range(n):
        if day[i] != (day[i - 1] if i else None):
            if cur_h is not None:
                prev = (cur_h, cur_l)
            cur_h, cur_l, a_h, a_l, lo_rng, ny_rng, pv, vv = h[i], l[i], None, None, None, None, 0.0, 0.0
        else:
            cur_h, cur_l = max(cur_h, h[i]), min(cur_l, l[i])
        if wk[i] != cur_wk:
            cur_wk, wpv, wvv = wk[i], 0.0, 0.0
        if hour[i] < 7:
            a_h = h[i] if a_h is None else max(a_h, h[i])
            a_l = l[i] if a_l is None else min(a_l, l[i])
        ny_open = 13 if us_dst(dts[i]) else 14       # first hour after NYMEX 9:00 ET open
        if hour[i] == 7:
            lo_rng = (h[i], l[i])
        if hour[i] == ny_open:
            ny_rng = (h[i], l[i])
        pv += tp[i] * v[i]; vv += v[i]; wpv += tp[i] * v[i]; wvv += v[i]
        dH[i], dL[i] = cur_h, cur_l
        if prev:
            pdH[i], pdL[i] = prev
        if hour[i] >= 7 and a_h is not None:
            asH[i], asL[i] = a_h, a_l
        a = A[i] or 1e-9
        if lo_rng and hour[i] > 7:
            orL[i] = (c[i] - lo_rng[0]) / a if c[i] > lo_rng[0] else ((c[i] - lo_rng[1]) / a if c[i] < lo_rng[1] else 0)
        if ny_rng and hour[i] > ny_open:
            orN[i] = (c[i] - ny_rng[0]) / a if c[i] > ny_rng[0] else ((c[i] - ny_rng[1]) / a if c[i] < ny_rng[1] else 0)
        vwD[i] = pv / vv if vv > 0 else c[i]
        vwW[i] = wpv / wvv if wvv > 0 else c[i]

    # liquidity sweeps of the prior-day high/low in the last 3 candles (playbook strategy A)
    swH = np.zeros(n); swL = np.zeros(n)
    for i in range(3, n):
        if not np.isnan(pdH[i]):
            if h[i - 2:i + 1].max() > pdH[i] and c[i] < pdH[i]:
                swH[i] = 1
            if l[i - 2:i + 1].min() < pdL[i] and c[i] > pdL[i]:
                swL[i] = 1

    # nearest unfilled fair value gaps in the last 24 candles (playbook strategy C)
    fvgB = np.full(n, 10.0); fvgS = np.full(n, 10.0)
    for i in range(3, n):
        a = A[i] or 1e-9
        for k in range(i, max(2, i - 24), -1):
            if l[k] > h[k - 2] and fvgB[i] == 10.0:            # bullish gap [h[k-2], l[k]]
                if k == i or l[k + 1:i + 1].min() > h[k - 2]:
                    fvgB[i] = min(10.0, max(0.0, (c[i] - l[k]) / a))
            if h[k] < l[k - 2] and fvgS[i] == 10.0:            # bearish gap [h[k], l[k-2]]
                if k == i or h[k + 1:i + 1].max() < l[k - 2]:
                    fvgS[i] = min(10.0, max(0.0, (h[k] - c[i]) / a))

    # events, measured from the candle close
    hEIA = np.zeros(n); sEIA = np.zeros(n); hAPI = np.zeros(n); sAPI = np.zeros(n); hWE = np.zeros(n)
    cache = {}
    for i in range(n):
        ce = t[i] + H
        key = int(ce // (7 * 86400_000))
        if key not in cache:
            cache[key] = events_around(ce)
        eia, api, _ = cache[key]
        nx = [e for e in eia if e >= ce]; pv_ = [e for e in eia if e < ce]
        hEIA[i] = min(168, (nx[0] - ce) / H) if nx else 168
        sEIA[i] = min(168, (ce - pv_[-1]) / H) if pv_ else 168
        nx = [e for e in api if e >= ce]; pv_ = [e for e in api if e < ce]
        hAPI[i] = min(168, (nx[0] - ce) / H) if nx else 168
        sAPI[i] = min(168, (ce - pv_[-1]) / H) if pv_ else 168
        hWE[i] = (friday_cut(ce) - ce) / H

    # other markets
    clc, xauc, btcc = align(t, cl), align(t, xau), align(t, btc)
    spr = c - clc
    spr24 = np.full(n, np.nan); spr24[24:] = spr[24:] - spr[:-24]
    cl6 = pct(c, 6) - pct(clc, 6)

    idx = np.arange(START, n)
    Ai = A[idx]
    lag = lambda k: (c[idx] - c[idx - k]) / Ai
    with np.errstate(divide='ignore', invalid='ignore'):
        cols = [lag(1), lag(3), lag(6), lag(12), lag(24), lag(48), R14[idx], R6[idx], hist[idx] / Ai,
                (c[idx] - e20[idx]) / Ai, (c[idx] - e50[idx]) / Ai, (c[idx] - e200[idx]) / Ai, (e20[idx] - e20[idx - 5]) / Ai,
                Ai / c[idx] * 100, Ai / np.where(A100[idx] > 0, A100[idx], Ai),
                np.where(up[idx] > lo[idx], (c[idx] - lo[idx]) / (up[idx] - lo[idx]), 0.5), (up[idx] - lo[idx]) / c[idx] * 100,
                X[idx], np.where(p20[idx] > 0, np.abs(c[idx] - c[idx - 20]) / p20[idx], 0),
                np.where(v20prev[idx] > 0, v[idx] / v20prev[idx], 1), np.where(v50[idx] > 0, v5[idx] / v50[idx], 1),
                (h[idx] - np.maximum(o[idx], c[idx])) / Ai, (np.minimum(o[idx], c[idx]) - l[idx]) / Ai, (c[idx] - o[idx]) / Ai,
                hour[idx].astype(float), np.array([dts[i].weekday() for i in idx], float),
                hEIA[idx], sEIA[idx], hAPI[idx], sAPI[idx], hWE[idx],
                (c[idx] - pdH[idx]) / Ai, (c[idx] - pdL[idx]) / Ai, swH[idx], swL[idx],
                (c[idx] - asH[idx]) / Ai, (c[idx] - asL[idx]) / Ai, orL[idx], orN[idx], (dH[idx] - dL[idx]) / Ai,
                (c[idx] - vwD[idx]) / Ai, (c[idx] - vwW[idx]) / Ai, fvgB[idx], fvgS[idx],
                spr[idx], spr24[idx], cl6[idx], pct(xauc, 24)[idx], pct(btcc, 6)[idx], pct(btcc, 24)[idx]]
    Xm = np.nan_to_num(np.column_stack(cols).astype(float), nan=0.0, posinf=0.0, neginf=0.0)

    # labels: the trade plan, simulated on the following 1h candles
    rows = n - START
    yL, yS = np.zeros(rows), np.zeros(rows)
    xL, xS = np.zeros(rows, int), np.zeros(rows, int)
    whyL, whyS = [''] * rows, [''] * rows
    for r in range(rows):
        i = r + START
        p, a_ = c[i], A[i]
        cut = friday_cut(t[i] + H)
        for d in (1, -1):
            sl, t1, R, j, why = p - d * STOP_ATR * a_, False, None, i, ''
            for j in range(i + 1, min(n, i + 1 + MAX_BARS)):
                if (l[j] <= sl) if d > 0 else (h[j] >= sl):
                    R, why = (0.5, 'TP1 then entry') if t1 else (-1.0, 'stop'); break
                if not t1 and ((h[j] >= p + d * TP1_ATR * a_) if d > 0 else (l[j] <= p + d * TP1_ATR * a_)):
                    t1, sl = True, p
                if (h[j] >= p + d * TP2_ATR * a_) if d > 0 else (l[j] <= p + d * TP2_ATR * a_):
                    R, why = 0.5 * TP1_ATR / STOP_ATR + 0.5 * TP2_ATR / STOP_ATR, 'TP2'; break
                if t[j] + H >= cut:
                    break
            if R is None:
                j = min(max(j, i), n - 1)
                rr = d * (c[j] - p) / (STOP_ATR * a_)
                R = 0.5 * TP1_ATR / STOP_ATR + 0.5 * rr if t1 else rr
                why = 'Friday close' if t[j] + H >= cut else 'time limit'
                if j >= n - 1 and t[j] + H < cut:
                    j = n                                  # not finished yet: never trained on, never traded in tests
            net = R - FEE_PCT / (STOP_ATR * a_ / p * 100)
            if d > 0:
                yL[r], xL[r], whyL[r] = net, j - START, why
            else:
                yS[r], xS[r], whyS[r] = net, j - START, why
    tt = t[idx]
    ex = lambda x: np.where(x < rows, tt[np.clip(x, 0, rows - 1)] + H, 2.0 ** 62)    # when each trade finished (ms)
    return dict(X=Xm, yL=yL, yS=yS, xL=xL, xS=xS, eL=ex(xL), eS=ex(xS), whyL=whyL, whyS=whyS, t=tt, c=c[idx], atr=A[idx], rows=rows,
                plan=(STOP_ATR, TP1_ATR, TP2_ATR, MAX_BARS))


def finished(d, before_ms):
    """Rows whose long and short trades had both closed by before_ms (the only rows a model may learn from)."""
    return (d['eL'] <= before_ms) & (d['eS'] <= before_ms)


def train_set(d, before_ms, extra=None):
    """Training rows from Brent plus, when given, WTI (same features from the WTI side): twice the history."""
    parts = [d] + ([extra] if extra is not None else [])
    X, L, S = [], [], []
    for p in parts:
        ok = finished(p, before_ms)
        X.append(p['X'][ok]); L.append(p['yL'][ok]); S.append(p['yS'][ok])
    return np.vstack(X), np.concatenate(L), np.concatenate(S)


def model(leaf):
    return HistGradientBoostingRegressor(max_iter=150, learning_rate=0.05, max_leaf_nodes=15, min_samples_leaf=leaf,
                                         l2_regularization=1.0, random_state=0)


def fit_pair(X, yL, yS, leaf):
    mL, mS = model(leaf), model(leaf)
    mL.fit(X, np.clip(yL, -1.5, 1.6))
    mS.fit(X, np.clip(yS, -1.5, 1.6))
    return mL, mS


class Ens:
    """Average of several models, each trained on a random 80% of the rows (steadier than one model)."""
    def __init__(self, ms):
        self.ms = ms

    def predict(self, x):
        return np.mean([m.predict(x) for m in self.ms], axis=0)


def fit_ens(X, yL, yS, leaf, k=5):
    if k <= 1:
        return fit_pair(X, yL, yS, leaf)
    rng = np.random.default_rng(7)
    L, S = [], []
    for i in range(k):
        ix = rng.random(len(yL)) < 0.8
        a, b = model(leaf), model(leaf)
        a.set_params(random_state=i); b.set_params(random_state=i)
        a.fit(X[ix], np.clip(yL[ix], -1.5, 1.6)); b.fit(X[ix], np.clip(yS[ix], -1.5, 1.6))
        L.append(a); S.append(b)
    return Ens(L), Ens(S)


def explain(mL, mS, Xtr, x):
    pL, pS = float(mL.predict(x)[0]), float(mS.predict(x)[0])
    med = np.median(Xtr, axis=0)
    probe = np.repeat(x, len(NAMES), axis=0)
    probe[np.arange(len(NAMES)), np.arange(len(NAMES))] = med
    effL, effS = pL - mL.predict(probe), pS - mS.predict(probe)
    feats = []
    for i, k in enumerate(NAMES):
        v = float(x[0, i])
        feats.append({'k': k, 'name': LABELS[k], 'v': round(v, 3), 'unit': UNITS.get(k, ' ATR'), 'pct': round(float((Xtr[:, i] < v).mean() * 100)),
                      'eL': round(float(effL[i]), 3), 'eS': round(float(effS[i]), 3)})
    return pL, pS, {'feats': feats, 'baseL': round(float(mL.predict(med[None, :])[0]), 3), 'baseS': round(float(mS.predict(med[None, :])[0]), 3)}


def size_trade(balance, entry, stop_dist, risk_pct, max_lev=20):
    """Position size so that the stop loses risk_pct of the wallet; leverage is the lowest that keeps margin <= 1/3 of the wallet."""
    risk = balance * risk_pct / 100
    stop_pct = stop_dist / entry * 100
    notional = risk / (stop_pct / 100)
    lev = max(1, min(max_lev, math.ceil(notional / max(1e-9, balance / 3))))
    if notional / lev > balance:                     # cannot afford it even at max leverage: trade smaller
        notional = balance * lev
        risk = notional * stop_pct / 100
    return {'risk': risk, 'notional': notional, 'lev': lev, 'margin': notional / lev, 'stopPct': stop_pct,
            'liqPct': 100 / lev * 0.9}


# ---------------------------------------------------------------- walk-forward backtest
def backtest(d, start_ms, th=0.3, leaf=60, retrain_h=168, wallet=100.0, risk_pct=2.5, max_lev=20, daily_losses=2, rule=None, extra=None,
             ens=1, session=False, trend=False):
    """Trades only on candles after start_ms, each with a model trained only on trades that had finished before it.
    rule: optional function(d, r) -> side (+1/-1/0) to test a fixed rule instead of the model (same exits, fees, sizing)."""
    rows, t = d['rows'], d['t']
    first = int(np.searchsorted(t, start_ms))
    trades, eq, bal, peak, maxdd = [], [], wallet, wallet, 0.0
    mL = mS = None
    next_train = first
    busy_until = -1
    day_losses = {}
    r = first
    ntrain = 0
    while r < rows:
        if rule is None and r >= next_train:
            Xt, Lt, St = train_set(d, int(t[r]), extra)
            ntrain = len(Lt)
            if ntrain >= 400:
                mL, mS = fit_ens(Xt, Lt, St, leaf, ens)
            next_train = r + retrain_h
        ce = int(t[r]) + H
        dkey = ce // 86400_000
        side = 0; exp = 0.0; pL = pS = 0.0
        if r > busy_until and not entry_block(ce) and day_losses.get(dkey, 0) < daily_losses:
            if rule is not None:
                side = rule(d, r)
            elif mL is not None:
                x = d['X'][r:r + 1]
                pL, pS = float(mL.predict(x)[0]), float(mS.predict(x)[0])
                best = 1 if pL >= pS else -1
                exp = max(pL, pS)
                if exp >= th:
                    side = best
                    hr = datetime.fromtimestamp(ce / 1000, timezone.utc).hour
                    if session and not (7 <= hr < 20):
                        side = 0
                    if trend and side * d['X'][r, NAMES.index('d50')] < 0:
                        side = 0
        if side:
            y, xe, why = (d['yL'][r], d['xL'][r], d['whyL'][r]) if side > 0 else (d['yS'][r], d['xS'][r], d['whyS'][r])
            if xe >= rows:                       # still running at the end of the data: leave it out
                break
            sz = size_trade(bal, d['c'][r], d['plan'][0] * d['atr'][r], risk_pct, max_lev)
            R_gross = y + FEE_PCT / sz['stopPct']
            fee = sz['notional'] * FEE_PCT / 100
            pnl = R_gross * sz['risk'] - fee
            bal += pnl
            peak = max(peak, bal)
            maxdd = max(maxdd, (peak - bal) / peak * 100)
            xd = (int(t[xe]) + H) // 86400_000
            if pnl < 0:
                day_losses[xd] = day_losses.get(xd, 0) + 1
            trades.append({'t': ce, 'exitT': int(t[xe]) + H, 'side': side, 'entry': round(float(d['c'][r]), 2), 'R': round(float(pnl / sz['risk']), 3),
                           'pnl': round(float(pnl), 2), 'bal': round(float(bal), 2), 'lev': sz['lev'], 'notional': round(sz['notional'], 2),
                           'stopPct': round(sz['stopPct'], 2), 'why': why, 'exp': round(exp, 3), 'pL': round(pL, 3), 'pS': round(pS, 3)})
            eq.append([int(t[xe]) + H, round(float(bal), 2)])
            busy_until = xe
        r += 1
    wins = sum(1 for x in trades if x['pnl'] > 0)
    gp = sum(x['pnl'] for x in trades if x['pnl'] > 0); gl = -sum(x['pnl'] for x in trades if x['pnl'] < 0)
    return {'from': int(t[first]) + H if first < rows else None, 'to': int(t[-1]) + H, 'start': wallet, 'end': round(bal, 2),
            'trades': len(trades), 'wins': wins, 'win': round(wins / len(trades) * 100, 1) if trades else 0,
            'sumR': round(sum(x['R'] for x in trades), 2), 'avgR': round(sum(x['R'] for x in trades) / len(trades), 3) if trades else 0,
            'pf': round(gp / gl, 2) if gl else None, 'maxDD': round(maxdd, 1), 'list': trades, 'equity': eq,
            'tp2': sum(1 for x in trades if x['why'] == 'TP2'), 'stops': sum(1 for x in trades if x['why'] == 'stop'),
            'longs': sum(1 for x in trades if x['side'] > 0), 'avgLev': round(sum(x['lev'] for x in trades) / len(trades), 1) if trades else 0}


def sweep_rule(d, r):
    """Playbook strategy A on 1h candles: prior-day low swept and reclaimed in an up-trend -> long (mirror for short)."""
    f = dict(zip(NAMES, d['X'][r]))
    if f['swL'] and f['d50'] > 0:
        return 1
    if f['swH'] and f['d50'] < 0:
        return -1
    return 0
