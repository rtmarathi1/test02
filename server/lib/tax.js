'use strict';
/* Execution slippage & Indian tax/turnover ledger (v10 Task 4) — the PURE, testable half.
   GET /api/reports/tax-ledger?from=…&to=…&format=json|csv composes this with the
   trades table. Privacy rule: the ledger carries ONLY trade economics (symbol, side,
   qty, price, charges, P&L, broker label) — never client IDs, emails, PAN/KYC or any
   other PII (the zero-secret contract in lib/privacy.js).

   Charge constants: FY 2025-26 NSE indicative rates — printed on every response so
   the numbers are always self-describing. Verify against the broker contract note
   before filing; AlgoHub computes an HONEST ESTIMATE, not tax advice.

   Section 44AB turnover methodology (the audit-trial convention):
     · F&O (futures + options, NON-speculative business): turnover = |profit| + |loss|
       summed over every closed trade — NOT the traded value.
     · Equity intraday (SPECULATIVE business §43(5)): same absolute-P&L convention.
     · Delivery equity is neither intraday nor F&O — shown separately, excluded from
       both speculative/non-speculative turnovers. */

const RATES = {
  brokeragePct: 0.03, brokerageFlat: 20,          // per executed order, whichever is lower (discount convention)
  stt: {   // Securities Transaction Tax
    EQ_INTRADAY: {side:'SELL', pct:0.025},        // 0.025% on sell turnover
    EQ_DELIVERY: {side:'BOTH', pct:0.1},          // 0.1% both sides
    FUT:        {side:'SELL', pct:0.02},          // 0.02% on sell turnover (post 2024-10-01)
    OPT:        {side:'SELL', pct:0.1},           // 0.1% on sell PREMIUM (post 2024-10-01)
  },
  txnChargesPct: { EQ: 0.00297, FUT: 0.00173, OPT: 0.03503 },   // NSE transaction charges
  sebiPct: 0.0001,                                              // ₹10 per crore, both sides
  stampDutyPct: { EQ_INTRADAY: 0.003, EQ_DELIVERY: 0.015, FUT: 0.002, OPT: 0.003 },  // BUY side only
  gstPct: 18,                                                   // on brokerage + txn + SEBI
};

/** classify a trade → {bucket, segment}
    bucket: 'fno' (non-speculative) | 'intraday' (speculative) | 'delivery' */
function classifyTrade(t){
  const sym = String(t.symbol || '').toUpperCase();
  const product = String(t.product || '').toUpperCase();
  const isOption = /(?:\d|\.)[CP]E$/.test(sym);
  const isFuture = /FUT$/i.test(sym);
  const isIndex = ['NIFTY','BANKNIFTY','SENSEX','FINNIFTY','MIDCPNIFTY'].includes(sym);
  if(isOption || isFuture) return {bucket:'fno', segment: isOption? 'OPT':'FUT'};
  if(isIndex) return {bucket:'fno', segment:'FUT'};
  if(product === 'CNC') return {bucket:'delivery', segment:'EQ'};
  return {bucket:'intraday', segment:'EQ'};       // MIS/NRML equity = intraday speculative
}

/** per-fill statutory charges from (segment, bucket, side, qty, price). */
function tradeCharges({segment, bucket, side, qty, price}){
  const value = Math.max(0, Number(qty) || 0) * Math.max(0, Number(price) || 0);
  const brokerage = Math.min(RATES.brokerageFlat, value * RATES.brokeragePct / 100);
  const seg = segment || 'EQ';
  const sttRate = bucket === 'intraday' ? RATES.stt.EQ_INTRADAY
    : bucket === 'delivery' ? RATES.stt.EQ_DELIVERY
    : RATES.stt[seg] || RATES.stt.EQ_DELIVERY;
  const sttSides = sttRate.side === 'BOTH' ? ['BUY','SELL'] : [String(side).toUpperCase()];
  const stt = sttSides.includes(String(side).toUpperCase()) ? value * sttRate.pct / 100 : 0;
  const txn = value * ((RATES.txnChargesPct[seg] || RATES.txnChargesPct.EQ)) / 100;
  const sebi = value * RATES.sebiPct / 100;
  const stamp = String(side).toUpperCase() === 'BUY' ? value * ((RATES.stampDutyPct[bucket === 'delivery' ? 'EQ_DELIVERY' : bucket === 'intraday' ? 'EQ_INTRADAY' : seg] ?? RATES.stampDutyPct.EQ_INTRADAY)) / 100 : 0;
  const gst = (brokerage + txn + sebi) * RATES.gstPct / 100;
  const total = brokerage + stt + txn + sebi + stamp + gst;
  return {value: round2(value), brokerage: round2(brokerage), stt: round2(stt), txn: round2(txn),
          sebi: round2(sebi), stamp: round2(stamp), gst: round2(gst), total: round2(total)};
}

