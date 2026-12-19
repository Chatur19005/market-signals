// Signal bot for BTC, ETH, SOL, LINK, ADA, gold (XAU) and Brent oil (BZ).
// Runs on GitHub Actions every 15 minutes. Uses the same 6-indicator scoring as the web app,
// keeps paper trades in bot/state.json and sends alerts to Telegram (and WhatsApp via CallMeBot if set up).
// Paper trades only: this script never places real orders.
import { readFile, writeFile } from 'node:fs/promises';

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
    try { const bars = (await f()).filter(b => Number.isFinite(b.c) && b.c > 0).sort((x, y) => x.t - y.t); if (bars.length > 60) return { bars, src: name }; errs.push(`${name}: only ${bars.length} bars`); }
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
function plan(a, p = a.p) { const k = a.atr;
  if (a.dir > 0) return { side: 1, entry: p, sl: p - 1.5 * k, tp1: p + 1.5 * k, tp2: p + 3 * k };
  if (a.dir < 0) return { side: -1, entry: p, sl: p + 1.5 * k, tp1: p - 1.5 * k, tp2: p - 3 * k };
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

/* ---------- main ---------- */
const state = await readFile(STATE_FILE, 'utf8').then(JSON.parse).catch(() => ({}));
state.opens ??= {}; state.hist ??= []; state.lastClose ??= {}; state.lastCheck ??= {};
const msgs = [];
const data = {}, srcs = {};
for (const k of KEYS) {
  data[k] = {};
  for (const tf of TFS) {
    try { const r = await candles(k, tf); data[k][tf] = r.bars; srcs[k] = r.src; }
    catch (e) { console.log('Data error:', e.message); }
  }
}
console.log('Sources:', JSON.stringify(srcs));

// 1) manage open trades: check every 15m candle since the last run for stop / targets
for (const k of KEYS) {
  const t = state.opens[k]; if (!t) continue;
  const fine = data[k]['15m'] || data[k][TF]; if (!fine) continue;
  const since = state.lastCheck[k] || t.opened;
  const newBars = fine.filter(b => b.t + 9e5 > since);
  let closed = false;
  for (const b of newBars) {
    const hitSL = t.side > 0 ? b.l <= t.sl : b.h >= t.sl;
    const hitTP1 = t.side > 0 ? b.h >= t.tp1 : b.l <= t.tp1;
    const hitTP2 = t.side > 0 ? b.h >= t.tp2 : b.l <= t.tp2;
    if (hitSL) { close(k, t.tp1Hit ? 'Stop at entry after TP1' : 'Stop-loss hit', t.sl); closed = true; break; }   // assume the stop came first if both touched
    if (!t.tp1Hit && hitTP1) { t.tp1Hit = true; t.sl = t.entry; msgs.push(`🎯 ${ASSETS[k].label} TP1 hit at ${fp(t.tp1, k)}. Half taken, stop moved to entry ${fp(t.entry, k)}.`); }
    if (hitTP2) { close(k, 'TP2 hit', t.tp2); closed = true; break; }
  }
  const otf = t.tf || TF;
  if (!closed && data[k][otf]) { const a = analyze(data[k][otf]); if (a.dir === -t.side) close(k, `Signal flipped (${otf})`, a.p); }
}
function close(k, reason, exit) {
  const t = state.opens[k]; const pnl = tradePnl(t, exit);
  state.hist.unshift({ ...t, asset: k, exit, reason, pnl, closed: Date.now() }); state.hist = state.hist.slice(0, 300);
  state.opens[k] = null; state.lastClose[k] = Date.now();
  msgs.push(`${pnl > 0 ? '✅' : '❌'} ${ASSETS[k].label} ${t.side > 0 ? 'LONG' : 'SHORT'} closed: ${reason}\nExit ${fp(exit, k)} · result ${pct(pnl)} (about ${pct(pnl * 5)} at 5x)`);
}

// 2) open new trades on the bot timeframe
for (const k of KEYS) {
  if (state.opens[k]) continue; const bars = data[k][TF]; if (!bars) continue;
  const a = analyze(bars);
  if (a.dir === 0 || (LONG_ONLY && a.dir < 0)) continue;
  if (Date.now() - (state.lastClose[k] || 0) < 3 * TFMS[TF]) continue;
  const hi = TFS[TFS.indexOf(TF) + 1]; if (hi && data[k][hi] && analyze(data[k][hi]).dir === -a.dir) continue;
  const pl = plan(a); const as = ASSETS[k];
  state.opens[k] = { ...pl, asset: k, tf: TF, opened: Date.now(), label: a.label, score: a.score, tp1Hit: false };
  const tok = as.tok ? as.tok[pl.side > 0 ? 0 : 1] : null, m = x => (x / pl.entry - 1) * 100;
  msgs.push(`${pl.side > 0 ? '🟢' : '🔴'} NEW ${as.label} ${pl.side > 0 ? 'LONG (buy)' : 'SHORT (sell)'} · ${TF}\nSignal: ${a.label} (${a.score > 0 ? '+' : ''}${a.score})${a.why.length ? ' · ' + a.why.slice(0, 3).join(', ') : ''}\nEntry ${fp(pl.entry, k)}\nStop ${fp(pl.sl, k)} (${pct(m(pl.sl))})\nTP1 ${fp(pl.tp1, k)} (${pct(m(pl.tp1))})\nTP2 ${fp(pl.tp2, k)} (${pct(m(pl.tp2))})` +
    (tok ? `\n${tok} moves about 5x these %.` : as.kind === 'fut' ? `\nOn Gate: ${as.contract} futures.` : '') + (pl.side < 0 && as.kind === 'spot' ? '\nSpot cannot short: use the 5x short token or futures, or just avoid buying.' : ''));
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
  msgs.push(`⭐ Best setup now: ${ASSETS[best.k].label} ${best.tf} ${best.a.label} (${best.a.score > 0 ? '+' : ''}${best.a.score})\nEntry ${fp(pl.entry, best.k)} · stop ${fp(pl.sl, best.k)} · TP1 ${fp(pl.tp1, best.k)} · TP2 ${fp(pl.tp2, best.k)}`);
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
  const open = KEYS.filter(k => state.opens[k]).map(k => { const t = state.opens[k], p = data[k]['1h'] ? data[k]['1h'].at(-1).c : t.entry; return `${ASSETS[k].label} ${t.side > 0 ? 'long' : 'short'} from ${fp(t.entry, k)}: ${pct(tradePnl(t, p))}`; });
  const all = state.hist, w = all.filter(h => h.pnl > 0).length;
  msgs.push(`📊 Daily summary ${today}\n\n${lines.join('\n\n')}\n\n${best ? `Best setup: ${ASSETS[best.k].label} ${best.tf} ${best.a.label} (${best.a.score > 0 ? '+' : ''}${best.a.score})` : 'No clear setup'}\nOpen trades: ${open.length ? open.join('; ') : 'none'}\nLast 24h: ${day.length} closed, ${pct(tot)}\nAll time: ${all.length} trades, win rate ${all.length ? Math.round(w / all.length * 100) : 0}%`);
  state.lastSummary = today;
}

for (const k of KEYS) state.lastCheck[k] = Date.now();
state.updated = localStamp(Date.now()) + ' (local)';
if (TG_TOKEN && !state.tgWelcomed) { const chat = await tgChat(); if (chat) { msgs.unshift(`✅ Market signals connected.\nYou'll get BTC, ETH, SOL, LINK, ADA, gold and Brent oil alerts here: new trades, TP1/TP2/stop hits, best-setup changes and a daily summary at ${SUMMARY_HOUR}:00.\nOpen trades right now: ${KEYS.filter(k => state.opens[k]).map(k => `${ASSETS[k].label} ${state.opens[k].side > 0 ? 'long' : 'short'} from ${fp(state.opens[k].entry, k)}`).join('; ') || 'none'}`); state.tgWelcomed = true; } }
delete state.tgNew;
for (const m of msgs) { await notify(m + '\n\nPaper trade signal, not financial advice.'); await sleep(1500); }
if (!msgs.length) console.log('No new messages this run.');
await writeFile(STATE_FILE, JSON.stringify(state, null, 1) + '\n');
console.log('Open trades:', KEYS.map(k => `${k}:${state.opens[k] ? (state.opens[k].side > 0 ? 'long' : 'short') : '-'}`).join(' '));
