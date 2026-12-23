/* Robo — Bot 3: a trade-analyst robot that lives on the page.
 * Every minute it looks at every open trade of Bot 1 (rule bot) and Bot 2 (ML bot) and works out:
 *   • live result in R, distance to stop / TP1 / TP2 in ATR, time left
 *   • indicators on 15m, 1h and 4h (RSI, MACD, ADX/DI, EMA 20/50, Bollinger, Stochastic) — do they agree with the trade?
 *   • candlestick patterns on the last candles (engulfing, hammer, star, harami, soldiers/crows…)
 *   • Monte Carlo: 3,000 simulated futures built from the last 3 days of real 5-minute candles → odds of TP1 / TP2 / stop
 *   • a random-forest model trained on this market's 1h candles (tested on the newest 300 hours; ignored if it has no edge)
 *   • order book: buyers vs sellers within 0.5% of the price
 * → a health score (0-100), a verdict (Healthy / Watch / Danger), findings and suggestions, and a copyable report.
 * Skills: technicalindicators (github.com/anandanand84/technicalindicators) and ml-random-forest (github.com/mljs/random-forest),
 * bundled in robo-skills.js. Paper-trade analysis only, not financial advice.
 */
(() => {
  'use strict';
  const S = window.RoboSkills;
  const RM = window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
  const ML_SRC = ['https://raw.githubusercontent.com/Chatur19005/market-signals/ml-state/ml.json', 'https://api.github.com/repos/Chatur19005/market-signals/contents/ml.json?ref=ml-state'];
  const GATE = 'https://api.gateio.ws/api/v4';
  const TFH = { '15m': 0.25, '1h': 1, '4h': 4, '1d': 24 };
  const PG = () => window.__page || {};
  const A = () => PG().ASSETS || { BTC: { label: 'BTC', kind: 'spot', pair: 'BTC_USDT', d: 1 } };
  const lbl = k => (A()[k] ? A()[k].label : k);
  const dp = k => (A()[k] ? A()[k].d : 2);
  const P = (x, k) => (x == null || !isFinite(x) ? '—' : '$' + Number(x).toLocaleString('en-US', { minimumFractionDigits: dp(k), maximumFractionDigits: dp(k) }));
  const R2 = x => (x >= 0 ? '+' : '') + x.toFixed(2) + 'R';
  const pc = x => Math.round(x * 100) + '%';
  const E = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const state = { trades: [], at: 0, busy: false, ml: null, cache: {}, models: {}, msgs: [], msgI: 0, open: false, err: null };

  // ------------------------------------------------------------------ data
  async function getJSON(u, ms = 12000) { const ac = new AbortController(), to = setTimeout(() => ac.abort(), ms); try { const r = await fetch(u, { signal: ac.signal, cache: 'no-store' }); if (!r.ok) throw new Error(r.status); return await r.json(); } finally { clearTimeout(to); } }
  async function bars(k, tf, n, maxAgeMs) {
    const key = k + tf + n, c = state.cache[key];
    if (c && Date.now() - c.at < maxAgeMs) return c.b;
    let b;
    if (typeof PG().candles === 'function') b = await PG().candles(k, tf, n);
    else { const j = await getJSON(`${GATE}/spot/candlesticks?currency_pair=${k}_USDT&interval=${tf}&limit=${n}`); b = j.map(r => ({ t: +r[0] * 1000, o: +r[5], h: +r[3], l: +r[4], c: +r[2], v: +r[6] })); }
    const ms = TFH[tf] ? TFH[tf] * 36e5 : 3e5;
    b = b.filter(x => x.t + ms <= Date.now() + 1000 || tf === '5m');   // finished candles (5m keeps the live one for the latest price)
    state.cache[key] = { at: Date.now(), b };
    return b;
  }
  async function book(k) {
    const a = A()[k]; if (!a) return null;
    try {
      const j = a.kind === 'spot' ? await getJSON(`${GATE}/spot/order_book?currency_pair=${a.pair}&limit=100`, 8000) : await getJSON(`${GATE}/futures/usdt/order_book?contract=${a.contract}&limit=50`, 8000);
      const rows = x => (x || []).map(r => Array.isArray(r) ? [+r[0], +r[1]] : [+r.p, +r.s]);
      const bids = rows(j.bids), asks = rows(j.asks); if (!bids.length || !asks.length) return null;
      const mid = (bids[0][0] + asks[0][0]) / 2, w = mid * 0.005;
      const bv = bids.filter(r => r[0] >= mid - w).reduce((s, r) => s + r[0] * r[1], 0), av = asks.filter(r => r[0] <= mid + w).reduce((s, r) => s + r[0] * r[1], 0);
      return bv + av > 0 ? { imb: (bv - av) / (bv + av), bv, av } : null;
    } catch (e) { return null; }
  }
  async function loadML() {
    for (const u of ML_SRC) { try { const r = await fetch(u + (u.includes('raw.') ? '?t=' + Math.floor(Date.now() / 60000) : ''), { cache: 'no-store', headers: u.includes('api.github') ? { Accept: 'application/vnd.github.raw+json' } : {} }); if (r.ok) { const j = await r.json(); if (j && j.updated) return j; } } catch (e) { } }
    return null;
  }
  function openTrades() {
    const out = [];
    try {
      for (const [id, t] of Object.entries((PG().AT && PG().AT.opens) || {})) {
        if (!t || !t.entry) continue;
        const r0 = t.r0 || (t.tp1Hit ? Math.abs(t.tp1 - t.entry) : Math.abs(t.entry - t.sl)) || Math.abs(t.tp1 - t.entry);
        out.push({ id: 'b1:' + id, bot: 'Bot 1', k: t.asset || id.split('@')[0], tf: t.tf || '1h', side: t.side, entry: t.entry, sl: t.sl, tp1: t.tp1, tp2: t.tp2, tp1Hit: !!t.tp1Hit, opened: t.opened, r0 });
      }
    } catch (e) { }
    const ml = state.ml;
    if (ml && ml.open) for (const [lane, t] of Object.entries(ml.open)) out.push({ id: 'b2:' + lane, bot: 'Bot 2 (ML)', k: 'BTC', tf: lane, side: t.side, entry: t.entry, sl: t.sl, tp1: t.tp1, tp2: t.tp2, tp1Hit: !!t.tp1Hit, opened: t.opened, r0: Math.abs(t.entry - t.sl0) });
    return out;
  }

  // ------------------------------------------------------------------ skills
  function tfRead(b, side) {
    const c = b.map(x => x.c), h = b.map(x => x.h), l = b.map(x => x.l), last = a => a[a.length - 1];
    const rsi = last(S.RSI.calculate({ values: c, period: 14 }));
    const mac = S.MACD.calculate({ values: c, fastPeriod: 12, slowPeriod: 26, signalPeriod: 9, SimpleMAOscillator: false, SimpleMASignal: false });
    const mh = mac.length > 1 ? mac[mac.length - 1].histogram : 0, mh0 = mac.length > 1 ? mac[mac.length - 2].histogram : 0;
    const adx = last(S.ADX.calculate({ close: c, high: h, low: l, period: 14 })) || { adx: 0, pdi: 0, mdi: 0 };
    const e20 = last(S.EMA.calculate({ values: c, period: 20 })), e50 = last(S.EMA.calculate({ values: c, period: 50 }));
    const bb = last(S.BollingerBands.calculate({ values: c, period: 20, stdDev: 2 })) || {};
    const st = last(S.Stochastic.calculate({ high: h, low: l, close: c, period: 14, signalPeriod: 3 })) || { k: 50 };
    const p = last(c), votes = [];
    const v = (name, dir, txt) => votes.push({ name, dir, txt });
    v('Trend (EMA 20 vs 50)', e20 > e50 ? 1 : -1, e20 > e50 ? 'EMA 20 above EMA 50' : 'EMA 20 below EMA 50');
    v('Momentum (MACD)', mh > 0 ? 1 : -1, `MACD ${mh > 0 ? 'positive' : 'negative'}${Math.sign(mh) === Math.sign(mh - mh0) ? ' and growing' : ' but fading'}`);
    v('Direction (DI)', adx.pdi > adx.mdi ? 1 : -1, `${adx.pdi > adx.mdi ? 'Buyers' : 'Sellers'} lead (ADX ${Math.round(adx.adx)})`);
    v('RSI', rsi > 55 ? 1 : rsi < 45 ? -1 : 0, `RSI ${Math.round(rsi)}${rsi > 70 ? ' (overbought)' : rsi < 30 ? ' (oversold)' : ''}`);
    const pb = bb.upper > bb.lower ? (p - bb.lower) / (bb.upper - bb.lower) : 0.5;
    v('Bollinger', pb > 0.6 ? 1 : pb < 0.4 ? -1 : 0, `Price at ${Math.round(pb * 100)}% of the Bollinger band`);
    v('Stochastic', st.k > 60 ? 1 : st.k < 40 ? -1 : 0, `Stochastic ${Math.round(st.k)}`);
    const agree = votes.reduce((s, x) => s + x.dir * side, 0);
    return { votes, agree, rsi, adx: adx.adx, trendStrong: adx.adx > 25, extreme: side > 0 ? rsi > 72 : rsi < 28 };
  }
  function patterns(b) {
    const found = [];
    for (const n of [3, 2, 1]) {
      const s = b.slice(-n - 2);
      const inp = { open: s.map(x => x.o), high: s.map(x => x.h), low: s.map(x => x.l), close: s.map(x => x.c) };
      for (const [name, [fn, dir]] of Object.entries(S.patterns)) { try { if (fn(inp) && !found.some(f => f.name === name)) found.push({ name, dir }); } catch (e) { } }
    }
    return found;
  }
  // Monte Carlo from real recent 5-minute candles (drift removed, so it is neutral about direction)
  function monteCarlo(t, b5, price, leftMs) {
    const src = b5.slice(-865, -1).filter(x => x.o > 0);
    if (src.length < 200) return null;
    const bars = src.map(x => [Math.log(x.c / x.o), Math.log(x.h / x.o), Math.log(x.l / x.o)]);
    const drift = bars.reduce((s, x) => s + x[0], 0) / bars.length;
    const steps = Math.max(1, Math.min(600, Math.round(leftMs / 3e5))), N = 3000;
    let tp1 = 0, tp2 = 0, sl = 0, be = 0, sumR = 0; const tTP1 = [];
    const r0 = t.r0 || Math.abs(t.entry - t.sl), Rof = x => t.side * (x - t.entry) / r0;
    let seed = 12345; const rnd = () => (seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296;
    for (let n = 0; n < N; n++) {
      let p = price, stop = t.sl, hit1 = t.tp1Hit, res = null;
      for (let s = 0; s < steps; s++) {
        const [cr, hr, lr] = bars[(rnd() * bars.length) | 0];
        const hi = p * Math.exp(hr - drift), lo = p * Math.exp(lr - drift), cl = p * Math.exp(cr - drift);
        const adverse = t.side > 0 ? lo <= stop : hi >= stop, fav1 = t.side > 0 ? hi >= t.tp1 : lo <= t.tp1, fav2 = t.side > 0 ? hi >= t.tp2 : lo <= t.tp2;
        if (adverse) { res = hit1 ? 'be' : 'sl'; break; }
        if (!hit1 && fav1) { hit1 = true; stop = t.entry; if (!t.tp1Hit) { tp1++; tTP1.push((s + 1) * 5); } }
        if (fav2) { res = 'tp2'; break; }
        p = cl;
      }
      let R;
      if (res === 'tp2') { tp2++; R = hit1 ? 0.5 * Rof(t.tp1) + 0.5 * Rof(t.tp2) : Rof(t.tp2); }
      else if (res === 'sl') { sl++; R = -1; }
      else if (res === 'be') { be++; R = 0.5 * Rof(t.tp1); }
      else R = hit1 ? 0.5 * Rof(t.tp1) + 0.5 * Rof(p) : Rof(p);
      sumR += R;
    }
    tTP1.sort((a, b) => a - b);
    return { pTP1: t.tp1Hit ? 1 : tp1 / N, pTP2: tp2 / N, pSL: sl / N, pBE: be / N, expR: sumR / N, medTP1min: tTP1.length ? tTP1[tTP1.length >> 1] : null, steps, paths: N, sample: bars.length };
  }
  // random forest on 1h candles: will price be higher in 4 hours?
  function rfFeatures(b) {
    const c = b.map(x => x.c), h = b.map(x => x.h), l = b.map(x => x.l), v = b.map(x => x.v);
    const pad = (arr, n) => Array(n - arr.length).fill(NaN).concat(arr);
    const n = c.length, rsi = pad(S.RSI.calculate({ values: c, period: 14 }), n), atr = pad(S.ATR.calculate({ high: h, low: l, close: c, period: 14 }), n);
    const mac = pad(S.MACD.calculate({ values: c, fastPeriod: 12, slowPeriod: 26, signalPeriod: 9, SimpleMAOscillator: false, SimpleMASignal: false }).map(m => m.histogram), n);
    const adx = pad(S.ADX.calculate({ close: c, high: h, low: l, period: 14 }).map(a => a.adx), n);
    const e50 = pad(S.EMA.calculate({ values: c, period: 50 }), n);
    const X = [];
    for (let i = 0; i < n; i++) {
      const a = atr[i];
      if (i < 60 || !isFinite(a) || !isFinite(adx[i]) || !isFinite(mac[i])) { X.push(null); continue; }
      let va = 0; for (let j = i - 20; j < i; j++) va += v[j]; va /= 20;
      X.push([(c[i] - c[i - 1]) / a, (c[i] - c[i - 4]) / a, (c[i] - c[i - 12]) / a, (c[i] - c[i - 24]) / a, rsi[i], mac[i] / a, adx[i], (c[i] - e50[i]) / a, va ? v[i] / va : 1, a / c[i] * 100, new Date(b[i].t).getUTCHours()]);
    }
    return X;
  }
  // the random forest trains in a background worker so the page never freezes
  function rfFit(d, Sk) {
    const rf = new Sk.RandomForestClassifier(d.opts);
    rf.train(d.train.map(r => r[0]), d.train.map(r => r[1]));
    const pr = rf.predict(d.test.map(r => r[0]));
    const acc = pr.filter((p, i) => p === d.test[i][1]).length / d.test.length;
    const base = Math.max(d.test.filter(r => r[1] === 1).length, d.test.filter(r => r[1] === 0).length) / d.test.length;
    let pUp = 0.5; try { pUp = rf.predictProbability([d.now], 1)[0]; } catch (e) { pUp = rf.predict([d.now])[0]; }
    return { acc, base, pUp };
  }
  let worker = null, workerFail = false;
  function rfInWorker(d) {
    if (workerFail || typeof Worker === 'undefined') return Promise.resolve(null);
    try {
      if (!worker) {
        const url = new URL('robo-skills.js', document.baseURI).href;
        const code = `self.window=self;importScripts(${JSON.stringify(url)});self.onmessage=e=>{try{${rfFit.toString()};self.postMessage({ok:true,r:rfFit(e.data,self.RoboSkills)})}catch(err){self.postMessage({ok:false,e:String(err)})}}`;
        worker = new Worker(URL.createObjectURL(new Blob([code], { type: 'text/javascript' })));
      }
    } catch (e) { workerFail = true; return Promise.resolve(null); }
    return new Promise(res => {
      const to = setTimeout(() => { workerFail = true; res(null); }, 60000);
      worker.onmessage = e => { clearTimeout(to); if (!e.data.ok) workerFail = true; res(e.data.ok ? e.data.r : null); };
      worker.onerror = () => { clearTimeout(to); workerFail = true; res(null); };
      worker.postMessage(d);
    });
  }
  async function rfModel(k) {
    const m = state.models[k];
    if (m && Date.now() - m.at < 30 * 6e4) return m;
    const b = await bars(k, '1h', 1000, 10 * 6e4);
    const X = rfFeatures(b), H = 4, rows = [];
    for (let i = 0; i < b.length - H; i++) if (X[i]) rows.push([X[i], b[i + H].c > b[i].c ? 1 : 0]);
    if (rows.length < 500) return null;
    const test = rows.slice(-300), train = rows.slice(0, -300 - H);
    const opts = { nEstimators: 25, maxFeatures: 0.6, replacement: true, useSampleBagging: true, seed: 7, treeOptions: { maxDepth: 5, minNumSamples: 25 } };
    const t0 = performance.now(), now = X[X.length - 1];
    let res = null;
    try { res = await rfInWorker({ train, test, now, opts }); } catch (e) { res = null; }
    if (!res) res = rfFit({ train, test, now, opts }, S);       // fallback: same work on the page itself
    const { acc, base, pUp } = res;
    const out = { at: Date.now(), acc, base, edge: acc - base, useful: acc >= 0.53 && acc > base + 0.01, pUp, n: train.length, ms: Math.round(performance.now() - t0) };
    state.models[k] = out;
    return out;
  }

  // ------------------------------------------------------------------ analysis of one trade
  async function analyse(t) {
    const k = t.k, side = t.side, f = [], tips = [];
    const [b5, b15, b1h, b4h] = await Promise.all([bars(k, '5m', 900, 60e3), bars(k, '15m', 300, 3 * 6e4), bars(k, '1h', 300, 10 * 6e4), bars(k, '4h', 300, 30 * 6e4)]);
    const live = (PG().LIVE && PG().LIVE[k]) || b5[b5.length - 1].c;
    const atrArr = S.ATR.calculate({ high: b1h.map(x => x.h), low: b1h.map(x => x.l), close: b1h.map(x => x.c), period: 14 }), atr1h = atrArr[atrArr.length - 1];
    const r0 = t.r0 || Math.abs(t.entry - t.sl), Rnow = (t.tp1Hit ? 0.5 * side * (t.tp1 - t.entry) / r0 + 0.5 * side * (live - t.entry) / r0 : side * (live - t.entry) / r0);
    const maxMs = 48 * (TFH[t.tf] || 1) * 36e5, leftMs = Math.max(5 * 6e4, (t.opened || Date.now()) + maxMs - Date.now());
    const toSL = Math.abs(live - t.sl) / atr1h, toTP1 = t.tp1Hit ? 0 : Math.abs(t.tp1 - live) / atr1h, toTP2 = Math.abs(t.tp2 - live) / atr1h;
    // indicators
    const reads = { '15m': tfRead(b15, side), '1h': tfRead(b1h, side), '4h': tfRead(b4h, side) };
    const agreeTot = reads['15m'].agree * 0.6 + reads['1h'].agree + reads['4h'].agree * 0.8;
    for (const [tf, r] of Object.entries(reads)) {
      const pos = r.votes.filter(x => x.dir * side > 0).length, neg = r.votes.filter(x => x.dir * side < 0).length;
      f.push({ kind: pos > neg ? 'good' : neg > pos ? 'bad' : 'neutral', text: `${tf}: ${pos} of 6 indicators agree with the ${side > 0 ? 'long' : 'short'}, ${neg} against (${r.votes.filter(x => x.dir * side < 0).map(x => x.name.split(' (')[0]).join(', ') || 'none'})` });
      if (r.extreme) f.push({ kind: 'warn', text: `${tf} RSI ${Math.round(r.rsi)} is stretched in the trade's direction: a pullback is common from here` });
    }
    // patterns
    const pats = [...patterns(b15).map(p => ({ ...p, tf: '15m' })), ...patterns(b1h).map(p => ({ ...p, tf: '1h' }))].filter(p => p.dir !== 0);
    let patScore = 0;
    for (const p of pats) { patScore += p.dir * side; f.push({ kind: p.dir * side > 0 ? 'good' : 'bad', text: `${p.tf} candle pattern: ${p.name} (${p.dir > 0 ? 'bullish' : 'bearish'})` }); }
    // monte carlo
    const mc = monteCarlo({ ...t, r0 }, b5, live, leftMs);
    if (mc) f.push({ kind: mc.expR > 0.1 ? 'good' : mc.expR < -0.1 ? 'bad' : 'neutral', text: `Monte Carlo (${mc.paths.toLocaleString()} simulated paths from the last 3 days of real 5-min candles): ${t.tp1Hit ? '' : `TP1 first ${pc(mc.pTP1)}, `}TP2 ${pc(mc.pTP2)}, stop ${pc(mc.pSL)}, expected ${R2(mc.expR)}` });
    // random forest
    let rf = null; try { rf = await rfModel(k); } catch (e) { }
    if (rf) {
      const pSide = side > 0 ? rf.pUp : 1 - rf.pUp;
      f.push({ kind: !rf.useful ? 'neutral' : pSide > 0.55 ? 'good' : pSide < 0.45 ? 'bad' : 'neutral', text: rf.useful ? `Random forest (25 trees, ${rf.n} past hours): ${pc(pSide)} chance price moves the trade's way in the next 4h (tested ${pc(rf.acc)} right on the newest 300 hours)` : `Random forest: only ${pc(rf.acc)} right on the newest 300 hours (no real edge now), so I'm ignoring it` });
    }
    // order book
    const ob = await book(k);
    if (ob) f.push({ kind: ob.imb * side > 0.15 ? 'good' : ob.imb * side < -0.15 ? 'bad' : 'neutral', text: `Order book within 0.5%: ${ob.imb >= 0 ? 'buyers' : 'sellers'} heavier (${Math.round(Math.abs(ob.imb) * 100)}% imbalance)` });
    // health score
    let score = 50;
    if (mc) score += (mc.pTP1 * 0.5 + mc.pTP2 * 0.5 - mc.pSL) * 40 + Math.max(-1, Math.min(1, mc.expR)) * 10;
    score += Math.max(-15, Math.min(15, agreeTot * 1.5));
    if (rf && rf.useful) score += ((side > 0 ? rf.pUp : 1 - rf.pUp) - 0.5) * 30;
    if (ob) score += Math.max(-1, Math.min(1, ob.imb * side)) * 6;
    score += Math.max(-6, Math.min(6, patScore * 3));
    if (t.tp1Hit) score += 10;
    score = Math.round(Math.max(0, Math.min(100, score)));
    const verdict = score >= 62 ? 'Healthy' : score >= 45 ? 'Watch' : 'Danger';
    // suggestions
    if (t.tp1Hit) tips.push('TP1 is done and the stop sits at entry, so this trade can no longer lose (except a price gap).');
    else if (Rnow >= 0.7) tips.push(`It's already ${R2(Rnow)}: moving the stop to entry would make it risk-free.`);
    if (!t.tp1Hit && mc && mc.pSL > 0.55) tips.push(`The stop is more likely than TP1 (${pc(mc.pSL)} vs ${pc(mc.pTP1)}). Consider closing early or using a smaller size next time.`);
    if (reads['1h'].agree <= -2 && reads['15m'].agree <= -2) tips.push('Momentum on 15m and 1h has turned against the trade. Watch it closely.');
    if (reads['4h'].agree >= 3 && reads['1h'].agree >= 2) tips.push('The bigger charts still support the trade. Patience is usually rewarded here.');
    if (toSL < 0.5 && !t.tp1Hit) tips.push(`Price is only ${toSL.toFixed(2)} ATR from the stop.`);
    if (leftMs < 3 * 36e5) tips.push(`The bot closes it by itself in about ${Math.round(leftMs / 6e4)} minutes if no target is hit.`);
    if (mc && mc.medTP1min && !t.tp1Hit) tips.push(`When TP1 is reached in the simulations, the typical wait is about ${mc.medTP1min >= 120 ? Math.round(mc.medTP1min / 60) + ' hours' : mc.medTP1min + ' minutes'}.`);
    if (!tips.length) tips.push('Nothing urgent. Let the plan work.');
    return { ...t, live, Rnow, atr1h, toSL, toTP1, toTP2, leftMs, reads, pats, mc, rf, ob, score, verdict, findings: f, tips, at: Date.now() };
  }

  async function cycle() {
    if (state.busy || !S) return;
    state.busy = true; setMood('think');
    try {
      state.ml = (await loadML()) || state.ml;
      const ts = openTrades(), res = [];
      for (const t of ts) { try { res.push(await analyse(t)); } catch (e) { console.warn('Robo: analysis failed', t.id, e); } await sleep(20); }
      const prev = Object.fromEntries(state.trades.map(x => [x.id, x.verdict]));
      state.trades = res; state.at = Date.now(); state.err = null;
      for (const r of res) if (prev[r.id] && prev[r.id] !== r.verdict && r.verdict === 'Danger') say(`⚠️ ${lbl(r.k)} ${r.tf} ${r.side > 0 ? 'long' : 'short'} (${r.bot}) just turned Danger. Score ${r.score}.`, 9000, true);
      buildMessages(); render();
    } catch (e) { state.err = e.message; console.warn('Robo cycle error', e); }
    state.busy = false; setMood(worst());
  }
  const worst = () => !state.trades.length ? 'idle' : state.trades.some(t => t.verdict === 'Danger') ? 'danger' : state.trades.some(t => t.verdict === 'Watch') ? 'watch' : 'good';

  // ------------------------------------------------------------------ UI
  const css = `
#robo{position:fixed;left:0;top:0;z-index:40;width:112px;height:150px;pointer-events:none;will-change:transform}
#robo .bot{pointer-events:auto;cursor:pointer;background:none;border:0;padding:0;width:112px;height:150px;display:block;filter:drop-shadow(0 10px 14px rgba(0,0,0,.35));touch-action:none}
#robo .bot:focus-visible{outline:3px solid #8b5cf6;outline-offset:4px;border-radius:16px}
#robo svg{width:100%;height:100%;overflow:visible}
#robo .bob{animation:roboBob 2.4s ease-in-out infinite}
#robo .wave{animation:roboWave 1.2s linear infinite}
#robo .flame{animation:roboFlame .25s ease-in-out infinite alternate;transform-origin:56px 124px}
#robo .blink{animation:roboBlink 5s infinite;transform-origin:56px 52px}
#robo.think .ant{animation:roboPulse .5s ease-in-out infinite alternate}
#robo .ant{fill:#8b5cf6}#robo.good .ant{fill:#16c784}#robo.watch .ant{fill:#f0b90b}#robo.danger .ant{fill:#f0434f}#robo.idle .ant{fill:#8b94a5}
#robo.danger .visor{fill:#2a0f14}
@keyframes roboBob{0%,100%{transform:translateY(0)}50%{transform:translateY(-6px)}}
@keyframes roboWave{from{transform:translateX(0)}to{transform:translateX(-40px)}}
@keyframes roboFlame{from{transform:scaleY(.8);opacity:.75}to{transform:scaleY(1.15);opacity:1}}
@keyframes roboBlink{0%,92%,100%{transform:scaleY(1)}95%{transform:scaleY(.1)}}
@keyframes roboPulse{from{opacity:.35}to{opacity:1}}
#robo-say{position:fixed;z-index:41;max-width:min(290px,calc(100vw - 24px));background:#12161c;color:#e8eaed;border:1px solid #2e3644;border-radius:14px;padding:10px 12px;font:500 13px/1.4 Inter,system-ui,sans-serif;box-shadow:0 12px 30px rgba(0,0,0,.4);opacity:0;transform:translateY(6px);transition:opacity .3s,transform .3s;pointer-events:none}
#robo-say.on{opacity:1;transform:none}#robo-say.alert{border-color:#f0434f}
#robo-say b{color:#c4b5fd}
#robo-panel{position:fixed;z-index:60;right:16px;bottom:16px;width:min(460px,calc(100vw - 24px));max-height:min(78vh,760px);display:none;flex-direction:column;background:#0f1318;color:#e8eaed;border:1px solid #2a3140;border-radius:18px;box-shadow:0 24px 60px rgba(0,0,0,.55);font:14px/1.45 Inter,system-ui,sans-serif;overflow:hidden}
#robo-panel.open{display:flex}
#robo-panel header{display:flex;align-items:center;gap:10px;padding:12px 14px;border-bottom:1px solid #242b36;background:linear-gradient(90deg,rgba(139,92,246,.18),transparent)}
#robo-panel header b{font:700 16px "Space Grotesk",Inter,sans-serif}#robo-panel header small{display:block;color:#8b94a5;font-size:12px}
#robo-panel header .sp{flex:1}
#robo-panel button.rb{min-height:36px;min-width:36px;padding:0 12px;border-radius:9px;border:1px solid #2a3140;background:#181d25;color:#e8eaed;font:600 13px Inter,sans-serif;cursor:pointer}
#robo-panel button.rb:hover{border-color:#8b5cf6}
#robo-body{overflow:auto;padding:12px 14px 16px}
.rb-card{border:1px solid #242b36;border-radius:14px;padding:12px;margin-bottom:12px;background:#12161c}
.rb-top{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.rb-side{font-weight:700;font-size:12px;padding:2px 8px;border-radius:6px}.rb-side.L{background:rgba(22,199,132,.15);color:#16c784}.rb-side.S{background:rgba(240,67,79,.15);color:#f0434f}
.rb-v{margin-left:auto;font-weight:700;font-size:12px;letter-spacing:.05em;text-transform:uppercase;padding:3px 9px;border-radius:999px}
.rb-v.Healthy{background:rgba(22,199,132,.15);color:#16c784}.rb-v.Watch{background:rgba(240,185,11,.15);color:#f0b90b}.rb-v.Danger{background:rgba(240,67,79,.15);color:#f0434f}
.rb-score{display:flex;align-items:center;gap:10px;margin:10px 0 6px}
.rb-meter{flex:1;height:8px;border-radius:999px;background:linear-gradient(90deg,#f0434f,#f0b90b 50%,#16c784);position:relative}
.rb-meter i{position:absolute;top:-4px;width:4px;height:16px;border-radius:2px;background:#fff;box-shadow:0 0 0 2px #0f1318;transform:translateX(-2px)}
.rb-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px;margin:8px 0}
.rb-grid div{background:#181d25;border:1px solid #242b36;border-radius:8px;padding:5px 7px;font-size:11px;color:#8b94a5}.rb-grid b{display:block;color:#e8eaed;font:600 13px "JetBrains Mono",ui-monospace,monospace}
.rb-odds{display:flex;height:10px;border-radius:999px;overflow:hidden;margin:6px 0 2px;background:#181d25}
.rb-odds i{display:block;height:100%}
.rb-k{font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#8b94a5;margin:10px 0 4px}
.rb-f{margin:0;padding:0;list-style:none;display:grid;gap:4px;font-size:13px}
.rb-f li{display:grid;grid-template-columns:16px minmax(0,1fr);gap:6px}
.rb-tips{margin:0;padding-left:18px;font-size:13px;display:grid;gap:3px}
.rb-mono{font-family:"JetBrains Mono",ui-monospace,monospace}.rb-up{color:#16c784}.rb-dn{color:#f0434f}.rb-mu{color:#8b94a5}
.rb-empty{text-align:center;color:#8b94a5;padding:20px 8px}
@media(max-width:640px){#robo{width:84px;height:112px}#robo .bot{width:84px;height:112px}#robo-panel{right:8px;left:8px;bottom:8px;width:auto;max-height:82vh}.rb-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(prefers-reduced-motion:reduce){#robo .bob,#robo .wave,#robo .flame,#robo .blink,#robo.think .ant{animation:none}}`;
  const svg = `<svg viewBox="0 0 112 150" aria-hidden="true"><defs>
<linearGradient id="rbBody" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#eef1f7"/><stop offset="1" stop-color="#b9c1d3"/></linearGradient>
<linearGradient id="rbBoard" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stop-color="#7c3aed"/><stop offset="1" stop-color="#22d3ee"/></linearGradient>
<radialGradient id="rbGlow"><stop offset="0" stop-color="#67e8f9"/><stop offset="1" stop-color="#67e8f9" stop-opacity="0"/></radialGradient>
<clipPath id="rbWaveClip"><rect x="-6" y="128" width="124" height="22"/></clipPath></defs>
<g clip-path="url(#rbWaveClip)"><g class="wave" opacity=".55"><path d="M-40 138 q10 -6 20 0 t20 0 t20 0 t20 0 t20 0 t20 0 t20 0 t20 0 t20 0 V150 H-40Z" fill="#22d3ee" opacity=".35"/><path d="M-40 142 q10 -5 20 0 t20 0 t20 0 t20 0 t20 0 t20 0 t20 0 t20 0 t20 0" fill="none" stroke="#67e8f9" stroke-width="2"/></g></g>
<g class="bob">
 <ellipse class="flame" cx="56" cy="126" rx="26" ry="7" fill="url(#rbGlow)"/>
 <rect x="18" y="114" width="76" height="10" rx="5" fill="url(#rbBoard)"/><rect x="26" y="116" width="60" height="2.5" rx="1.2" fill="#fff" opacity=".45"/>
 <rect x="40" y="96" width="9" height="18" rx="4" fill="#9aa4b9"/><rect x="63" y="96" width="9" height="18" rx="4" fill="#9aa4b9"/>
 <rect x="31" y="70" width="50" height="32" rx="12" fill="url(#rbBody)" stroke="#8b95ab" stroke-width="1.5"/>
 <rect x="45" y="78" width="22" height="12" rx="4" fill="#1b2030"/><rect class="core" x="48" y="81" width="16" height="6" rx="3" fill="#8b5cf6"/>
 <path d="M31 80 q-14 4 -16 -10" stroke="#9aa4b9" stroke-width="6" stroke-linecap="round" fill="none"/><circle cx="15" cy="69" r="5" fill="#d7dce8"/>
 <path d="M81 80 q14 2 17 12" stroke="#9aa4b9" stroke-width="6" stroke-linecap="round" fill="none"/><circle cx="98" cy="93" r="5" fill="#d7dce8"/>
 <line x1="56" y1="22" x2="56" y2="12" stroke="#8b95ab" stroke-width="3"/><circle class="ant" cx="56" cy="10" r="5"/>
 <rect x="24" y="22" width="64" height="48" rx="18" fill="url(#rbBody)" stroke="#8b95ab" stroke-width="1.5"/>
 <rect class="visor" x="31" y="32" width="50" height="28" rx="12" fill="#121725"/>
 <g class="blink"><g class="eyes"><ellipse cx="45" cy="46" rx="5" ry="6" fill="#67e8f9"/><ellipse cx="67" cy="46" rx="5" ry="6" fill="#67e8f9"/>
 <circle class="pup" cx="46" cy="45" r="2" fill="#fff"/><circle class="pup" cx="68" cy="45" r="2" fill="#fff"/></g></g>
 <path class="mouth" d="M49 54 q7 4 14 0" stroke="#67e8f9" stroke-width="2" fill="none" stroke-linecap="round"/>
 <circle cx="24" cy="46" r="4" fill="#9aa4b9"/><circle cx="88" cy="46" r="4" fill="#9aa4b9"/>
</g></svg>`;
  let root, btn, say$, panel, body$;
  function mount() {
    const st = document.createElement('style'); st.textContent = css; document.head.appendChild(st);
    root = document.createElement('div'); root.id = 'robo'; root.className = 'idle';
    root.innerHTML = `<button class="bot" type="button" aria-haspopup="dialog" aria-controls="robo-panel" aria-label="Robo, the trade analyst robot. Open its report">${svg}</button>`;
    say$ = document.createElement('div'); say$.id = 'robo-say'; say$.setAttribute('role', 'status'); say$.setAttribute('aria-live', 'polite');
    panel = document.createElement('section'); panel.id = 'robo-panel'; panel.setAttribute('role', 'dialog'); panel.setAttribute('aria-label', 'Robo trade report');
    panel.innerHTML = `<header><span style="font-size:24px" aria-hidden="true">🤖</span><div><b>Robo · Bot 3</b><small id="robo-sub">Trade analyst · checks open trades every minute</small></div><span class="sp"></span><button class="rb" type="button" id="robo-copy">Copy report</button><button class="rb" type="button" id="robo-x" aria-label="Close report">✕</button></header><div id="robo-body"></div>`;
    document.body.append(root, say$, panel);
    btn = root.querySelector('.bot'); body$ = panel.querySelector('#robo-body');
    btn.addEventListener('click', () => { if (dragMoved) return; togglePanel(); });
    panel.querySelector('#robo-x').addEventListener('click', () => togglePanel(false));
    panel.querySelector('#robo-copy').addEventListener('click', copyReport);
    document.addEventListener('keydown', e => { if (e.key === 'Escape' && state.open) togglePanel(false); });
    document.addEventListener('pointermove', e => lookAt(e.clientX, e.clientY), { passive: true });
    initDrag();
    requestAnimationFrame(surf);
  }
  function togglePanel(v) {
    state.open = v ?? !state.open; panel.classList.toggle('open', state.open); btn.setAttribute('aria-expanded', state.open);
    if (state.open) { render(); panel.querySelector('#robo-x').focus(); } else btn.focus({ preventScroll: true });
  }
  function setMood(m) { if (root) root.className = m; const mouth = root && root.querySelector('.mouth'); if (mouth) mouth.setAttribute('d', m === 'danger' ? 'M49 57 q7 -4 14 0' : m === 'think' ? 'M50 55 h12' : 'M49 54 q7 4 14 0'); }
  function lookAt(x, y) { if (!root || RM) return; const r = root.getBoundingClientRect(), cx = r.left + r.width / 2, cy = r.top + r.height * 0.3, dx = Math.max(-2, Math.min(2, (x - cx) / 120)), dy = Math.max(-2, Math.min(2, (y - cy) / 120)); for (const p of root.querySelectorAll('.pup')) p.setAttribute('transform', `translate(${dx} ${dy})`); }

  // surfing: rides along the bottom of the screen, turns at the edges, leans into turns, rises a little while scrolling
  let x = 24, dir = 1, vx = 0.5, lastT = 0, pauseUntil = 0, scrollLift = 0, lastScroll = scrollY, dragging = false, dragMoved = false, parkedY = null;
  addEventListener('scroll', () => { const d = scrollY - lastScroll; lastScroll = scrollY; scrollLift = Math.max(-40, Math.min(40, scrollLift + d * 0.15)); }, { passive: true });
  function surf(t) {
    const dt = Math.min(50, t - (lastT || t)); lastT = t;
    if (!dragging && root) {
      const w = innerWidth, robW = root.offsetWidth, h = innerHeight, robH = root.offsetHeight;
      const maxX = Math.max(20, w - robW - (w > 700 ? 230 : 16));   // keep clear of the "Ask about trades" button
      if (!RM && !state.open && t > pauseUntil) {
        x += dir * vx * dt * 0.06 * (w > 700 ? 1.6 : 1);
        if (x > maxX) { x = maxX; dir = -1; pauseUntil = t + 1800; } if (x < 12) { x = 12; dir = 1; pauseUntil = t + 1800; }
        if (Math.random() < 0.0015) pauseUntil = t + 2500 + Math.random() * 2500;   // stops now and then to "look" at the page
      }
      if (RM || state.open) x = Math.min(Math.max(12, x), maxX);
      scrollLift *= 0.92;
      const baseY = parkedY ?? (h - robH - (w > 700 ? 14 : 70));
      const y = Math.max(8, Math.min(h - robH - 4, baseY - Math.abs(scrollLift)));
      const lean = RM ? 0 : (t < pauseUntil ? 0 : dir * 6) + scrollLift * 0.1;
      root.style.transform = `translate(${x}px,${y}px) rotate(${lean}deg) scaleX(${dir < 0 && !RM ? -1 : 1})`;
      root.querySelector('svg').style.transform = '';
      placeBubble(x, y, robW);
    }
    requestAnimationFrame(surf);
  }
  function placeBubble(x, y, robW) { if (!say$) return; const bw = say$.offsetWidth || 260, bh = say$.offsetHeight || 60; let left = x + robW / 2 - bw / 2; left = Math.max(8, Math.min(innerWidth - bw - 8, left)); say$.style.left = left + 'px'; say$.style.top = Math.max(8, y - bh - 8) + 'px'; }
  function initDrag() {
    let sx, sy, ox, oy;
    btn.addEventListener('pointerdown', e => { dragging = true; dragMoved = false; sx = e.clientX; sy = e.clientY; ox = x; oy = root.getBoundingClientRect().top; btn.setPointerCapture(e.pointerId); });
    btn.addEventListener('pointermove', e => { if (!dragging) return; const dx = e.clientX - sx, dy = e.clientY - sy; if (Math.abs(dx) + Math.abs(dy) > 6) dragMoved = true; if (!dragMoved) return; x = Math.max(8, Math.min(innerWidth - root.offsetWidth - 8, ox + dx)); parkedY = Math.max(8, Math.min(innerHeight - root.offsetHeight - 8, oy + dy)); root.style.transform = `translate(${x}px,${parkedY}px)`; placeBubble(x, parkedY, root.offsetWidth); });
    const end = () => { if (!dragging) return; dragging = false; if (dragMoved) { pauseUntil = performance.now() + 8000; setTimeout(() => { dragMoved = false; }, 50); } };
    btn.addEventListener('pointerup', end); btn.addEventListener('pointercancel', end);
  }
  let sayTimer = null;
  function say(text, ms = 6500, alert = false) { if (!say$) return; say$.innerHTML = text; say$.classList.toggle('alert', alert); say$.classList.add('on'); clearTimeout(sayTimer); sayTimer = setTimeout(() => say$.classList.remove('on'), ms); }
  function buildMessages() {
    const m = [];
    if (!state.trades.length) m.push('No open trades right now. I\'ll analyse the next one the moment a bot opens it. 🏄');
    for (const r of state.trades) {
      const side = r.side > 0 ? 'long' : 'short';
      m.push(`<b>${E(lbl(r.k))} ${r.tf} ${side}</b> (${E(r.bot)}): <b>${r.verdict}</b>, score ${r.score}. Now ${R2(r.Rnow)}.`);
      if (r.mc) m.push(`<b>${E(lbl(r.k))} ${r.tf}</b>: in ${r.mc.paths.toLocaleString()} simulations, ${r.tp1Hit ? '' : `TP1 came first ${pc(r.mc.pTP1)}, `}stop ${pc(r.mc.pSL)}.`);
      if (r.tips[0]) m.push(`<b>${E(lbl(r.k))}</b>: ${E(r.tips[0])}`);
    }
    m.push('Tap me for the full report. You can also drag me anywhere.');
    state.msgs = m; state.msgI = 0;
  }
  setInterval(() => { if (state.open || !state.msgs.length || document.hidden) return; say(state.msgs[state.msgI % state.msgs.length]); state.msgI++; }, 11000);

  function render() {
    if (!body$) return;
    const sub = panel.querySelector('#robo-sub');
    sub.textContent = state.at ? `Last analysis ${Math.round((Date.now() - state.at) / 1000)}s ago · ${state.trades.length} open trade${state.trades.length === 1 ? '' : 's'}` : 'Analysing…';
    if (!state.trades.length) { body$.innerHTML = `<div class="rb-empty">${state.at ? 'No open trades from Bot 1 or Bot 2 right now.<br>I check every minute and will analyse the next trade as soon as it opens.' : 'Warming up my models…'}</div>${method()}`; return; }
    body$.innerHTML = state.trades.map(r => {
      const L = r.side > 0, mc = r.mc, left = r.leftMs;
      const odds = mc ? `<div class="rb-k">Simulated outcomes (${mc.paths.toLocaleString()} paths)</div><div class="rb-odds" role="img" aria-label="TP2 ${pc(mc.pTP2)}, ${r.tp1Hit ? '' : 'TP1 then entry ' + pc(mc.pBE) + ', '}stop ${pc(mc.pSL)}"><i style="width:${mc.pTP2 * 100}%;background:#16c784"></i><i style="width:${mc.pBE * 100}%;background:#4b8f6f"></i><i style="width:${Math.max(0, 1 - mc.pTP2 - mc.pBE - mc.pSL) * 100}%;background:#3a4250"></i><i style="width:${mc.pSL * 100}%;background:#f0434f"></i></div><div class="rb-mu" style="font-size:12px">TP2 ${pc(mc.pTP2)} · ${r.tp1Hit ? '' : `TP1 first ${pc(mc.pTP1)} · `}TP1 then entry ${pc(mc.pBE)} · stop ${pc(mc.pSL)} · expected <b class="${mc.expR >= 0 ? 'rb-up' : 'rb-dn'}">${R2(mc.expR)}</b></div>` : '';
      return `<article class="rb-card"><div class="rb-top"><span class="rb-side ${L ? 'L' : 'S'}">${L ? 'LONG' : 'SHORT'}</span><b>${E(lbl(r.k))} · ${r.tf}</b><span class="rb-mu" style="font-size:12px">${E(r.bot)}</span><span class="rb-v ${r.verdict}">${r.verdict}</span></div>
      <div class="rb-score"><span class="rb-mono" style="font-size:20px;font-weight:700">${r.score}</span><div class="rb-meter" role="img" aria-label="Health score ${r.score} of 100"><i style="left:${r.score}%"></i></div></div>
      <div class="rb-grid"><div>Now<b class="${r.Rnow >= 0 ? 'rb-up' : 'rb-dn'}">${R2(r.Rnow)}</b></div><div>Price<b>${P(r.live, r.k)}</b></div><div>To stop<b>${r.toSL.toFixed(2)} ATR</b></div><div>${r.tp1Hit ? 'To TP2' : 'To TP1'}<b>${(r.tp1Hit ? r.toTP2 : r.toTP1).toFixed(2)} ATR</b></div>
      <div>Entry<b>${P(r.entry, r.k)}</b></div><div>Stop<b>${P(r.sl, r.k)}</b></div><div>TP1${r.tp1Hit ? ' ✓' : ''}<b>${P(r.tp1, r.k)}</b></div><div>TP2<b>${P(r.tp2, r.k)}</b></div></div>
      <div class="rb-mu" style="font-size:12px">Time left before the bot closes it: ${Math.floor(left / 36e5)}h ${Math.floor(left % 36e5 / 6e4)}m</div>
      ${odds}
      <div class="rb-k">What I found</div><ul class="rb-f">${r.findings.map(f => `<li><span aria-hidden="true">${f.kind === 'good' ? '✅' : f.kind === 'bad' ? '❌' : f.kind === 'warn' ? '⚠️' : '•'}</span><span>${E(f.text)}</span></li>`).join('')}</ul>
      <div class="rb-k">My suggestions</div><ul class="rb-tips">${r.tips.map(t => `<li>${E(t)}</li>`).join('')}</ul></article>`;
    }).join('') + method();
  }
  const method = () => `<details style="font-size:12px;color:#8b94a5"><summary style="cursor:pointer;min-height:32px">How Robo analyses</summary><p style="margin:6px 0">Every minute: indicators on 15m/1h/4h (RSI, MACD, ADX/DI, EMA 20/50, Bollinger, Stochastic) and 11 candlestick patterns via <i>technicalindicators</i>; 3,000 Monte Carlo paths built from the last 3 days of real 5-minute candles (direction-neutral) with the bot's exact stop/TP1/TP2 rules; a 25-tree random forest (<i>ml-random-forest</i>) trained on the market's last 1,000 hours and tested on the newest 300 (ignored when it has no edge); and the order book within 0.5%. These combine into a 0–100 health score. Skills: ${S ? E(S.version) : ''} (open-source, from GitHub). Analysis of paper trades, not financial advice.</p></details>`;
  function copyReport() {
    const lines = [`Robo trade report · ${new Date().toLocaleString()}`];
    if (!state.trades.length) lines.push('No open trades.');
    for (const r of state.trades) {
      lines.push('', `${lbl(r.k)} ${r.tf} ${r.side > 0 ? 'LONG' : 'SHORT'} (${r.bot}) · ${r.verdict}, score ${r.score}/100`, `Entry ${P(r.entry, r.k)} · now ${P(r.live, r.k)} (${R2(r.Rnow)}) · stop ${P(r.sl, r.k)} · TP1 ${P(r.tp1, r.k)}${r.tp1Hit ? ' (hit)' : ''} · TP2 ${P(r.tp2, r.k)}`);
      if (r.mc) lines.push(`Simulations: TP2 ${pc(r.mc.pTP2)}, ${r.tp1Hit ? '' : `TP1 first ${pc(r.mc.pTP1)}, `}stop ${pc(r.mc.pSL)}, expected ${R2(r.mc.expR)}`);
      for (const f of r.findings) lines.push('- ' + f.text);
      for (const t of r.tips) lines.push('→ ' + t);
    }
    lines.push('', 'Paper-trade analysis, not financial advice.');
    const txt = lines.join('\n'), b = panel.querySelector('#robo-copy');
    (navigator.clipboard ? navigator.clipboard.writeText(txt) : Promise.reject()).then(() => { b.textContent = 'Copied ✓'; setTimeout(() => b.textContent = 'Copy report', 1800); }, () => { b.textContent = 'Copy failed'; setTimeout(() => b.textContent = 'Copy report', 1800); });
  }

  function start() {
    mount();
    if (!S) { say('My skill pack did not load. Refresh the page to wake me up.', 15000, true); return; }
    say('Hi, I\'m Robo 🤖🏄 I watch every open trade from Bot 1 and Bot 2 and tell you how healthy it is. Tap me any time.', 9000);
    setTimeout(cycle, 4000);
    setInterval(() => { if (!document.hidden) cycle(); }, 60e3);
    setInterval(() => { if (state.open) { const s = panel.querySelector('#robo-sub'); if (s && state.at) s.textContent = s.textContent.replace(/\d+s ago/, Math.round((Date.now() - state.at) / 1000) + 's ago'); } }, 1000);
    window.Robo = { state, cycle, analyse, say, worker: () => (worker && !workerFail ? 'background worker' : 'page (fallback)') };
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start); else start();
})();
