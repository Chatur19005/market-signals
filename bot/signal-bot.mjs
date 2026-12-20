// Signal bot for BTC, ETH, SOL, LINK, ADA, gold (XAU) and Brent oil (BZ).
// Runs on GitHub Actions every 15 minutes. Uses the same 6-indicator scoring as the web app,
// keeps paper trades in bot/state.json and sends alerts to Telegram (and WhatsApp via CallMeBot if set up).
// Optional: mirrors each trade on Binance USD-M Futures DEMO (virtual money) when BINANCE_DEMO_KEY/SECRET are set.
import { readFile, writeFile } from 'node:fs/promises';
import { createHmac } from 'node:crypto';

const STATE_FILE = new URL('./state.json', import.meta.url);
const PHONE = (process.env.WHATSAPP_PHONE || '').trim();
const APIKEY = (process.env.CALLMEBOT_APIKEY || '').trim();
const TG_TOKEN = (process.env.TELEGRAM_BOT_TOKEN || '').trim();
const TG_CHAT_ENV = (process.env.TELEGRAM_CHAT_ID || '').trim();
const TF = process.env.BOT_TIMEFRAME || '1h';
const LONG_ONLY = process.env.BOT_LONG_ONLY === 'true';
const SUMMARY_HOUR = Number(process.env.SUMMARY_HOUR_LOCAL ?? 8);      // local hour for the daily summary
const TZ_OFFSET_MIN = Number(process.env.TZ_OFFSET_MIN ?? 330);          // Sri Lanka = UTC+5:30
const BEST_MIN_SCORE = Number(process.env.BEST_MIN_SCORE ?? 4);          // only announce strong best setups
const DRY = process.argv.includes('--dry');
const BN_KEY = (process.env.BINANCE_DEMO_KEY || '').trim();
const BN_SECRET = (process.env.BINANCE_DEMO_SECRET || '').trim();
const BN_BASE = process.env.BINANCE_TEST_BASE || 'https://demo-fapi.binance.com';                        // Binance Futures DEMO only (virtual funds)
const RISK_PCT = Number(process.env.RISK_PCT ?? 1);                     // % of demo balance lost if the stop is hit
const WALLET_START = Number(process.env.WALLET_START ?? 100);           // practice wallet (USD), paper only
const AI_KEY = (process.env.ANTHROPIC_API_KEY || '').trim();                // optional: Claude reviews each signal (test mode, never blocks trades)
const AI_MODEL = process.env.AI_MODEL || 'claude-haiku-5-5';
const MIN_RR = Number(process.env.MIN_RR ?? 2);                         // only take trades whose final target (TP2) pays at least this many times the risk
const rrOf = (t, x) => { const r = Math.abs(t.entry - t.sl); return r > 0 ? Math.abs(x - t.entry) / r : 0; };
const rrTxt = t => `⚖️ Risk:Reward TP1 1:${rrOf(t, t.tp1).toFixed(1)} · TP2 1:${rrOf(t, t.tp2).toFixed(1)} (half at TP1, rest at TP2 ≈ 1:${(0.5 * rrOf(t, t.tp1) + 0.5 * rrOf(t, t.tp2)).toFixed(1)})`;
const MAX_LEV = Number(process.env.MAX_LEVERAGE ?? 20);                 // leverage ceiling for the practice wallet
const MAX_RISK = Number(process.env.MAX_RISK_PCT ?? 5);                 // most of the wallet one trade may lose at its stop
const FEE = 0.0005;                                                     // 0.05% taker fee each side

const TFS = ['15m', '1h', '4h', '1d'];
const TFMS = { '15m': 9e5, '1h': 36e5, '4h': 144e5, '1d': 864e5 };
const ASSETS = {
  BTC: { label: 'BTC', d: 1, kind: 'spot', pair: 'BTC_USDT', bin: 'BTCUSDT', cb: 'BTC-USD', hl: 'BTC', tok: ['BTC5L', 'BTC5S'] },
  ETH: { label: 'ETH', d: 2, kind: 'spot', pair: 'ETH_USDT', bin: 'ETHUSDT', cb: 'ETH-USD', hl: 'ETH', tok: ['ETH5L', 'ETH5S'] },
  SOL: { label: 'SOL', d: 2, kind: 'spot', pair: 'SOL_USDT', bin: 'SOLUSDT', cb: 'SOL-USD', hl: 'SOL', tok: ['SOL5L', 'SOL5S'] },
  LINK: { label: 'LINK', d: 3, kind: 'spot', pair: 'LINK_USDT', bin: 'LINKUSDT', cb: 'LINK-USD', hl: 'LINK', tok: ['LINK5L', 'LINK5S'] },
  ADA: { label: 'ADA', d: 4, kind: 'spot', pair: 'ADA_USDT', bin: 'ADAUSDT', cb: 'ADA-USD', hl: 'ADA', tok: ['ADA5L', 'ADA5S'] },
  XAU: { label: 'Gold', d: 2, kind: 'fut', contract: 'XAU_USDT', hl: 'xyz:GOLD', tok: ['XAU5L', 'XAU5S'] },
  BZ:  { label: 'Brent oil', d: 2, kind: 'fut', contract: 'BZ_USDT', hl: 'xyz:BRENTOIL', tok: null },
};
const KEYS = Object.keys(ASSETS);
// Trade lanes: every market on BOT_TIMEFRAME, plus extra market:timeframe lanes (default BTC on 15m).
// A lane's id is the market for the main timeframe (so old saved trades keep working) and e.g. "BTC@15m" for extras.
const EXTRA = (process.env.BOT_EXTRA ?? 'BTC:15m').split(',').map(x => x.trim()).filter(Boolean).map(x => { const [k, tf] = x.split(':'); return { id: `${k}@${tf}`, k, tf }; }).filter(l => KEYS.includes(l.k) && ['15m', '1h', '4h', '1d'].includes(l.tf) && l.tf !== (process.env.BOT_TIMEFRAME || '1h'));
const LANES = [...KEYS.map(k => ({ id: k, k, tf: process.env.BOT_TIMEFRAME || '1h' })), ...EXTRA];
const tfTag = t => t && t.tf && t.tf !== (process.env.BOT_TIMEFRAME || '1h') ? ` ${t.tf}` : '';

/* ---------- helpers ---------- */
const sleep = ms => new Promise(r => setTimeout(r, ms));
const fmt = (n, d = 2) => Number.isFinite(n) ? n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : '-';
const fp = (n, k) => '$' + fmt(n, ASSETS[k].d);
const pct = n => (n >= 0 ? '+' : '') + n.toFixed(2) + '%';
async function getJSON(url, opt = {}, ms = 15000) {
  const ac = new AbortController(); const to = setTimeout(() => ac.abort(), ms);
  try { const r = await fetch(url, { ...opt, signal: ac.signal, headers: { 'User-Agent': 'signal-bot', ...(opt.headers || {}) } }); if (!r.ok) throw new Error(`${r.status} ${url.split('?')[0]}`); return await r.json(); }
  finally { clearTimeout(to); }
}
const localNow = () => new Date(Date.now() + TZ_OFFSET_MIN * 60000);   // use getUTC* on this for local time
const localStamp = t => { const d = new Date(t + TZ_OFFSET_MIN * 60000); return d.toISOString().slice(0, 16).replace('T', ' '); };

/* ---------- candles with fallbacks ---------- */
const GATE = 'https://api.gateio.ws/api/v4';
const HL_IV = { '15m': '15m', '1h': '1h', '4h': '4h', '1d': '1d' };
async function candles(k, tf, n = 300) {
  const a = ASSETS[k], errs = [];
  const tries = [];
  if (a.kind === 'spot') {
    tries.push(['Gate', async () => (await getJSON(`${GATE}/spot/candlesticks?currency_pair=${a.pair}&interval=${tf}&limit=${n}`)).map(r => ({ t: +r[0] * 1000, o: +r[5], h: +r[3], l: +r[4], c: +r[2], v: +r[6] }))]);
    tries.push(['Binance', async () => (await getJSON(`https://data-api.binance.vision/api/v3/klines?symbol=${a.bin}&interval=${tf}&limit=${n}`)).map(r => ({ t: r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v: +r[5] }))]);
    tries.push(['Coinbase', async () => { const g = { '15m': 900, '1h': 3600, '4h': 14400, '1d': 86400 }[tf]; if (tf === '4h') throw new Error('no 4h'); return (await getJSON(`https://api.exchange.coinbase.com/products/${a.cb}/candles?granularity=${g}`)).map(r => ({ t: r[0] * 1000, l: +r[1], h: +r[2], o: +r[3], c: +r[4], v: +r[5] })); }]);
  } else {
    tries.push(['Gate futures', async () => (await getJSON(`${GATE}/futures/usdt/candlesticks?contract=${a.contract}&interval=${tf}&limit=${n}`)).map(r => ({ t: +r.t * 1000, o: +r.o, h: +r.h, l: +r.l, c: +r.c, v: +r.v }))]);
  }
  tries.push(['Hyperliquid', async () => {
    const end = Date.now(), start = end - n * TFMS[tf];
    const j = await getJSON('https://api.hyperliquid.xyz/info', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ type: 'candleSnapshot', req: { coin: a.hl, interval: HL_IV[tf], startTime: start, endTime: end } }) });
    return j.map(r => ({ t: r.t, o: +r.o, h: +r.h, l: +r.l, c: +r.c, v: +r.v }));
  }]);
  for (const [name, f] of tries) {
    try { const bars = (await f()).filter(b => Number.isFinite(b.c) && b.c > 0 && b.t + TFMS[tf] <= Date.now() + 5000).sort((x, y) => x.t - y.t); /* finished candles only, like the backtest */ if (bars.length > 60) return { bars, src: name }; errs.push(`${name}: only ${bars.length} bars`); }
    catch (e) { errs.push(`${name}: ${e.message}`); }
  }
  throw new Error(`${k} ${tf}: ` + errs.join(' | '));
}

/* ---------- indicators (same as the web app) ---------- */
function ema(a, n) { const k = 2 / (n + 1), o = Array(a.length).fill(NaN); let s = 0, c = 0, on = false;
  for (let i = 0; i < a.length; i++) { const x = a[i]; if (!Number.isFinite(x)) continue;
    if (!on) { s += x; c++; if (c === n) { o[i] = s / n; on = true; } } else o[i] = x * k + o[i - 1] * (1 - k); } return o; }
function sma(a, n, i) { let s = 0; for (let j = i - n + 1; j <= i; j++) s += a[j]; return s / n; }
function rsi(a, n = 14) { const o = Array(a.length).fill(NaN); let g = 0, l = 0;
  for (let i = 1; i < a.length; i++) { const d = a[i] - a[i - 1], G = Math.max(d, 0), L = Math.max(-d, 0);
    if (i <= n) { g += G; l += L; if (i === n) { g /= n; l /= n; o[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l); } }
    else { g = (g * (n - 1) + G) / n; l = (l * (n - 1) + L) / n; o[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l); } } return o; }
function atr(b, n = 14) { const o = Array(b.length).fill(NaN); let s = 0;
  for (let i = 1; i < b.length; i++) { const tr = Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c));
    if (i <= n) { s += tr; if (i === n) o[i] = s / n; } else o[i] = (o[i - 1] * (n - 1) + tr) / n; } return o; }
