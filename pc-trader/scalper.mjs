// PC scalper for Binance Futures DEMO (virtual money only).
// Watches 1-minute candles, uses the same signals as the app's 1-minute page, and places demo trades with
// stop-loss, TP1 (half) and TP2 on Binance. Reports to Telegram. Runs while this window stays open.
// It only ever talks to demo-fapi.binance.com (Binance's demo server), never the real exchange.
import { readFile, writeFile } from 'node:fs/promises';
import { createHmac } from 'node:crypto';

const DIR = new URL('.', import.meta.url);
const CFG = Object.assign({
  BINANCE_DEMO_KEY: '', BINANCE_DEMO_SECRET: '', TELEGRAM_BOT_TOKEN: '', TELEGRAM_CHAT_ID: '',
  SYMBOLS: ['BTCUSDT'], TIMEFRAME: '1m', CONFIRM_TIMEFRAME: '15m',
  RISK_PCT: 0.5,            // % of the demo balance lost if a stop is hit
  MAX_LEVERAGE: 10,         // never more than this
  MAX_FEE_SHARE: 0.5,       // skip a trade if fees (0.1% round trip) would eat more than this share of the TP1 move
  MIN_CHANCE: 0.5,          // skip a trade if fewer than this share of similar past signals reached TP1
  DAILY_LOSS_LIMIT_PCT: 10, // stop opening trades for the day after losing this much of the balance
  SKIP_STRONG: true,        // skip "Strong" signals (score ±4 or more); on BTC these won less often recently
  MIN_ADX: 20,              // only trade when the trend is strong enough (0 turns this off)
  PAUSE_AFTER_STOPS: 2,     // after this many stop-losses in a row, pause that market...
  PAUSE_HOURS: 6,           // ...for this many hours
  STRATEGY: 'pullback',     // 'pullback' = buy 1m dips inside a 15m uptrend (sell rallies in a downtrend). 'signal' = the old 1m signal score.
  LIMIT_ORDERS: true,       // enter and take profit with post-only limit orders (lower maker fees); the stop stays a market order
  ENTRY_WAIT_SEC: 60,       // cancel the entry order if it is not filled within this many seconds
}, JSON.parse(await readFile(new URL('config.json', DIR), 'utf8').catch(() => '{}')));
const BASE = process.env.SCALPER_TEST_BASE === 'https://bn.test' ? 'https://bn.test' : 'https://demo-fapi.binance.com';   // DEMO ONLY (bn.test is for offline tests)
if (!/^https:\/\/(demo-fapi\.binance\.com|bn\.test)$/.test(BASE)) throw new Error('This program only trades on Binance demo.');
const STATE_FILE = new URL('scalper-state.json', DIR);
const TFMS = { '1m': 6e4, '3m': 18e4, '5m': 3e5, '15m': 9e5, '1h': 36e5 };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const stamp = () => new Date().toLocaleTimeString();
const log = (...a) => console.log(`[${stamp()}]`, ...a);
const fmt = (n, d = 2) => Number.isFinite(n) ? n.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d }) : '-';

function ema(a,n){const k=2/(n+1),o=Array(a.length).fill(NaN);let s=0,c=0,on=false;
  for(let i=0;i<a.length;i++){const x=a[i];if(!isFinite(x))continue;
    if(!on){s+=x;c++;if(c===n){o[i]=s/n;on=true}}else o[i]=x*k+o[i-1]*(1-k)}return o}
function sma(a,n,i){let s=0;for(let j=i-n+1;j<=i;j++)s+=a[j];return s/n}
function rsi(a,n=14){const o=Array(a.length).fill(NaN);let g=0,l=0;
  for(let i=1;i<a.length;i++){const d=a[i]-a[i-1],G=Math.max(d,0),L=Math.max(-d,0);
    if(i<=n){g+=G;l+=L;if(i===n){g/=n;l/=n;o[i]=l===0?100:100-100/(1+g/l)}}
    else{g=(g*(n-1)+G)/n;l=(l*(n-1)+L)/n;o[i]=l===0?100:100-100/(1+g/l)}}return o}