/** FIFO realised P&L across a trade list (BUY/SELL pairs per symbol, chronological).
    Returns {realized, pairs:[{symbol, qty, buyPx, sellPx, pnl, openQty}]} */
function fifoRealized(trades){
  const bySym = {};
  for(const t of (trades || []).slice().sort((a,b)=> String(a.ts||'').localeCompare(String(b.ts||'')))){
    const sym = t.symbol;
    (bySym[sym] = bySym[sym] || []).push(t);
  }
  let realized = 0;
  const pairs = [];
  for(const [sym, list] of Object.entries(bySym)){
    const q = [];   // open lots {side, qty, price}
    for(const t of list){
      const side = String(t.side || '').toUpperCase();
      const qty = Math.abs(Number(t.qty) || 0), price = Number(t.price) || 0;
      if(!q.length){ q.push({side, qty, price}); continue; }
      const first = q[0];
      if(first.side === side){ q.push({side, qty, price}); continue; }
      let rem = qty;
      while(rem > 0 && q.length){
        const open = q[0];
        const closeQty = Math.min(rem, open.qty);
        const pnl = open.side === 'BUY' ? (price - open.price) * closeQty : (open.price - price) * closeQty;
        realized += pnl;
        pairs.push({symbol: sym, qty: closeQty, buyPx: open.side === 'BUY' ? open.price : price,
                    sellPx: open.side === 'BUY' ? price : open.price, pnl: round2(pnl)});
        rem -= closeQty; open.qty -= closeQty;
        if(open.qty <= 0) q.shift();
      }
      if(rem > 0) q.push({side, qty: rem, price});
    }
    if(q.length) pairs.push({symbol: sym, qty: q.reduce((s,x)=>s+x.qty,0), openQty: true, pnl: null});
  }
  return {realized: round2(realized), pairs};
}