function bbAt(c, i, n = 20, m = 2) { const mu = sma(c, n, i); let v = 0; for (let j = i - n + 1; j <= i; j++) v += (c[j] - mu) ** 2; const sd = Math.sqrt(v / n); return { up: mu + m * sd, lo: mu - m * sd }; }
function analyze(bars) {
  const c = bars.map(b => b.c), L = bars.length - 1, p = c[L];
  const e20 = ema(c, 20), e50 = ema(c, 50), e200 = ema(c, 200), e12 = ema(c, 12), e26 = ema(c, 26);
  const macd = c.map((_, i) => e12[i] - e26[i]), sig = ema(macd, 9), hist = macd.map((m, i) => m - sig[i]);
  const r = rsi(c)[L], A = atr(bars)[L], B = bbAt(c, L);
  const vavg = sma(bars.map(b => b.v), 20, L - 1), vr = vavg > 0 ? bars[L].v / vavg : 1;
  let score = 0; const why = [];
  const up200 = Number.isFinite(e200[L]) ? p > e200[L] : p > e50[L];
  score += up200 ? 1 : -1; why.push(up200 ? 'uptrend' : 'downtrend');
  score += e20[L] > e50[L] ? 1 : -1;
  if (r < 30) { score += 2; why.push(`RSI ${r.toFixed(0)} oversold`); } else if (r > 70) { score -= 2; why.push(`RSI ${r.toFixed(0)} overbought`); } else score += r >= 50 ? 1 : -1;
  let mv = hist[L] > 0 ? 1 : -1;
  for (let i = L - 2; i <= L; i++) { if (hist[i - 1] <= 0 && hist[i] > 0) mv = 2; if (hist[i - 1] >= 0 && hist[i] < 0) mv = -2; }
  score += mv; if (Math.abs(mv) === 2) why.push(mv > 0 ? 'fresh MACD buy cross' : 'fresh MACD sell cross');
  if (p < B.lo) { score += 1; why.push('below lower Bollinger band'); } else if (p > B.up) { score -= 1; why.push('above upper Bollinger band'); }
  if (vr > 1.5) { const g = bars[L].c >= bars[L].o; score += g ? 1 : -1; why.push(g ? 'heavy buying' : 'heavy selling'); }
  const label = score >= 4 ? 'Strong buy' : score >= 2 ? 'Buy' : score <= -4 ? 'Strong sell' : score <= -2 ? 'Sell' : 'Neutral';
  return { p, atr: A, score, label, dir: score >= 2 ? 1 : score <= -2 ? -1 : 0, rsi: r, why };
}
function plan(a, p = a.p, slm = 1.5, tpm = 1.5) { const k = a.atr;
  if (a.dir > 0) return { side: 1, entry: p, sl: p - slm * k, tp1: p + tpm * k, tp2: p + 2 * tpm * k };
  if (a.dir < 0) return { side: -1, entry: p, sl: p + slm * k, tp1: p - tpm * k, tp2: p - 2 * tpm * k };
  return null; }
const tradePnl = (t, exit) => { const r = x => t.side * (x / t.entry - 1) * 100; return t.tp1Hit ? 0.5 * r(t.tp1) + 0.5 * r(exit) : r(exit); };

/* ---------- Telegram ---------- */
async function tgChat() {
  if (TG_CHAT_ENV) return TG_CHAT_ENV;
  if (state.tgChat) return state.tgChat;
  try {
    if (!state.tgBotChecked) { try { const me = await getJSON(`https://api.telegram.org/bot${TG_TOKEN}/getMe`); console.log('Telegram bot from token: @' + (me.result && me.result.username)); } catch (e) { console.log('Telegram getMe failed (token wrong?):', String(e.message).replace(TG_TOKEN, '***')); } }
    const j = await getJSON(`https://api.telegram.org/bot${TG_TOKEN}/getUpdates?allowed_updates=${encodeURIComponent('["message","my_chat_member"]')}`);
    console.log(`Telegram updates waiting: ${(j.result || []).length}`);
    const u = (j.result || []).reverse().find(x => (x.message || x.my_chat_member) && (x.message || x.my_chat_member).chat);
    if (u) { state.tgChat = String((u.message || u.my_chat_member).chat.id); state.tgNew = true; return state.tgChat; }
  } catch (e) { console.log('Telegram getUpdates error:', e.message.replace(TG_TOKEN, '***')); }
  console.log('Telegram: no chat yet. Open your bot in Telegram and press Start, then run again.');
  return null;
}
async function telegram(text) {
  if (!TG_TOKEN) return false;
  if (DRY) { console.log(`--- Telegram (dry run) ---\n${text}\n`); return true; }
  const chat = await tgChat(); if (!chat) return false;
  for (let i = 0; i < 3; i++) {
    try {
      const r = await fetch(`https://api.telegram.org/bot${TG_TOKEN}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chat, text, disable_web_page_preview: true }) });
      const j = await r.json().catch(() => ({}));
      if (j.ok) { console.log('Telegram sent'); return true; }
      console.log('Telegram replied:', r.status, (j.description || '').slice(0, 200));
      if (r.status === 400 || r.status === 403) return false;
    } catch (e) { console.log('Telegram error:', String(e.message).replace(TG_TOKEN, '***')); }
    await sleep(3000);
  }
  return false;
}
async function notify(text) {
  const t = await telegram(text);
  if (PHONE && APIKEY) await whatsapp(text);
  if (!t && !(PHONE && APIKEY)) console.log(`--- Not sent (no Telegram chat or WhatsApp key yet) ---\n${text}\n`);
}

/* ---------- WhatsApp (optional, CallMeBot) ---------- */
async function whatsapp(text) {
  if (DRY || !PHONE || !APIKEY) { console.log(`--- WhatsApp${DRY ? ' (dry run)' : ' (not sent: phone or key missing)'} ---\n${text}\n`); return; }
  const url = `https://api.callmebot.com/whatsapp.php?phone=${encodeURIComponent(PHONE)}&apikey=${encodeURIComponent(APIKEY)}&text=${encodeURIComponent(text)}`;
  for (let i = 0; i < 3; i++) {
    try { const r = await fetch(url); const body = await r.text(); if (r.ok && !/error|invalid/i.test(body.slice(0, 400))) { console.log('WhatsApp sent'); return; } console.log('CallMeBot replied:', r.status, body.slice(0, 200).replace(/\s+/g, ' ')); }
    catch (e) { console.log('CallMeBot error:', e.message); }
    await sleep(5000);
  }
}

/* ---------- Binance Futures DEMO (virtual money) ---------- */
// Leverage cap per market; the bot uses less when the stop is wide so liquidation stays at least
// 3x further away than the stop. Size comes from risk: RISK_PCT of the balance is lost if the stop hits.
const BN = {
  BTC: { syms: ['BTCUSDT'], max: 10 }, ETH: { syms: ['ETHUSDT'], max: 10 },
  SOL: { syms: ['SOLUSDT'], max: 5 }, LINK: { syms: ['LINKUSDT'], max: 5 }, ADA: { syms: ['ADAUSDT'], max: 5 },
  XAU: { syms: ['XAUUSDT', 'PAXGUSDT'], max: 10 }, BZ: { syms: ['BZUSDT', 'BRENTUSDT', 'UKOILUSDT'], max: 5 },
};
const bn = { on: false, info: {}, off: 0, bal: 0, log: [] };
async function bnPublic(path) { return getJSON(BN_BASE + path, {}, 15000); }
async function bnReq(method, path, params = {}) {
  const q = new URLSearchParams({ ...Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])), recvWindow: '10000', timestamp: String(Date.now() + bn.off) }).toString();
  const sig = createHmac('sha256', BN_SECRET).update(q).digest('hex');
  const ac = new AbortController(); const to = setTimeout(() => ac.abort(), 15000);
  try {
    const r = await fetch(`${BN_BASE}${path}?${q}&signature=${sig}`, { method, headers: { 'X-MBX-APIKEY': BN_KEY }, signal: ac.signal });
    const j = await r.json().catch(() => ({}));
    if (!r.ok || (j && j.code && j.code < 0 && j.code !== 200)) { const e = new Error(`${j.code ?? r.status} ${j.msg ?? ''}`.trim()); e.code = j.code; throw e; }
    return j;
  } finally { clearTimeout(to); }
}
const decs = s => { const t = String(s); return t.includes('.') ? t.replace(/0+$/, '').split('.')[1].length : 0; };
const floorStep = (x, step) => { const d = decs(step), st = Number(step); return (Math.floor(x / st + 1e-9) * st).toFixed(d); };
const roundTick = (x, tick) => { const d = decs(tick), st = Number(tick); return (Math.round(x / st) * st).toFixed(d); };
async function bnInit() {
  try {
    const t = await bnPublic('/fapi/v1/time'); bn.off = t.serverTime - Date.now();
    const ex = await bnPublic('/fapi/v1/exchangeInfo');
    const live = new Map(ex.symbols.filter(s => s.status === 'TRADING' && s.contractType === 'PERPETUAL').map(s => [s.symbol, s]));
    for (const k of KEYS) { const sym = BN[k].syms.find(x => live.has(x)); if (!sym) continue;
      const s = live.get(sym), f = n => s.filters.find(x => x.filterType === n) || {};
      bn.info[k] = { sym, step: f('MARKET_LOT_SIZE').stepSize || f('LOT_SIZE').stepSize, minQty: +(f('MARKET_LOT_SIZE').minQty || f('LOT_SIZE').minQty || 0), maxQty: +(f('MARKET_LOT_SIZE').maxQty || 1e12), tick: f('PRICE_FILTER').tickSize, minNotional: +(f('MIN_NOTIONAL').notional || 5) }; }
    console.log('Binance demo reachable. Markets:', KEYS.map(k => `${k}=${bn.info[k] ? bn.info[k].sym : 'not listed'}`).join(' '));
  } catch (e) { console.log('Binance demo not reachable from here:', e.message); return; }
  if (!BN_KEY || !BN_SECRET) { console.log('Binance demo: no API key set, trades stay paper only.'); return; }
  try {
    const acc = await bnReq('GET', '/fapi/v3/account');
    bn.bal = +(acc.availableBalance ?? acc.totalWalletBalance ?? 0); bn.equity = +(acc.totalMarginBalance ?? bn.bal);
    const dual = await bnReq('GET', '/fapi/v1/positionSide/dual');
    if (dual.dualSidePosition) { try { await bnReq('POST', '/fapi/v1/positionSide/dual', { dualSidePosition: 'false' }); } catch (e) { console.log('Binance: could not switch to one-way mode:', e.message); return; } }
    bn.on = true; console.log(`Binance demo connected. Equity ${bn.equity.toFixed(2)} USDT, available ${bn.bal.toFixed(2)} USDT`);
    if (!state.bnHello) { msgs.push(`🔗 Binance Futures DEMO connected (virtual money)\nBalance: ${fmt(bn.equity, 2)} USDT\nEach new trade risks ${RISK_PCT}% of the balance at the stop. Leverage up to ${[...new Set(KEYS.filter(k => bn.info[k]).map(k => `${BN[k].max}x ${ASSETS[k].label}`))].join(', ')}.\nMarkets on Binance: ${KEYS.filter(k => bn.info[k]).map(k => ASSETS[k].label).join(', ')}${KEYS.some(k => !bn.info[k]) ? `\nPaper only (not on Binance): ${KEYS.filter(k => !bn.info[k]).map(k => ASSETS[k].label).join(', ')}` : ''}`); state.bnHello = true; }
  } catch (e) { console.log('Binance demo key error:', e.message); if (state.bnErr !== e.message) { msgs.push(`⚠️ Binance demo: key not working (${e.message}). Trades stay paper only until fixed.`); state.bnErr = e.message; } }
}
async function bnPosition(k) { const r = await bnReq('GET', '/fapi/v3/positionRisk', { symbol: bn.info[k].sym }); const p = (r || []).find(x => x.symbol === bn.info[k].sym); return p ? { amt: +p.positionAmt, entry: +p.entryPrice, mark: +p.markPrice, upnl: +p.unRealizedProfit } : { amt: 0 }; }
async function bnAlgo(k, side, type, trigger, extra) {
  const i = bn.info[k];
  return bnReq('POST', '/fapi/v1/algoOrder', { algoType: 'CONDITIONAL', symbol: i.sym, side, type, triggerPrice: roundTick(trigger, i.tick), workingType: 'MARK_PRICE', priceProtect: 'true', ...extra });
}
async function bnCancelAll(k) { try { await bnReq('DELETE', '/fapi/v1/algoOpenOrders', { symbol: bn.info[k].sym }); } catch (e) { if (!/-2011|no.*order/i.test(e.message)) console.log(`Binance ${k} cancel:`, e.message); } }
// Open a position for paper trade t. Returns a short text for the Telegram message, or null.
async function bnOpen(k, t) {
  if (!bn.on || !bn.info[k]) return null;
  const i = bn.info[k], stopDist = Math.abs(t.entry - t.sl) / t.entry;
  const lev = Math.max(1, Math.min(BN[k].max, Math.floor(1 / (3 * stopDist))));
  const free = KEYS.filter(x => !(state.opens[x] && state.opens[x].bn)).length || 1;
  let notional = (bn.equity * RISK_PCT / 100) / stopDist;
  notional = Math.min(notional, bn.bal * lev * 0.9 / Math.max(1, Math.min(free, 4)));   // keep margin for other markets
  let qty = floorStep(Math.min(notional / t.entry, i.maxQty), i.step);
  if (+qty < i.minQty || +qty * t.entry < i.minNotional) return `Binance demo: skipped (size too small for the balance).`;
  try {
    try { await bnReq('POST', '/fapi/v1/marginType', { symbol: i.sym, marginType: 'ISOLATED' }); } catch (e) { if (e.code !== -4046) console.log(`Binance ${k} margin type:`, e.message); }
    let L = lev; for (;;) { try { await bnReq('POST', '/fapi/v1/leverage', { symbol: i.sym, leverage: L }); break; } catch (e) { if (L <= 1) throw e; L = Math.max(1, Math.floor(L / 2)); } }
    const side = t.side > 0 ? 'BUY' : 'SELL', exit = t.side > 0 ? 'SELL' : 'BUY';
    const o = await bnReq('POST', '/fapi/v1/order', { symbol: i.sym, side, type: 'MARKET', quantity: qty, newOrderRespType: 'RESULT' });
    const fill = +o.avgPrice || t.entry, shift = fill - t.entry;
    // keep the plan's distances, measured from the real fill
    t.entry = fill; t.sl += shift; t.tp1 += shift; t.tp2 += shift;
    const half = floorStep(+o.executedQty / 2, i.step);
    const bnT = { sym: i.sym, qty: +o.executedQty, lev: L, ids: {} };
    try { bnT.ids.sl = (await bnAlgo(k, exit, 'STOP_MARKET', t.sl, { closePosition: 'true' })).algoId; } catch (e) { bnT.err = 'stop: ' + e.message; }
    try { if (+half >= i.minQty) bnT.ids.tp1 = (await bnAlgo(k, exit, 'TAKE_PROFIT_MARKET', t.tp1, { quantity: half, reduceOnly: 'true' })).algoId; } catch (e) { bnT.err = (bnT.err ? bnT.err + '; ' : '') + 'TP1: ' + e.message; }
    try { bnT.ids.tp2 = (await bnAlgo(k, exit, 'TAKE_PROFIT_MARKET', t.tp2, { closePosition: 'true' })).algoId; } catch (e) { bnT.err = (bnT.err ? bnT.err + '; ' : '') + 'TP2: ' + e.message; }
    if (bnT.err && !bnT.ids.sl) {   // never leave a position without a stop
      await bnCancelAll(k); await bnReq('POST', '/fapi/v1/order', { symbol: i.sym, side: exit, type: 'MARKET', quantity: o.executedQty, reduceOnly: 'true' }).catch(() => {});
      return `Binance demo: order closed again because the stop could not be placed (${bnT.err}).`;
    }
    t.bn = bnT; bn.bal -= (+o.executedQty * fill) / L;
    return `Binance demo: ${t.side > 0 ? 'bought' : 'sold'} ${o.executedQty} ${i.sym} at ${fp(fill, k)}, ${L}x isolated, margin ≈ ${fmt(+o.executedQty * fill / L, 2)} USDT, risk ≈ ${fmt(+o.executedQty * Math.abs(fill - t.sl), 2)} USDT. Stop and targets set on Binance.${bnT.err ? `\n⚠️ ${bnT.err}` : ''}`;
  } catch (e) { console.log(`Binance ${k} open failed:`, e.message); return `Binance demo: order failed (${e.message}).`; }
}
async function bnStopToEntry(k, t) {
  if (!bn.on || !t.bn) return null;
  try {
    const exit = t.side > 0 ? 'SELL' : 'BUY';
    if (t.bn.ids.sl) { try { await bnReq('DELETE', '/fapi/v1/algoOrder', { symbol: t.bn.sym, algoId: t.bn.ids.sl }); } catch (e) { /* may have fired already */ } }
    t.bn.ids.sl = (await bnAlgo(k, exit, 'STOP_MARKET', t.entry, { closePosition: 'true' })).algoId;
    return 'Binance demo: stop moved to entry.';
  } catch (e) { return `Binance demo: could not move stop (${e.message}).`; }
}
async function bnClose(k, t) {
  if (!bn.on || !t.bn) return null;
  try {
    await bnCancelAll(k);
    const p = await bnPosition(k);
    if (p.amt !== 0) await bnReq('POST', '/fapi/v1/order', { symbol: t.bn.sym, side: p.amt > 0 ? 'SELL' : 'BUY', type: 'MARKET', quantity: floorStep(Math.abs(p.amt), bn.info[k].step), reduceOnly: 'true' });
    return p.amt !== 0 ? 'Binance demo: position closed.' : 'Binance demo: already closed by its stop/target.';
  } catch (e) { return `Binance demo: close failed (${e.message}).`; }
}

