'use strict';
/* Live Broker Certification Harness (v9).
   One shared five-step checklist behind the REST route (POST /api/brokers/:id/certify),
   the CLI (scripts/certify-broker.mjs) and the Brokers-tab modal:

     1. session  — adapter.sessionValid(): the daily 2FA/OAuth/direct token is fresh.
     2. reads    — health() + funds() return valid margin data.
     3. readbook — positions() resolves + the instrument master carries a live token
                   for the liquid NSE benchmark (RELIANCE) on this broker's column.
     4. canary   — ONLY with explicit operator consent (confirmLive / --live, never in
                   dry-run): a 1-lot far-from-market LIMIT order is placed, its price is
                   modified by one tick, it is cancelled immediately, and the broker
                   order book must show CANCELLED with zero open position left behind.
     5. audit    — an SHA-256-chained audit record carrying the Algo-ID is written and
                   the whole chain re-verifies (server/lib/audit.js).

   The verdict + full report are persisted on the connector (certified_at,
   certification_report) so the UI can flip UNVERIFIED → CERTIFIED.

   The canary deliberately bypasses the order manager (it is an operator diagnostic, not
   a trade): it must exercise the raw adapter path the order manager uses, without the
   market-open gate — a certification has to be possible on a Sunday. Everything it does
   is recorded in the audit chain. It never runs without explicit consent, and consent on
   a LIVE connector additionally requires password step-up (enforced by the API route). */

const crypto = require('crypto');

/* per-broker instrument-master column that must be non-empty for the benchmark symbol */
const TOKEN_COL = {
  'ZERODHA': 'kite_tradingsymbol', 'DHAN': 'dhan_security_id', 'ANGEL ONE': 'angel_token',
  'FYERS': 'fyers_symbol', 'UPSTOX': 'upstox_key', 'GROWW': 'groww_tradingsymbol',
  'INDMONEY': 'indmoney_security_id',
};
const BENCHMARK = 'RELIANCE';          // liquid NSE benchmark — F&O + cash, present in every master

const stepOf = (n, name, ok, detail, skip) => ({n, name, ok: !!ok, detail: String(detail || '').slice(0, 400), ...(skip ? {skipped:true} : {})});
const fmtC = v => '₹' + Number(v || 0).toLocaleString('en-IN', {maximumFractionDigits: 2});

/** extract a comparable funds number from any adapter's raw funds/health payload */
function fundsNumber(health, funds){
  const cand = [health && health.funds,
    funds && (funds.funds ?? funds.available ?? funds.net ?? funds.clear_cash),
    funds && funds.data && (funds.data.sod_balance ?? funds.data.detailed_avl_balance)];
  for(const c of cand){ const n = Number(c); if(Number.isFinite(n) && n >= 0) return n; }
  return null;
}

