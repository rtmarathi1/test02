'use strict';
/* Orders & Trades — state machine table + timeline drawer + risk-checked ticket */
import { $, $$, esc, fmtN, fmtINR, fmtC, fmtPx, fmtP, ic, S, api, toast, openModal, closeModal, drawer, banner, ctx, stepUpThen, refreshBell } from '../lib/state.js';

export let ORD={tab:'orders', status:'ALL', _t:null};
async function scrOrders(){
  const r = await api('GET','/orders');
  const all = r.body.orders||[];
  const today = (new Date()).toISOString().slice(0,10);
  const todays = all.filter(o=>(o.created_at||'').slice(0,10)===today);
  const cnt = st => st==='ALL'? all.length : all.filter(o=>o.status===st).length;
  const filled = cnt('FILLED'), rejected = cnt('REJECTED')+cnt('FAILED'), openN = all.filter(o=>['OPEN','PARTIALLY_FILLED','SUBMITTED'].includes(o.status)).length;
  const terminal = filled + cnt('CANCELLED') + rejected;
  const fillRate = terminal? Math.round(filled/terminal*100) : null;
  const list = ORD.status==='ALL'? all : all.filter(o=>o.status===ORD.status);
  return '<div class="pagehead"><div><h1>Orders & Trades</h1><div class="sub">Full state machine per order with append-only events. Rejections show what the system did about them. Filtering is client-side — tab switches are instant.</div></div><div class="actions"><button class="btn pri" data-x="ticket">'+ic.zap+' New order</button></div></div>'+
  '<div class="acct mb14">'+
  '<div class="acell"><div class="al">Orders</div><div class="av">'+all.length+'</div><div class="as">'+todays.length+' placed today</div></div>'+
  '<div class="acell"><div class="al">Open now</div><div class="av '+(openN?'warn':'')+'">'+openN+'</div><div class="as">working at the broker</div></div>'+
  '<div class="acell"><div class="al">Filled</div><div class="av up">'+filled+'</div><div class="as">'+(fillRate==null?'no terminal orders yet':fillRate+'% fill rate')+'</div></div>'+
  '<div class="acell"><div class="al">Rejected</div><div class="av '+(rejected?'dn':'')+'">'+rejected+'</div><div class="as">each one investigated via Timeline</div></div>'+
  '<div class="acell"><div class="al">Unknown</div><div class="av '+(cnt('UNKNOWN')?'warn':'')+'">'+cnt('UNKNOWN')+'</div><div class="as">resolution job + lookupByTag — never blind-retried</div></div></div>'+
  '<div class="flex mb14 wrap"><div class="seg">'+['ALL','OPEN','FILLED','PARTIALLY_FILLED','REJECTED','CANCELLED','UNKNOWN','FAILED'].map(s=>'<button class="'+(ORD.status===s?'active':'')+'" data-x="ord-status" data-s="'+s+'">'+s.replace('PARTIALLY_FILLED','PARTIAL')+(s!=='ALL'&&cnt(s)? ' ('+cnt(s)+')':'')+'</button>').join('')+'</div></div>'+
  '<div class="card pad0"><div class="sx"><table class="t"><thead><tr><th>Time</th><th>Client key</th><th>Symbol</th><th>Side</th><th>Type</th><th>Product</th><th class="n">Qty</th><th class="n">Avg</th><th>Status</th><th>Tag</th><th></th></tr></thead><tbody>'+
  (list.map(o=>'<tr><td class="mono xs">'+esc((o.created_at||'').slice(11,19))+'</td><td class="mono xs">'+o.client_key+'</td><td class="b">'+esc(o.symbol)+'</td><td class="'+(o.side==='BUY'?'up':'dn')+' b">'+o.side+'</td><td class="sm">'+esc(o.type||'MARKET')+(o.limit_price?' '+fmtPx(o.limit_price):'')+'</td><td class="sm">'+esc(o.product||'')+'</td><td class="n">'+o.qty+'</td><td class="n">'+fmtPx(o.avg)+'</td><td><span class="chip '+(o.status==='FILLED'?'ok':o.status==='REJECTED'||o.status==='FAILED'?'err':o.status==='UNKNOWN'?'warn':'info')+'"><span class="d"></span>'+o.status+'</span></td><td class="mono xs dim">'+esc(o.tag||'')+'</td><td><button class="btn xs" data-x="ord-detail" data-id="'+o.id+'">Timeline</button></td></tr>').join('') || '<tr><td colspan="11" class="dim">No orders with this status</td></tr>')+
  '</tbody></table></div></div>';
}
async function orderDrawer(id){
  const r = await api('GET','/orders/'+id);
  const o = r.body.order, evs = r.body.events||[];
  drawer('<div class="dhead"><div><h2 class="b mono">'+esc(o.client_key)+'</h2><div class="xs dim">'+esc(o.symbol)+' '+o.side+' '+o.qty+' · '+esc(o.type)+' · '+esc(o.product)+'</div></div><button class="btn xs" style="margin-left:auto" data-x="close-ovl">✕</button></div>'+
  '<div class="dbody"><div class="flex mb14"><span class="chip '+(o.status==='FILLED'?'ok':o.status==='REJECTED'||o.status==='FAILED'?'err':'info')+'"><span class="d"></span>'+o.status+'</span>'+(o.reject_reason?'<span class="chip err">'+esc(o.reject_reason)+'</span>':'')+'</div>'+
  '<div class="tline">'+evs.map(e=>'<div class="tlevent '+(e.event==='REJECTED'||e.event==='FAILED'?'err':e.event==='FILLED'?'ok':'')+'"><span class="tt mono">'+esc((e.ts||'').slice(11,19))+'</span> <b class="sm">'+esc(e.event)+'</b>'+(e.info?'<div class="sm tx1">'+esc(e.info)+'</div>':'')+(e.raw?'<div class="rawbox">'+esc(e.raw)+'</div>':'')+'</div>').join('')+'</div>'+
  (['OPEN','PARTIALLY_FILLED','SUBMITTED'].includes(o.status)? '<button class="btn dng mt14" data-x="ord-cancel" data-id="'+o.id+'">Cancel order</button>':'')+'</div>');
}

