'use strict';
/* Command Center (v11: + Pre-Market Ops Readiness card) + market chips */
import { $, $$, esc, fmtN, fmtINR, fmtC, fmtPx, fmtP, ic, S, api, banner, killBanner, ctx, wsOk } from '../lib/state.js';

/* ---------- screen: command center ---------- */
async function scrCC(){
  const [pf, rk, al, dp, ords] = await Promise.all([api('GET','/portfolio'), api('GET','/risk'), api('GET','/alerts'), api('GET','/deployments'), api('GET','/orders')]);
  const p = pf.body||{}; const positions = p.positions||[];
  const naked = positions.filter(x=>x.product!=='CNC' && !x.stop_price);
  const deps = (dp.body.deployments||[]);
  const running = deps.filter(d=>d.state==='RUNNING').length;
  const allOrders = (ords.body.orders||[]);
  const openOrders = allOrders.filter(o=>['OPEN','PARTIALLY_FILLED','SUBMITTED'].includes(o.status)).length;
  const openPnl = p.dayPnl||0;
  const equity = (p.funds||0) + openPnl;
  const exposure = p.exposure||0;
  const avail = Math.max(0, (p.funds||0) - exposure);
  const util = (p.funds||0)>0? Math.min(100, exposure/(p.funds)*100) : 0;
  const breakers = (rk.body.breakers||[]);
  const trig = breakers.filter(b=>b.state==='TRIGGERED').length;
  const mkts = ['NIFTY','BANKNIFTY','INDIA VIX','RELIANCE','HDFCBANK'];
  return '<div class="pagehead"><div><h1>Command Center</h1><div class="sub">Account, market, positions, risk and connection health across every connected broker — live from the server.</div></div>'+
  '<div class="actions"><button class="btn" data-x="conn-health-all">'+ic.refresh+' Test all (parallel)</button><button class="btn" data-go="deployments">Deployments</button><button class="btn pri" data-x="ticket">'+ic.zap+' Order ticket</button></div></div>'+
  killBanner(rk.body.kill)+
  (naked.length? banner('red','Position without a stop — act now', naked.map(x=>x.symbol+' '+Math.abs(x.qty)+' ('+x.product+')').join(', ')+' — policy: place a stop immediately or flatten.',
    naked.map(x=>'<button class="btn sm pri" data-x="place-stop" data-id="'+x.id+'">Stop '+esc(x.symbol)+'</button><button class="btn sm dng" data-x="flatten" data-id="'+x.id+'">Flatten</button>').join('')) : '')+
  /* ---- account strip ---- */
  '<div class="acct mb14"><div class="acell"><div class="al">Equity</div><div class="av">'+fmtC(equity)+'</div><div class="as">funds '+fmtC(p.funds)+' + open P&L</div></div>'+
  '<div class="acell"><div class="al">Open P&L (MTM)</div><div class="av '+(openPnl>=0?'up':'dn')+'">'+(openPnl>=0?'+':'')+fmtINR(openPnl)+'</div><div class="as">'+(equity>0? fmtP(openPnl/(equity-openPnl||1)*100):'0.00%')+' of deployed funds · unrealised</div></div>'+
  '<div class="acell grow"><div class="al">Exposure <span class="as" style="display:inline">intraday, non-CNC</span></div><div class="av">'+fmtC(exposure)+'</div><div class="ubar"><span style="width:'+util.toFixed(1)+'%" class="'+(util>80?'dn':util>50?'warn':'ok')+'"></span></div><div class="as">'+util.toFixed(1)+'% of funds deployed · available '+fmtC(avail)+'</div></div>'+
  '<div class="acell"><div class="al">Breakers</div><div class="av '+(trig?'dn':'up')+'">'+trig+' <span class="as" style="display:inline">/ '+breakers.length+' triggered</span></div><div class="as">'+(rk.body.kill && rk.body.kill.active? '<span class="dn b">KILL SWITCH ACTIVE</span>':'kill switch armed (Risk Center)')+'</div></div></div>'+
  /* ---- market strip ---- */
  '<div class="mktrow mb14">'+mkts.map(s=>{
    const inst = S.instruments.find(i=>i.symbol===s) || {lot:1, kind:''};
    return '<div class="mktcard" data-x="cc-chart" data-s="'+esc(s)+'"><div class="mh"><span class="msym">'+esc(s)+'</span><span class="xs dim">'+esc(inst.kind||'')+'</span></div>'+
    '<div class="mltp" data-q="'+esc(s)+'">—</div><div class="spark" id="spark-'+esc(s)+'"></div><div class="xs dim">lot '+inst.lot+' · click to chart</div></div>';}).join('')+'</div>'+
  /* ---- main grid ---- */
  '<div class="grid g23 mb14">'+
  '<div class="col"><div class="card pad0"><h3 style="padding:12px 16px 0">Positions <span class="r">'+positions.length+'</span> <span class="xs dim" style="font-weight:400">broker truth adopted locally · MTM live</span></h3><div class="sx"><table class="t dense"><thead><tr><th>Symbol</th><th>Product</th><th>Side</th><th class="n">Qty</th><th class="n">Avg</th><th class="n">LTP</th><th class="n">MTM</th><th>Stop</th><th></th></tr></thead><tbody>'+
  (positions.length? positions.map(x=>'<tr><td class="b">'+esc(x.symbol)+'</td><td>'+esc(x.product)+'</td><td class="'+(x.side==='LONG'?'up':'dn')+'">'+x.side+'</td><td class="n">'+fmtN(Math.abs(x.qty))+'</td><td class="n">'+fmtPx(x.avg)+'</td><td class="n" data-q="'+esc(x.symbol)+'">'+fmtPx(x.ltp)+'</td><td class="n"><span class="'+((x.mtm||0)>=0?'up':'dn')+'">'+((x.mtm||0)>=0?'+':'')+fmtINR(x.mtm)+'</span></td><td>'+(x.stop_price? '<span class="chip ok">SL '+fmtPx(x.stop_price)+'</span>': x.product==='CNC'? '<span class="chip">holding</span>':'<span class="chip err">NO STOP</span>')+'</td><td><div class="acts">'+(x.stop_price?'':'<button class="btn xs pri" data-x="place-stop" data-id="'+x.id+'">Stop</button>')+'<button class="btn xs" data-x="flatten" data-id="'+x.id+'">Flatten</button></div></td></tr>').join('') : '<tr><td colspan="9" class="dim">No open positions — the book is flat</td></tr>')+
  '</tbody></table></div></div>'+
  '<div class="card pad0"><h3 style="padding:12px 16px 0">Recent orders <span class="r">'+openOrders+' open</span></h3><div class="sx"><table class="t dense"><thead><tr><th>Time</th><th>Symbol</th><th>Side</th><th class="n">Qty</th><th class="n">Avg</th><th>Status</th><th></th></tr></thead><tbody>'+
  (allOrders.slice(0,6).map(o=>'<tr><td class="mono xs">'+esc((o.created_at||'').slice(11,19))+'</td><td class="b">'+esc(o.symbol)+'</td><td class="'+(o.side==='BUY'?'up':'dn')+'">'+o.side+'</td><td class="n">'+o.qty+'</td><td class="n">'+fmtPx(o.avg)+'</td><td><span class="chip '+(o.status==='FILLED'?'ok':o.status==='REJECTED'||o.status==='FAILED'?'err':o.status==='UNKNOWN'?'warn':'info')+'"><span class="d"></span>'+o.status+'</span></td><td><button class="btn xs" data-go="orders">All</button></td></tr>').join('') || '<tr><td colspan="7" class="dim">No orders yet today</td></tr>')+
  '</tbody></table></div></div></div>'+
  '<div class="col"><div class="card"><h3>System health</h3>'+
  '<div class="kv"><span class="k">Engine (research + broker gateway)</span><span class="v '+(S.health&&S.health.engine?'up':'dn')+'">'+(S.health==null?'checking…':(S.health.engine?'RUNNING':'OFFLINE'))+'</span></div>'+
  '<div class="kv"><span class="k">Feed</span><span class="v '+(S.feed.stale?'warn':'up')+'">'+esc((S.feed.provider||'yahoo').toUpperCase())+' · '+(S.feed.stale?'STALE':'live')+'</span></div>'+
  '<div class="kv"><span class="k">Stream (WebSocket)</span><span class="v '+(wsOk?'up':'dn')+'">'+(wsOk?'connected':'reconnecting…')+'</span></div>'+
  '<div class="kv"><span class="k">Broker connections</span><span class="v">'+(S.brokers||[]).filter(b=>b.status==='ACTIVE').length+' active / '+(S.brokers||[]).length+' total</span></div>'+
  '<div class="kv"><span class="k">Algo deployments</span><span class="v">'+running+' running / '+deps.length+'</span></div>'+
  '<button class="btn sm mt8" data-go="brokers">Manage connections</button></div>'+
  '<div class="card"><h3>Latest alerts</h3><div class="hr-list">'+ ((al.body.alerts||[]).slice(0,5).map(a=>'<div class="flex" style="align-items:flex-start"><span style="color:'+(a.severity==='CRITICAL'||a.severity==='ERR'?'var(--dn)':a.severity==='WARN'?'var(--warn)':'var(--up)')+';display:flex">'+ic.ok+'</span><div class="grow"><div class="b sm">'+esc(a.title)+'</div><div class="xs dim">'+esc((a.body||'').slice(0,110))+'</div></div></div>').join('') || '<div class="xs dim">No alerts yet</div>')+'</div><button class="btn sm mt8" data-go="alerts">All alerts</button></div>'+
  premarketCard()+
  '<div class="card pad0"><h3 style="padding:12px 16px 0">Deployments</h3><div class="sx"><table class="t dense"><thead><tr><th>Strategy</th><th>Mode</th><th>State</th><th class="n">Capital</th></tr></thead><tbody>'+
  (deps.map(d=>'<tr><td class="b">'+esc((d.strategy||{}).name||d.strategy_id)+'</td><td>'+modeChip(d.mode)+'</td><td>'+stateChip(d.state)+'</td><td class="n">'+fmtC(d.capital)+'</td></tr>').join('') || '<tr><td colspan="4" class="dim">No deployments — create one from the Deployments screen</td></tr>')+
  '</tbody></table></div><div style="padding:10px 16px"><button class="btn sm" data-go="deployments">Manage</button></div></div></div></div>';
}
/* today's 1m closes → inline SVG sparkline per market card (best effort, cached bars) */
async function ccSparkline(){
  const syms=['NIFTY','BANKNIFTY','INDIA VIX','RELIANCE','HDFCBANK'];
  await Promise.all(syms.map(async s=>{
    const el=$('#spark-'+CSS.escape(s)); if(!el) return;
    try{
      const r=await api('GET','/market/bars/'+encodeURIComponent(s)+'?range=1d&interval=1m',undefined,{toast:false});
      const bars=((r.body||{}).bars||[]); if(bars.length<10){ el.innerHTML=''; return; }
      const step=Math.max(1, Math.floor(bars.length/60));
      const closes=bars.filter((_,i)=>i%step===0).map(b=>b.c);
      const q=S.quotes[s]; if(q&&q.ltp) closes.push(q.ltp);
      const hi=Math.max(...closes), lo=Math.min(...closes);
      const pts=closes.map((c,i)=>((i/(closes.length-1))*100).toFixed(1)+','+((26-((c-lo)/((hi-lo)||1))*24)+1).toFixed(1)).join(' ');
      const up=closes[closes.length-1]>=closes[0];
      el.innerHTML='<svg viewBox="0 0 100 28" preserveAspectRatio="none" style="width:100%;height:34px"><polyline points="'+pts+'" fill="none" stroke="var(--'+(up?'up':'dn')+')" stroke-width="1.6" vector-effect="non-scaling-stroke"/></svg>';
    }catch(e){ el.innerHTML=''; }
  }));
}function kpi(l, v, s, c){ return '<div class="kpi" style="--kc:'+c+'"><div class="l">'+l+'</div><div class="v">'+v+'</div><div class="s">'+s+'</div></div>'; }
function modeChip(m){ return '<span class="chip '+(m==='LIVE'?'err':m==='MANUAL'?'warn':'info')+'"><span class="d"></span>'+esc(m)+'</span>'; }
function stateChip(st){ return '<span class="chip '+(st==='RUNNING'?'ok':st==='PAUSED'?'warn':'err')+'"><span class="d"></span>'+esc(st)+'</span>'; }