/* ---------- success chance from past signals + $100 practice wallet ---------- */
// Replays the same rules on past candles: every bar with a Buy/Sell signal opens a test trade
// (stop 1.5 ATR, TP1 1.5 ATR for half, TP2 3 ATR, stop to entry after TP1, max 48 bars).
// Result in R (1R = the stop distance): stop first -1, TP1 then entry stop +0.5, TP2 +1.5.
/* ===== shared: fast replay of past signals + trained model (same code in app and bot) ===== */
function bbA(c,n=20,m=2){const up=Array(c.length).fill(NaN),lo=up.slice(),mid=up.slice();let s=0,q=0;
  for(let i=0;i<c.length;i++){s+=c[i];q+=c[i]*c[i];if(i>=n){s-=c[i-n];q-=c[i-n]*c[i-n]}
    if(i>=n-1){const mu=s/n,sd=Math.sqrt(Math.max(0,q/n-mu*mu));mid[i]=mu;up[i]=mu+m*sd;lo[i]=mu-m*sd}}return{up,lo,mid}}
function adxA(b,n=14){const L=b.length,o=Array(L).fill(NaN);let tr=0,pd=0,md=0,ad=0,cnt=0;
  for(let i=1;i<L;i++){const up=b[i].h-b[i-1].h,dn=b[i-1].l-b[i].l,P=up>dn&&up>0?up:0,M=dn>up&&dn>0?dn:0,T=Math.max(b[i].h-b[i].l,Math.abs(b[i].h-b[i-1].c),Math.abs(b[i].l-b[i-1].c));
    if(i<=n){tr+=T;pd+=P;md+=M;continue}tr=tr-tr/n+T;pd=pd-pd/n+P;md=md-md/n+M;
    const pdi=tr?100*pd/tr:0,mdi=tr?100*md/tr:0,dx=pdi+mdi?100*Math.abs(pdi-mdi)/(pdi+mdi):0;
    if(cnt<n){ad+=dx;cnt++;if(cnt===n){ad/=n;o[i]=ad}}else{ad=(ad*(n-1)+dx)/n;o[i]=ad}}return o}
const clip3=x=>Math.max(-3,Math.min(3,isFinite(x)?x:0));
// Indicator arrays once; score and features at any index are then exact (all indicators look only backwards).
function indic(bars){const c=bars.map(b=>b.c),v=bars.map(b=>b.v),e12=ema(c,12),e26=ema(c,26),macd=c.map((_,i)=>e12[i]-e26[i]),sig=ema(macd,9);
  return{c,v,e20:ema(c,20),e50:ema(c,50),e200:ema(c,200),hist:macd.map((m,i)=>m-sig[i]),R:rsi(c),At:atr(bars),B:bbA(c),X:adxA(bars)}}
function scoreAt(I,bars,i){const{c,v,e20,e50,e200,hist,R,At,B}=I,p=c[i];if(!isFinite(At[i])||!isFinite(B.lo[i]))return null;
  let sc=(isFinite(e200[i])?p>e200[i]:p>e50[i])?1:-1;sc+=e20[i]>e50[i]?1:-1;const r=R[i];sc+=r<30?2:r>70?-2:r>=50?1:-1;
  let mv=hist[i]>0?1:-1;for(let j=i-2;j<=i;j++){if(hist[j-1]<=0&&hist[j]>0)mv=2;if(hist[j-1]>=0&&hist[j]<0)mv=-2}sc+=mv;
  sc+=p<B.lo[i]?1:p>B.up[i]?-1:0;const va=sma(v,20,i-1),vr=va>0?v[i]/va:1;if(vr>1.5)sc+=bars[i].c>=bars[i].o?1:-1;return{sc,vr}}
// What the model looks at, all turned to the trade's direction (positive = in favour of the trade).
const FEAT_NAMES=['Signal strength','RSI','Distance from EMA200','EMA20 vs EMA50','MACD push','Bollinger position','Volume push','Volatility','EMA200 slope','Trend strength (ADX)','24-candle momentum','Distance from 60-candle high/low'];
function featAt(I,bars,i,dir,sc,vr){const{c,e20,e50,e200,hist,R,At,B,X}=I,p=c[i],a=At[i]||1,w=Math.max(1,(B.up[i]-B.lo[i])/2);
  let hi=-Infinity,lo=Infinity;for(let j=Math.max(0,i-60);j<i;j++){hi=Math.max(hi,bars[j].h);lo=Math.min(lo,bars[j].l)}
  const room=dir>0?(hi-p)/a:(p-lo)/a, e2=isFinite(e200[i])?e200[i]:e50[i], e2o=isFinite(e200[i-50])?e200[i-50]:e2;
  return[Math.abs(sc)/8,dir*(R[i]-50)/25,clip3(dir*(p-e2)/(a*10)),clip3(dir*(e20[i]-e50[i])/(a*2)),clip3(dir*hist[i]/a*3),clip3(dir*(p-B.mid[i])/w),
    clip3(Math.min(vr,4)/2*dir*(bars[i].c>=bars[i].o?1:-1)),clip3(a/p*100),clip3(dir*(e2-e2o)/(a*5)),clip3((X[i]||20)/25),clip3(dir*(c[i]-c[Math.max(0,i-24)])/(a*5)),clip3(room/5)]}
// Efficiency ratio over 20 candles: 1 = straight move, near 0 = choppy back-and-forth.
function erAt(c,i,n=20){if(i<n)return 1;let path=0;for(let j=i-n+1;j<=i;j++)path+=Math.abs(c[j]-c[j-1]);return path?Math.abs(c[i]-c[i-n])/path:1}
// Replay: every past Buy/Sell signal becomes a test trade (stop 1.5 ATR, TP1 1.5 ATR for half, TP2 3 ATR, stop to entry after TP1, 48 candles max).
function replay(bars,MAXB=48,START=210,SLM=1.5,TPM=1.5){const I=indic(bars),out=[];
  for(let i=START;i<bars.length-1;i++){const s=scoreAt(I,bars,i);if(!s)continue;const dir=s.sc>=2?1:s.sc<=-2?-1:0;if(!dir)continue;
    const p=I.c[i],k=I.At[i],tp1=p+dir*TPM*k,tp2=p+dir*2*TPM*k;let sl=p-dir*SLM*k,t1=0,t2=0,res=null;
    for(let j=i+1;j<Math.min(bars.length,i+1+MAXB);j++){const b=bars[j];
      if(dir>0?b.l<=sl:b.h>=sl){res=t1?0.5*TPM/SLM:-1;break}
      if(!t1&&(dir>0?b.h>=tp1:b.l<=tp1)){t1=j-i;sl=p}
      if(dir>0?b.h>=tp2:b.l<=tp2){t2=j-i;res=0.5*TPM/SLM+0.5*2*TPM/SLM;break}}
    if(res===null){if(i+MAXB>=bars.length)continue;const rr=dir*(I.c[i+MAXB]-p)/(SLM*k);res=t1?0.5*TPM/SLM+0.5*rr:rr}
    // R = result in stop distances; ret = result in % of price after 0.1% round-trip fees
    out.push({t:bars[i].t,dir,sc:Math.min(5,Math.abs(s.sc)),R:res,ret:res*SLM*k/p*100-0.1,t1,t2,rsi:I.R[i],adx:I.X[i],er:erAt(I.c,i),vr:s.vr,f:featAt(I,bars,i,dir,s.sc,s.vr)})}
  return out}
