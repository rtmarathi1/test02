'use strict';
/* Portfolio — positions, fills + the v10 Tax & Slippage Ledger view */
import { $, $$, esc, fmtN, fmtINR, fmtC, fmtPx, fmtP, ic, S, api, toast, banner, ctx } from '../lib/state.js';
import { kpi } from './command.js';

async function scrPortfolio(){
  const [pf, tr] = await Promise.all([api('GET','/portfolio'), api('GET','/trades')]);
  const p = pf.body||{};
  const positions = p.positions||[];
  const intraday = positions.filter(x=>x.product!=='CNC');
  const holdings = positions.filter(x=>x.product==='CNC');
  const openPnl = p.dayPnl||0;
  const equity = (p.funds||0) + openPnl;
  const exposure = p.exposure||0;
  const util = (p.funds||0)>0? Math.min(100, exposure/(p.funds)*100) : 0;
  const trades = (tr.body.trades||[]);
  const fees = trades.reduce((s,t)=>s+(t.fees||0), 0);
  const turnover = trades.reduce((s,t)=>s+(t.qty||0)*(t.price||0), 0);
  const posRow = x=>'<tr><td class="b">'+esc(x.symbol)+'</td><td class="'+(x.side==='LONG'?'up':'dn')+'">'+x.side+'</td><td class="n">'+fmtN(Math.abs(x.qty))+'</td><td class="n">'+fmtPx(x.avg)+'</td><td class="n" data-q="'+esc(x.symbol)+'">'+fmtPx(x.ltp)+'</td><td class="n '+(x.mtm>=0?'up':'dn')+'">'+((x.mtm>=0?'+':'')+fmtINR(x.mtm))+'</td><td>'+(x.stop_price?'<span class="chip ok">SL '+fmtPx(x.stop_price)+'</span>':'<span class="chip err">no stop</span>')+'</td><td><div class="acts">'+(x.stop_price?'':'<button class="btn xs pri" data-x="place-stop" data-id="'+x.id+'">Stop</button>')+'<button class="btn xs" data-x="flatten" data-id="'+x.id+'">Flatten</button></div></td></tr>';
  return '<div class="pagehead"><div><h1>Portfolio</h1><div class="sub">Positions adopted from connector truth; funds configurable in the Risk Center. MTM updates on every tick.</div></div><div class="actions"><button class="btn" data-x="pf-sync-all">'+ic.refresh+' Sync all brokers</button></div></div>'+
  '<div class="acct mb14">'+
  '<div class="acell"><div class="al">Equity</div><div class="av">'+fmtC(equity)+'</div><div class="as">funds '+fmtC(p.funds)+' + open P&L</div></div>'+
  '<div class="acell"><div class="al">Open P&L (MTM)</div><div class="av '+(openPnl>=0?'up':'dn')+'">'+(openPnl>=0?'+':'')+fmtINR(openPnl)+'</div><div class="as">unrealised, marked on ticks</div></div>'+
  '<div class="acell grow"><div class="al">Exposure</div><div class="av">'+fmtC(exposure)+'</div><div class="ubar"><span style="width:'+util.toFixed(1)+'%" class="'+(util>80?'dn':util>50?'warn':'ok')+'"></span></div><div class="as">'+util.toFixed(1)+'% of funds deployed</div></div>'+
  '<div class="acell"><div class="al">Positions</div><div class="av">'+positions.length+'</div><div class="as">'+intraday.length+' intraday · '+holdings.length+' holdings</div></div>'+
  '<div class="acell"><div class="al">Fees paid</div><div class="av">'+fmtINR(fees,2)+'</div><div class="as">turnover '+fmtC(turnover)+'</div></div></div>'+
  '<div class="grid g2 mb14">'+
  '<div class="card pad0"><h3 style="padding:12px 16px 0">Intraday positions <span class="r">'+intraday.length+'</span> <span class="xs dim" style="font-weight:400">MIS / NRML — auto square-off 15:10 IST</span></h3><div class="sx"><table class="t dense"><thead><tr><th>Symbol</th><th>Side</th><th class="n">Qty</th><th class="n">Avg</th><th class="n">LTP</th><th class="n">MTM</th><th>Stop</th><th></th></tr></thead><tbody>'+(intraday.map(posRow).join('')||'<tr><td colspan="8" class="dim">no intraday positions</td></tr>')+'</tbody></table></div></div>'+
  '<div class="card pad0"><h3 style="padding:12px 16px 0">Holdings (CNC) <span class="r">'+holdings.length+'</span> <span class="xs dim" style="font-weight:400">delivery — no intraday square-off</span></h3><div class="sx"><table class="t dense"><thead><tr><th>Symbol</th><th>Side</th><th class="n">Qty</th><th class="n">Avg</th><th class="n">LTP</th><th class="n">MTM</th><th>Stop</th><th></th></tr></thead><tbody>'+(holdings.map(posRow).join('')||'<tr><td colspan="8" class="dim">no holdings</td></tr>')+'</tbody></table></div></div></div>'+
  '<div class="card pad0"><h3 style="padding:12px 16px 0">Trade fills <span class="r">'+trades.length+'</span> <span class="xs dim" style="font-weight:400">charges model per report §9: brokerage + STT + exchange + GST + stamp</span></h3><div class="sx"><table class="t dense"><thead><tr><th>Time</th><th>Symbol</th><th>Side</th><th class="n">Qty</th><th class="n">Price</th><th class="n">Value</th><th class="n">Fees</th></tr></thead><tbody>'+
  (trades.slice(0,30).map(t=>'<tr><td class="mono xs">'+esc((t.ts||'').slice(5,19).replace('T',' '))+'</td><td class="b">'+esc(t.symbol)+'</td><td class="'+(t.side==='BUY'?'up':'dn')+'">'+t.side+'</td><td class="n">'+t.qty+'</td><td class="n">'+fmtPx(t.price)+'</td><td class="n">'+fmtINR((t.qty||0)*(t.price||0))+'</td><td class="n dim">'+fmtINR(t.fees||0,2)+'</td></tr>').join('')||'<tr><td colspan="7" class="dim">no fills yet</td></tr>')+
  '</tbody></table></div></div>'+
  taxLedgerCard();
}

