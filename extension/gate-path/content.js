// Trade Path for Gate: a read-only panel on Gate futures pages.
// Reads the open position from the page, simulates where price may go (Monte Carlo on recent 5-minute moves),
// and shows what the market-signals bots (Bot 1 signals, Bot 2 BTC ML, Bot 4 Brent ML) say about the same market.
// It never clicks, types into or submits anything on Gate.
(() => {
  if (window.__tradePath) return; window.__tradePath = true;
  const G = 'https://api.gateio.ws/api/v4';
  const BOT1 = 'https://raw.githubusercontent.com/Chatur19005/market-signals/bot-state/state.json';
  const BOT2 = 'https://raw.githubusercontent.com/Chatur19005/market-signals/ml-state/ml.json';
  const BOT4 = 'https://raw.githubusercontent.com/Chatur19005/market-signals/oil-state/oil.json';
  const get = url => new Promise(res => chrome.runtime.sendMessage({ type: 'get', url }, r => res(r && r.ok ? r.data : null)));
  const S = { contract: null, pos: null, manual: {}, bars5: [], bars1h: [], price: null, sim: null, bots: {}, horizon: 12, hidden: false, simAt: 0 };
  const num = s => { const m = String(s || '').replace(/,/g, '').match(/-?\d+(\.\d+)?/); return m ? +m[0] : NaN; };
  const fx = (x, d) => !isFinite(x) ? '—' : Number(x).toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
  const usd = x => !isFinite(x) ? '—' : (x < 0 ? '-' : '') + '$' + Math.abs(x).toFixed(2);
  const dur = h => !isFinite(h) ? '—' : h < 1 ? Math.round(h * 60) + ' min' : h < 48 ? h.toFixed(1) + ' h' : (h / 24).toFixed(1) + ' d';
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // ------------------------------------------------------------- which market and which position
  function contractFromUrl() { const m = location.pathname.match(/([A-Z0-9]+)_USDT/i); return m ? m[1].toUpperCase() + '_USDT' : null; }
  const base = c => (c || '').replace('_USDT', '');
  const dec = p => p >= 1000 ? 2 : p >= 10 ? 2 : p >= 1 ? 4 : 6;

  // Gate's position card shows "Label" then the value on the next line (Size, Entry Price, Mark Price, TP/SL...).
  function readPosition() {
    const want = base(S.contract);
    const labels = [...document.querySelectorAll('div,span,p')].filter(e => e.childElementCount === 0 && e.textContent.trim() === 'Entry Price');
    for (const lab of labels) {
      let box = lab;
      for (let k = 0; k < 10 && box; k++) {
        box = box.parentElement;
        if (!box) break;
        const tx = box.innerText || '';
        if (/Unrealized PnL/i.test(tx) && /\b(Long|Short)\b/.test(tx) && new RegExp('\\b' + want + 'USDT\\b').test(tx)) {
          if (tx.length > 4000) break;
          const lines = tx.split('\n').map(x => x.trim()).filter(Boolean);
          const after = name => { const i = lines.findIndex(l => l.toLowerCase() === name.toLowerCase()); return i >= 0 ? lines[i + 1] : null; };
          const head = lines.slice(0, 8).join(' ');
          const side = /\bShort\b/.test(head) ? -1 : /\bLong\b/.test(head) ? 1 : 0;
          const sizeTxt = after('Size') || '';
          const after3 = name => { const i = lines.findIndex(l => l.toLowerCase() === name.toLowerCase()); return i >= 0 ? lines.slice(i + 1, i + 4).join(' ') : ''; };
          const ent = after3('TP/SL for Entire Position'), part = after3('TP/SL for Partial Position');
          const tpsl = /\d\s*\/|\/\s*\d/.test(ent) ? ent : part;
          let tp = NaN, sl = NaN;
          if (tpsl && tpsl.includes('/')) { const [a, b] = tpsl.split('/'); tp = num(a); sl = num(b.replace(/\(\d+\)/, '')); }
          const lev = num((head.match(/(\d+(\.\d+)?)x/) || [])[1]);
          const liq = num(after('Liq. Price') || after('Liquidation Price') || after('Est. Liq. Price'));
          const p = { side, entry: num(after('Entry Price')), size: num(sizeTxt), sizeUnit: (sizeTxt.match(/[A-Za-z]+/) || [''])[0], tp, sl, lev, liq,
                      upnl: num(after('Unrealized PnL')), mark: num(after('Mark Price')), from: 'page' };
          if (side && isFinite(p.entry)) return p;
          break;
        }
      }
    }
    return null;
  }
  function account() {
    const t = [...document.querySelectorAll('div,span,p,a')].filter(e => e.textContent.trim() === 'Margin Balance').sort((a, b) => a.querySelectorAll('*').length - b.querySelectorAll('*').length)[0];
    let box = t;
    for (let k = 0; k < 4 && box; k++) { box = box.parentElement; const row = box && box.innerText.split('\n').map(x => x.trim()).filter(Boolean);
      if (row && row.length >= 2 && row.length <= 4) { const v = row.find(x => /\d/.test(x) && /USDT/.test(x)); if (v) return num(v); } }
    return NaN;
  }

  // ------------------------------------------------------------- data
  async function loadBars() {
    const c = S.contract; if (!c) return;
    const [a, b] = await Promise.all([get(`${G}/futures/usdt/candlesticks?contract=${c}&interval=5m&limit=900`), get(`${G}/futures/usdt/candlesticks?contract=${c}&interval=1h&limit=300`)]);
    const conv = j => Array.isArray(j) ? j.map(r => ({ t: r.t * 1000, o: +r.o, h: +r.h, l: +r.l, c: +r.c })) : [];
    if (a) S.bars5 = conv(a); if (b) S.bars1h = conv(b);
    S.simAt = 0;
  }
  async function loadPrice() {
    const j = await get(`${G}/futures/usdt/tickers?contract=${S.contract}`);
    if (Array.isArray(j) && j[0]) S.price = +j[0].last;
  }
  async function loadBots() {
    const k = base(S.contract);
    const [b1, b2, b4] = await Promise.all([get(BOT1 + '?t=' + Math.floor(Date.now() / 6e4)), k === 'BTC' ? get(BOT2 + '?t=' + Math.floor(Date.now() / 6e4)) : null, k === 'BZ' ? get(BOT4 + '?t=' + Math.floor(Date.now() / 6e4)) : null]);
    S.bots = { b1, b2, b4 };
  }

  // ------------------------------------------------------------- simulation
  const ema = (a, n) => { const k = 2 / (n + 1); let e = a[0]; return a.map(x => (e = x * k + e * (1 - k))); };
  function rsi(c, n = 14) { let g = 0, l = 0; for (let i = 1; i < c.length; i++) { const d = c[i] - c[i - 1]; g = (g * (n - 1) + Math.max(d, 0)) / n; l = (l * (n - 1) + Math.max(-d, 0)) / n; } return 100 - 100 / (1 + g / (l || 1e-12)); }
  function trend(bars) { if (bars.length < 60) return null; const c = bars.map(b => b.c), e20 = ema(c, 20), e50 = ema(c, 50), n = c.length - 1;
    return { dir: e20[n] > e50[n] && c[n] > e20[n] ? 1 : e20[n] < e50[n] && c[n] < e20[n] ? -1 : 0, rsi: rsi(c) }; }

  // Paths are built from real 5-minute moves of the last 3 days, in blocks of 6 (30 min) so calm and wild spells stay together.
  // The average move is removed, so the paths have no built-in up or down bias: the odds come from volatility only.
  function simulate(pos) {
    const b = S.bars5; if (b.length < 200) return null;
    const lr = []; for (let i = 1; i < b.length; i++) lr.push(Math.log(b[i].c / b[i - 1].c));
    const mean = lr.reduce((a, x) => a + x, 0) / lr.length, R = lr.map(x => x - mean);
    const steps = Math.round(S.horizon * 12), N = 1500, p0 = S.price || b[b.length - 1].c, blk = 6;
    const qs = [0.1, 0.25, 0.5, 0.75, 0.9], cols = Array.from({ length: steps }, () => new Float64Array(N));
    let tp = 0, sl = 0, tTp = [], tSl = [];
    const paths = [];
    const side = pos ? pos.side : 0, TP = pos ? pos.tp : NaN, SL = pos ? pos.sl : NaN;
    for (let n = 0; n < N; n++) {
      let x = Math.log(p0), done = false; const keep = n < 300 ? new Float64Array(steps) : null;
      for (let s = 0; s < steps;) {
        const st = Math.floor(Math.random() * (R.length - blk));
        for (let k = 0; k < blk && s < steps; k++, s++) {
          x += R[st + k]; const p = Math.exp(x); cols[s][n] = p; if (keep) keep[s] = p;
          if (!done && side) {
            const hitT = isFinite(TP) && (side > 0 ? p >= TP : p <= TP), hitS = isFinite(SL) && (side > 0 ? p <= SL : p >= SL);
            if (hitS) { sl++; tSl.push((s + 1) / 12); done = true; } else if (hitT) { tp++; tTp.push((s + 1) / 12); done = true; }
          }
        }
      }
      if (keep) paths.push(keep);
    }
    const q = qs.map(() => new Float64Array(steps));
    for (let s = 0; s < steps; s++) { const a = Array.from(cols[s]).sort((u, v) => u - v); qs.forEach((qq, i) => q[i][s] = a[Math.floor(qq * (N - 1))]); }
    // the "typical path": the simulated path that stays closest to the middle line (it wiggles like a real chart)
    let best = null, bd = Infinity;
    for (const p of paths) { let d = 0; for (let s = 0; s < steps; s += 3) d += Math.abs(Math.log(p[s] / q[2][s])); if (d < bd) { bd = d; best = p; } }
    const med = a => { if (!a.length) return NaN; a.sort((u, v) => u - v); return a[Math.floor(a.length / 2)]; };
    return { q, typical: best, steps, p0, N, pTp: tp / N, pSl: sl / N, tTp: med(tTp), tSl: med(tSl), vol5: Math.sqrt(R.reduce((a, x) => a + x * x, 0) / R.length) };
  }

  // ------------------------------------------------------------- bots for this market
  function botViews() {
    const k = base(S.contract), out = [], { b1, b2, b4 } = S.bots;
    const fmt = t => `${t.side > 0 ? 'LONG' : 'SHORT'} from ${fx(t.entry, dec(t.entry))} · SL ${fx(t.sl, dec(t.sl))} · TP1 ${fx(t.tp1, dec(t.tp1))} · TP2 ${fx(t.tp2, dec(t.tp2))}${t.tp1Hit ? ' · TP1 done' : ''}`;
    if (b1 && b1.opens) {
      const ids = Object.keys(b1.opens).filter(id => b1.opens[id] && (b1.opens[id].asset || id.split('@')[0]) === k);
      for (const id of ids) { const t = b1.opens[id]; out.push({ bot: `Bot 1 · ${t.tf || '1h'}`, side: t.side, text: fmt(t), levels: t }); }
      if (!ids.length) out.push({ bot: 'Bot 1', side: 0, text: `No open trade on ${k} now.` });
      const sh = b1.shadow && Object.keys(b1.shadow).filter(id => b1.shadow[id] && (b1.shadow[id].asset || id.split('@')[0]) === k);
      if (sh && sh.length) for (const id of sh) { const t = b1.shadow[id]; out.push({ bot: 'Bot 1 learning', side: t.side, text: `${t.side > 0 ? 'Long' : 'Short'} learning trade from ${fx(t.entry, dec(t.entry))} (skipped: ${t.why || 'safety rules'})`, faint: true }); }
    }
    if (k === 'BTC' && b2) {
      for (const lane of ['1h', '4h']) {
        const t = (b2.open || {})[lane], r = (b2.read || {})[lane];
        if (!t && !r) continue;
        if (t) out.push({ bot: `Bot 2 ML · ${lane}`, side: t.side, text: fmt(t), levels: t });
        else if (r) out.push({ bot: `Bot 2 ML · ${lane}`, side: 0, text: `Waiting · long ${r.pL >= 0 ? '+' : ''}${(+r.pL).toFixed(2)}R / short ${r.pS >= 0 ? '+' : ''}${(+r.pS).toFixed(2)}R` });
      }
    }
    if (k === 'BZ' && b4) {
      if (b4.open) out.push({ bot: 'Bot 4 oil ML', side: b4.open.side, text: fmt(b4.open), levels: b4.open });
      else if (b4.read) out.push({ bot: 'Bot 4 oil ML', side: 0, text: `${b4.read.decision} · long ${(+b4.read.pL).toFixed(2)}R / short ${(+b4.read.pS).toFixed(2)}R` });
    }
    if (!['BTC', 'ETH', 'SOL', 'LINK', 'ADA', 'XAU', 'BZ'].includes(k)) out.push({ bot: 'Bots', side: 0, text: `Your bots don't follow ${k}. Path and odds still work.` });
    return out;
  }

  // ------------------------------------------------------------- panel
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;z-index:2147483000;right:16px;top:120px';
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>
  :host{all:initial}
  .p{width:380px;max-height:calc(100vh - 40px);overflow:auto;background:#0f1319;color:#e6e8eb;border:1px solid #273040;border-radius:14px;box-shadow:0 18px 40px rgba(0,0,0,.45);font:13px/1.45 Inter,system-ui,-apple-system,Segoe UI,sans-serif}
  .hd{display:flex;align-items:center;gap:8px;padding:10px 12px;border-bottom:1px solid #273040;cursor:move;user-select:none}
  .hd b{font-size:14px}.hd .sp{flex:1}.hd button{all:unset;cursor:pointer;color:#8b94a5;width:26px;height:26px;display:grid;place-items:center;border-radius:6px}.hd button:hover{background:#1b222d;color:#fff}
  .bd{padding:10px 12px}
  .mono{font-family:"JetBrains Mono",ui-monospace,Consolas,monospace;font-variant-numeric:tabular-nums}
  .up{color:#16c784}.dn{color:#f0434f}.mu{color:#8b94a5}.wa{color:#f5b301}
  .row{display:flex;justify-content:space-between;gap:8px;margin:2px 0}
  .tag{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11px;font-weight:700}
  .L{background:rgba(22,199,132,.15);color:#16c784}.S{background:rgba(240,67,79,.15);color:#f0434f}
  canvas{display:block;width:100%;height:210px;margin:8px 0 4px;background:#0b0e12;border:1px solid #1e2632;border-radius:10px}
  .g3{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;margin-top:6px}
  .g3 div{background:#151b24;border:1px solid #232c3a;border-radius:8px;padding:5px 7px;font-size:11px;color:#8b94a5}.g3 b{display:block;font:700 15px "JetBrains Mono",monospace;color:#e6e8eb}
  .bar{height:10px;border-radius:999px;overflow:hidden;display:flex;background:#232c3a;margin:6px 0 2px}.bar i{display:block;height:100%}
  .k{font-size:11px;letter-spacing:.06em;text-transform:uppercase;color:#8b94a5;margin:12px 0 4px;font-weight:600}
  .bot{border:1px solid #232c3a;border-radius:9px;padding:6px 8px;margin:5px 0;font-size:12px}.bot.f{opacity:.6}
  .warn{margin-top:8px;padding:7px 9px;border-radius:9px;background:rgba(240,67,79,.1);border:1px solid rgba(240,67,79,.35);color:#ffb3b8;font-size:12px}
  .hz{display:flex;gap:4px}.hz button{all:unset;cursor:pointer;padding:2px 8px;border-radius:6px;border:1px solid #273040;color:#8b94a5;font-size:11px}.hz button[aria-pressed=true]{background:#f5b301;color:#111;border-color:#f5b301}
  details{margin-top:8px}summary{cursor:pointer;color:#8b94a5;font-size:12px}
  input{all:unset;box-sizing:border-box;width:100%;background:#151b24;border:1px solid #273040;border-radius:6px;padding:4px 6px;font:12px "JetBrains Mono",monospace;color:#e6e8eb}
  .man{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:6px;margin-top:6px}.man label{font-size:11px;color:#8b94a5}
  .ft{font-size:11px;color:#6b7485;margin-top:10px}
  .mini{all:unset;position:fixed;right:16px;bottom:16px}
  </style><div class="p" id="p"><div class="hd" id="hd"><b>📈 Trade path</b><span class="mu" id="sym"></span><span class="sp"></span><div class="hz" id="hz"></div><button id="x" title="Hide">✕</button></div><div class="bd" id="bd">Loading…</div></div>`;
  document.documentElement.appendChild(host);
  const $ = id => root.getElementById(id);
  // drag
  (() => { let sx, sy, ox, oy, on = false; $('hd').addEventListener('pointerdown', e => { if (e.target.closest('button')) return; on = true; sx = e.clientX; sy = e.clientY; const r = host.getBoundingClientRect(); ox = r.left; oy = r.top; $('hd').setPointerCapture(e.pointerId); });
    $('hd').addEventListener('pointermove', e => { if (!on) return; const x = Math.max(0, Math.min(innerWidth - 120, ox + e.clientX - sx)), y = Math.max(0, Math.min(innerHeight - 40, oy + e.clientY - sy)); host.style.left = x + 'px'; host.style.top = y + 'px'; host.style.right = 'auto'; });
    $('hd').addEventListener('pointerup', () => { if (!on) return; on = false; const r = host.getBoundingClientRect(); chrome.storage.local.set({ tpPos: { x: r.left, y: r.top } }); }); })();
  $('x').onclick = () => { S.hidden = true; chrome.storage.local.set({ tpHidden: true }); showMini(); };
  const mini = document.createElement('button');
  mini.textContent = '📈 Trade path'; mini.style.cssText = 'position:fixed;z-index:2147483000;right:16px;bottom:16px;padding:8px 12px;border-radius:999px;border:1px solid #273040;background:#0f1319;color:#e6e8eb;font:600 13px system-ui;cursor:pointer;display:none';
  mini.onclick = () => { S.hidden = false; chrome.storage.local.set({ tpHidden: false }); host.style.display = ''; mini.style.display = 'none'; };
  document.documentElement.appendChild(mini);
  function showMini() { host.style.display = 'none'; mini.style.display = ''; }
  $('hz').innerHTML = [4, 12, 24].map(h => `<button data-h="${h}" aria-pressed="${h === S.horizon}">${h}h</button>`).join('');
  $('hz').onclick = e => { const b = e.target.closest('button'); if (!b) return; S.horizon = +b.dataset.h; $('hz').querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', x === b)); S.simAt = 0; tick(); };

  function pos() {
    const p = readPosition(); const m = S.manual[S.contract];
    if (p) { if (!isFinite(p.tp) && m && isFinite(m.tp)) p.tp = m.tp; if (!isFinite(p.sl) && m && isFinite(m.sl)) p.sl = m.sl; return p; }
    if (m && m.side && isFinite(m.entry)) return { ...m, from: 'manual' };
    return null;
  }

  function draw(cv, P, sim, bots) {
    const W = cv.clientWidth * devicePixelRatio, H = cv.clientHeight * devicePixelRatio; cv.width = W; cv.height = H;
    const g = cv.getContext('2d'), dp = devicePixelRatio; g.clearRect(0, 0, W, H);
    const past = S.bars5.slice(-Math.min(S.bars5.length, Math.round(S.horizon * 12 * 0.6)));
    if (!past.length) return;
    const nPast = past.length, nFut = sim ? sim.steps : 0, total = nPast + nFut, padR = 58 * dp, cw = (W - padR) / total;
    const vals = past.flatMap(b => [b.h, b.l]);
    if (sim) for (const i of [0, 4]) vals.push(...Array.from(sim.q[i]));
    if (P) for (const v of [P.entry, P.tp, P.sl]) if (isFinite(v)) vals.push(v);
    let lo = Math.min(...vals), hi = Math.max(...vals); const pad = (hi - lo) * 0.06 || 1; lo -= pad; hi += pad;
    const y = v => H - 10 * dp - (v - lo) / (hi - lo) * (H - 20 * dp), x = i => i * cw + cw / 2;
    g.font = `${10 * dp}px JetBrains Mono,monospace`;
    // now line
    g.strokeStyle = '#2a3342'; g.setLineDash([3 * dp, 3 * dp]); g.beginPath(); g.moveTo(x(nPast - 0.5), 0); g.lineTo(x(nPast - 0.5), H); g.stroke(); g.setLineDash([]);
    // candles
    past.forEach((b, i) => { const up = b.c >= b.o; g.strokeStyle = g.fillStyle = up ? '#16c784' : '#f0434f'; g.beginPath(); g.moveTo(x(i), y(b.h)); g.lineTo(x(i), y(b.l)); g.lineWidth = Math.max(1, dp * 0.8); g.stroke();
      const t = y(Math.max(b.o, b.c)), bt = y(Math.min(b.o, b.c)); g.fillRect(x(i) - Math.max(1, cw * 0.35), t, Math.max(1, cw * 0.7), Math.max(1, bt - t)); });
    // fan
    if (sim) {
      const band = (a, b, col) => { g.fillStyle = col; g.beginPath(); g.moveTo(x(nPast - 1), y(sim.p0)); for (let s = 0; s < nFut; s++) g.lineTo(x(nPast + s), y(sim.q[a][s])); for (let s = nFut - 1; s >= 0; s--) g.lineTo(x(nPast + s), y(sim.q[b][s])); g.closePath(); g.fill(); };
      band(0, 4, 'rgba(245,179,1,.10)'); band(1, 3, 'rgba(245,179,1,.18)');
      g.strokeStyle = 'rgba(245,179,1,.8)'; g.lineWidth = 1.2 * dp; g.setLineDash([4 * dp, 3 * dp]); g.beginPath(); g.moveTo(x(nPast - 1), y(sim.p0)); for (let s = 0; s < nFut; s++) g.lineTo(x(nPast + s), y(sim.q[2][s])); g.stroke(); g.setLineDash([]);
      if (sim.typical) { g.strokeStyle = '#ff4d6d'; g.lineWidth = 2 * dp; g.beginPath(); g.moveTo(x(nPast - 1), y(sim.p0)); for (let s = 0; s < nFut; s++) g.lineTo(x(nPast + s), y(sim.typical[s])); g.stroke(); }
    }
    // levels
    const used = [];
    const lvl = (v, col, name, dash) => { if (!isFinite(v) || v < lo || v > hi) return;
      let ly = y(v); for (let k = 0; k < 6 && used.some(u => Math.abs(u - ly) < 15 * dp); k++) ly += (ly > H / 2 ? -15 : 15) * dp; used.push(ly);
      g.strokeStyle = col; g.lineWidth = dp; g.setLineDash(dash ? [5 * dp, 4 * dp] : []); g.beginPath(); g.moveTo(0, y(v)); g.lineTo(W - padR, y(v)); g.stroke(); g.setLineDash([]);
      g.fillStyle = col; g.fillRect(W - padR + 2 * dp, ly - 7 * dp, padR - 4 * dp, 14 * dp); g.fillStyle = '#0b0e12'; g.fillText(name, W - padR + 5 * dp, ly + 3.5 * dp); };
    if (P) { lvl(P.tp, '#16c784', 'TP'); lvl(P.sl, '#f0434f', 'SL'); lvl(P.entry, '#9aa4b5', 'Entry'); lvl(P.liq, '#f97316', 'Liq'); }
    for (const b of bots) if (b.levels) { lvl(b.levels.tp2, '#a78bfa', 'Bot TP2', true); lvl(b.levels.sl, '#c084fc', 'Bot SL', true); }
    const p = S.price || past[nPast - 1].c; g.fillStyle = '#f5b301'; g.beginPath(); g.arc(x(nPast - 1), y(p), 3.5 * dp, 0, 7); g.fill();
    g.fillStyle = '#6b7485'; g.fillText('now', x(nPast - 0.5) + 3 * dp, 12 * dp); g.fillText('+' + S.horizon + 'h', W - padR - 34 * dp, 12 * dp);
  }

  function render() {
    if (S.hidden) return;
    const P = pos(), sim = S.sim, bots = botViews(), k = base(S.contract), d = dec(S.price || 1);
    $('sym').textContent = k + ' futures';
    let h = '';
    if (P) {
      const p = S.price || P.mark, r0 = Math.abs(P.entry - P.sl), coin = P.sizeUnit && P.sizeUnit.toUpperCase() === k;
      const R = isFinite(r0) && r0 > 0 ? P.side * (p - P.entry) / r0 : NaN;
      const lossSL = coin && isFinite(P.sl) ? P.size * Math.abs(P.entry - P.sl) : NaN, gainTP = coin && isFinite(P.tp) ? P.size * Math.abs(P.tp - P.entry) : NaN;
      const acct = account();
      h += `<div class="row"><span><span class="tag ${P.side > 0 ? 'L' : 'S'}">${P.side > 0 ? 'LONG' : 'SHORT'}</span> ${isFinite(P.lev) ? P.lev + 'x' : ''} ${isFinite(P.size) ? fx(P.size, 4) + ' ' + esc(P.sizeUnit) : ''}</span><span class="mono ${P.side * (p - P.entry) >= 0 ? 'up' : 'dn'}">${isFinite(R) ? (R >= 0 ? '+' : '') + R.toFixed(2) + 'R' : ''}</span></div>
      <div class="row mu"><span>Entry <b class="mono" style="color:#e6e8eb">${fx(P.entry, d)}</b></span><span>Now <b class="mono" style="color:#f5b301">${fx(p, d)}</b></span><span>TP <b class="mono up">${fx(P.tp, d)}</b></span><span>SL <b class="mono dn">${fx(P.sl, d)}</b></span></div>`;
      if (sim && (isFinite(P.tp) || isFinite(P.sl))) {
        const open = 1 - sim.pTp - sim.pSl;
        h += `<div class="bar" role="img" aria-label="TP first ${Math.round(sim.pTp * 100)}%, SL first ${Math.round(sim.pSl * 100)}%"><i style="width:${sim.pTp * 100}%;background:#16c784"></i><i style="width:${open * 100}%;background:#3a4455"></i><i style="width:${sim.pSl * 100}%;background:#f0434f"></i></div>
        <div class="g3"><div>TP first<b class="up">${Math.round(sim.pTp * 100)}%</b>${isFinite(sim.tTp) ? 'typically in ' + dur(sim.tTp) : ''}</div><div>SL first<b class="dn">${Math.round(sim.pSl * 100)}%</b>${isFinite(sim.tSl) ? 'typically in ' + dur(sim.tSl) : ''}</div><div>Neither in ${S.horizon}h<b>${Math.round(open * 100)}%</b>still open</div></div>`;
        const ev = isFinite(gainTP) && isFinite(lossSL) ? sim.pTp * gainTP - sim.pSl * lossSL : NaN;
        h += `<div class="row mu" style="margin-top:6px"><span>If TP: <b class="up mono">${usd(gainTP)}</b></span><span>If SL: <b class="dn mono">${usd(-lossSL)}</b></span><span>R:R <b class="mono" style="color:#e6e8eb">${isFinite(P.tp) && isFinite(r0) ? '1:' + (Math.abs(P.tp - P.entry) / r0).toFixed(2) : '—'}</b></span></div>`;
        if (isFinite(ev)) h += `<div class="row mu"><span>Average outcome from these odds (before fees)</span><b class="mono ${ev >= 0 ? 'up' : 'dn'}">${usd(ev)}</b></div>`;
        if (isFinite(acct) && isFinite(lossSL) && lossSL / acct > 0.03) h += `<div class="warn">⚠️ Hitting SL loses ${usd(lossSL)} = <b>${Math.round(lossSL / acct * 100)}%</b> of your ${usd(acct)} margin balance. Most traders keep this at 1–2.5%.</div>`;
      } else if (!isFinite(P.tp) && !isFinite(P.sl)) h += `<div class="warn">No TP/SL found on this position. Add them in Gate, or type them below, to see the odds.</div>`;
      if (isFinite(P.lev) && P.lev >= 50) h += `<div class="warn">⚠️ ${P.lev}x leverage: a ${(100 / P.lev).toFixed(2)}% move equals your whole position margin. On cross margin your whole balance backs it.</div>`;
    } else {
      h += `<div class="mu">No open ${esc(k)} position found on this page. The path below is for the price itself. Type a trade under "Trade levels" to test one.</div>`;
    }
    h += `<canvas id="cv" aria-label="Last candles and the simulated price path"></canvas>
      <div class="mu" style="font-size:11px"><span style="color:#ff4d6d">━</span> typical path &nbsp; <span style="color:#f5b301">┅</span> middle &nbsp; <span style="color:rgba(245,179,1,.7)">▇</span> 50% / 80% of paths${bots.some(b => b.levels) ? ' &nbsp; <span style="color:#a78bfa">┅</span> bot levels' : ''}</div>`;
    if (sim) h += `<div class="row mu" style="font-size:12px"><span>In ${S.horizon}h, 80% of paths end between</span><b class="mono" style="color:#e6e8eb">${fx(sim.q[0][sim.steps - 1], d)} – ${fx(sim.q[4][sim.steps - 1], d)}</b></div>`;
    const t15 = trend(S.bars5.filter((_, i, a) => (a.length - 1 - i) % 3 === 0)), t1 = trend(S.bars1h);
    const tw = t => !t ? '—' : `<span class="${t.dir > 0 ? 'up' : t.dir < 0 ? 'dn' : 'mu'}">${t.dir > 0 ? 'up' : t.dir < 0 ? 'down' : 'sideways'}</span> · RSI ${t.rsi.toFixed(0)}`;
    h += `<div class="k">Chart check</div><div class="row"><span class="mu">15m trend</span><span>${tw(t15)}</span></div><div class="row"><span class="mu">1h trend</span><span>${tw(t1)}</span></div>`;
    h += `<div class="k">Your bots on ${esc(k)}</div>` + bots.map(b => { const agree = P && b.side ? (b.side === P.side ? ' <span class="up">✓ same side as you</span>' : ' <span class="dn">✗ opposite side</span>') : '';
      return `<div class="bot ${b.faint ? 'f' : ''}"><b>${esc(b.bot)}</b>${agree}<div class="mu">${esc(b.text)}</div></div>`; }).join('');
    const m = S.manual[S.contract] || {};
    h += `<details id="md" ${S.mdOpen ?? !(P && P.from === 'page') ? 'open' : ''}><summary>Trade levels (if the page can't be read)</summary><div class="man">
      <label>Side<input id="m_side" placeholder="long/short" value="${m.side ? (m.side > 0 ? 'long' : 'short') : ''}"></label><label>Entry<input id="m_entry" inputmode="decimal" value="${m.entry ?? ''}"></label>
      <label>TP<input id="m_tp" inputmode="decimal" value="${m.tp ?? ''}"></label><label>SL<input id="m_sl" inputmode="decimal" value="${m.sl ?? ''}"></label></div></details>`;
    h += `<div class="ft">Paths: ${sim ? sim.N.toLocaleString() : '—'} simulations from the last 3 days of real 5-minute moves, with no up or down bias. They show how far price usually travels, not a forecast of direction. Read-only: this never places or changes orders. Not financial advice.</div>`;
    const focus = root.activeElement && root.activeElement.id;
    $('bd').innerHTML = h;
    $('md').addEventListener('toggle', e => { S.mdOpen = e.target.open; });
    ['m_side', 'm_entry', 'm_tp', 'm_sl'].forEach(id => { const e = $(id); if (!e) return; e.onchange = saveManual; });
    if (focus && $(focus)) $(focus).focus();
    draw($('cv'), P, sim, bots);
  }
  function saveManual() {
    const sd = ($('m_side').value || '').trim().toLowerCase();
    const m = { side: /^s/.test(sd) ? -1 : /^l/.test(sd) ? 1 : 0, entry: num($('m_entry').value), tp: num($('m_tp').value), sl: num($('m_sl').value), sizeUnit: '', size: NaN, lev: NaN, liq: NaN };
    S.manual[S.contract] = m; chrome.storage.local.set({ tpManual: S.manual }); S.simAt = 0; tick();
  }

  let lastKey = '';
  function tick() {
    const P = pos();
    const key = P ? [P.side, P.tp, P.sl].join('|') : 'none';
    if (key !== lastKey || Date.now() - S.simAt > 60e3) { S.sim = simulate(P); S.simAt = Date.now(); lastKey = key; }
    if (root.activeElement && root.activeElement.tagName === 'INPUT') return;   // don't redraw while typing
    render();
  }
  async function boot() {
    const st = await chrome.storage.local.get(['tpPos', 'tpHidden', 'tpManual']);
    if (st.tpPos) { host.style.left = Math.min(st.tpPos.x, innerWidth - 200) + 'px'; host.style.top = Math.min(st.tpPos.y, innerHeight - 80) + 'px'; host.style.right = 'auto'; }
    S.manual = st.tpManual || {};
    if (st.tpHidden) { S.hidden = true; showMini(); }
    S.contract = contractFromUrl();
    await Promise.all([loadBars(), loadPrice(), loadBots()]);
    tick();
    setInterval(async () => { await loadPrice(); tick(); }, 5000);
    setInterval(loadBars, 60000);
    setInterval(loadBots, 120000);
    setInterval(() => { const c = contractFromUrl(); if (c && c !== S.contract) { S.contract = c; S.bars5 = []; S.bars1h = []; Promise.all([loadBars(), loadPrice(), loadBots()]).then(tick); } }, 1500);
  }
  boot();
})();