function featNow(bars,dir){const I=indic(bars),i=bars.length-1,s=scoreAt(I,bars,i);return s?featAt(I,bars,i,dir,s.sc,s.vr):null}
// Logistic regression, trained on the oldest 80% of past signals and checked on the newest 20%, then refit on all.
const sigm=z=>1/(1+Math.exp(-z));
function fitLR(X,y,iters=400,lr=0.3,l2=0.003){const d=X[0].length,mu=Array(d).fill(0),sd=Array(d).fill(0),n=X.length;
  X.forEach(r=>r.forEach((x,j)=>mu[j]+=x/n));X.forEach(r=>r.forEach((x,j)=>sd[j]+=(x-mu[j])**2/n));for(let j=0;j<d;j++)sd[j]=Math.sqrt(sd[j])||1;
  const Z=X.map(r=>r.map((x,j)=>(x-mu[j])/sd[j]));let w=Array(d).fill(0),b=0;
  for(let it=0;it<iters;it++){const g=Array(d).fill(0);let gb=0;
    for(let i=0;i<n;i++){const e=sigm(b+Z[i].reduce((s,z,j)=>s+z*w[j],0))-y[i];gb+=e;for(let j=0;j<d;j++)g[j]+=e*Z[i][j]}
    b-=lr*gb/n;for(let j=0;j<d;j++)w[j]-=lr*(g[j]/n+l2*w[j])}
  return{w,b,mu,sd,p:f=>sigm(b+f.reduce((s,x,j)=>s+(x-mu[j])/sd[j]*w[j],0))}}
function trainModel(list){if(list.length<200)return null;const L=[...list].sort((a,b)=>a.t-b.t),cut=Math.floor(L.length*0.8),tr=L.slice(0,cut),te=L.slice(cut);
  const m1=fitLR(tr.map(x=>x.f),tr.map(x=>x.t1?1:0)),base=tr.filter(x=>x.t1).length/tr.length;
  let acc=0,accB=0,br=0,brB=0;for(const x of te){const y=x.t1?1:0,p=m1.p(x.f);acc+=(p>=0.5)===!!y;accB+=(base>=0.5)===!!y;br+=(p-y)**2;brB+=(base-y)**2}
  const n=te.length,m=fitLR(L.map(x=>x.f),L.map(x=>x.t1?1:0));
  const top=m.w.map((w,j)=>({n:FEAT_NAMES[j],w})).sort((a,b)=>Math.abs(b.w)-Math.abs(a.w)).slice(0,3);
  // pick-the-best check: how did the newest 20% do when only trades the model rated >= 55% were taken?
  const sel=te.filter(x=>m1.p(x.f)>=0.55),selWin=sel.length?sel.filter(x=>x.t1).length/sel.length:NaN,allWin=te.filter(x=>x.t1).length/n;
  return{model:m,n:L.length,test:n,acc:acc/n,accBase:accB/n,brier:br/n,brierBase:brB/n,useful:br<brB*0.985,top,selN:sel.length,selWin,allWin,trained:Date.now()}}

const tests = {};
function odds(k, a, tf = TF) {
  const T = x => tf === TF ? tests[x] : tests[x + '|' + tf];
  const sc = Math.min(5, Math.abs(a.score));
  const pick = arr => arr.filter(t => t.dir === a.dir && t.sc === sc);
  const own = pick((state.live || []).filter(x => x.tf === tf && x.k === k)), ownAll = pick((state.live || []).filter(x => x.tf === tf));
  let set = [...pick(T(k) || []), ...own, ...own], where = `${ASSETS[k].label} ${tf}`;   // the bot's own real trades count double
  if (set.length < 15) { set = [...pick(KEYS.flatMap(x => T(x) || [])), ...ownAll, ...ownAll]; where = `all markets ${tf}`; }
  const n = set.length, w = set.filter(t => t.t1).length;
  const p = (w + 1) / (n + 2);                                     // smoothed so tiny samples stay near 50%
  const eR = n ? set.reduce((x, t) => x + t.R, 0) / n : 0, eR2 = n ? set.reduce((x, t) => x + t.R * t.R, 0) / n : 1;
  const med = a => { if (!a.length) return NaN; const q = [...a].sort((x, y) => x - y); return q[Math.floor(q.length / 2)]; };
  return { p, n, w, eR, kelly: eR > 0 ? eR / eR2 : 0, where, p2: (set.filter(t => t.t2).length + 1) / (n + 2), t1: med(set.filter(t => t.t1).map(t => t.t1)), t2: med(set.filter(t => t.t2).map(t => t.t2)) };
}
// Size a practice-wallet trade: half-Kelly risk (capped), leverage from size vs. margin, liquidation kept beyond 2x the stop.
function walletSize(t, o) {
  const W = state.wallet; if (o.eR <= 0 || o.p < 0.5 || o.n < 15) return { skip: o.n < 15 ? 'not enough past signals to judge' : 'this setup lost money in the past' };
  const free = W.bal - Object.values(state.opens).reduce((x, t) => x + (t && t.w ? t.w.margin : 0), 0);
  if (free < 5) return { skip: 'wallet margin all in use' };
  const riskPct = Math.max(0.5, Math.min(MAX_RISK, 50 * o.kelly));   // half Kelly, as % of wallet
  const stop = Math.abs(t.entry - t.sl) / t.entry;
  let notional = (W.bal * riskPct / 100) / (stop + 2 * FEE);
  const levCap = Math.max(1, Math.min(MAX_LEV, Math.floor(1 / (2 * stop))));
  const marginCap = Math.min(free, W.bal / 3);                       // at most a third of the wallet per trade
  notional = Math.min(notional, marginCap * levCap);
  const lev = Math.max(1, Math.min(levCap, Math.ceil(notional / marginCap)));
  return { lev, notional, margin: notional / lev, risk: notional * (stop + 2 * FEE), riskPct: notional * (stop + 2 * FEE) / W.bal * 100 };
}
const dur = ms => ms >= 1728e5 ? Math.round(ms / 864e5) + ' days' : ms >= 72e5 ? Math.round(ms / 36e5) + ' hours' : Math.round(ms / 6e4) + ' minutes';
const usd = n => (n < 0 ? '-$' : '$') + fmt(Math.abs(n), 2);
function walletLine() { const W = state.wallet, g = (W.bal / W.start - 1) * 100; return `Wallet ${usd(W.bal)} (${pct(g)} since start, ${W.wins}W/${W.losses}L)`; }

/* ---------- main ---------- */
const state = await readFile(STATE_FILE, 'utf8').then(JSON.parse).catch(() => ({}));
state.opens ??= {}; state.hist ??= []; state.lastClose ??= {}; state.lastCheck ??= {};
state.wallet ??= { start: WALLET_START, bal: WALLET_START, wins: 0, losses: 0, peak: WALLET_START, since: Date.now() };
const msgs = [];
const data = {}, srcs = {};
for (const k of KEYS) {
  data[k] = {};
  for (const tf of TFS) {
    try { const r = await candles(k, tf, tf === TF || EXTRA.some(l => l.k === k && l.tf === tf) || (k === 'XAU' && tf === '15m') ? 1000 : 300); data[k][tf] = r.bars; srcs[k] = r.src; }
    catch (e) { console.log('Data error:', e.message); }
  }
}
console.log('Sources:', JSON.stringify(srcs));
// 3) Self-tuning, once a day per lane: try stop / target sizes on the older 70% of history, keep a new setting
// only if it also beats the standard one (stop 1.5 ATR, TP1 1.5, TP2 3) on the newest 30% it was not tuned on.
state.tune ??= {}; state.live ??= []; state.shadow ??= {}; state.shadowHist ??= []; state.shadowLive ??= [];
const GRID = [[1, 1], [1, 1.5], [1, 2], [1.5, 1], [1.5, 1.5], [1.5, 2], [2, 1.5], [2, 2], [2, 3]].filter(([sl, tp]) => 2 * tp / sl >= MIN_RR - 1e-9 || (sl === 1.5 && tp === 1.5));
const meanRet = l => l.length ? l.reduce((x, t) => x + t.ret, 0) / l.length : -Infinity;
const tuneOf = id => { const T = state.tune[id]; return T && 2 * T.tp / T.sl >= MIN_RR - 1e-9 ? T : { sl: 1.5, tp: 1.5 }; };
const todayL = localNow().toISOString().slice(0, 10);
for (const L of LANES) { const bars = data[L.k][L.tf]; if (!bars || bars.length < 500) continue;
  const old = state.tune[L.id]; if (old && old.date === todayL) continue;
  const cut = bars[Math.floor(bars.length * 0.7)].t, res = GRID.map(([sl, tp]) => { const l = replay(bars, 48, 210, sl, tp); return { sl, tp, tr: l.filter(x => x.t < cut), va: l.filter(x => x.t >= cut) }; });
  const def = res.find(r => r.sl === 1.5 && r.tp === 1.5), best = res.filter(r => r.tr.length >= 30).sort((a, b) => meanRet(b.tr) - meanRet(a.tr))[0] || def;
  const win = best !== def && best.va.length >= 20 && meanRet(best.va) > 0 && meanRet(best.va) > meanRet(def.va) + 0.02;
  const pick = win ? best : def, nt = { sl: pick.sl, tp: pick.tp, date: todayL, va: meanRet(pick.va), vaDef: meanRet(def.va), n: pick.va.length };
  const was = tuneOf(L.id); state.tune[L.id] = nt;
  if (was.sl !== nt.sl || was.tp !== nt.tp) msgs.push(`🔧 Self-tuning: ${ASSETS[L.k].label} ${L.tf} now uses stop ${nt.sl}× ATR, TP1 ${nt.tp}×, TP2 ${2 * nt.tp}× ATR${win ? '' : ' (back to standard)'}.\nOn the newest ${nt.n} past signals it was not tuned on: ${nt.va >= 0 ? '+' : ''}${nt.va.toFixed(3)}% per trade after fees vs ${nt.vaDef >= 0 ? '+' : ''}${nt.vaDef.toFixed(3)}% with the standard setting.`);
}
const testsAll = {};
for (const k of KEYS) if (data[k][TF]) { const T0 = tuneOf(k); tests[k] = testsAll[k] = replay(data[k][TF], 48, 210, T0.sl, T0.tp); }
for (const l of EXTRA) if (data[l.k][l.tf]) { const T0 = tuneOf(l.id); tests[l.k + '|' + l.tf] = testsAll[l.k + '|' + l.tf] = replay(data[l.k][l.tf], 48, 210, T0.sl, T0.tp); }

// 4) Fixed safety rules (chosen by backtesting 6 weeks of 1h and 10 days of 15m data on all 7 markets, Dec 20):
//    1h lanes:  the 4h chart must AGREE and no trades in choppy markets (efficiency ratio < 0.3).
//    15m lanes: skip Strong signals (±4+) and only trade when the trend is strong enough (ADX > 20).
//    All lanes: pause 6 hours after 2 stop-losses in a row; skip setups whose similar past signals lost money.
const hiCtx = (k, tf) => { const hi = TFS[TFS.indexOf(tf) + 1], H = hi && data[k][hi]; if (!H || H.length < 220) return () => ({ hd: 0, ht: 0 });
  const IH = indic(H), hms = TFMS[hi], tms = TFMS[tf];
  return t => { let j = -1; for (let x = H.length - 1; x >= 0; x--) if (H[x].t + hms <= t + tms) { j = x; break; }
    if (j < 210) return { hd: 0, ht: 0 }; const s0 = scoreAt(IH, H, j); return { hd: s0 ? (s0.sc >= 2 ? 1 : s0.sc <= -2 ? -1 : 0) : 0, ht: IH.c[j] > IH.e50[j] ? 1 : -1 }; }; };
const FILTERS = { agree: ['higher timeframe agrees', x => x.hd === x.dir], weak: ['not a Strong signal', x => x.sc <= 3],
  adx: ['trend strong enough (ADX > 20)', x => x.adx > 20], chop: ['market not choppy', x => !(x.er < 0.3)],
  spike: ['no chasing a volume spike', x => !(x.vr > 1.5)], steady: ['price moving steadily', x => !(x.er < 0.2)] };
const RULES = tf => tf === '15m' ? ['weak', 'adx', 'steady'] : ['agree', 'chop', 'spike'];
const passes = (x, set) => set.every(f => FILTERS[f][1](x));
const fTxt = set => set.length ? set.map(f => FILTERS[f][0]).join(' + ') : 'no extra filter';
const winR = l => l.length ? l.filter(x => x.ret > 0).length / l.length : 0;
state.pause ??= {}; state.stops ??= {};
for (const L of LANES) { const key = L.tf === TF ? L.k : L.k + '|' + L.tf, list = testsAll[key]; if (!list) continue;
  const ctx = hiCtx(L.k, L.tf); for (const x of list) Object.assign(x, ctx(x.t)); }