function atr(b,n=14){const o=Array(b.length).fill(NaN);let s=0;
  for(let i=1;i<b.length;i++){const tr=Math.max(b[i].h-b[i].l,Math.abs(b[i].h-b[i-1].c),Math.abs(b[i].l-b[i-1].c));
    if(i<=n){s+=tr;if(i===n)o[i]=s/n}else o[i]=(o[i-1]*(n-1)+tr)/n}return o}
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
    out.push({t:bars[i].t,dir,sc:Math.min(5,Math.abs(s.sc)),R:res,ret:res*SLM*k/p*100-0.1,t1,t2,rsi:I.R[i],adx:I.X[i],er:erAt(I.c,i),f:featAt(I,bars,i,dir,s.sc,s.vr)})}
  return out}

/* ---------- Binance demo API ---------- */
let offset = 0;
async function pub(path) { const r = await fetch(BASE + path); if (!r.ok) throw new Error(`${r.status} ${path.split('?')[0]}`); return r.json(); }
async function api(method, path, params = {}) {
  const q = new URLSearchParams({ ...Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])), recvWindow: '10000', timestamp: String(Date.now() + offset) }).toString();
  const sig = createHmac('sha256', CFG.BINANCE_DEMO_SECRET).update(q).digest('hex');
  const r = await fetch(`${BASE}${path}?${q}&signature=${sig}`, { method, headers: { 'X-MBX-APIKEY': CFG.BINANCE_DEMO_KEY } });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || (j && typeof j.code === 'number' && j.code < 0)) { const e = new Error(`${j.code ?? r.status} ${j.msg ?? ''}`.trim()); e.code = j.code; throw e; }
  return j;
}
const decs = s => { const t = String(s); return t.includes('.') ? t.replace(/0+$/, '').split('.')[1].length : 0; };
const floorStep = (x, st) => (Math.floor(x / +st + 1e-9) * +st).toFixed(decs(st));
const roundTick = (x, tk) => (Math.round(x / +tk) * +tk).toFixed(decs(tk));
async function klines(sym, tf, n = 1000) {
  const j = await pub(`/fapi/v1/klines?symbol=${sym}&interval=${tf}&limit=${n}`);
  return j.map(k => ({ t: k[0], o: +k[1], h: +k[2], l: +k[3], c: +k[4], v: +k[5], ct: k[6] }));
}

/* ---------- Telegram ---------- */
let chatId = CFG.TELEGRAM_CHAT_ID;
async function tg(text) {
  if (!CFG.TELEGRAM_BOT_TOKEN) return;
  if (!chatId) {   // no chat ID in config: use the latest chat that messaged the bot (send it any message first)
    try { const j = await (await fetch(`https://api.telegram.org/bot${CFG.TELEGRAM_BOT_TOKEN}/getUpdates`)).json(); const u = (j.result || []).reverse().find(x => x.message && x.message.chat); if (u) chatId = String(u.message.chat.id); } catch (e) {}
    if (!chatId) { log('Telegram: send any message to your bot, then restart, to get alerts there.'); return; }
  }
  try { await fetch(`https://api.telegram.org/bot${CFG.TELEGRAM_BOT_TOKEN}/sendMessage`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chat_id: chatId, text: text + '\n\n💻 PC scalper · Binance DEMO (virtual money)' }) }); }
  catch (e) { log('Telegram error', e.message); }
}

/* ---------- state ---------- */
const state = Object.assign({ open: {}, lastClose: {}, day: '', dayStart: 0, trades: [], tune: {}, pause: {}, stops: {} }, JSON.parse(await readFile(STATE_FILE, 'utf8').catch(() => '{}')));
const save = () => writeFile(STATE_FILE, JSON.stringify(state, null, 1)).catch(() => {});
const info = {};
let equity = 0, available = 0;