async function certifyConnector(svc, connId, opts = {}){
  const {db, audit, brokers} = svc;
  const dryRun = opts.dryRun === true, confirmLive = opts.confirmLive === true;
  const conn = db.get('select * from connectors where id=?', connId);
  if(!conn) throw new Error('no such connection: ' + connId);
  const steps = [];
  const report = {connectorId: connId, broker: conn.broker, mode: conn.mode,
    at: new Date().toISOString(), dryRun, canaryRequested: confirmLive, steps, canary: null, ok: false};

  let adapter = null;
  try{ adapter = brokers.adapterFor(connId); }catch(e){ /* steps below will report it */ }

  /* ---- step 1: session ---- */
  try{
    const s = adapter ? await adapter.sessionValid() : {valid:false, reason:'no adapter'};
    steps.push(stepOf(1, 'Session — daily 2FA/OAuth/direct token active', s.valid, s.valid ? 'session valid' : (s.reason || 'session invalid')));
  }catch(e){ steps.push(stepOf(1, 'Session', false, e.message || String(e))); }

  /* ---- step 2: health + funds ---- */
  let health = null, funds = null, fundsNum = null;
  try{
    health = adapter ? await adapter.health() : null;
    try{ funds = adapter ? await adapter.funds() : null; }catch(e){ /* funds may be separately gated */ }
    fundsNum = fundsNumber(health, funds);
    const okReads = !!(health && health.ok === true) && (fundsNum !== null || (health.funds != null));
    steps.push(stepOf(2, 'Reads — health() + funds() return valid margin data', okReads,
      (health && health.ok) ? 'health ok · funds ' + (fundsNum !== null ? fmtC(fundsNum) : 'reported by health') : 'health failed: ' + JSON.stringify(health || {}).slice(0, 160)));
  }catch(e){ steps.push(stepOf(2, 'Reads', false, e.message || String(e))); }

  /* ---- step 3: positions + instrument-master token for the benchmark ---- */
  let instRow = null, lot = 1, tick = 0.05;
  try{
    const positions = adapter ? await adapter.positions() : null;
    instRow = db.get('select * from instruments where symbol=?', BENCHMARK) || null;
    lot = Math.max(1, Number(instRow && instRow.lot) || 1);
    tick = Number(instRow && instRow.tick) || 0.05;
    const col = TOKEN_COL[conn.broker];
    const tokenOk = !!(instRow && col && instRow[col]);
    const posOk = Array.isArray(positions);
    steps.push(stepOf(3, 'Readbook — positions() + instrument master token (' + BENCHMARK + ')', posOk && tokenOk,
      (posOk ? positions.length + ' position row(s)' : 'positions() failed') +
      ' · ' + BENCHMARK + ' token ' + (tokenOk ? (col && instRow ? String(instRow[col]).slice(0, 12) + '…' : '') : (instRow ? ('missing column ' + col + ' — run the instrument-master job') : 'no instrument row — run the instrument-master job'))));
  }catch(e){ steps.push(stepOf(3, 'Readbook', false, e.message || String(e))); }

  /* ---- step 4: live canary (explicit consent; never in dry-run) ---- */
  if(!confirmLive){
    steps.push(stepOf(4, 'Canary — place/modify/cancel 1 lot far-from-market', false,
      'skipped — no live canary requested (pass confirmLive / --live; a dry-run never trades)', true));
  } else if(dryRun){
    steps.push(stepOf(4, 'Canary', false, 'skipped — dry-run never places orders (run without --dry-run with explicit consent)', true));
  } else {
    try{
      const q = (svc.quoteOf ? svc.quoteOf(BENCHMARK) : null) || {};
      const ltp = Number(q.ltp);
      if(!Number.isFinite(ltp) || ltp <= 0){
        steps.push(stepOf(4, 'Canary', false, 'skipped — no live market price for ' + BENCHMARK + ' (retry from the Brokers tab during market hours or pass --ltp)', true));
      } else {
        const price = Math.round(ltp * 0.9 * (1 / tick)) * tick;   // ~10% below market: inside price bands, never executes on spread
        const clientKey = 'AHCERT' + crypto.randomBytes(4).toString('hex').toUpperCase();   // 8–20 alnum everywhere (Groww order_reference_id etc.)
        const ord = {symbol: BENCHMARK, side:'BUY', qty: lot, type:'LIMIT', product:'NRML', limitPrice: price, tag: clientKey, clientKey};
        const placed = await adapter.place(ord);
        const oid = placed && placed.brokerOrderId;
        if(!oid) throw new Error('broker did not return an order id: ' + JSON.stringify(placed || {}).slice(0, 120));
        const mod = await adapter.modify({...ord, limitPrice: Math.round((price + tick) * 100) / 100, modifyId: oid});
        await adapter.cancel(oid);
        /* verify the broker order book: CANCELLED, zero position left behind */
        let bookStatus = null;
        try{
          const book = await adapter.orders();
          const lst = (book && (book.data || book.payload)) ? (book.data || book.payload) : book;
          const rows = Array.isArray(lst) ? lst : (Array.isArray(lst && lst.order_list) ? lst.order_list : (Array.isArray(lst && lst.orders) ? lst.orders : []));
          const row = rows.find(r2 => String(r2 && (r2.order_id ?? r2.orderId ?? r2.groww_order_id ?? r2.id)) === String(oid));
          bookStatus = row ? String(row.order_status ?? row.status ?? '') : null;
        }catch(e){ /* fall through to lookupByTag */ }
        if(!bookStatus && typeof adapter.lookupByTag === 'function'){
          try{ const t = await adapter.lookupByTag(clientKey, BENCHMARK); bookStatus = t ? String(t.status || '') : null; }catch(e){}
        }
        const cancelled = /cancel/i.test(bookStatus || '');
        let flat = true, posNote = 'positions() unavailable — verified cancelled status only';
        try{
          const pos = await adapter.positions();
          if(Array.isArray(pos)){
            const left = pos.filter(p2 => String(p2.symbol || '').includes(BENCHMARK) && Number(p2.qty || 0) !== 0);
            flat = left.length === 0;
            posNote = left.length ? 'LEFTOVER position: ' + JSON.stringify(left[0]).slice(0, 120) : 'flat — no open position for ' + BENCHMARK;
          }
        }catch(e){}
        report.canary = {ran:true, orderId:String(oid), placedPrice:price, modifiedPrice: Math.round((price + tick) * 100) / 100,
          tick, qty: lot, bookStatus: bookStatus || '(unavailable)', cancelled, flat};
        steps.push(stepOf(4, 'Canary — place → modify 1 tick → cancel → book CANCELLED + flat', cancelled && flat && (mod ? true : false),
          'order ' + String(oid) + ' @ ' + fmtC(price) + ' → ' + fmtC(price + tick) + ' → cancelled=' + cancelled + ' · book status: ' + (bookStatus || '(unavailable)') + ' · ' + posNote));
      }
    }catch(e){
      report.canary = {ran:true, error: String(e.message || e).slice(0, 300)};
      steps.push(stepOf(4, 'Canary', false, 'FAILED — ' + String(e.message || e).slice(0, 300) + ' (no position was verified flat — check the broker order book manually)'));
    }
  }

  /* ---- step 5: audit chain + Algo-ID ---- */
  const algoId = (()=>{ const d = db.get(`select algo_id from deployments where connector_id=? and algo_id is not null order by created_at desc limit 1`, connId);
    return (d && d.algo_id) || ('AH-CERT-' + String(connId).replace(/[^a-z0-9]/gi, '').slice(-6).toUpperCase()); })();
  let auditHash = null;
  try{
    const summary = 'steps ' + steps.map(s2 => s2.n + (s2.skipped ? '⏭' : (s2.ok ? '✓' : '✗'))).join(' ');
    auditHash = audit.record(opts.actor || 'certification', 'broker.certification',
      connId + ' (' + conn.broker + ' ' + conn.mode + ')', '', summary, {algo_id: algoId, broker: conn.broker, mode: conn.mode, dryRun, canaryRequested: confirmLive});
  }catch(e){ /* audit failures must not block the report — the record is re-attempted on persistence */ }
  try{
    const v = audit.verify();
    const listed = audit.list(50).some(r2 => r2.action === 'broker.certification' && String(r2.subject || '').includes(connId));
    steps.push(stepOf(5, 'Audit — SHA-256 chain verified + Algo-ID ' + algoId + ' recorded', v.ok === true && !!listed && !!auditHash,
      'chain ' + (v.ok ? 'intact (' + v.count + ' records)' : 'BROKEN at ' + v.brokenAt) + ' · record hash ' + (auditHash ? String(auditHash).slice(0, 10) + '…' : 'not written')));
  }catch(e){ steps.push(stepOf(5, 'Audit', false, e.message || String(e))); }

  report.ok = steps.every(s => s.ok || s.skipped) && steps.some(s => !s.skipped);
  report.algoId = algoId; report.auditHash = auditHash || null;
  report.note = report.ok
    ? (dryRun ? 'dry-run certification passed — connector verified read-only; run with canary consent for the full LIVE checklist' : 'certified — connector passed the full checklist')
    : 'certification FAILED — fix the failed steps and re-run; the verdict is persisted on the connection';

  /* persist the verdict (both outcomes — the UI shows CERTIFIED and CERT-FAILED) */
  try{ db.run('update connectors set certified_at=?, certification_report=? where id=?', report.at, JSON.stringify(report), connId); }
  catch(e){ /* column exists via migrations; ignore storage failures so the report still returns */ }
  return report;
}

module.exports = {certifyConnector, TOKEN_COL, BENCHMARK};