if (!state.rulesV2) { state.rulesV2 = true; delete state.filt;
  msgs.push(`🛠 New safety rules after last night's stop-losses\n• 1h trades: the 4h chart must agree, and no trades when the market is choppy.\n• 15m trades: no Strong signals, and only when the trend is strong enough (ADX > 20).\n• Any market: after 2 stop-losses in a row, it pauses for 6 hours.\n• A trade is skipped when similar past signals lost money on average.\nBacktest on all 7 markets: 1h went from -0.21% to +0.14% per trade after fees (win rate 46% -> 54%), 15m from -0.04% to +0.04% (47% -> 51%). Fewer trades, but better ones.`); }
if (!state.rulesV3) { state.rulesV3 = true;
  msgs.push(`🛠 2 more rules, learned from past losing trades\n• 1h trades: skip signals that start on a volume spike (more than 1.5x normal volume). Those were mostly late entries that chased a move and got stopped.\n• 15m trades: skip when price is zig-zagging instead of moving steadily.\nBacktest on all 7 markets (older and newer halves both improved):\n1h: TP1 reached 52% -> 56%, closed in profit 54% -> 58%, stop-losses 45% -> 40%, +0.14% -> +0.33% per trade.\n15m: TP1 50% -> 53%, profit 52% -> 56%, stop-losses 35% -> 32%.\nBTC 15m: TP1 64% -> 68%, profit 67% -> 72%.`); }
const filtOf = id => RULES((LANES.find(l => l.id === id) || {}).tf || TF);
// success chances then describe only the trades the filters let through
for (const L of LANES) { const key = L.tf === TF ? L.k : L.k + '|' + L.tf; if (testsAll[key]) tests[key] = testsAll[key].filter(x => x.hd !== -x.dir && passes(x, filtOf(L.id))); }
// 2) learning from its own trades: every closed bot trade (with what the market looked like at entry) joins training, counted 3 times
const ownTrain = [...state.live.filter(x => x.f).flatMap(x => [x, x, x]), ...state.shadowLive.filter(x => x.f)];   // + learning trades (skipped signals), counted once
const MODEL = trainModel([...KEYS.flatMap(k => testsAll[k] || []), ...ownTrain]);
if (MODEL) console.log(`Model: ${MODEL.n} past signals, newest ${MODEL.test} test: right ${(MODEL.acc * 100).toFixed(0)}% vs ${(MODEL.accBase * 100).toFixed(0)}% guessing, Brier ${MODEL.brier.toFixed(3)} vs ${MODEL.brierBase.toFixed(3)}${MODEL.useful ? ' (used)' : ' (not better than history, not used)'}`);
const modelP = (k, dir) => { if (!MODEL || !data[k][TF]) return null; const f = featNow(data[k][TF], dir); return f ? MODEL.model.p(f) : null; };
if (!state.walletHello) { msgs.push(`💼 $${WALLET_START} practice wallet started (paper money)\nEach new trade now shows its success chance from past signals. Size and leverage follow that chance: half-Kelly risk, at most ${MAX_RISK}% of the wallet lost per trade, up to ${MAX_LEV}x, liquidation kept beyond twice the stop. Setups that lost money in the past are skipped by the wallet.`); state.walletHello = true; }
for (const l of EXTRA) { const f = 'lane:' + l.id; if (!state[f]) { state[f] = true; msgs.push(`⚡ ${ASSETS[l.k].label} ${l.tf} signals turned on\nYou'll now also get fast ${l.tf} ${ASSETS[l.k].label} trades, as a separate trade next to the ${TF} one. They follow the same rules (entry, stop, TP1, TP2, success chance, time estimate, alerts) but last minutes to hours instead of hours to days. The 1h chart must not disagree. They use the $${WALLET_START} wallet too.`); } }
console.log('Past signals tested:', KEYS.map(k => `${k}=${(tests[k] || []).length}`).join(' '));
const lastPx = k => { const b = data[k]['15m'] || data[k][TF]; return b ? b.at(-1).c : NaN; };
const bnLater = [], pauseNote = [];   // [message index, async job returning text]
await bnInit();
if (bn.on) {
  // positions that Binance already closed (stop or TP2 fired between runs)
  for (const k of KEYS) { const t = state.opens[k]; if (!t || !t.bn || !bn.info[k]) continue;
    try { const p = await bnPosition(k);
      if (p.amt === 0) { let px = lastPx(k);
        try { const tr = await bnReq('GET', '/fapi/v1/userTrades', { symbol: t.bn.sym, limit: 5 }); if (tr && tr.length) px = +tr.at(-1).price; } catch (e) { /* use last candle */ }
        const byStop = Math.abs(px - t.sl) <= Math.abs(px - t.tp2);
        await bnCancelAll(k); t.bn.done = true;
        close(k, byStop ? (t.tp1Hit ? 'Stop at entry after TP1 (Binance)' : 'Stop-loss hit (Binance)') : 'TP2 hit (Binance)', px); }
    } catch (e) { console.log(`Binance ${k} position check:`, e.message); } }
  // put already-open paper trades on Binance if price is still between the stop and TP1
  for (const k of KEYS) { const t = state.opens[k]; if (!t || t.bn || t.bnTried || !bn.info[k]) continue;
    t.bnTried = true; const px = lastPx(k); if (!Number.isFinite(px)) continue;
    const inside = t.side > 0 ? px > t.sl && px < t.tp1 : px < t.sl && px > t.tp1; if (t.tp1Hit || !inside) continue;
    const tmp = { ...t, entry: px }; const txt = await bnOpen(k, tmp);
    if (tmp.bn) { t.bn = tmp.bn; t.sl = tmp.sl; t.tp1 = tmp.tp1; t.tp2 = tmp.tp2; t.bnEntry = tmp.entry; }
    if (txt) msgs.push(`🔗 ${ASSETS[k].label} ${t.side > 0 ? 'LONG' : 'SHORT'} (open trade) placed on Binance demo
Stop ${fp(t.sl, k)} · TP1 ${fp(t.tp1, k)} · TP2 ${fp(t.tp2, k)}
${txt}`);
  }
}

// 1) manage open trades: check every 15m candle since the last run for stop / targets
for (const L of LANES) {
  const id = L.id, k = L.k, t = state.opens[id]; if (!t) continue;
  const fine = data[k]['15m'] || data[k][TF]; if (!fine) continue;
  const since = state.lastCheck[id] || t.opened;
  const newBars = fine.filter(b => b.t + 9e5 > since);
  let closed = false;
  for (const b of newBars) {
    const hitSL = t.side > 0 ? b.l <= t.sl : b.h >= t.sl;
    const hitTP1 = t.side > 0 ? b.h >= t.tp1 : b.l <= t.tp1;
    const hitTP2 = t.side > 0 ? b.h >= t.tp2 : b.l <= t.tp2;
    if (hitSL) { close(id, t.tp1Hit ? 'Stop at entry after TP1' : t.be ? 'Stop at entry (moved early, no loss)' : 'Stop-loss hit', t.sl); closed = true; break; }   // assume the stop came first if both touched
    if (!t.tp1Hit && hitTP1) { t.tp1Hit = true; t.sl = t.entry; msgs.push(`🎯 ${ASSETS[k].label}${tfTag(t)} TP1 hit at ${fp(t.tp1, k)}. Half taken, stop moved to entry ${fp(t.entry, k)}.`); if (t.bn) { const tt = t; bnLater.push([msgs.length - 1, () => bnStopToEntry(k, tt)]); } }
    if (hitTP2) { close(id, 'TP2 hit', t.tp2); closed = true; break; }
  }
  const otf = t.tf || TF;
  if (!closed && data[k][otf]) { const a = analyze(data[k][otf]); if (a.dir === -t.side) close(id, `Signal flipped (${otf})`, a.p); }
}
// 1a) LEARNING TRADES: signals the safety rules skipped are paper-traded here (never real, never in the wallet),
//     so the bot can see whether each rule really protects it. Same stop / TP1 / TP2 / flip / 48-candle rules as real trades.
for (const [id, s] of Object.entries(state.shadow)) { if (!s) continue;
  const k = s.asset, fine = data[k]['15m'] || data[k][s.tf]; if (!fine) continue;
  let out = null, px;
  for (const b of fine.filter(b => b.t > s.last)) { s.last = b.t;
    if (s.side > 0 ? b.l <= s.sl : b.h >= s.sl) { out = s.tp1Hit ? 'TP1, then stop at entry' : 'Stop-loss'; px = s.sl; break; }
    if (!s.tp1Hit && (s.side > 0 ? b.h >= s.tp1 : b.l <= s.tp1)) { s.tp1Hit = true; s.sl = s.entry; }
    if (s.side > 0 ? b.h >= s.tp2 : b.l <= s.tp2) { out = 'TP2'; px = s.tp2; break; } }
  if (!out && data[k][s.tf]) { const a = analyze(data[k][s.tf]); if (a.dir === -s.side) { out = 'Signal flipped'; px = a.p; } else if (Date.now() - s.opened > 48 * TFMS[s.tf]) { out = 'Time limit'; px = a.p; } }
  if (out) shadowClose(id, out, px); }
