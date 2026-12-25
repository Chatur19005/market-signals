#!/usr/bin/env python3
"""Bot 5 research: walk-forward tests. python meta/research.py [ens]  (writes a Markdown table to the job summary)"""
import os, sys, time, json
from datetime import datetime, timezone
import numpy as np
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import meta_core as mc
sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'oil'))
import oil_bot as ob

ms = lambda s: int(datetime.fromisoformat(s).replace(tzinfo=timezone.utc).timestamp() * 1000)
ENS = int(sys.argv[1]) if len(sys.argv) > 1 else 3
LONG = os.environ.get('LONG', '0') == '1'
STEP = int(os.environ.get('STEP_DAYS', '60' if LONG else '14'))
t0 = time.time()
raw = {k: ob.gate(c) for k, c in mc.MARKETS.items()}
if LONG:
    nowms = int(time.time() * 1000)
    for k in mc.CB:
        raw[k] = mc.coinbase_hist(k, ms('2019-01-01'), nowms)
for k, b in raw.items():
    print(k, len(b), datetime.fromtimestamp(b[0, 0] / 1000, timezone.utc).date() if len(b) else '-', flush=True)
ds = [mc.build(raw[k], k, raw['BTC']) for k in mc.MARKETS if len(raw[k]) > 1500]
T = mc.stack(ds)
print('rows', len(T['t']), 'built in', round(time.time() - t0), 's', flush=True)
for d in ds:
    print(d['key'], 'rows', d['rows'], 'fill rate L/S', round(d['fL'].mean(), 2), round(d['fS'].mean(), 2),
          'avg R limit L/S', round(d['lL'].mean(), 3), round(d['lS'].mean(), 3), 'market L/S', round(d['mL'].mean(), 3), round(d['mS'].mean(), 3), flush=True)
now = int(time.time() * 1000)
first = int(T['t'][0])
base_from = first + (365 if LONG else 100) * 86400_000
meta_from = base_from + (180 if LONG else 75) * 86400_000
bp, q, XM = mc.walk_forward(T, base_from, meta_from, step_days=STEP, ens=ENS)
print('walk-forward', round(time.time() - t0), 's', 'meta from', datetime.fromtimestamp(meta_from / 1000, timezone.utc).date(), flush=True)

# variant without the other bots' knowledge (no Bot 1 score/filters, no base-ML predictions)
drop = [mc.BASE.index(k) for k in ('b1score', 'b1dir', 'b1weak', 'b1chop', 'b1spike', 'b1trend4h')]
keep = [i for i in range(len(mc.BASE)) if i not in drop]
T2 = dict(T); T2['X'] = T['X'][:, keep]
q2 = np.full_like(q, np.nan)
step = STEP * 86400_000; s = meta_from
while s < T['t'][-1] + mc.H:
    ok = (T['elL'] <= s) & (T['elS'] <= s); win = (T['t'] >= s) & (T['t'] < s + step)
    if ok.sum() > 2000 and win.any():
        a, b = mc.fit(T2['X'][ok], T['lL'][ok], T['lS'][ok], 200, ENS)
        q2[win, 0], q2[win, 1] = a.predict(T2['X'][win]), b.predict(T2['X'][win])
    s += step
q2[np.isnan(q[:, 0])] = np.nan

periods = [('all test', meta_from), ('last 12 months', now - 365 * 86400_000), ('last 6 months', now - 182 * 86400_000), ('last 3 months', now - 91 * 86400_000), ('last 30 days', now - 30 * 86400_000)]
rows = []
def add(name, qq, mode, th):
    for pn, st in periods:
        r = mc.simulate(T, qq, ds, max(st, meta_from), th=th, mode=mode)
        rows.append((name, pn, r))
        print(name, pn, {k: r[k] for k in ('orders', 'filled', 'win', 'sumR', 'end', 'maxDD')}, flush=True)
for th in (0.1, 0.15, 0.2):
    add(f'Bot5 limit th{th}', q, 'limit', th)
add('Bot5 limit, no bot features th0.15', q2, 'limit', 0.15)
add('Base ML (Bot 2 style) market orders th0.3', bp, 'market', 0.3)
lines = ['| variant | period | orders | filled | in profit | sum R | $100 → | worst drop | by market (trades, R) |', '|---|---|---|---|---|---|---|---|---|']
for name, pn, r in rows:
    bm = ' '.join(f"{k}:{v[0]}/{v[1]}" for k, v in r['byMarket'].items()) if pn == 'all test' else ''
    lines.append(f"| {name} | {pn} | {r['orders']} | {r['filled']} | {r['win']}% | {r['sumR']} | {r['end']} | {r['maxDD']}% | {bm} |")
lines.append(f"\nLONG={LONG} step {STEP}d, meta test from {datetime.fromtimestamp(meta_from/1000, timezone.utc).date()}, ens {ENS}, {round(time.time()-t0)} s")
with open(os.environ.get('GITHUB_STEP_SUMMARY', '/dev/stdout'), 'a') as f:
    f.write('\n'.join(lines) + '\n')