/* ==================== v11 Task 3: Pre-Market Ops Readiness card ==================== */
const PREM = {data:null, busy:false, err:null};
function premarketDot(status){
  return '<span class="chip '+(status==='green'?'ok':status==='red'?'err':'warn')+'"><span class="d"></span>'+status.toUpperCase()+'</span>';
}
function premarketCard(){
  const d = PREM.data;
  return '<div class="card pad0 mb14" id="premarket-card"><h3 style="padding:12px 16px 0">Pre-Market Ops Readiness <span class="xs dim" style="font-weight:400">— env guard · WAL · egress IP · daily tokens · certification · audit chain · tick stream</span>'+
  '<span style="margin-left:auto">'+(d? '<span class="chip '+(d.verdict==='READY'?'ok':d.verdict==='NOT READY'?'err':'warn')+'"><span class="d"></span>'+esc(d.verdict)+' · '+d.counts.green+'/'+d.counts.total+' green</span>' : '')+'</span></h3>'+
  '<div class="frow" style="padding:8px 16px 0"><div style="align-self:end"><button class="btn sm pri" id="prem-refresh">'+(PREM.busy?'<span class="spin"></span> Re-checking…':'Run pre-market check')+'</button></div>'+
  '<div style="align-self:end"><button class="btn sm" id="prem-open-ops">Ops console</button></div>'+
  (d? '<div class="xs dim" style="align-self:end">checked '+esc((d.generatedAt||'').slice(11,19))+' UTC · feed '+esc(d.feedSource||'—')+(d.egressIp? ' · egress '+esc(d.egressIp):'')+'</div>':'')+'</div>'+
  (PREM.err? '<div class="banner red" style="margin:8px 16px 12px"><span>'+ic.err+'</span><div class="bd"><b>Check failed</b><div class="sub">'+esc(PREM.err)+'</div></div></div>':'')+
  (d? '<div class="sx" style="max-height:320px"><table class="t dense"><thead><tr><th style="width:38px"></th><th>Check</th><th>Status</th><th>Detail</th><th></th></tr></thead><tbody>'+
    d.items.map(i=>'<tr><td>'+(i.status==='green'? '<span style="color:var(--up)">'+ic.ok+'</span>' : i.status==='red'? '<span style="color:var(--dn)">'+ic.err+'</span>' : '<span style="color:var(--warn)">'+ic.warn+'</span>')+'</td>'+
      '<td class="b sm">'+esc(i.title)+'</td><td>'+premarketDot(i.status)+'</td><td class="sm tx1">'+esc(i.detail||'')+'</td>'+
      '<td>'+(i.action? '<a class="btn xs" href="'+esc(i.action.route)+'" data-x="prem-go" data-route="'+esc(i.action.route)+'">'+esc(i.action.label)+' →</a>':'')+'</td></tr>').join('')+
    '</tbody></table></div>'
  : '<div class="xs dim" style="padding:4px 16px 12px">Run the check every morning before the bell: production env guard, SQLite WAL health, detected egress IP vs the broker static-IP whitelist, per-connector daily OAuth validity, adapter certification verdicts, SHA-256 audit-chain integrity and the live broker tick stream. Amber/red rows carry a one-click fix link.</div>')+
  '</div>';
}
async function loadPremarket(){
  PREM.busy = true; PREM.err = null;
  const el = document.querySelector('#premarket-card'); if(el) el.style.opacity = .6;
  const r = await api('GET','/ops/premarket-checklist', undefined, {toast:false});
  PREM.busy = false;
  if(r.status===200) PREM.data = r.body; else PREM.err = (r.body&&r.body.error)||'checklist request failed';
  if(S.route==='cc') ctx.safeRender();
}
function bindPremarket(){
  const b = document.querySelector('#prem-refresh'); if(b) b.onclick = loadPremarket;
  const o = document.querySelector('#prem-open-ops'); if(o) o.onclick = ()=>window.open('/admin','_blank');
  document.querySelectorAll('#premarket-card [data-x="prem-go"]').forEach(a=>{
    a.onclick = (ev)=>{ ev.preventDefault(); const route = a.getAttribute('data-route')||'';
      if(route.startsWith('#/')){ location.hash = route; S.route = route.slice(2); ctx.safeRender(); }
      else if(route.startsWith('/')) window.open(route, '_blank'); };
  });
}
export { loadPremarket, bindPremarket, premarketCard, PREM };

/* ---------- module exports ---------- */
export { scrCC, ccSparkline, kpi, modeChip, stateChip };