async function account() { const a = await api('GET', '/fapi/v3/account'); equity = +(a.totalMarginBalance ?? a.totalWalletBalance); available = +(a.availableBalance ?? equity); }
async function setup() {
  offset = (await pub('/fapi/v1/time')).serverTime - Date.now();
  const ex = await pub('/fapi/v1/exchangeInfo');
  for (const sym of CFG.SYMBOLS) {
    const s = ex.symbols.find(x => x.symbol === sym && x.status === 'TRADING'); if (!s) { log(`${sym} is not tradable on Binance demo, skipping`); continue; }
    const f = n => s.filters.find(x => x.filterType === n) || {};
    info[sym] = { step: f('MARKET_LOT_SIZE').stepSize || f('LOT_SIZE').stepSize, minQty: +(f('MARKET_LOT_SIZE').minQty || f('LOT_SIZE').minQty), tick: f('PRICE_FILTER').tickSize, minNotional: +(f('MIN_NOTIONAL').notional || 5) };
  }
  await account();
  const dual = await api('GET', '/fapi/v1/positionSide/dual');
  if (dual.dualSidePosition) await api('POST', '/fapi/v1/positionSide/dual', { dualSidePosition: 'false' });
  const today = new Date().toISOString().slice(0, 10); if (state.day !== today) { state.day = today; state.dayStart = equity; }
  log(`Connected to Binance DEMO. Balance ${fmt(equity)} USDT. Watching ${Object.keys(info).join(', ')} on ${CFG.TIMEFRAME}.`);
  await tg(`✅ PC scalper started\nBalance ${fmt(equity)} USDT (demo)\nWatching ${Object.keys(info).join(', ')} on the ${CFG.TIMEFRAME} chart · ${CFG.STRATEGY === 'pullback' ? `strategy: buy dips / sell rallies inside the ${CFG.CONFIRM_TIMEFRAME} trend` : `${CFG.CONFIRM_TIMEFRAME} must not disagree`}${CFG.LIMIT_ORDERS ? ' · limit orders (lower fees)' : ''}\nRisk per trade ${CFG.RISK_PCT}% · leverage up to ${CFG.MAX_LEVERAGE}x · daily loss limit ${CFG.DAILY_LOSS_LIMIT_PCT}%`);
}

/* ---------- self-tuning of stop / targets (every 3 hours, checked on data it was not tuned on) ---------- */
const GRID = [[1, 1], [1, 1.5], [1, 2], [1.5, 1.5], [1.5, 2], [1.5, 3], [2, 2], [2, 3], [2, 4]];
const meanRet = l => l.length ? l.reduce((s, x) => s + x.ret, 0) / l.length : -Infinity;
function tune(sym, bars) {
  const t = state.tune[sym]; if (t && Date.now() - t.at < 3 * 36e5) return t;
  const cut = bars[Math.floor(bars.length * 0.7)].t;
  const res = GRID.map(([sl, tp]) => { const l = replay(bars, 60, 210, sl, tp).filter(x => !CFG.SKIP_STRONG || x.sc <= 3); return { sl, tp, tr: l.filter(x => x.t < cut), va: l.filter(x => x.t >= cut) }; });
  const def = res.find(r => r.sl === 1.5 && r.tp === 1.5), best = res.filter(r => r.tr.length >= 30).sort((a, b) => meanRet(b.tr) - meanRet(a.tr))[0] || def;
  const ok = best !== def && best.va.length >= 20 && meanRet(best.va) > 0 && meanRet(best.va) > meanRet(def.va) + 0.01;
  const pick = ok ? best : def, nt = { sl: pick.sl, tp: pick.tp, at: Date.now(), va: meanRet(pick.va) };
  if (!t || t.sl !== nt.sl || t.tp !== nt.tp) { log(`${sym} levels: stop ${nt.sl}x ATR, TP1 ${nt.tp}x, TP2 ${2 * nt.tp}x (recent ${nt.va.toFixed(3)}% per trade after fees)`); tg(`🔧 ${sym} ${CFG.TIMEFRAME} levels now: stop ${nt.sl}× ATR, TP1 ${nt.tp}×, TP2 ${2 * nt.tp}× (on recent data it was not tuned on: ${nt.va >= 0 ? '+' : ''}${nt.va.toFixed(3)}% per trade after fees)`); }
  state.tune[sym] = nt; return nt;
}