function shadowClose(id, out, px) {
  const s = state.shadow[id], r0 = Math.abs(s.entry - s.sl0) || 1, rr = x => s.side * (x - s.entry) / r0;
  const R = s.tp1Hit ? 0.5 * rr(s.tp1) + 0.5 * rr(px) : rr(px), net = R - 0.1 / (r0 / s.entry * 100);
  state.shadowHist.unshift({ id, asset: s.asset, tf: s.tf, side: s.side, entry: s.entry, exit: px, out, why: s.why, rules: s.rules, R: +R.toFixed(3), net: +net.toFixed(3), opened: s.opened, closed: Date.now(), ai: s.ai || null });
  state.shadowHist = state.shadowHist.slice(0, 400);
  if (s.f) { state.shadowLive.push({ t: s.opened, k: s.asset, tf: s.tf, dir: s.side, sc: Math.min(5, Math.abs(s.score)), f: s.f, t1: s.tp1Hit ? 1 : 0, t2: out === 'TP2' ? 1 : 0, R, ret: tradePnl(s, px) - 0.1, own: false }); state.shadowLive = state.shadowLive.slice(-1500); }
  state.shadow[id] = null;
}
async function shadowOpen(L, a, bars, rules, why) {
  const id = L.id; if (state.shadow[id] || state.opens[id] || !a || !a.dir) return;
  const TU = tuneOf(id), pl = plan(a, a.p, TU.sl, TU.tp); if (!pl) return;
  const fine = data[L.k]['15m'] || bars;
  const s = { ...pl, sl0: pl.sl, asset: L.k, tf: L.tf, opened: Date.now(), last: fine.at(-1).t, score: a.score, label: a.label, rules, why, tp1Hit: false, f: featNow(bars, a.dir) };
  s.ai = await aiReview(L.k, L.tf, a, pl, why, bars);
  state.shadow[id] = s; console.log(`Learning trade: ${id} ${a.dir > 0 ? 'long' : 'short'} (skipped: ${why})`);
}
// Optional AI reviewer (only with an ANTHROPIC_API_KEY secret). It only gives an opinion; its record is tracked
// on real and learning trades, and it never blocks or opens a trade.
let aiCalls = 0;
async function aiReview(k, tf, a, pl, why, bars) {
  if (!AI_KEY || aiCalls >= 6) return null; aiCalls++;
  const I = indic(bars), i = bars.length - 1, n = x => +(+x).toPrecision(6);
  const info = { market: ASSETS[k].label, timeframe: tf, direction: a.dir > 0 ? 'long' : 'short', signal_score: a.score, signal_reasons: a.why, rsi: Math.round(a.rsi), adx: Math.round(I.X[i]), efficiency_ratio: +erAt(I.c, i).toFixed(2),
    entry: n(pl.entry), stop: n(pl.sl), tp1_half: n(pl.tp1), tp2: n(pl.tp2), last_30_closes_oldest_first: bars.slice(-30).map(b => n(b.c)), skipped_by_safety_rule: why || null };
  const prompt = `You review one paper-trade signal from a small rule-based crypto/commodity trading bot. Fees are 0.1% per round trip. After TP1 half is closed and the stop moves to entry. Judge only from the data given; do not invent news.
Data: ${JSON.stringify(info)}
Reply with JSON only, no other text: {"take": true or false, "confidence": 0-100, "reason": "one short sentence"}`;
  try {
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', signal: AbortSignal.timeout(25000), headers: { 'x-api-key': AI_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: AI_MODEL, max_tokens: 200, messages: [{ role: 'user', content: prompt }] }) });
    if (!r.ok) { console.log('AI review failed: HTTP', r.status); return null; }
    const j = await r.json(), txt = (j.content || []).map(c => c.text || '').join(''), m = txt.match(/\{[\s\S]*\}/); if (!m) return null;
    const v = JSON.parse(m[0]); return { take: !!v.take, conf: Math.max(0, Math.min(100, Math.round(+v.confidence || 0))), why: String(v.reason || '').slice(0, 160) };
  } catch (e) { console.log('AI review error:', e.message); return null; }
}
function close(id, reason, exit) {
  const t = state.opens[id], k = t.asset || id; const pnl = tradePnl(t, exit);
  state.hist.unshift({ ...t, asset: k, exit, reason, pnl, closed: Date.now() }); state.hist = state.hist.slice(0, 300);
  state.opens[id] = null; state.lastClose[id] = Date.now();
  state.stops ??= {}; state.pause ??= {};
  if (/Stop-loss/.test(reason)) { state.stops[id] = (state.stops[id] || 0) + 1;
    if (state.stops[id] >= 2) { state.pause[id] = Date.now() + 6 * 36e5; state.stops[id] = 0; pauseNote.push(`⏸ ${ASSETS[k].label}${tfTag(t)}: 2 stop-losses in a row, no new trades there until ${localStamp(state.pause[id]).slice(11)} Sri Lanka time.`); } }
  else if (pnl > 0) state.stops[id] = 0;
  if (t.f) { const r0 = t.r0 || Math.abs(t.tp1 - t.entry) || 1, R = pnl / 100 * t.entry / r0;
    state.live.push({ t: t.opened, k, tf: t.tf || TF, dir: t.side, sc: Math.min(5, Math.abs(t.score)), f: t.f, t1: t.tp1Hit ? 1 : 0, t2: /TP2/.test(reason) ? 1 : 0, R, ret: pnl - 0.1, own: true });
    state.live = state.live.slice(-1500); }
  msgs.push(`${pnl > 0 ? '✅' : '❌'} ${ASSETS[k].label}${tfTag(t)} ${t.side > 0 ? 'LONG' : 'SHORT'} closed: ${reason}\nExit ${fp(exit, k)} · result ${pct(pnl)} (about ${pct(pnl * (t.bn ? t.bn.lev : 5))} at ${t.bn ? t.bn.lev : 5}x)${t.f ? `\n📚 Added to training: the bot has now learned from ${(state.live || []).length} of its own trades.` : ''}`);
  if (t.w) { const W = state.wallet, gross = t.w.notional * pnl / 100, fees = t.w.notional * FEE * 2, net = gross - fees;
    W.bal += net; W.peak = Math.max(W.peak, W.bal); net > 0 ? W.wins++ : W.losses++; state.hist[0].usd = net;
    msgs[msgs.length - 1] += `\n💰 ${usd(net)} on ${usd(t.w.margin)} margin (${t.w.lev}x, fees ${usd(fees)})\n${walletLine()}`; }
  if (t.bn && !t.bn.done) bnLater.push([msgs.length - 1, () => bnClose(k, t)]);
}
// one-time review of open trades (20 Dec): close the ones likely to fail, protect the other
if (state.review !== '2026-12-20') { state.review = '2026-12-20'; const notes = [];
  const px = (k, tf) => { const b = data[k][tf] || data[k][TF]; return b && b[b.length - 1].c; };
  const shut = (id, opened, why) => { const t = state.opens[id]; if (t && t.opened === opened && px(t.asset || id, t.tf)) close(id, 'Closed early on review: ' + why, px(t.asset || id, t.tf)); };
  shut('BTC@15m', 1797737352927, 'it was a dip-buy against a falling 5m/15m chart and the 1h trend has turned down, so the stop is likely to be hit');
  shut('BZ', 1797668624138, 'the 4h chart now says Sell (RSI 70), price has gone nowhere for 20 hours, and the oil market reopens Monday with gap risk');
  const g = state.opens.XAU; if (g && g.opened === 1797668624126) { g.sl = g.entry; g.be = true;
    notes.push(`🛡 GOLD 1h SHORT kept: the 1h and 4h charts still say Sell. Stop moved to entry ${fp(g.entry, 'XAU')} so it can't turn into a loss, except a weekend gap at Monday's open.`); }
  msgs.push(...notes); }
for (const [i, job] of bnLater.splice(0)) { const txt = await job(); if (txt) msgs[i] += '\n' + txt; }
msgs.push(...pauseNote.splice(0));

// 1b) watch open trades: move stop to entry, market turning, sudden moves, news, big economic events
const NEWSQ = { BTC: 'bitcoin', ETH: 'ethereum', SOL: 'solana crypto', LINK: 'chainlink crypto', ADA: 'cardano crypto', XAU: 'gold price', BZ: 'oil price brent' };
// words that usually push the price UP (+) or DOWN (-) for each kind of market
const WORDS = {
  crypto: { up: ['surge', 'surges', 'soar', 'rally', 'rallies', 'jumps', 'record high', 'all-time high', 'approval', 'approved', 'approves', 'inflows', 'bullish', 'adoption', 'rate cut', 'breakout', 'buys'],
            down: ['hack', 'hacked', 'exploit', 'ban', 'bans', 'crash', 'crashes', 'plunge', 'plunges', 'tumble', 'slump', 'sell-off', 'selloff', 'lawsuit', 'sues', 'delist', 'outage', 'liquidation', 'liquidations', 'outflows', 'bearish', 'dump', 'rate hike', 'fraud', 'collapse'] },
  XAU: { up: ['safe haven', 'safe-haven', 'rate cut', 'tensions', 'war', 'record high', 'surge', 'rally', 'jumps', 'weaker dollar', 'dollar falls', 'central bank buying'],
         down: ['rate hike', 'strong dollar', 'dollar rises', 'dollar jumps', 'crash', 'plunge', 'tumble', 'slump', 'sell-off', 'yields rise', 'ceasefire', 'falls', 'drops'] },
  BZ: { up: ['opec cut', 'output cut', 'supply disruption', 'attack', 'sanctions', 'tensions', 'war', 'inventory draw', 'surge', 'rally', 'jumps', 'outage'],
        down: ['opec increase', 'output hike', 'raise output', 'demand weak', 'weak demand', 'ceasefire', 'inventory build', 'stockpile build', 'plunge', 'tumble', 'slump', 'glut', 'falls', 'drops'] },
};
// a headline must name the market, and price-list / explainer pieces are ignored
const NAMEW = { BTC: /\b(bitcoin|btc)\b/i, ETH: /\b(ethereum|ether|eth)\b/i, SOL: /\b(solana|sol)\b/i, LINK: /\b(chainlink|link token)\b/i, ADA: /\b(cardano|ada)\b/i, XAU: /\bgold\b/i, BZ: /\b(oil|brent|crude|opec)\b/i };
const JUNK = /\?|\b(will|could|might|may|should|outlook|predicts?|prediction)\b|per tola|per gram|price today|rates? today|today in|price list|full list|lessons|explained|what is|how to|prediction|forecast for|\?\s*-/i;
const STRONG = ['hack', 'hacked', 'exploit', 'ban', 'bans', 'crash', 'crashes', 'plunge', 'plunges', 'surge', 'surges', 'soar', 'approval', 'approved', 'approves', 'sanctions', 'attack', 'war', 'opec cut', 'collapse', 'sues', 'lawsuit', 'rate hike', 'rate cut', 'ceasefire', 'record high', 'all-time high'];
const decodeX = t => t.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>');
async function headlines(k) {
  const url = `https://news.google.com/rss/search?q=${encodeURIComponent(NEWSQ[k] + ' when:2h')}&hl=en-US&gl=US&ceid=US:en`;
  const ac = new AbortController(); const to = setTimeout(() => ac.abort(), 12000);
  try { const r = await fetch(url, { signal: ac.signal, headers: { 'User-Agent': 'Mozilla/5.0 signal-bot' } }); if (!r.ok) return [];
    const x = await r.text();
    return [...x.matchAll(/<item>([\s\S]*?)<\/item>/g)].map(m => { const g = n => decodeX((m[1].match(new RegExp(`<${n}[^>]*>([\\s\\S]*?)</${n}>`)) || [])[1] || '');
      return { title: g('title'), src: g('source'), t: Date.parse(g('pubDate')) || 0 }; }).filter(h => h.title && Date.now() - h.t < 90 * 6e4);
  } catch (e) { return []; } finally { clearTimeout(to); }
}
const newsTone = (k, title) => { const head = title.replace(/\s+-\s+[^-]+$/, ''); if (!NAMEW[k].test(head) || JUNK.test(head)) return 0;
  const w = WORDS[ASSETS[k].kind === 'spot' ? 'crypto' : k], s = ' ' + head.toLowerCase() + ' ';
  const sc = l => l.filter(x => new RegExp(`[^a-z]${x.replace(/[-]/g, '\\-')}[^a-z]`).test(s)).reduce((n, x) => n + (STRONG.includes(x) ? 2 : 1), 0);
  const v = sc(w.up) - sc(w.down); return Math.abs(v) >= 2 ? v : 0; };   // needs one strong word or two normal ones
async function econEvents() {
  try { const j = await getJSON('https://nfs.faireconomy.media/ff_calendar_thisweek.json', {}, 12000);
    return j.filter(e => e.impact === 'High' && e.country === 'USD').map(e => ({ title: e.title, t: Date.parse(e.date) })).filter(e => Number.isFinite(e.t));
  } catch (e) { console.log('Economic calendar error:', e.message); return []; }
}
state.seen ??= {}; for (const h in state.seen) if (Date.now() - state.seen[h] > 2 * 864e5) delete state.seen[h];
const openKeys = LANES.map(l => l.id).filter(id => state.opens[id]);
const progR = (k, t, px) => { const r0 = t.r0 || Math.abs(t.tp1 - t.entry) || 1; return t.side * (px - t.entry) / r0; };
const sideTxt = (k, t) => `${ASSETS[k].label}${tfTag(t)} ${t.side > 0 ? 'long' : 'short'}`;
for (const id of openKeys) {
  const t = state.opens[id], k = t.asset || id, px = lastPx(k); if (!Number.isFinite(px)) continue;
  t.al ??= {}; const now = Date.now(), pr = progR(k, t, px), pr1 = (pr >= 0 ? '+' : '') + pr.toFixed(1) + 'R';
  const a15 = data[k]['15m'] ? analyze(data[k]['15m']) : null, a1 = data[k]['1h'] ? analyze(data[k]['1h']) : null;
  // move stop to entry: well on the way to TP1, or in profit while short-term momentum fades
  if (!t.tp1Hit && !t.be && (pr >= 0.7 || (pr >= 0.4 && a15 && a15.dir === -t.side))) {
    t.be = true; t.sl = t.entry;
    msgs.push(`🛡 Move stop to entry: ${sideTxt(k, t)} is ${pr1} (price ${fp(px, k)}${pr >= 0.7 ? `, ${Math.round(pr / 1 * 100)}% of the way to TP1` : ', but 15m momentum has turned'}).\nSet the stop to the entry ${fp(t.entry, k)} now, so this trade can no longer lose. (Bot's trade: done.)`);
    if (t.bn) { const tt = t; bnLater.push([msgs.length - 1, () => bnStopToEntry(k, tt)]); }
  }
  // market turning: short-term strongly against and the trade's own timeframe no longer agrees
  if (a15 && a1 && a15.score * t.side <= -4 && a1.dir !== t.side && now - (t.al.turn || 0) > 4 * 36e5) {
    t.al.turn = now;
    msgs.push(`⚠️ Market turning against your ${sideTxt(k, t)}: 15m ${a15.label} (${a15.score > 0 ? '+' : ''}${a15.score}), 1h is now ${a1.label}.\nTrade is ${pr1} at ${fp(px, k)}. Consider closing now${pr > 0 ? ' to keep the profit' : ''}, or move the stop to entry${pr <= 0 ? ' once price comes back' : ''}.`);
  }
  // sudden move against the trade on the last finished 15m candle
  const b15 = data[k]['15m']; if (b15 && b15.length > 20) { const A15 = atr(b15), j = b15.length - 2, c = b15[j], rg = c.h - c.l;
    if (Number.isFinite(A15[j - 1]) && rg > 3 * A15[j - 1] && t.side * (c.c - c.o) < 0 && now - (t.al.spike || 0) > 36e5) {
      t.al.spike = now;
      msgs.push(`⚡ Sudden move against your ${sideTxt(k, t)}: one 15m candle moved ${pct((c.c / c.o - 1) * 100)} (${(rg / A15[j - 1]).toFixed(1)}× a normal candle). Often news-driven.\nTrade is ${pr1} at ${fp(px, k)}. Check the news; consider closing or tightening the stop.`); } }
  // news headlines against the trade (last 90 minutes)
  const hs = await headlines(k); let sent = 0;
  for (const h of hs.sort((x, y) => y.t - x.t)) { const tone = newsTone(k, h.title), key = 'n:' + h.title.slice(0, 120);
    if (state.seen[key] || tone * t.side >= 0 || sent >= 2) continue; state.seen[key] = now; sent++;
    msgs.push(`📰 News against your ${sideTxt(k, t)}:\n"${h.title}" (${h.src ? h.src + ', ' : ''}${Math.round((now - h.t) / 6e4)} min ago)\nTrade is ${pr1} at ${fp(px, k)}. Consider closing or moving the stop to entry.`); }
}
if (openKeys.length) {
  const ev = (await econEvents()).filter(e => e.t > Date.now() && e.t - Date.now() <= 35 * 6e4);
  for (const e of ev) { const key = 'e:' + e.title + e.t; if (state.seen[key]) continue; state.seen[key] = Date.now();
    const list = openKeys.filter(id => state.opens[id]).map(id => { const t = state.opens[id], k = t.asset || id; return `${sideTxt(k, t)} (${(p => (p >= 0 ? '+' : '') + p.toFixed(1) + 'R')(progR(k, t, lastPx(k)))})`; });
    msgs.push(`🗓 High-impact US news in ${Math.round((e.t - Date.now()) / 6e4)} min: ${e.title} (${localStamp(e.t).slice(11)} Sri Lanka time). Prices can jump both ways.\nOpen: ${list.join(', ')}.\nConsider moving stops to entry for trades in profit, or closing small losers before it.`); }
}
for (const [i, job] of bnLater.splice(0)) { const txt = await job(); if (txt) msgs[i] += '\n' + txt; }