/** the full ledger for a date-filtered trade list. connectorsById: {id → {broker,label}} */
function buildLedger(trades, {connectorsById = {}, capital = null} = {}){
  const fifo = fifoRealized(trades);
  const rows = [];
  const totals = {realizedPnl: fifo.realized, turnoverIntraday: 0, turnoverFno: 0, tradedValue: 0,
    brokerage: 0, stt: 0, txn: 0, sebi: 0, stamp: 0, gst: 0, charges: 0,
    buys: 0, sells: 0, fills: 0};
  const slipByBroker = {};      // broker → {sum, n}
  const perBucket = {fno: {turnover:0, pnl:0, trades:0}, intraday: {turnover:0, pnl:0, trades:0}, delivery: {turnover:0, pnl:0, trades:0}};
  // FIFO pair P&L index for per-row realised share (approximation: spread FIFO pnl pro-rata per symbol+qty)
  for(const t of (trades || [])){
    const cls = classifyTrade(t);
    const ch = tradeCharges({segment: cls.segment, bucket: cls.bucket, side: t.side, qty: t.qty, price: t.price});
    const conn = connectorsById[t.connector_id] || {};
    const broker = String(conn.broker || 'unknown').toUpperCase();
    totals.tradedValue += ch.value;
    totals.brokerage += ch.brokerage; totals.stt += ch.stt; totals.txn += ch.txn;
    totals.sebi += ch.sebi; totals.stamp += ch.stamp; totals.gst += ch.gst; totals.charges += ch.total;
    totals.fills += 1;
    if(String(t.side).toUpperCase() === 'BUY') totals.buys += ch.value; else totals.sells += ch.value;
    const bkt = perBucket[cls.bucket];
    bkt.trades += 1;
    if(cls.bucket === 'delivery'){ bkt.turnover += ch.value; }
    else bkt.turnover += 0;   // §44AB turnovers come from the FIFO PAIRS, not fills — filled below
    if(t.slippage_bps != null){
      const s = slipByBroker[broker] = slipByBroker[broker] || {sum:0, n:0, fills:0};
      s.sum += Number(t.slippage_bps); s.n += 1; s.fills += 1;
    }
    rows.push({ts: t.ts, symbol: t.symbol, side: String(t.side||'').toUpperCase(), qty: t.qty, price: t.price,
      bucket: cls.bucket, segment: cls.segment, broker,
      value: ch.value, ...ch, slippage_bps: t.slippage_bps ?? null});
  }
  // §44AB turnover: |pnl| summed over every CLOSED pair, split speculative vs non-speculative
  for(const p of fifo.pairs){
    if(p.openQty) continue;
    const cls = classifyTrade({symbol: p.symbol, product: (trades.find(t=>t.symbol===p.symbol)||{}).product || ''});
    if(cls.bucket === 'delivery') continue;
    perBucket[cls.bucket].turnover += Math.abs(p.pnl || 0);
  }
  totals.turnoverIntraday = round2(perBucket.intraday.turnover);   // speculative business turnover
  totals.turnoverFno = round2(perBucket.fno.turnover);             // non-speculative business turnover
  for(const k of Object.keys(perBucket)) perBucket[k].turnover = round2(perBucket[k].turnover);
  for(const k of Object.keys(totals)) if(typeof totals[k] === 'number') totals[k] = round2(totals[k]);
  const avgSlippageByBroker = Object.fromEntries(Object.entries(slipByBroker).map(([b,s]) =>
    [b, {avgBps: s.n ? round2(s.sum / s.n) : null, fills: s.fills}]));
  return {rows, totals, perBucket, avgSlippageByBroker, fifo,
    rates: RATES, note: 'FY 2025-26 indicative NSE rates — verify against the broker contract note. '
      + '§44AB turnover = absolute sum of P&L per closed trade (speculative: equity intraday; non-speculative: F&O). '
      + 'No identity or contact fields are included in this ledger — trade economics only.',
    generatedAt: new Date().toISOString()};
}

/** RFC-4180 CSV of the ledger — one row per fill + totals footer */
function ledgerToCsv(ledger){
  const esc = v => { const s = v == null ? '' : String(v); return /[",\n]/.test(s) ? '"' + s.replace(/"/g,'""') + '"' : s; };
  const head = ['ts','symbol','side','qty','price','value','bucket','segment','broker','brokerage','stt','txn','sebi','stamp','gst','total','slippage_bps'];
  const lines = [head.join(',')];
  for(const r of (ledger.rows || [])) lines.push(head.map(h => esc(r[h])).join(','));
  const t = ledger.totals || {};
  lines.push('');
  lines.push(['TOTALS','realizedPnl,' + esc(t.realizedPnl)].join(','));
  lines.push(['','turnover_intraday_speculative,' + esc(t.turnoverIntraday)].join(','));
  lines.push(['','turnover_fno_nonspeculative,' + esc(t.turnoverFno)].join(','));
  for(const k of ['brokerage','stt','txn','sebi','stamp','gst','charges']) lines.push(['', k + ',' + esc(t[k])].join(','));
  for(const [b, s] of Object.entries(ledger.avgSlippageByBroker || {}))
    lines.push(['', 'avg_slippage_bps_' + b.toLowerCase() + ',' + esc(s.avgBps)].join(','));
  return lines.join('\r\n') + '\r\n';
}

function round2(v){ return Math.round((Number(v) || 0) * 100) / 100; }

module.exports = {RATES, classifyTrade, tradeCharges, fifoRealized, buildLedger, ledgerToCsv, round2};