/* ---------- trading ---------- */
async function algo(sym, side, type, trigger, extra) {
  return api('POST', '/fapi/v1/algoOrder', { algoType: 'CONDITIONAL', symbol: sym, side, type, triggerPrice: roundTick(trigger, info[sym].tick), workingType: 'MARK_PRICE', priceProtect: 'true', ...extra });
}
async function cancelAll(sym) { try { await api('DELETE', '/fapi/v1/algoOpenOrders', { symbol: sym }); } catch (e) {} try { await api('DELETE', '/fapi/v1/allOpenOrders', { symbol: sym }); } catch (e) {} }
async function position(sym) { const r = await api('GET', '/fapi/v3/positionRisk', { symbol: sym }); const p = (r || []).find(x => x.symbol === sym); return p ? { amt: +p.positionAmt, entry: +p.entryPrice, mark: +p.markPrice, upnl: +p.unRealizedProfit } : { amt: 0 }; }

async function open(sym, dir, p, a, T, chance, n) {
  const i = info[sym], slD = T.sl * a, stopPct = slD / p;
  const lev = Math.max(1, Math.min(CFG.MAX_LEVERAGE, Math.floor(1 / (2.5 * stopPct))));   // liquidation well beyond the stop
  let notional = Math.min((equity * CFG.RISK_PCT / 100) / (stopPct + 0.001), available * lev * 0.9);
  const qty = floorStep(notional / p, i.step);
  if (+qty < i.minQty || +qty * p < i.minNotional) { log(`${sym}: size too small for the balance, skipped`); return; }
  try { await api('POST', '/fapi/v1/marginType', { symbol: sym, marginType: 'ISOLATED' }); } catch (e) { if (e.code !== -4046) log('margin type:', e.message); }
  let L = lev; for (;;) { try { await api('POST', '/fapi/v1/leverage', { symbol: sym, leverage: L }); break; } catch (e) { if (L <= 1) throw e; L = Math.max(1, Math.floor(L / 2)); } }
  const side = dir > 0 ? 'BUY' : 'SELL', exit = dir > 0 ? 'SELL' : 'BUY';
  let o;
  if (CFG.LIMIT_ORDERS) {   // post-only limit at the best bid (long) / ask (short): pays the lower maker fee, or is not filled at all
    const bk = await pub(`/fapi/v1/ticker/bookTicker?symbol=${sym}`), lp = roundTick(dir > 0 ? +bk.bidPrice : +bk.askPrice, i.tick);
    let r = await api('POST', '/fapi/v1/order', { symbol: sym, side, type: 'LIMIT', timeInForce: 'GTX', price: lp, quantity: qty, newOrderRespType: 'RESULT' });
    const until = Date.now() + CFG.ENTRY_WAIT_SEC * 1000;
    while (r.status !== 'FILLED' && r.status !== 'CANCELED' && r.status !== 'EXPIRED' && Date.now() < until) { await sleep(3000); r = await api('GET', '/fapi/v1/order', { symbol: sym, orderId: r.orderId }); }
    if (r.status !== 'FILLED') { try { r = await api('DELETE', '/fapi/v1/order', { symbol: sym, orderId: r.orderId }); } catch (e) { r = await api('GET', '/fapi/v1/order', { symbol: sym, orderId: r.orderId }).catch(() => r); } }
    if (!(+r.executedQty > 0)) { log(`${sym}: entry limit ${lp} not filled within ${CFG.ENTRY_WAIT_SEC}s, skipped`); state.lastClose[sym] = Date.now(); return; }
    o = r;
  } else o = await api('POST', '/fapi/v1/order', { symbol: sym, side, type: 'MARKET', quantity: qty, newOrderRespType: 'RESULT' });
  const fill = +o.avgPrice || +o.price || p, q = +o.executedQty;
  const t = { sym, dir, entry: fill, qty: q, lev: L, sl: fill - dir * slD, tp1: fill + dir * T.tp * a, tp2: fill + dir * 2 * T.tp * a, opened: Date.now(), tp1Hit: false, chance, ids: {} };
  try { t.ids.sl = (await algo(sym, exit, 'STOP_MARKET', t.sl, { closePosition: 'true' })).algoId; }
  catch (e) { log('Stop could not be placed, closing again:', e.message); await cancelAll(sym); await api('POST', '/fapi/v1/order', { symbol: sym, side: exit, type: 'MARKET', quantity: o.executedQty, reduceOnly: 'true' }).catch(() => {}); return; }
  const half = floorStep(q / 2, i.step);
  if (CFG.LIMIT_ORDERS) {   // resting reduce-only limit orders: filled at the target price with the maker fee
    const rest = floorStep(q - (+half >= i.minQty ? +half : 0), i.step), lim = (px, qq) => api('POST', '/fapi/v1/order', { symbol: sym, side: exit, type: 'LIMIT', timeInForce: 'GTC', price: roundTick(px, i.tick), quantity: qq, reduceOnly: 'true' });
    try { if (+half >= i.minQty) t.ids.tp1 = (await lim(t.tp1, half)).orderId; } catch (e) { log('TP1 order failed:', e.message); }
    try { t.ids.tp2 = (await lim(t.tp2, rest)).orderId; } catch (e) { log('TP2 order failed:', e.message); }
  } else {
  try { if (+half >= i.minQty) t.ids.tp1 = (await algo(sym, exit, 'TAKE_PROFIT_MARKET', t.tp1, { quantity: half, reduceOnly: 'true' })).algoId; } catch (e) { log('TP1 order failed:', e.message); }
  try { t.ids.tp2 = (await algo(sym, exit, 'TAKE_PROFIT_MARKET', t.tp2, { closePosition: 'true' })).algoId; } catch (e) { log('TP2 order failed:', e.message); }
  }
  state.open[sym] = t; save();
  const pc = x => (x / fill - 1) * 100;
  log(`OPEN ${sym} ${dir > 0 ? 'LONG' : 'SHORT'} ${q} @ ${fill} ${L}x | SL ${fmt(t.sl)} TP1 ${fmt(t.tp1)} TP2 ${fmt(t.tp2)} | chance ${Math.round(chance * 100)}%`);
  await tg(`${dir > 0 ? '🟢' : '🔴'} DEMO ${sym} ${dir > 0 ? 'LONG' : 'SHORT'} · ${CFG.TIMEFRAME}\nFilled ${q} at ${fmt(fill)} · ${L}x isolated · margin ≈ ${fmt(q * fill / L)} USDT\nStop ${fmt(t.sl)} (${pc(t.sl).toFixed(2)}%) · loses ≈ ${fmt(q * slD)} USDT\nTP1 ${fmt(t.tp1)} (${pc(t.tp1).toFixed(2)}%) · TP2 ${fmt(t.tp2)} (${pc(t.tp2).toFixed(2)}%)\n📈 Success chance ${Math.round(chance * 100)}% (${n} similar past signals)`);
}
async function closeNow(sym, why) {
  const t = state.open[sym]; if (!t) return;
  await cancelAll(sym);
  const p = await position(sym); if (p.amt !== 0) await api('POST', '/fapi/v1/order', { symbol: sym, side: p.amt > 0 ? 'SELL' : 'BUY', type: 'MARKET', quantity: floorStep(Math.abs(p.amt), info[sym].step), reduceOnly: 'true' });
  await sleep(800); await finish(sym, why);
}
async function finish(sym, why) {
  const t = state.open[sym]; if (!t) return;
  await cancelAll(sym);
  let pnl = 0, fees = 0, exit = NaN;
  try { const tr = await api('GET', '/fapi/v1/userTrades', { symbol: sym, startTime: t.opened - 5000, limit: 100 });
    for (const x of tr) { pnl += +x.realizedPnl; fees += +x.commission; } const last = tr.at(-1); if (last) exit = +last.price; } catch (e) {}
  const net = pnl - fees; await account().catch(() => {});
  delete state.open[sym]; state.lastClose[sym] = Date.now(); state.pause ??= {}; state.stops ??= {};
  if (why === 'stop-loss') { state.stops[sym] = (state.stops[sym] || 0) + 1;
    if (state.stops[sym] >= CFG.PAUSE_AFTER_STOPS) { state.stops[sym] = 0; state.pause[sym] = Date.now() + CFG.PAUSE_HOURS * 36e5; tg(`⏸ DEMO ${sym}: ${CFG.PAUSE_AFTER_STOPS} stop-losses in a row, pausing new trades for ${CFG.PAUSE_HOURS} hours.`); } }
  else if (net > 0) state.stops[sym] = 0;
  state.trades.push({ sym, dir: t.dir, entry: t.entry, exit, net, why, opened: t.opened, closed: Date.now(), tp1: t.tp1Hit }); state.trades = state.trades.slice(-500); save();
  const today = state.trades.filter(x => x.closed > Date.now() - 864e5), w = today.filter(x => x.net > 0).length;
  log(`CLOSE ${sym} ${why}: ${net >= 0 ? '+' : ''}${fmt(net)} USDT (fees ${fmt(fees)})`);
  await tg(`${net > 0 ? '✅' : '❌'} DEMO ${sym} ${t.dir > 0 ? 'LONG' : 'SHORT'} closed: ${why}\nExit ${fmt(exit)} · ${net >= 0 ? '+' : ''}${fmt(net)} USDT after ${fmt(fees)} fees\nBalance ${fmt(equity)} USDT · last 24h: ${today.length} trades, ${w} wins, ${fmt(today.reduce((s, x) => s + x.net, 0))} USDT`);
}
async function manage(sym, price) {
  const t = state.open[sym]; if (!t) return;
  const p = await position(sym);
  if (p.amt === 0) { const byStop = Math.abs(price - t.sl) < Math.abs(price - t.tp2); await finish(sym, byStop ? (t.tp1Hit || t.be ? 'stop at entry' : 'stop-loss') : 'TP2 hit'); return; }
  const exit = t.dir > 0 ? 'SELL' : 'BUY';
  if (!t.tp1Hit && Math.abs(p.amt) < t.qty * 0.75) {   // TP1 filled: half is gone, protect the rest
    t.tp1Hit = true; if (!t.be) try { if (t.ids.sl) await api('DELETE', '/fapi/v1/algoOrder', { symbol: sym, algoId: t.ids.sl }).catch(() => {}); t.ids.sl = (await algo(sym, exit, 'STOP_MARKET', t.entry, { closePosition: 'true' })).algoId; t.sl = t.entry; } catch (e) { log('move stop failed', e.message); }
    save(); log(`${sym} TP1 hit, stop moved to entry`); await tg(`🎯 DEMO ${sym} TP1 hit at ${fmt(t.tp1)}. Half taken, stop moved to entry ${fmt(t.entry)}.`);
  } else if (!t.tp1Hit && !t.be && t.dir * (price - t.entry) >= 0.7 * Math.abs(t.tp1 - t.entry)) {   // most of the way to TP1: make it risk-free
    t.be = true; try { if (t.ids.sl) await api('DELETE', '/fapi/v1/algoOrder', { symbol: sym, algoId: t.ids.sl }).catch(() => {}); t.ids.sl = (await algo(sym, exit, 'STOP_MARKET', t.entry, { closePosition: 'true' })).algoId; t.sl = t.entry; } catch (e) { log('move stop failed', e.message); }
    save(); await tg(`🛡 DEMO ${sym}: stop moved to entry ${fmt(t.entry)} (70% of the way to TP1). This trade can no longer lose, except fees.`);
  }
}