/* ==================== v10: Tax & Slippage Ledger (Portfolio) ==================== */
/* ==================== v10: Tax & Slippage Ledger (Portfolio) ==================== */
const TXL = {from: (new Date(Date.now()-30*86400000)).toISOString().slice(0,10), to: new Date().toISOString().slice(0,10), data:null, busy:false, err:null};
function taxLedgerCard(){
  const d = TXL.data;
  return '<div class="card mt14 pad0"><h3 style="padding:12px 16px 0">Tax &amp; Slippage Ledger <span class="xs dim" style="font-weight:400">— realised P&amp;L · §44AB intraday (speculative) vs F&amp;O (non-speculative) turnover · brokerage / STT / exchange / SEBI / stamp / GST · avg slippage per broker · no PII</span></h3>'+
  '<div class="frow" style="padding:8px 16px"><div><label class="lbl2">From</label><input class="inp mono" type="date" id="txl-from" value="'+esc(TXL.from)+'"></div>'+
  '<div><label class="lbl2">To</label><input class="inp mono" type="date" id="txl-to" value="'+esc(TXL.to)+'"></div>'+
  '<div style="align-self:end"><button class="btn sm pri" id="txl-load">'+(TXL.busy?'<span class="spin"></span>':'Compute ledger')+'</button></div>'+
  '<div style="align-self:end"><button class="btn sm" id="txl-csv">'+ic.dl+' Export CSV</button></div></div>'+
  (TXL.err? '<div class="banner red" style="margin:0 16px 12px"><span>'+ic.err+'</span><div class="bd"><b>Ledger failed</b><div class="sub">'+esc(TXL.err)+'</div></div></div>':'')+
  (d? '<div class="grid g5" style="padding:0 16px 8px">'+
    kpi('Realised P&L', fmtINR(d.totals.realizedPnl,2), 'FIFO over the range', (d.totals.realizedPnl>=0?'var(--up)':'var(--dn)'))+
    kpi('Intraday turnover', fmtC(d.totals.turnoverIntraday), '§43(5) speculative', 'var(--info)')+
    kpi('F&O turnover', fmtC(d.totals.turnoverFno), '§44AB non-speculative', 'var(--acc2)')+
    kpi('Total charges', fmtINR(d.totals.charges,2), 'all heads', 'var(--dn)')+
    kpi('Fills', String(d.totals.fills), d.totals.fills+'' ==='0'? 'no fills in range':'', 'var(--tx)')+'</div>'+
  '<div class="grid g2" style="padding:0 16px 12px">'+
  '<div class="sx"><table class="t dense"><thead><tr><th>Charge head</th><th class="n">Amount</th></tr></thead><tbody>'+
  [['Brokerage', d.totals.brokerage],['STT', d.totals.stt],['Exchange transaction', d.totals.txn],['SEBI turnover fees', d.totals.sebi],['Stamp duty', d.totals.stamp],['GST (18%)', d.totals.gst]].map(r=>'<tr><td>'+r[0]+'</td><td class="n">'+fmtINR(r[1],2)+'</td></tr>').join('')+
  '</tbody></table></div>'+
  '<div class="sx"><table class="t dense"><thead><tr><th>Broker</th><th class="n">Avg slippage (bps)</th><th class="n">Fills</th></tr></thead><tbody>'+
  (Object.keys(d.avgSlippageByBroker||{}).length? Object.entries(d.avgSlippageByBroker).map(([b,s])=>'<tr><td class="b">'+esc(b)+'</td><td class="n">'+(s.avgBps==null?'—':s.avgBps)+'</td><td class="n">'+s.fills+'</td></tr>').join('') : '<tr><td colspan="3" class="dim">no slippage recorded yet — fills from v10 onward carry signal/fill prices</td></tr>')+
  '</tbody></table></div></div>'+
  '<div class="xs dim" style="padding:0 16px 12px">'+esc(d.note||'')+'</div>'
  : '<div class="xs dim" style="padding:0 16px 12px">Pick a date range and compute — the ledger reads your fills, pairs them FIFO and estimates every statutory charge head. PII/KYC fields are structurally excluded.</div>')+
  '</div>';
}
function bindTaxLedger(){
  const bl = $('#txl-load'); if(bl) bl.onclick = loadTaxLedger;
  const bc = $('#txl-csv'); if(bc) bc.onclick = exportTaxCsv;
}
async function loadTaxLedger(){
  TXL.from = $('#txl-from') ? $('#txl-from').value : TXL.from;
  TXL.to = $('#txl-to') ? $('#txl-to').value : TXL.to;
  TXL.busy = true; TXL.err = null;
  const r = await api('GET','/reports/tax-ledger?from='+encodeURIComponent(TXL.from)+'&to='+encodeURIComponent(TXL.to), undefined, {toast:false});
  TXL.busy = false;
  if(r.status===200){ TXL.data = r.body; TXL.err = null; }
  else TXL.err = (r.body&&r.body.error)||'ledger request failed';
  ctx.safeRender();
  bindTaxLedger();
}
async function exportTaxCsv(){
  try{
    const res = await fetch('/api/reports/tax-ledger?from='+encodeURIComponent(TXL.from)+'&to='+encodeURIComponent(TXL.to)+'&format=csv',
      {headers: S.token? {Authorization:'Bearer '+S.token} : {}});
    if(!res.ok){ toast('err','CSV export failed','HTTP '+res.status); return; }
    const text = await res.text();
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], {type:'text/csv'}));
    a.download = 'algohub-tax-ledger-'+TXL.from+'_'+TXL.to+'.csv';
    a.click();
    toast('ok','CSV exported', TXL.from+' → '+TXL.to);
  }catch(e){ toast('err','CSV export failed', String(e.message||e).slice(0,120)); }
}

