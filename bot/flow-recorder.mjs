// Order-flow recorder: listens to Gate's live BTC/USDT trades and order book while the GitHub job runs,
// and saves one row per 15-minute candle to flow-btc.json (kept on the bot-state branch by cycle.sh).
// Row fields: t (candle start, ms), bv/sv (taker buy/sell BTC), bq/sq (same in USDT), bn/sn (trade counts),
// d (delta = bv - sv), bigB/bigS (trades of $100k+ by side), big (largest trade), imb (average order book
// imbalance within 0.5% of price, -1..+1), bw/aw (largest bid / ask level within 1%: price and BTC), cov (seconds recorded).
// Nothing here trades; it only records public market data.
import { readFile, writeFile, rename } from 'node:fs/promises';

const FILE = process.env.FLOW_FILE || './flow-btc.json';
const PAIR = 'BTC_USDT', BUCKET = 15 * 60e3, KEEP = 4000, BIG_USD = 100000;
let rows = await readFile(FILE, 'utf8').then(JSON.parse).catch(() => []);
if (!Array.isArray(rows)) rows = [];
let cur = null, lastBook = 0;
const start = t => Math.floor(t / BUCKET) * BUCKET;
function bucket(t) {
  const s = start(t);
  if (!cur || cur.t !== s) {
    if (cur) flush();
    const old = rows.find(x => x.t === s);   // part of this candle recorded by an earlier run
    cur = { t: s, bv: 0, sv: 0, bq: 0, sq: 0, bn: 0, sn: 0, bigB: 0, bigS: 0, big: null, imbS: 0, imbN: 0, bw: null, aw: null, first: Date.now(), base: old ? { ...old } : null };
  }
  return cur;
}
async function save() {
  try { const tmp = FILE + '.tmp'; await writeFile(tmp, JSON.stringify(rows)); await rename(tmp, FILE); }
  catch (e) { console.log('flow save error', e.message); }
}
function flush() {
  const c = cur; if (!c) return;
  const r = { t: c.t, bv: +c.bv.toFixed(4), sv: +c.sv.toFixed(4), bq: Math.round(c.bq), sq: Math.round(c.sq), bn: c.bn, sn: c.sn, d: +(c.bv - c.sv).toFixed(4),
    bigB: c.bigB, bigS: c.bigS, big: c.big, imb: c.imbN ? +(c.imbS / c.imbN).toFixed(3) : null, bw: c.bw, aw: c.aw, cov: Math.round((Math.min(Date.now(), c.t + BUCKET) - Math.max(c.first, c.t)) / 1000) };
  const o = c.base;
  if (o) {   // the same candle recorded by two runs: add the pieces together
    for (const k of ['bv', 'sv', 'bq', 'sq', 'bn', 'sn', 'd', 'bigB', 'bigS', 'cov']) r[k] = +((o[k] || 0) + r[k]).toFixed(4);
    if (o.big && (!r.big || o.big.q > r.big.q)) r.big = o.big;
    if (o.imb != null && r.imb == null) r.imb = o.imb;
    for (const w of ['bw', 'aw']) if (o[w] && (!r[w] || o[w].q > r[w].q)) r[w] = o[w];
  }
  const i = rows.findIndex(x => x.t === r.t); if (i >= 0) rows[i] = r; else rows.push(r);
  rows.sort((a, b) => a.t - b.t); rows = rows.slice(-KEEP); save();
}
function onTrade(x) {
  const q = +x.amount, p = +x.price, t = +x.create_time_ms || Date.now(); if (!(q > 0 && p > 0)) return;
  const c = bucket(t), usd = q * p;
  if (x.side === 'buy') { c.bv += q; c.bq += usd; c.bn++; if (usd >= BIG_USD) c.bigB++; } else { c.sv += q; c.sq += usd; c.sn++; if (usd >= BIG_USD) c.bigS++; }
  if (!c.big || q > c.big.q) c.big = { q: +q.toFixed(4), p, s: x.side === 'buy' ? 'B' : 'S' };
}
function onBook(b) {
  const now = Date.now(); if (now - lastBook < 5000) return; lastBook = now;   // one sample every 5 seconds is plenty
  const bids = (b.bids || []).map(([p, q]) => [+p, +q]), asks = (b.asks || []).map(([p, q]) => [+p, +q]);
  if (!bids.length || !asks.length) return;
  const mid = (bids[0][0] + asks[0][0]) / 2, c = bucket(now);
  const near = (l, r) => l.filter(([p]) => Math.abs(p / mid - 1) <= r);
  const bq = near(bids, 0.005).reduce((s, [, q]) => s + q, 0), aq = near(asks, 0.005).reduce((s, [, q]) => s + q, 0);
  if (bq + aq > 0) { c.imbS += (bq - aq) / (bq + aq); c.imbN++; }
  const wall = l => near(l, 0.01).reduce((m, x) => (!m || x[1] > m[1] ? x : m), null);
  const bw = wall(bids), aw = wall(asks);
  if (bw && (!c.bw || bw[1] > c.bw.q)) c.bw = { p: bw[0], q: +bw[1].toFixed(3) };
  if (aw && (!c.aw || aw[1] > c.aw.q)) c.aw = { p: aw[0], q: +aw[1].toFixed(3) };
}
function connect() {
  let ws; try { ws = new WebSocket('wss://api.gateio.ws/ws/v4/'); } catch (e) { setTimeout(connect, 10000); return; }
  let ping;
  ws.onopen = () => {
    const t = Math.floor(Date.now() / 1000);
    ws.send(JSON.stringify({ time: t, channel: 'spot.trades', event: 'subscribe', payload: [PAIR] }));
    ws.send(JSON.stringify({ time: t, channel: 'spot.order_book', event: 'subscribe', payload: [PAIR, '100', '1000ms'] }));
    ping = setInterval(() => { try { ws.send(JSON.stringify({ time: Math.floor(Date.now() / 1000), channel: 'spot.ping' })); } catch (e) {} }, 20000);
    console.log('Order-flow recorder connected');
  };
  ws.onmessage = ev => { try { const m = JSON.parse(ev.data); if (m.event !== 'update' || !m.result) return;
    if (m.channel === 'spot.trades') onTrade(m.result); else if (m.channel === 'spot.order_book') onBook(m.result); } catch (e) {} };
  ws.onclose = () => { clearInterval(ping); setTimeout(connect, 5000); };
  ws.onerror = () => { try { ws.close(); } catch (e) {} };
}
connect();
setInterval(() => { if (cur) flush(); }, 60e3);   // save the running candle every minute too
for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { flush(); setTimeout(() => process.exit(0), 500); });