/* ---------- main loop: act on every closed candle ---------- */
const lastBar = {};
async function step(sym) {
  const bars = (await klines(sym, CFG.TIMEFRAME, 1000)).filter(b => b.ct < Date.now());   // closed candles only
  const price = (await pub(`/fapi/v1/ticker/price?symbol=${sym}`)).price * 1;
  await manage(sym, price);
  const last = bars.at(-1); if (!last || lastBar[sym] === last.t) return; lastBar[sym] = last.t;
  const I = indic(bars), i = bars.length - 1, s = scoreAt(I, bars, i); if (!s) return;
  if (CFG.STRATEGY === 'pullback') return pullStep(sym, bars, I, i, price);
  const dir = s.sc >= 2 ? 1 : s.sc <= -2 ? -1 : 0, t = state.open[sym];
  if (t) { if (dir === -t.dir) await closeNow(sym, 'signal flipped'); return; }
  if (!dir) return;
  const why = r => log(`${sym} ${dir > 0 ? 'Buy' : 'Sell'} (${s.sc > 0 ? '+' : ''}${s.sc}) skipped: ${r}`);
  if (CFG.SKIP_STRONG && Math.abs(s.sc) >= 4) return why('Strong signal (these won less often on BTC)');
  if (Date.now() - (state.lastClose[sym] || 0) < 3 * TFMS[CFG.TIMEFRAME]) return why('cooling down after the last trade');
  if ((state.pause[sym] || 0) > Date.now()) return why(`paused after ${CFG.PAUSE_AFTER_STOPS} stop-losses in a row, until ${new Date(state.pause[sym]).toLocaleTimeString()}`);
  if (CFG.MIN_ADX && !(I.X[i] > CFG.MIN_ADX)) return why(`trend too weak (ADX ${Math.round(I.X[i])} < ${CFG.MIN_ADX})`);
  if (equity < state.dayStart * (1 - CFG.DAILY_LOSS_LIMIT_PCT / 100)) return why(`daily loss limit reached (${CFG.DAILY_LOSS_LIMIT_PCT}%)`);
  const H = (await klines(sym, CFG.CONFIRM_TIMEFRAME, 300)).filter(b => b.ct < Date.now()), IH = indic(H), sh = scoreAt(IH, H, H.length - 1);
  const hd = sh ? (sh.sc >= 2 ? 1 : sh.sc <= -2 ? -1 : 0) : 0; if (hd === -dir) return why(`${CFG.CONFIRM_TIMEFRAME} chart disagrees`);
  const T = tune(sym, bars), a = I.At[i], p = price;
  const feeShare = (CFG.LIMIT_ORDERS ? 0.06 : 0.1) / (T.tp * a / p * 100); if (feeShare > CFG.MAX_FEE_SHARE) return why(`fees would eat ${Math.round(feeShare * 100)}% of the TP1 move`);
  const past = replay(bars, 60, 210, T.sl, T.tp).filter(x => x.dir === dir && x.sc === Math.min(5, Math.abs(s.sc)));
  const chance = (past.filter(x => x.t1).length + 1) / (past.length + 2), avg = meanRet(past);
  if (past.length < 15) return why(`only ${past.length} similar past signals`);
  if (chance < CFG.MIN_CHANCE || avg <= 0) return why(`success chance ${Math.round(chance * 100)}%, average ${avg.toFixed(3)}% per past trade`);
  await open(sym, dir, p, a, T, chance, past.length);
}
// Pullback strategy (backtest 14-20 Dec, BTC 1m: TP1 reached 56% vs 40% for the old 1m signal, +0.013% vs -0.107% per trade after fees).
// 15m chart says Buy and price is above its EMA50 -> wait for a 1m dip (RSI under 35) that turns up on a green candle. Mirror for shorts.
async function pullStep(sym, bars, I, i, price) {
  if (state.open[sym]) return;
  const H = (await klines(sym, CFG.CONFIRM_TIMEFRAME, 300)).filter(b => b.ct < Date.now()), IH = indic(H), j = H.length - 1, sh = scoreAt(IH, H, j);
  if (!sh) return; const hd = sh.sc >= 2 ? 1 : sh.sc <= -2 ? -1 : 0, ht = IH.c[j] > IH.e50[j] ? 1 : -1, R = I.R, b = bars[i];
  let dir = 0;
  if (hd === 1 && ht === 1 && R[i - 1] < 35 && R[i] > R[i - 1] && b.c > b.o) dir = 1;
  if (hd === -1 && ht === -1 && R[i - 1] > 65 && R[i] < R[i - 1] && b.c < b.o) dir = -1;
  if (!dir) return;
  const why = r => log(`${sym} ${dir > 0 ? 'dip-buy' : 'rally-sell'} in the ${CFG.CONFIRM_TIMEFRAME} trend skipped: ${r}`);
  if (Date.now() - (state.lastClose[sym] || 0) < 3 * TFMS[CFG.TIMEFRAME]) return why('cooling down after the last trade');
  if ((state.pause[sym] || 0) > Date.now()) return why(`paused after ${CFG.PAUSE_AFTER_STOPS} stop-losses in a row, until ${new Date(state.pause[sym]).toLocaleTimeString()}`);
  if (equity < state.dayStart * (1 - CFG.DAILY_LOSS_LIMIT_PCT / 100)) return why(`daily loss limit reached (${CFG.DAILY_LOSS_LIMIT_PCT}%)`);
  const T = { sl: 1.5, tp: 1.5 }, a = I.At[i];
  const feeShare = (CFG.LIMIT_ORDERS ? 0.06 : 0.1) / (T.tp * a / price * 100); if (feeShare > CFG.MAX_FEE_SHARE) return why(`fees would eat ${Math.round(feeShare * 100)}% of the TP1 move`);
  await open(sym, dir, price, a, T, 0.56, 54);
}
async function main() {
  if (!CFG.BINANCE_DEMO_KEY || !CFG.BINANCE_DEMO_SECRET) { console.log('Put your Binance DEMO API key and secret in config.json first (see the guide).'); process.exit(1); }
  for (;;) { try { await setup(); break; } catch (e) { log('Setup failed:', e.message, '- retrying in 30s'); await sleep(30000); } }
  let lastSummary = Date.now();
  for (;;) {
    for (const sym of Object.keys(info)) { try { await step(sym); } catch (e) { log(`${sym} error:`, e.message); } }
    const today = new Date().toISOString().slice(0, 10); if (state.day !== today) { state.day = today; state.dayStart = equity; save(); }
    if (Date.now() - lastSummary > 4 * 36e5) { lastSummary = Date.now(); await account().catch(() => {}); const d = state.trades.filter(x => x.closed > Date.now() - 864e5);
      await tg(`📊 PC scalper check-in\nBalance ${fmt(equity)} USDT · today ${fmt(equity - state.dayStart)} USDT\nLast 24h: ${d.length} trades, ${d.filter(x => x.net > 0).length} wins`); }
    await sleep(5000);
  }
}
process.on('SIGINT', () => { log('Stopping. Open demo trades keep their stop and targets on Binance.'); save().then(() => process.exit(0)); });
main();