/* ==================== v11 Task 2: Capital & Net-Delta Allocation panel ==================== */
const PAF = {data:null, busy:false, err:null};
function allocPanel(){
  const d = PAF.data;
  if(PAF.err) return '<div class="banner red mt14"><span>'+ic.err+'</span><div class="bd"><b>Allocator unavailable</b><div class="sub">'+esc(PAF.err)+'</div></div></div>';
  if(!d) return '<div class="card mt14"><h3>Capital &amp; Net-Delta Allocation</h3><div class="xs dim">Loading portfolio guard state…</div></div>';
  const st = d.settings || {};
  const eq = d.equity || {};
  return '<div id="pf-alloc-panel" class="card mt14 pad0"><h3 style="padding:12px 16px 0">Capital &amp; Net-Delta Allocation <span class="xs dim" style="font-weight:400">— per-strategy capital caps · cross-strategy net delta per underlying · trailing equity drawdown guard</span></h3>'+
  '<div class="grid g5" style="padding:8px 16px 0">'+
    kpi('Portfolio equity', fmtC(eq.equity), 'funds + FIFO realized + MTM', (eq.equity>=0?'var(--up)':'var(--dn)'))+
    kpi('Equity peak', fmtC(eq.peak), 'trailing high-water mark', 'var(--acc)')+
    kpi('Off peak', fmtP(-(eq.drawdownPct||0)), 'guard '+(st.drawdownPct||0)+'% — '+(st.breakerActive? 'BREACHED':'armed'), st.breakerActive?'var(--dn)':'var(--info)')+
    kpi('Max net |Δ|', st.maxNetDelta>0? String(st.maxNetDelta):'off', 'cross-strategy cap per underlying', 'var(--acc2)')+
    kpi('Allocations', String((d.allocations||[]).length), 'strategies with capital caps', 'var(--tx)')+'</div>'+
  (st.breakerActive? '<div class="banner red" style="margin:8px 16px 0"><span>'+ic.err+'</span><div class="bd"><b>PORTFOLIO_DD_BREAKER — entries paused</b><div class="sub">'+esc(st.breakerReason||'drawdown beyond the configured guard')+'</div></div><div class="ax"><button class="btn sm" data-x="pf-clear-dd">Clear breaker (audited)</button></div></div>':'')+
  '<div class="grid g2" style="padding:8px 16px 12px">'+
  '<div class="sx"><table class="t dense"><thead><tr><th>Underlying</th><th class="n">Net Δ</th><th class="n">Positions</th><th>Note</th></tr></thead><tbody>'+
    ((d.deltas||[]).length? d.deltas.map(r=>'<tr><td class="b">'+esc(r.underlying)+'</td><td class="n '+((r.delta||0)>=0?'up':'dn')+'">'+(r.delta||0).toFixed(2)+'</td><td class="n">'+(r.positions||0)+'</td><td class="xs dim">'+(r.optionProxy? r.optionProxy+' option position(s) use the ±0.5 proxy — engine Greeks pending':'')+'</td></tr>').join('') : '<tr><td colspan="4" class="dim">no open positions — net delta flat</td></tr>')+
    '</tbody></table></div>'+
  '<div class="sx"><table class="t dense"><thead><tr><th>Strategy</th><th>Algo-ID</th><th class="n">Cap</th><th class="n">Used</th><th class="n">Headroom</th></tr></thead><tbody>'+
    ((d.allocations||[]).length? d.allocations.map(a=>{
      const head = Math.max(0, (a.capitalCap||0) - (a.used||0));
      const pct = a.capitalCap>0? Math.min(100, (a.used||0)/a.capitalCap*100) : 0;
      return '<tr><td class="b sm">'+esc(a.strategy||a.deploymentId.slice(0,10))+'</td><td class="mono xs">'+esc(a.algoId||'—')+'</td>'+
        '<td class="n">'+fmtC(a.capitalCap)+'</td><td class="n '+(pct>90?'dn':'')+'">'+fmtC(a.used)+'</td><td class="n">'+fmtC(head)+(a.capitalCap>0? ' <span class="xs dim">('+pct.toFixed(0)+'%)</span>':'')+'</td></tr>'; }).join('')
      : '<tr><td colspan="5" class="dim">no capital caps set — PUT /api/risk/portfolio {allocation:{deploymentId, capitalCap}} or use the form below</td></tr>')+
    '</tbody></table></div></div>'+
  '<div class="frow" style="padding:0 16px 14px">'+
    '<div><label class="lbl2">Max net |Δ| (0 = off)</label><input class="inp mono" id="pf-delta" value="'+(st.maxNetDelta||0)+'"></div>'+
    '<div><label class="lbl2">Drawdown guard %</label><input class="inp mono" id="pf-dd" value="'+(st.drawdownPct||0)+'"></div>'+
    '<div><label class="lbl2">Deployment</label><select class="sel" id="pf-dep">'+(window.__pfDeps||[]).map(x=>'<option value="'+esc(x.id)+'">'+esc((x.name||x.id))+'</option>').join('')+'</select></div>'+
    '<div><label class="lbl2">Capital cap ₹</label><input class="inp mono" id="pf-cap" value="300000"></div>'+
    '<div style="align-self:end"><button class="btn sm pri" id="pf-save">'+(PAF.busy?'<span class="spin"></span>':'Save guard')+'</button>'+
    '<button class="btn sm" id="pf-addcap">Set allocation</button></div></div>'+
  '<div class="xs dim" style="padding:0 16px 12px">The guard sits in the order path: a strategy past its cap, a cross-strategy net-delta breach, or a drawdown beyond the guard each reject new entries (audited as order.portfolio_rejected). Risk-reducing exits are never blocked.</div></div>';
}
async function loadAllocations(){
  PAF.busy = true; PAF.err = null;
  try{ const dr = await api('GET','/deployments', undefined, {toast:false});
    window.__pfDeps = ((dr.body||{}).deployments||[]).map(d=>({id:d.id, name:(d.strategy||{}).name || d.strategy_id, algoId: d.algo_id}));
  }catch(e){ window.__pfDeps = window.__pfDeps || []; }
  const r = await api('GET','/risk/portfolio', undefined, {toast:false}).catch(e=>({status:0, body:{error:e.message}}));
  PAF.busy = false;
  if(r.status===200) PAF.data = r.body; else PAF.err = (r.body&&r.body.error)||('HTTP '+r.status);
  /* update the panel IN PLACE — calling safeRender from here would re-enter render()
     which calls loadAllocations() again: an infinite render loop */
  const panel = $('#pf-alloc-panel');
  if(panel){ panel.outerHTML = allocPanel(); bindAllocPanel(); }
}
function bindAllocPanel(){
  const save = document.querySelector('#pf-save');
  if(save) save.onclick = async ()=>{
    PAF.busy = true;
    const r = await api('PUT','/risk/portfolio',{maxNetDelta: parseFloat(($('#pf-delta')||{}).value)||0, drawdownPct: parseFloat(($('#pf-dd')||{}).value)||0});
    PAF.busy = false;
    toast(r.status===200?'ok':'err','Portfolio guard', r.status===200? 'saved (audited)' : ((r.body&&r.body.error)||'failed'));
    loadAllocations();
  };
  const addcap = document.querySelector('#pf-addcap');
  if(addcap) addcap.onclick = async ()=>{
    const dep = ($('#pf-dep')||{}).value; const cap = parseFloat(($('#pf-cap')||{}).value)||0;
    if(!dep){ toast('warn','No deployment','create a deployment first'); return; }
    const r = await api('PUT','/risk/portfolio',{allocation:{deploymentId: dep, capitalCap: cap}});
    toast(r.status===200?'ok':'err','Capital allocation', r.status===200? 'cap ₹'+fmtC(cap)+' saved' : ((r.body&&r.body.error)||'failed'));
    loadAllocations();
  };
  const clearBtn = document.querySelector('[data-x="pf-clear-dd"]');
  if(clearBtn) clearBtn.onclick = async ()=>{
    const r = await api('PUT','/risk/portfolio',{action:'clear-breaker'});
    toast(r.status===200?'ok':'err','Breaker', r.status===200? 'PORTFOLIO_DD_BREAKER cleared (audited)' : ((r.body&&r.body.error)||'failed'));
    loadAllocations();
  };
}
export { loadAllocations, bindAllocPanel, allocPanel, PAF };

/* ---------- module exports ---------- */
export { scrPortfolio, taxLedgerCard, bindTaxLedger, loadTaxLedger, exportTaxCsv };