// 2) open new trades on the bot timeframe
for (const L of LANES) {
  const id = L.id, k = L.k, LTF = L.tf;
  if (state.opens[id]) continue; const bars = data[k][LTF]; if (!bars) continue;
  const a = analyze(bars);
  if (a.dir === 0 || (LONG_ONLY && a.dir < 0)) continue;
  if (Date.now() - (state.lastClose[id] || 0) < 3 * TFMS[LTF]) continue;
  const hi = TFS[TFS.indexOf(LTF) + 1]; if (hi && data[k][hi] && analyze(data[k][hi]).dir === -a.dir) { await shadowOpen(L, a, bars, ['hiTF'], `${hi} chart says the opposite`); continue; }
  if ((state.pause[id] || 0) > Date.now()) { console.log(`Paused: ${id} until ${localStamp(state.pause[id])}`); await shadowOpen(L, a, bars, ['pause'], 'paused after 2 stop-losses in a row'); continue; }
  if (filtOf(id).length) { const Hb = hi && data[k][hi], IH = Hb && Hb.length > 60 ? indic(Hb) : null, jH = Hb ? Hb.length - 2 : -1, Ib = indic(bars), iL = bars.length - 1;
    const x = { dir: a.dir, sc: Math.min(5, Math.abs(a.score)), rsi: a.rsi, adx: Ib.X[iL], er: erAt(Ib.c, iL), vr: (() => { const va = sma(bars.map(b => b.v), 20, iL - 1); return va > 0 ? bars[iL].v / va : 1; })(),
      hd: IH ? analyze(Hb.slice(0, -1)).dir : 0, ht: IH && Number.isFinite(IH.e50[jH]) ? (IH.c[jH] > IH.e50[jH] ? 1 : -1) : 0 };
    if (!passes(x, filtOf(id))) { console.log(`Filtered out: ${id} ${a.dir > 0 ? 'long' : 'short'} (${fTxt(filtOf(id))})`); const fails = filtOf(id).filter(f => !FILTERS[f][1](x)); await shadowOpen(L, a, bars, fails, fails.map(f => ({ agree: 'higher timeframe not agreeing', chop: 'choppy market', spike: 'volume spike (chasing)', weak: 'Strong signal on 15m', adx: 'weak trend (ADX 20 or less)', steady: 'zig-zag market' })[f] || f).join(', ')); continue; } }
  const TU = tuneOf(id), pl = plan(a, a.p, TU.sl, TU.tp); const as = ASSETS[k];
  if (rrOf(pl, pl.tp2) < MIN_RR - 1e-9) { console.log(`Skipped: ${id} R:R 1:${rrOf(pl, pl.tp2).toFixed(2)} at TP2 is below 1:${MIN_RR}`); await shadowOpen(L, a, bars, ['rr'], `risk:reward below 1:${MIN_RR}`); continue; }
  state.opens[id] = { ...pl, asset: k, tf: LTF, opened: Date.now(), label: a.label, score: a.score, tp1Hit: false, bnTried: true, slm: TU.sl, tpm: TU.tp, f: featNow(bars, a.dir) };
  const o = odds(k, a, LTF), mp = LTF === TF ? modelP(k, a.dir) : null;
  if (o.n >= 15 && (o.eR <= 0 || o.p < 0.45)) { console.log(`Skipped: ${id} ${a.dir > 0 ? 'long' : 'short'}, similar past signals ${Math.round(o.p * 100)}% / ${o.eR.toFixed(2)}R`); state.opens[id] = null; await shadowOpen(L, a, bars, ['edge'], 'similar past signals lost money'); continue; }
  const oW = MODEL && MODEL.useful && mp != null ? { ...o, p: (o.p + mp) / 2 } : o;   // wallet uses history + model together when the model proved itself
  const ws = walletSize(state.opens[id], oW);
  state.opens[id].mp = mp; state.opens[id].r0 = Math.abs(state.opens[id].entry - state.opens[id].sl);
  if (!ws.skip) state.opens[id].w = { lev: ws.lev, notional: ws.notional, margin: ws.margin, risk: ws.risk };
  state.opens[id].prob = o.p; state.opens[id].rr1 = rrOf(pl, pl.tp1); state.opens[id].rr2 = rrOf(pl, pl.tp2);
  state.opens[id].ai = await aiReview(k, LTF, a, pl, null, bars);
  const oddsTxt = `\n📈 Success chance: ${Math.round(o.p * 100)}% reach TP1 before the stop (${o.w} of ${o.n} past ${o.where} signals like this${o.n ? `, average ${o.eR >= 0 ? '+' : ''}${o.eR.toFixed(2)}R per trade` : ''})\nTP2 chance ${Math.round(o.p2 * 100)}%${mp != null ? `\n🤖 Model chance ${Math.round(mp * 100)}%${MODEL.useful ? '' : ' (model not yet better than history, shown for info)'}` : ''}${Number.isFinite(o.t1) ? `\n⏱ TP1 in about ${dur(o.t1 * TFMS[LTF])} (around ${localStamp(Date.now() + o.t1 * TFMS[LTF]).slice(11)} Sri Lanka time)` : ''}${Number.isFinite(o.t2) ? ` · TP2 in about ${dur(o.t2 * TFMS[LTF])}` : ''}`;
  const walTxt = ws.skip ? `\n💼 $${WALLET_START} wallet: skipped (${ws.skip}).` : `\n💼 $${WALLET_START} wallet: ${ws.lev}x, margin ${usd(ws.margin)}, size ${usd(ws.notional)}, loses ${usd(ws.risk)} (${ws.riskPct.toFixed(1)}%) if stopped\n${walletLine()}`;
  const bnTxt = LTF === TF ? await bnOpen(k, state.opens[id]) : null; Object.assign(pl, { entry: state.opens[id].entry, sl: state.opens[id].sl, tp1: state.opens[id].tp1, tp2: state.opens[id].tp2 });
  const tok = as.tok ? as.tok[pl.side > 0 ? 0 : 1] : null, m = x => (x / pl.entry - 1) * 100;
  msgs.push(`${pl.side > 0 ? '🟢' : '🔴'} NEW ${as.label} ${pl.side > 0 ? 'LONG (buy)' : 'SHORT (sell)'} · ${LTF}${LTF !== TF ? ' ⚡ fast' : ''}\nSignal: ${a.label} (${a.score > 0 ? '+' : ''}${a.score})${a.why.length ? ' · ' + a.why.slice(0, 3).join(', ') : ''}${filtOf(id).length ? `\n🎯 Passed filters: ${fTxt(filtOf(id))}` : ''}${TU.sl !== 1.5 || TU.tp !== 1.5 ? `\n🔧 Tuned levels: stop ${TU.sl}× ATR, targets ${TU.tp}× / ${2 * TU.tp}×` : ''}\nEntry ${fp(pl.entry, k)}\nStop ${fp(pl.sl, k)} (${pct(m(pl.sl))})\nTP1 ${fp(pl.tp1, k)} (${pct(m(pl.tp1))})\nTP2 ${fp(pl.tp2, k)} (${pct(m(pl.tp2))})\n${rrTxt(pl)}` +
    (tok ? `\n${tok} moves about 5x these %.` : as.kind === 'fut' ? `\nOn Gate: ${as.contract} futures.` : '') + (pl.side < 0 && as.kind === 'spot' && !bnTxt ? '\nSpot cannot short: use the 5x short token or futures, or just avoid buying.' : '') + oddsTxt + walTxt + (bnTxt ? '\n' + bnTxt : ''));
}

