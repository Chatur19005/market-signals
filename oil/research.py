#!/usr/bin/env python3
"""Bot 4 research: walk-forward test of one variant (python oil/research.py VARIANT). Writes a Markdown summary."""
import json, os, sys, time
from datetime import datetime, timezone
import numpy as np
import oil_core as oc
import oil_bot as ob

V = {'base': {}, 'ens5': {'ens': 5}, 'daily': {'retrain_h': 24}, 'session': {'session': True}, 'trend': {'trend': True},
     'th04': {'th': 0.4}, 'stop2': {'plan': (2.0, 2.0, 4.0, 36)}, 'stop2_ens5': {'plan': (2.0, 2.0, 4.0, 36), 'ens': 5},
     'ens5_daily': {'ens': 5, 'retrain_h': 24}, 'ens5_th04': {'ens': 5, 'th': 0.4}, 'ens5_session': {'ens': 5, 'session': True},
     'ens5_trend': {'ens': 5, 'trend': True}, 'stop2_th04': {'plan': (2.0, 2.0, 4.0, 36), 'th': 0.4},
     'stop2_ens5_trend': {'plan': (2.0, 2.0, 4.0, 36), 'ens': 5, 'trend': True}}
ms = lambda s: int(datetime.fromisoformat(s).replace(tzinfo=timezone.utc).timestamp() * 1000)
bz = ob.gate('BZ_USDT'); cl = ob.gate('CL_USDT')
xau = ob.gate('XAU_USDT', since_ms=int(bz[0, 0]) - 400 * oc.H); btc = ob.gate('BTC_USDT', since_ms=int(bz[0, 0]) - 400 * oc.H)
out = []
for name in sys.argv[1:]:
    kw = dict(V[name]); plan = kw.pop('plan', None)
    t0 = time.time()
    D = oc.build(bz, cl, xau, btc, plan); DC = oc.build(cl, bz, xau, btc, plan)
    r = oc.backtest(D, ms('2026-08-01'), extra=DC, risk_pct=2.5, **kw)
    now = int(time.time() * 1000)
    per = {}
    for pn, a, b in [('Aug1-Sep22', ms('2026-08-01'), ms('2026-09-23')), ('Sep23-Dec23 (3m)', ms('2026-09-23'), now), ('last 30d', now - 30 * 86400_000, now)]:
        L = [x for x in r['list'] if a <= x['t'] < b]
        bal = pk = 100.0; dd = 0
        for x in L:
            bal += bal * 0.025 * x['R']; pk = max(pk, bal); dd = max(dd, (pk - bal) / pk * 100)
        per[pn] = (len(L), sum(1 for x in L if x['R'] > 0), round(sum(x['R'] for x in L), 2), round(bal, 2), round(dd, 1))
    out.append((name, per, round(time.time() - t0)))
    print(name, per, flush=True)
lines = ['| variant | period | trades | wins | sum R | $100 → | worst drop |', '|---|---|---|---|---|---|---|']
for name, per, s in out:
    for pn, (n, w, R, bal, dd) in per.items():
        lines.append(f'| {name} | {pn} | {n} | {w} | {R} | {bal} | {dd}% |')
with open(os.environ.get('GITHUB_STEP_SUMMARY', '/dev/stdout'), 'a') as f:
    f.write('\n'.join(lines) + '\n')