async function ticketModal(side){
  const inst = S.instruments.find(i=>i.symbol===(window.CH&&window.CH.sym)) || S.instruments[0] || {symbol:'NIFTY', lot:1};
  const active = S.brokers.filter(b=>b.status==='ACTIVE');
  openModal('<div class="mhead">'+ic.zap+'<h2>Order ticket — risk-checked</h2></div><div class="mbody">'+
  '<div class="frow"><div><label class="lbl2">Symbol</label><select class="sel" id="tksym">'+S.instruments.filter(i=>i.kind!=='volatility').map(i=>'<option'+(i.symbol===inst.symbol?' selected':'')+'>'+esc(i.symbol)+'</option>').join('')+'</select></div>'+
  '<div><label class="lbl2">Connector</label><select class="sel" id="tkconn">'+active.map(b=>'<option value="'+b.id+'">'+esc(b.broker)+' ('+esc(b.status)+')</option>').join('')+'</select></div></div>'+
  (active.length? '' : '<div class="banner amber mt8"><span>'+ic.warn+'</span><div class="bd"><b>No ACTIVE connector</b><div class="sub">Orders route through a connector with a live broker session — complete the daily authorization on the Brokers tab first.</div></div></div>')+
  '<div class="frow mt8"><div><label class="lbl2">Side</label><select class="sel" id="tkside">'+(side ? '<option'+(side==='BUY'?' selected':'')+'>BUY</option><option'+(side==='SELL'?' selected':'')+'>SELL</option>' : '<option>BUY</option><option>SELL</option>')+'</select></div><div><label class="lbl2">Qty (whole lots)</label><input class="inp mono" id="tkqty" value="'+inst.lot+'"></div><div><label class="lbl2">Type</label><select class="sel" id="tktype"><option>MARKET</option><option>LIMIT</option></select></div><div><label class="lbl2">Product</label><select class="sel" id="tkprod"><option>MIS</option><option>NRML</option><option>CNC</option></select></div></div>'+
  '<div class="xs dim mt8">Every connector trades LIVE (real brokers only) — placing an order requires password confirmation.</div>'+
  '<div id="tkout" class="mt14"></div></div><div class="mfoot"><button class="btn" data-x="close-ovl">Cancel</button><button class="btn" data-x="res-options" title="Options chain + multi-leg baskets">Options &amp; baskets</button><button class="btn pri" id="tkgo">Place order</button></div>');
  const submit = async cap=>{
    const r = await api('POST','/orders',{symbol:$('#tksym').value, side:$('#tkside').value, qty:+$('#tkqty').value, type:$('#tktype').value, product:$('#tkprod').value, connectorId:$('#tkconn').value, stepUpCap:cap});
    const o = r.body&&r.body.order;
    if(!o){ $('#tkout').innerHTML = banner('red','Order failed', esc((r.body&&r.body.error)||'')); return; }
    const checks = (o.checks||[]).map(c=>'<div class="rc '+(c.pass?'pass':'fail')+'"><span class="st">'+(c.pass?'✓':'✕')+'</span>'+esc(c.name)+' <span class="dim">· '+esc(c.detail||'')+'</span></div>').join('');
    $('#tkout').innerHTML = '<div class="card" style="background:var(--bg1)"><b class="sm">Status: '+esc(o.status)+'</b>'+(o.avg?'<div class="sm">fill '+fmtPx(o.avg)+' (real feed price)</div>':'')+(o.reject_reason?'<div class="sm dn">reject: '+esc(o.reject_reason)+'</div>':'')+'<div class="riskchecks mt8">'+checks+'</div></div>';
    toast(o.status==='FILLED'?'ok':o.status==='REJECTED'?'err':'info','Order '+o.status, o.symbol+' '+o.side+' '+o.qty);
    refreshBell(); if(S.route==='orders'||S.route==='cc') ctx.safeRender();
  };
  $('#tkgo').onclick = ()=>{
    if(!$('#tkconn').value){ $('#tkout').innerHTML = banner('red','No connector selected','complete the broker authorization first — the ticket routes orders through a LIVE session.'); return; }
    /* all connectors are LIVE → the API demands password step-up before any order.
       The confirm runs inline (the generic stepUpThen overlay would replace this
       modal and the entered values would be lost). */
    $('#tkout').innerHTML = '<div class="field"><label class="lbl2">Confirm your password — place a LIVE order</label>'+
      '<input class="inp" id="tk-pass" type="password" autocomplete="off" placeholder="your AlgoHub password" style="margin-top:6px"></div>'+
      '<div class="flex mt8" style="gap:8px"><button class="btn pri" id="tk-go2">Confirm & place</button><button class="btn" id="tk-cancel2">Cancel</button></div>';
    const go = async ()=>{
      const r = await api('POST','/auth/stepup',{password:($('#tk-pass')||{value:''}).value}).catch(e=>({body:{error:e.message}}));
      if(!(r.body && r.body.cap)){ $('#tkout').innerHTML = banner('red','Not confirmed', esc((r.body&&r.body.error)||'password check failed')); return; }
      submit(r.body.cap);
    };
    const kp = $('#tk-pass'); if(kp){ kp.onkeydown = e=>{ if(e.key==='Enter') go(); }; kp.focus(); }
    $('#tk-go2').onclick = go;
    $('#tk-cancel2').onclick = ()=>{ $('#tkout').innerHTML=''; };
  };
}
window.ticketModal = ticketModal;   // chart legend quick BUY/SELL + dock reuse

/* ---------- module exports ---------- */
export { scrOrders, orderDrawer, ticketModal };