// 2b) GOLD DAY TRADE: one setup per weekday in the London / New York sessions (07:00-17:00 UTC = 12:30-22:30 Sri Lanka).
//    Rule: the 1h chart is above its EMA50 and the 15m EMA50 is above EMA200 (uptrend), price dips to the 15m EMA50 and
//    closes back above EMA20 -> buy. Mirror for sells. Stop 2x ATR(15m), TP1 0.6R (half, stop to entry), TP2 1.2R.
//    Closed at 20:00 UTC (01:30 Sri Lanka) if still open. Backtest 16 Oct-18 Dec: TP2 reached about 1 in 3, about 2 in 3 ended without a loss.
{
  const GOLD_DAY_ON = process.env.GOLD_DAY === '1';   // off: last month's replay lost money (-5% at 1% risk)
  const GD = state.gday ??= {}, B15 = data.XAU && data.XAU['15m'], B1h = data.XAU && data.XAU['1h'], now = Date.now();
  if (!GOLD_DAY_ON) { if (GD.intro && !GD.offNote) { GD.offNote = true; msgs.push(`🥇⏹ Gold day trade alerts are OFF. Replaying last month with a $1,000 wallet it would have lost about $54 at 1% risk per trade, so no more gold day trade messages.${GD.open ? ' The open gold day trade is cancelled.' : ''}`); GD.open = null; } }
  else {
  const closed = (b, ms) => b ? b.filter(x => x.t + ms <= now) : [];
  const C15 = closed(B15, 9e5), C1h = closed(B1h, 36e5), utcH = t => { const d = new Date(t); return d.getUTCHours() + d.getUTCMinutes() / 60; };
  const dayOf = t => new Date(t).toISOString().slice(0, 10), lk = (x) => fp(x, 'XAU');
  if (!GD.intro) { GD.intro = true; msgs.push(`🥇 New: daily GOLD day trade\nOne setup per weekday in the London / New York sessions (12:30-22:30 Sri Lanka time): buy a dip to the 15m EMA50 when the 1h trend is up (sell a rally when it is down).\nStop 2x ATR · TP1 at 0.6R (take half, stop to entry) · TP2 at 1:1.2 · closed by 01:30 if still open.\nBacktest 16 Oct-18 Dec: TP2 reached about 1 in 3 trades, about 2 in 3 ended without a loss, and about 1 in 4 hit the full stop. No rule hits TP2 every time.`); }
  const t = GD.open;
  if (t && C15.length) {
    let done = null;
    for (const x of C15.filter(x => x.t > t.last)) { t.last = x.t;
      if (t.dir > 0 ? x.l <= t.sl : x.h >= t.sl) { done = [t.tp1Hit ? 'stop at entry after TP1' : 'stop-loss hit', t.sl]; break; }
      if (!t.tp1Hit && (t.dir > 0 ? x.h >= t.tp1 : x.l <= t.tp1)) { t.tp1Hit = true; t.sl = t.entry; msgs.push(`🥇🎯 GOLD day trade TP1 hit at ${lk(t.tp1)}. Take half, move stop to entry ${lk(t.entry)}.`); }
      if (t.dir > 0 ? x.h >= t.tp2 : x.l <= t.tp2) { done = ['TP2 hit', t.tp2]; break; }
      if (utcH(x.t + 9e5) >= 20 || dayOf(x.t) !== t.day) { done = ['end of day close', x.c]; break; } }
    if (done) { const [why, px] = done, r0 = Math.abs(t.entry - t.sl0), R = t.dir * (px - t.entry) / r0, tot = t.tp1Hit ? 0.3 + 0.5 * R : R;
      GD.hist = [...(GD.hist || []), { day: t.day, dir: t.dir, R: tot, why }].slice(-60); GD.open = null;
      const h = GD.hist, w = h.filter(x => x.R > 0).length;
      msgs.push(`🥇${tot > 0 ? '✅' : tot < 0 ? '❌' : '➖'} GOLD day trade ${t.dir > 0 ? 'BUY' : 'SELL'} closed: ${why}\nExit ${lk(px)} · result ${tot >= 0 ? '+' : ''}${tot.toFixed(2)}R (${pct(t.dir * (px / t.entry - 1) * 100)} on the part still open)\nGold day trades so far: ${h.length}, ${w} in profit, total ${h.reduce((s, x) => s + x.R, 0).toFixed(1)}R`); }
  }
  const wd = new Date(now).getUTCDay(), today = dayOf(now), hNow = utcH(now);
  if (!GD.open && GD.day !== today && wd >= 1 && wd <= 5 && hNow >= 7 && hNow < 17 && C15.length > 260 && C1h.length > 60) {
    const I = indic(C15), i = C15.length - 1, b = C15[i], IH = indic(C1h), j = C1h.length - 1;
    if (dayOf(b.t) === today && utcH(b.t) >= 7) {
      const up = I.e50[i] > I.e200[i], ht = IH.c[j] > IH.e50[j] ? 1 : -1; let dir = 0;
      if (up && ht === 1 && b.l <= I.e50[i] && b.c > I.e20[i]) dir = 1;
      if (!up && ht === -1 && b.h >= I.e50[i] && b.c < I.e20[i]) dir = -1;
      if (dir) { const e = b.c, sd = 2 * I.At[i];
        const g = { day: today, dir, entry: e, sl: e - dir * sd, sl0: e - dir * sd, tp1: e + dir * 0.6 * sd, tp2: e + dir * 1.2 * sd, tp1Hit: false, last: b.t, opened: now };
        GD.open = g; GD.day = today; const m = x => pct((x / e - 1) * 100);
        msgs.push(`🥇 GOLD DAY TRADE: ${dir > 0 ? '🟢 BUY' : '🔴 SELL'} (XAU, 15m)\nWhy: 1h trend ${dir > 0 ? 'up' : 'down'}, price ${dir > 0 ? 'dipped' : 'rallied'} to the 15m EMA50 and turned back ${dir > 0 ? 'up' : 'down'}\nEntry ${lk(e)}\nStop ${lk(g.sl)} (${m(g.sl)})\nTP1 ${lk(g.tp1)} (${m(g.tp1)}) take half, then stop to entry\nTP2 ${lk(g.tp2)} (${m(g.tp2)}) · Risk:Reward 1:1.2\nClose by 01:30 Sri Lanka time if neither is hit.\nBacktest: TP2 about 1 in 3, no loss about 2 in 3.`); }
    }
  }
  }
}

// 3) best setup across markets
const cells = [];
for (const k of KEYS) for (const tf of TFS) if (data[k][tf]) cells.push({ k, tf, a: analyze(data[k][tf]) });
const cell = (k, tf) => cells.find(c => c.k === k && c.tf === tf);
const cand = cells.filter(c => { if (c.a.dir === 0) return false; const hi = TFS[TFS.indexOf(c.tf) + 1], h = hi && cell(c.k, hi); return !h || h.a.dir !== -c.a.dir; })
  .sort((x, y) => Math.abs(y.a.score) - Math.abs(x.a.score) || TFS.indexOf(y.tf) - TFS.indexOf(x.tf));
const best = cand[0];
const bestKey = best && Math.abs(best.a.score) >= BEST_MIN_SCORE ? `${best.k}|${best.tf}|${best.a.dir}` : null;
if (bestKey && bestKey !== state.lastBest) {
  const pl = plan(best.a);
  msgs.push(`⭐ Best setup now: ${ASSETS[best.k].label} ${best.tf} ${best.a.label} (${best.a.score > 0 ? '+' : ''}${best.a.score})\nEntry ${fp(pl.entry, best.k)} · stop ${fp(pl.sl, best.k)} · TP1 ${fp(pl.tp1, best.k)} · TP2 ${fp(pl.tp2, best.k)}\n${rrTxt(pl)}`);
}
if (bestKey !== undefined) state.lastBest = bestKey ?? state.lastBest;

// 4) daily summary at SUMMARY_HOUR local time
const ln = localNow(), today = ln.toISOString().slice(0, 10);
if (ln.getUTCHours() === SUMMARY_HOUR && state.lastSummary !== today) {
  const lines = KEYS.map(k => {
    const row = TFS.map(tf => { const c = cell(k, tf); return c ? `${tf} ${c.a.label}` : `${tf} -`; }).join(' · ');
    const p = data[k]['1h'] ? data[k]['1h'].at(-1).c : NaN;
    return `${ASSETS[k].label} ${fp(p, k)}\n${row}`;
  });
  const day = state.hist.filter(h => h.closed > Date.now() - 864e5), tot = day.reduce((s, h) => s + h.pnl, 0);
  const open = Object.keys(state.opens).filter(id => state.opens[id]).map(id => { const t = state.opens[id], k = t.asset || id, p = data[k]['1h'] ? data[k]['1h'].at(-1).c : t.entry; return `${ASSETS[k].label}${tfTag(t)} ${t.side > 0 ? 'long' : 'short'} from ${fp(t.entry, k)}: ${pct(tradePnl(t, p))}`; });
  const all = state.hist, w = all.filter(h => h.pnl > 0).length;
  msgs.push(`📊 Daily summary ${today}\n\n${lines.join('\n\n')}\n\n${best ? `Best setup: ${ASSETS[best.k].label} ${best.tf} ${best.a.label} (${best.a.score > 0 ? '+' : ''}${best.a.score})` : 'No clear setup'}\nOpen trades: ${open.length ? open.join('; ') : 'none'}\nLast 24h: ${day.length} closed, ${pct(tot)}\nAll time: ${all.length} trades, win rate ${all.length ? Math.round(w / all.length * 100) : 0}%\n💼 ${walletLine()}, peak ${usd(state.wallet.peak)}${MODEL ? `\n🤖 Model: trained on ${MODEL.n} past signals. On the newest ${MODEL.test} it was right ${Math.round(MODEL.acc * 100)}% (guessing ${Math.round(MODEL.accBase * 100)}%)${MODEL.selN >= 20 ? `; trades it rated 55%+ won ${Math.round(MODEL.selWin * 100)}% vs ${Math.round(MODEL.allWin * 100)}% for all` : ''}. Watches most: ${MODEL.top.map(x => x.n).join(', ')}.` : ''}${state.live.length ? `\n📚 Learned from ${state.live.length} of its own trades: TP1 reached ${Math.round(state.live.filter(x => x.t1).length / state.live.length * 100)}%.` : ''}\n🔧 Levels: ${LANES.map(l => { const u = tuneOf(l.id); return `${ASSETS[l.k].label}${l.tf !== TF ? ' ' + l.tf : ''} ${u.sl}/${u.tp}`; }).join(', ')} (stop/TP1 in ATR).${LANES.some(l => filtOf(l.id).length) ? `\n🎯 Filters: ${LANES.filter(l => filtOf(l.id).length).map(l => `${ASSETS[l.k].label}${l.tf !== TF ? ' ' + l.tf : ''}: ${fTxt(filtOf(l.id))}`).join('; ')}` : ''}`);
  state.lastSummary = today;
}

// learning stats for the app page and the daily report
{ const LBL = { hiTF: 'Bigger chart said the opposite', pause: 'Pause after 2 stop-losses', agree: 'Higher timeframe not agreeing', chop: 'Choppy market', spike: 'Volume spike (chasing)', weak: 'Strong signal on 15m', adx: 'Weak trend (ADX 20 or less)', steady: 'Zig-zag market', rr: 'Risk:reward too small', edge: 'Similar past signals lost' };
  const SH = state.shadowHist, rules = {};
  for (const h of SH) for (const r of h.rules || []) { const g = rules[r] ??= { label: LBL[r] || r, n: 0, win: 0, sum: 0 }; g.n++; if (h.net > 0) g.win++; g.sum += h.net; }
  for (const g of Object.values(rules)) { g.avg = +(g.sum / g.n).toFixed(3); delete g.sum; }
  const realR = state.hist.filter(h => h.r0 && h.entry).map(h => h.pnl / (h.r0 / h.entry * 100) - 0.1 / (h.r0 / h.entry * 100));
  const withAI = [...SH.filter(h => h.ai), ...state.hist.filter(h => h.ai && h.r0).map(h => ({ ai: h.ai, net: h.pnl / (h.r0 / h.entry * 100) - 0.1 / (h.r0 / h.entry * 100) }))];
  const tk = withAI.filter(h => h.ai.take), sk = withAI.filter(h => !h.ai.take), av = l => l.length ? +(l.reduce((x, h) => x + h.net, 0) / l.length).toFixed(3) : null;
  state.learn = { at: Date.now(), n: SH.length, open: Object.values(state.shadow).filter(Boolean).length, rules,
    real: { n: realR.length, win: realR.filter(x => x > 0).length, avg: realR.length ? +(realR.reduce((a, b) => a + b, 0) / realR.length).toFixed(3) : null },
    ai: { on: !!AI_KEY, n: withAI.length, right: withAI.filter(h => h.ai.take === (h.net > 0)).length, takeN: tk.length, takeAvg: av(tk), skipN: sk.length, skipAvg: av(sk) } };
  if (ln.getUTCHours() === SUMMARY_HOUR && state.lastLearnReport !== today && SH.length) { state.lastLearnReport = today;
    const lines = Object.values(rules).sort((a, b) => b.n - a.n).map(g => `• ${g.label}: ${g.n} skipped trades, ${Math.round(g.win / g.n * 100)}% in profit, avg ${g.avg >= 0 ? '+' : ''}${g.avg.toFixed(2)}R${g.n >= 20 ? (g.avg > 0.1 ? ' → may be blocking good trades' : g.avg < -0.1 ? ' → rule is protecting you' : '') : ' (too few yet)'}`);
    const A = state.learn.ai;
    msgs.push(`📚 Learning trades (signals the rules skipped, paper only)
${lines.join('\n')}
Real trades for comparison: ${state.learn.real.n ? `${state.learn.real.n} trades, avg ${state.learn.real.avg >= 0 ? '+' : ''}${state.learn.real.avg.toFixed(2)}R` : 'none with R yet'}${A.on ? `\n🤖 AI reviewer (test mode): right ${A.right} of ${A.n}` : ''}\nRules change only after enough trades show a clear difference.`); } }
for (const l of LANES) state.lastCheck[l.id] = Date.now();
state.updated = localStamp(Date.now()) + ' (local)';
if (TG_TOKEN && !state.tgWelcomed) { const chat = await tgChat(); if (chat) { msgs.unshift(`✅ Market signals connected.\nYou'll get BTC, ETH, SOL, LINK, ADA, gold and Brent oil alerts here: new trades, TP1/TP2/stop hits, best-setup changes and a daily summary at ${SUMMARY_HOUR}:00.\nOpen trades right now: ${KEYS.filter(k => state.opens[k]).map(k => `${ASSETS[k].label} ${state.opens[k].side > 0 ? 'long' : 'short'} from ${fp(state.opens[k].entry, k)}`).join('; ') || 'none'}`); state.tgWelcomed = true; } }
delete state.tgNew;
for (const m of msgs) { await notify(m + `\n\n${bn.on ? 'Binance DEMO (virtual money) + paper signal' : 'Paper trade signal'}, not financial advice.`); await sleep(1500); }
if (!msgs.length) console.log('No new messages this run.');
await writeFile(STATE_FILE, JSON.stringify(state, null, 1) + '\n');
console.log('Open trades:', LANES.map(l => `${l.id}:${state.opens[l.id] ? (state.opens[l.id].side > 0 ? 'long' : 'short') : '-'}`).join(' '));
