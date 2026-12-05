'use strict';
/* ============================================================================
   AlgoHub app.js — the ES-module ORCHESTRATOR (v11 Task 4).
   Owns: shell chrome, login, router/render loop, the global delegated click /
   change / keyboard handlers, shared modals and boot. Every screen body lives
   in web/views/*.js; the shared store/API/WS core lives in web/lib/state.js.
   ============================================================================ */
import { $, $$, esc, fmtN, fmtINR, fmtC, fmtPx, fmtP, istNow, istFmt, ic, S, NAV, go, api, apiFetch, wsConnect, wsOk, onStream, paintWs, refreshBell, toast, openModal, closeModal, drawer, banner, killBanner, stageChip, stepUpThen, ctx } from './lib/state.js';
import { scrCC, ccSparkline, kpi, modeChip, stateChip } from './views/command.js';
import { scrStrategies, scrStrategyDetail, TEMPLATES, SIZING_DEFAULTS } from './views/strategies.js';
import { scrBuilder, B, setB, newDef } from './views/builder.js';
import { scrResearch, RES, mountResearchChart, mountFanChart, researchRetheme, runBacktest, inspectOnChart, fmtTs } from './views/research.js';
import { scrDeployments } from './views/deployments.js';
import { scrOrders, ORD, orderDrawer, ticketModal } from './views/orders.js';
import { scrPortfolio, bindTaxLedger } from './views/portfolio.js';
import { scrRisk, killModal, limitModal } from './views/risk.js';
import { scrAudit, scrAlerts, scrAccount, bindChannels, nchFields } from './views/audit.js';
import { loadPremarket, bindPremarket } from './views/command.js';
import { loadAllocations, bindAllocPanel } from './views/portfolio.js';

/* ---------- shell ---------- */
function renderShell(){
  $('#root').innerHTML =
  '<header class="topbar" id="topbar"></header>'+
  '<div class="shell"><nav class="sidenav" id="sidenav"></nav><main class="main"><div class="mainwrap" id="mainwrap"></div></main></div>'+
  '<footer class="statusbar" id="statusbar"></footer>';
  renderNav(); renderTop(); renderStatus(); render();
}
/* ---- App Sidebar: persistent, collapsible. Icon-only (52px) is the default on the
   Chart tab; expanded (210px) everywhere else. An explicit user toggle (« / » or
   Ctrl+B) is persisted in localStorage and wins over the route default. ---- */
function navMode(){
  const choice = localStorage.getItem('ah-sidebar');
  if(choice === 'icon' || choice === 'full') return choice;
  return S.route === 'chart' ? 'icon' : 'full';
}
function setSidebar(mode, opts={}){
  localStorage.setItem('ah-sidebar', mode);
  renderNav();
  if(!opts.quiet) toast('info','Sidebar '+(mode==='icon'?'collapsed':'expanded'), 'Ctrl+B toggles it on any tab');
  // expanding/collapsing must resize the Lightweight Charts instance immediately —
  // LWC autoSize tracks the container via ResizeObserver; nudge overlays so nothing clips
  if(window.CHC && window.CHC.chart){ try{ window.CHC.chart.applyOptions({}); }catch(e){} window.CHC.repaint(); }
  window.dispatchEvent(new Event('resize'));
}
function navIcon(name, size){ return (window.CHART_ICONS && window.CHART_ICONS[name]) ? window.CHART_ICONS[name](size||18) : ''; }
function renderNav(){
  const el = $('#sidenav'); if(!el) return;
  const mode = navMode(); const icon = mode === 'icon';
  el.className = 'sidenav' + (icon? ' icon':'');
  el.style.width = icon? '52px' : '210px';
  const item = ([r,l,icn]) => '<button class="navitem'+(S.route===r?' active':'')+'" data-go="'+r+'"'+(icon? ' data-tip="'+esc(l)+'"':'')+' title=""><span class="ic">'+navIcon(icn)+'</span><span class="lbl">'+esc(l)+'</span></button>';
  el.innerHTML =
    '<div class="navsec">Trading</div>' + NAV.slice(0,8).map(item).join('') +
    '<div class="navsec">Control &amp; ops</div>' + NAV.slice(8).map(item).join('') +
    '<button class="navtoggle" data-x="sidebar-toggle" data-tip="'+(icon?'Expand sidebar (Ctrl+B)':'Collapse sidebar (Ctrl+B)')+'" title="">'+navIcon(icon?'navExpand':'navCollapse',16)+'<span class="txt">'+(icon?'':'Collapse')+'</span></button>';
}
function renderTop(){
  const tb = $('#topbar'); if(!tb) return;   // login screen — no shell chrome yet
  const live = (S.brokers||[]).some(b=>b.mode==='LIVE' && b.status==='ACTIVE');
  const band = $('#envband');
  if(band){
    if(live){
      band.className = 'envband live';
      band.innerHTML = '<span class="dot"></span> LIVE CONNECTOR ENABLED — REAL ORDERS FLOW THROUGH THE RISK ENGINE <span class="dot"></span>';
      band.style.display = '';
    } else band.style.display = 'none';
  }
  const unread = bellCount;
  const open = mktOpen();
  $('#topbar').innerHTML =
  '<button class="iconbtn hambtn" data-x="nav-open" title="Menu">'+navIcon('navMenu',16)+'</button>'+
  '<div class="brand"><span class="logo">A</span><span class="txt">AlgoHub</span></div>'+
  '<span class="chip info"><span class="d"></span>'+esc((S.me||{}).role||'')+'</span>'+
  '<div class="mkt"><span class="st '+(open?'open':'closed')+'"><span class="d" style="width:7px;height:7px;border-radius:50%;background:'+(open?'var(--up)':'var(--tx2)')+'"></span>'+(open?'NSE OPEN':'NSE CLOSED')+'</span><span class="clk" id="clock">'+istNow()+' IST</span></div>'+
  '<div class="spacer"></div>'+
  '<span class="chip '+(wsOk?'ok':'err')+'"><span class="d" ></span>stream <span class="wsdot" style="width:6px;height:6px;border-radius:50%;display:inline-block;background:'+(wsOk?'var(--up)':'var(--dn)')+'"></span></span>'+
  '<button class="palettehint" data-x="theme">'+(document.documentElement.getAttribute('data-theme')==='dark'? ic.sun : ic.moon)+'</button>'+
  '<button class="iconbtn" id="bellbtn" data-x="bell">'+ic.bell+(unread? '<span class="badge">'+unread+'</span>':'')+'</button>'+
  '<button class="killbtn" data-x="kill">'+ic.stop+'KILL</button>'+
  '<div class="avatar" data-x="logout" title="'+esc((S.me||{}).email||'')+' · logout">'+esc(((S.me||{}).email||'?').slice(0,2).toUpperCase())+'</div>';
}
/* ONE source of truth for market session + feed status: GET /api/market/status,
   polled once and shared by the header, the bottom status bar and the chart strip. */
function mktOpen(){ return !!(S.mkt && S.mkt.marketOpen != null ? S.mkt.marketOpen : (S.health||{}).marketOpen); }
function applyMarketStatus(body){
  if(!body) return;
  S.mkt = body; S.feed = body.feed || S.feed;
  S.health = {...(S.health||{}), marketOpen: body.marketOpen};   // mirror for chart.js readers
  if(S.me){ renderTop(); }   // header session chip updates in lockstep with the status bar
}
function renderStatus(){
  const f = S.feed || (S.mkt||{}).feed || {};
  const open = mktOpen();
  $('#statusbar').innerHTML =
  '<span class="it"><span class="d" style="background:'+(wsOk?'var(--up)':'var(--dn)')+'"></span>Engine '+( S.health==null? '<b style="color:var(--warn)">checking…</b>' : (S.health.engine? '<b>RUNNING</b>':'<b>OFFLINE</b>'))+'</span>'+
  '<span class="it"><span class="d" style="background:'+(f.stale?'var(--warn)':'var(--up)')+'"></span>Feed <b>'+(f.provider||'—').toUpperCase()+'</b> · '+(f.symbols!=null?f.symbols:'—')+' symbols'+(f.stale? ' · STALE':' · live')+'</span>'+
  '<span class="it">Last tick <b>'+ (S.feedTick? istFmt.format(new Date(S.feedTick)) : '—')+'</b></span>'+
  '<span class="it">Market '+( open? '<b>OPEN</b>':'<b>CLOSED</b>')+(S.mkt && S.mkt.holiday? ' · <b>holiday: '+esc(S.mkt.holiday)+'</b>' : (S.mkt && S.mkt.tradingDay===false? ' · non-trading day':''))+'</span>'+
  '<span class="spacer" style="flex:1"></span><span class="it">algo-hub · node + python · sqlite · real feed: yahoo</span>';
}
let bellCount = 0;
setInterval(()=>{ const c=$('#clock'); if(c) c.textContent = istNow()+' IST'; }, 1000);


/* ---------- login ---------- */
/* ---------- login ---------- */
function renderLogin(){
  document.body.dataset.mode='login';
  $('#root').innerHTML = '<div class="login-wrap"><div class="login">'+
  '<h1><span class="logo">A</span> AlgoHub</h1>'+
  '<div class="sm tx1" style="margin-bottom:6px">Multi-broker algo trading platform — your server, your brokers, your keys. Simple email + password sign-in.</div>'+
  '<div id="lform"></div></div></div>';
  loginForm();
}
function loginForm(mode='login', data={}){
  const el = $('#lform');
  if(mode==='signup'){
    el.innerHTML = '<div class="field"><label class="lbl2">Email</label><input class="inp" id="lemail" type="email"></div>'+
    '<div class="field"><label class="lbl2">Password (≥ 8 chars)</label><input class="inp" id="lpass" type="password"></div>'+
    '<div class="field"><label class="lbl2">Display alias <span class="dim">(optional)</span></label><input class="inp" id="lname" placeholder="how you appear in shared views — never a legal name"></div>'+
    '<div class="xs dim" style="margin-top:10px">AlgoHub asks for <b>only an email and a password</b> — never your legal name, phone, address, date of birth, PAN, Aadhaar, Demat ID or bank details.</div>'+
    '<button class="btn pri" style="width:100%; margin-top:16px" data-x="dosignup">Create account</button>'+
    '<div class="center mt14"><span class="link" data-x="tologin">← Back to sign in</span></div>'+
    (data.err? '<div class="banner red mt14" style="margin-bottom:0"><span>'+ic.err+'</span><div class="bd b">'+esc(data.err)+'</div></div>':'');
  } else {
    el.innerHTML = '<div class="field"><label class="lbl2">Email</label><input class="inp" id="lemail" type="email"></div>'+
    '<div class="field"><label class="lbl2">Password</label><input class="inp" id="lpass" type="password"></div>'+
    '<button class="btn pri" style="width:100%; margin-top:16px" data-x="dologin">Sign in</button>'+
    '<div class="center mt14"><span class="link" data-x="tosignup">Create an account →</span></div>'+
    (data.err? '<div class="banner red mt14" style="margin-bottom:0"><span>'+ic.err+'</span><div class="bd b">'+esc(data.err)+'</div></div>':'');
  }
  el.dataset.mode = mode; el.dataset.ctx = JSON.stringify(data);
}
async function doLogin(){
  const email = $('#lemail').value.trim(), password = $('#lpass').value;
  const r = await api('POST','/auth/login',{email, password}).catch(e=>({status:0, body:{error:e.message}}));
  if(r.status===200 && r.body.token){
    S.token = r.body.token; localStorage.setItem('ah-token', S.token); S.me = r.body.user;
    const cur = (location.hash||'').slice(2);
    if(!cur || cur === 'cc' || cur === 'login'){ boot(); }   // hash already on cc — hashchange won't fire
    else go('cc');
    return;
  }
  loginForm('login', {err: (r.body&&r.body.error)||'login failed'});
}
async function doSignup(){
  const email = $('#lemail').value.trim(), nameEl = $('#lname'), password = $('#lpass').value;
  const name = nameEl && nameEl.value.trim() ? nameEl.value.trim().slice(0,60) : undefined;   // optional alias only
  const r = await api('POST','/auth/signup',{email, ...(name? {name}:{}) , password}).catch(e=>({status:0, body:{error:e.message}}));
  if(r.status===200){
    loginForm('login', {err: null});
    const f = $('#lform');
    f.insertAdjacentHTML('afterbegin','<div class="banner blue" style="margin-bottom:14px"><span>'+ic.ok+'</span><div class="bd"><b>Account created</b><div class="sub">Sign in below with your email and password.</div></div></div>');
    return;
  }
  loginForm('signup', {err: (r.body&&r.body.error)||'signup failed'});
}

/* ---------- screen: chart ---------- the chart screen lives in web/chart.js
   (TradingView-style canvas module); app.js only delegates. */
async function scrChart(){ return window.chartScreen(); }

/* ---------- router + actions ---------- */
const SCREENS = {cc:scrCC, strategies:scrStrategies, chart:scrChart, research:scrResearch, deployments:scrDeployments, orders:scrOrders, portfolio:scrPortfolio, risk:scrRisk, brokers:()=>window.BrokersView.screen(), audit:scrAudit, alerts:scrAlerts, account:scrAccount};
async function render(){
  if(!S.token){ renderLogin(); return; }
  if(!S.me){ const r=await api('GET','/me',undefined,{toast:false}); S.me=(r.body||{}).user; if(!S.me){ renderLogin(); return; } }
  const route = S.route;
  document.body.dataset.route = route;
  try{
    if(route==='builder') $('#mainwrap').innerHTML = await scrBuilder(location.hash.split('/')[2]||'new');
    else if(route==='strategy') $('#mainwrap').innerHTML = await scrStrategyDetail(location.hash.split('/')[2]);
    else if(SCREENS[route]) $('#mainwrap').innerHTML = await SCREENS[route]();
    else { S.route='cc'; return render(); }
    if(route==='chart' && window.chartAfter) window.chartAfter();
    if(route==='risk'){ loadAllocations(); }
    if(route==='research'){ mountResearchChart(); mountFanChart(); }
    if(route==='portfolio') bindTaxLedger();
    if(route==='cc') ccSparkline();
    if(route==='cc') bindPremarket();
    if(route==='risk') bindAllocPanel();
    if(route==='alerts'){ bindChannels(); const nk = $('#nch-kind'); if(nk) nk.onchange = nchFields; }
    updateQuoteCells();
  }catch(e){ $('#mainwrap').innerHTML = '<div class="banner red"><span>'+ic.err+'</span><div class="bd"><b>Screen failed</b><div class="sub">'+esc(e.message)+'</div></div></div>'; }
  // stale fixed-position menus must never survive a re-render (they would swallow clicks)
  $$('.tv-menu,.tv-symmenu').forEach(m=>m.remove());
  renderNav();
}
function updateQuoteCells(){ Object.entries(S.quotes).forEach(([k,q])=>{ $$('[data-q="'+CSS.escape(k)+'"]').forEach(el=>{ el.innerHTML = '<span class="lp">'+fmtPx(q.ltp)+'</span> <span class="ch '+(q.chg>=0?'up':'dn')+'">'+fmtP(q.chg)+'</span>'; }); }); }
let loading=false;
async function safeRender(){ if(loading) return; loading=true; try{ await render(); } finally { loading=false; } }
function setRoute(r){ S.route=r; document.body.dataset.route=r; safeRender(); }
window.addEventListener('hashchange', ()=>{ const r=(location.hash||'#/cc').slice(2); if(SCREENS[r]||r==='builder'||r==='strategy'){ S.route=r; safeRender(); } });

/* ---------- global click handling ---------- */
document.addEventListener('click', async e=>{
  const goEl = e.target.closest('[data-go]');
  if(goEl){ const r = goEl.getAttribute('data-go'); const nav=$('#sidenav'); if(nav) nav.classList.remove('open');   // mobile drawer closes on navigation
    if(r==='builder'){ location.hash='#/builder/'+(goEl.getAttribute('data-id')||'new'); S.route='builder'; setB(null); safeRender(); } else { location.hash='#/'+r; S.route=r; safeRender(); } return; }
  const el = e.target.closest('[data-x]');
  if(!el) return;
  const x = el.getAttribute('data-x');
  try{
    if(x==='dologin'){ doLogin(); return; }
    if(x==='dosignup'){ doSignup(); return; }
    if(x==='tosignup'){ loginForm('signup'); return; }
    if(x==='tologin'){ loginForm('login'); return; }
    if(x==='sidebar-toggle'){ setSidebar(navMode()==='icon'? 'full':'icon'); return; }
    if(x==='nav-open'){ const el2=$('#sidenav'); if(el2){ el2.classList.add('open'); } return; }
    if(x==='nav-close'){ const el2=$('#sidenav'); if(el2){ el2.classList.remove('open'); } return; }
    if(x==='theme'){ const h=document.documentElement; const t=h.getAttribute('data-theme')==='dark'?'light':'dark'; h.setAttribute('data-theme',t); localStorage.setItem('ah-web-theme',t); if(S.me) renderTop(); if(S.route==='chart') window.drawChart && window.drawChart(); if(S.route==='research') researchRetheme(); }
    if(x==='logout'){ api('POST','/auth/logout',{},{});
      localStorage.removeItem('ah-token'); S.token=''; S.me=null; go('login'); renderLogin(); }
    if(x==='acc-pass'){ openModal('<div class="mhead">'+ic.zap+'<h2>Change password</h2></div><div class="mbody">'+
      '<div class="field"><label class="lbl2">Current password</label><input class="inp" type="password" id="pcur"></div>'+
      '<div class="field"><label class="lbl2">New password (≥ 8 chars)</label><input class="inp" type="password" id="pnew"></div>'+
      '<div class="xs dim mt8">All other sessions are revoked when the password changes.</div></div>'+
      '<div class="mfoot"><button class="btn" data-x="close-ovl">Cancel</button><button class="btn pri" id="pgo">Change</button></div>');
      $('#pgo').onclick = async ()=>{ const r=await api('POST','/auth/password',{current:$('#pcur').value, next:$('#pnew').value});
        if(r.body&&r.body.ok){ closeModal(); toast('ok','Password changed','other sessions revoked'); } else toast('err','Failed',(r.body&&r.body.error)||''); }; return; }
    if(x==='acc-logoutall'){ const r=await api('POST','/auth/logout-all',{}); toast('ok','Sessions revoked', (r.body&&r.body.revoked||0)+' session(s) ended — you remain signed in here'); return; }
    if(x==='bell'){ drawer('<div class="dhead"><h2 class="b">Alerts</h2><button class="btn xs" style="margin-left:auto" data-x="close-ovl">✕</button></div><div class="dbody">'+((await api('GET','/alerts')).body.alerts||[]).slice(0,10).map(a=>'<div class="belit"><span class="ic">'+ic.ok+'</span><div class="grow"><b>'+esc(a.title)+'</b><div class="sub">'+esc(a.body||'')+'</div></div></div>').join('')+'</div>'); }
    if(x==='close-ovl'){ closeModal(); }
    if(x==='kill'){ killModal(); }
    if(x==='clear-kill'){ stepUpThen(cap=>api('POST','/risk/clear-kill',{stepUpCap:cap}), 'clear the kill switch'); }
    if(x==='place-stop'){ const r=await api('POST','/positions/'+el.getAttribute('data-id')+'/stop'); toast(r.body&&r.body.status&&r.body.status!=='REJECTED'?'ok':'err','Protective stop', r.body.status||r.body.error||''); safeRender(); }
    if(x==='flatten'){ const r=await api('POST','/positions/'+el.getAttribute('data-id')+'/flatten'); toast(r.body&&r.body.status&&r.body.status!=='REJECTED'?'ok':'warn','Flatten', r.body.status||r.body.error||''); safeRender(); }
    if(x==='conn-health'){ const r=await api('POST','/brokers/'+el.getAttribute('data-id')+'/health'); toast(r.body&&r.body.ok?'ok':'err','Connection test', r.body&&r.body.ok? 'ok — '+JSON.stringify(r.body).slice(0,90) : (r.body.error||'failed').slice(0,140)); safeRender(); }
    if(x==='conn-health-all'){ toast('info','Testing all connections','fan-out in parallel…');
      const r=await api('POST','/brokers/health-all');
      const res=(r.body&&r.body.results)||[]; const ok=res.filter(x=>x.ok).length;
      toast(ok===res.length?'ok':'warn','Parallel test done in '+(r.body.tookMs||0)+' ms',
        ok+'/'+res.length+' healthy · '+res.map(x=>x.broker+':'+(x.ok?'ok':String(x.error||'fail').slice(0,24))).join(' · ').slice(0,220));
      safeRender(); }
    if(x==='conn-ip'){ await api('POST','/brokers/'+el.getAttribute('data-id')+'/ip-verified'); toast('ok','IP status','Marked VERIFIED (you confirm the whitelist at the broker console).'); safeRender(); }
    if(x==='conn-remove'){
      const id = el.getAttribute('data-id'), bk = el.getAttribute('data-broker') || 'this broker';
      if(!confirm('Disconnect and remove the ' + bk + ' connection?\n\nIts encrypted credentials are wiped permanently and the removal is recorded in the audit chain. A deployment still RUNNING on this connection will block the removal — pause or stop it first.')) return;
      const r = await api('DELETE','/brokers/'+id);
      if(r.body && r.body.ok) toast('ok','Connection removed', bk + ' disconnected — encrypted credentials wiped (audit recorded)');
      else if(r.body && r.body.code === 'CONNECTOR_IN_USE') toast('err','Remove blocked', (r.body.error||'').slice(0,160));
      else toast('err','Remove failed', (r.body && r.body.error || 'request failed').slice(0,140));
      safeRender(); }
    if(x==='conn-oauth'){ window.BrokersView.startOauth(el.getAttribute('data-id'), null); }
    if(x==='conn-certify'){ window.BrokersView.certifyModal(el.getAttribute('data-id')); }
    if(x==='cc-chart'){ if(window.CH){ window.CH.sym=el.getAttribute('data-s'); window.CH.loadedFor=''; window.CH.replay=null; window.CH.replaySignals=[]; }
      location.hash='#/chart'; S.route='chart'; safeRender(); }
    if(x==='dep-op'){ const r=await api('POST','/deployments/'+el.getAttribute('data-id')+'/'+el.getAttribute('data-op')); if(r.body&&r.body.error) toast('err','Blocked',r.body.error); else toast('ok','Deployment',el.getAttribute('data-op')); safeRender(); }
    if(x==='ord-detail'){ orderDrawer(el.getAttribute('data-id')); }
    if(x==='ord-cancel'){ const r=await api('POST','/orders/'+el.getAttribute('data-id')+'/cancel'); toast('warn','Cancelled', r.body.ok?'order cancelled':(r.body.error||'')); closeModal(); safeRender(); }
    if(x==='ord-status'){ ORD.status = el.getAttribute('data-s'); safeRender(); }
    if(x==='alert-read'){ await api('POST','/alerts/'+el.getAttribute('data-id')+'/read'); safeRender(); }
    if(x==='pf-sync-all'){ toast('info','Syncing every ACTIVE connector','parallel fan-out…');
      const r=await api('GET','/portfolio/sync-all');
      const res=(r.body&&r.body.results)||[]; const ok=res.filter(x=>x.positionsError===undefined).length;
      toast(ok===res.length?'ok':'warn','Sync done in '+(r.body.tookMs||0)+' ms',
        res.map(x=>x.broker+':'+(x.positionsError?String(x.positionsError).slice(0,26):((x.positions===null?'0':'')+x.positions+' pos'))).join(' · ').slice(0,220));
      safeRender(); }
    if(x==='audit-verify'){ const r=await api('GET','/audit/verify'); $('#auditverdict').innerHTML = r.body.ok? '<div class="banner green" style="margin-bottom:0"><span>'+ic.ok+'</span><div class="bd"><b>Chain intact — '+r.body.count+' records verified</b></div></div>' : '<div class="banner red" style="margin-bottom:0"><span>'+ic.err+'</span><div class="bd"><b>CHAIN BROKEN at '+r.body.brokenAt+'</b></div></div>'; }
    if(x==='audit-export'){ const r=await api('GET','/audit'); const a=document.createElement('a'); a.href=URL.createObjectURL(new Blob([JSON.stringify(r.body,null,2)],{type:'application/json'})); a.download='algohub-audit.json'; a.click(); }
    /* chart data-x handlers (ch-sym/tf/type/ind/reset/replay) live in web/chart.js */
    if(x==='new-strategy'){ location.hash='#/builder/new'; S.route='builder'; setB(null); safeRender(); }
    if(x==='new-deployment'){ deployModal(); }
    if(x==='open-strategy'){ location.hash='#/strategy/'+el.getAttribute('data-id'); S.route='strategy'; safeRender(); }
    if(x==='use-template'){ setB({id:'new', name:el.getAttribute('data-t'), def:JSON.parse(JSON.stringify(TEMPLATES[el.getAttribute('data-t')])), stage:3}); location.hash='#/builder/new'; S.route='builder'; safeRender(); toast('ok','Template loaded','Editable — no performance claims.'); }
    if(x==='ticket'){ ticketModal(); }
    if(x==='set-funds'){ const v=prompt('Workspace funds (₹):','1000000'); if(v){ await api('POST','/risk/funds',{value:parseFloat(v)||1000000}); toast('ok','Funds set',fmtINR(parseFloat(v))); safeRender(); } }
    if(x==='limit-add'||x==='limit-edit'){ limitModal(x==='limit-edit'? el.getAttribute('data-id'):null, el.getAttribute('data-v')); }
    if(x==='connect'||x==='conn-creds'){ window.BrokersView.credsModal(x==='conn-creds'? el.getAttribute('data-id'):null, x==='conn-creds'? el.getAttribute('data-broker'):null); }
    if(x==='res-run'){ runBacktest(); }
    if(x==='res-inspect'){ inspectOnChart(); }
    if(x==='res-deploy'){ if(!RES.result){ toast('warn','No backtest','run a backtest first — deploy from validated results'); } else deployModal(RES.stratId); }
    if(x==='res-wf'){ RES.busyWf=true; safeRender();
      const r = await api('POST','/research/walkforward',{strategyId:RES.stratId, symbol:RES.symbol, range:RES.range, interval:RES.interval||'1d', capital:RES.capital});
      RES.busyWf=false; RES.wf = r.body; if(!r.body.windows || !r.body.windows.length) toast('warn','Walk-forward', (r.body&&r.body.note)||'no windows'); safeRender(); }
    if(x==='res-mc'){ const trs=(RES.result&&RES.result.trades)||[];
      if(trs.length<5){ toast('warn','Monte Carlo','run a backtest first — need ≥ 5 closed trades'); }
      else { RES.busyMc=true; safeRender();
        const r = await api('POST','/research/montecarlo',{trades:trs, capital:RES.capital});
        RES.busyMc=false; RES.mc=r.body; safeRender(); } }
    if(x==='res-sweep'){ const pathEl=document.querySelector('[data-x=res-sweep-path]'), valEl=document.querySelector('[data-x=res-sweep-values]');
      const path=((pathEl&&pathEl.value)||RES.sweepPath||'sizing.p.riskPct').split('.').map(k=>/^\d+$/.test(k)? +k : k);
      const vals=((valEl&&valEl.value)||RES.sweepValues||'0.25,0.5,1,1.5').split(',').map(v=>parseFloat(v.trim())).filter(v=>!isNaN(v));
      if(!vals.length){ toast('warn','Parameter sweep','enter at least one numeric value'); }
      else { RES.busySw=true; safeRender();
        const r = await api('POST','/research/sweep',{strategyId:RES.stratId, symbol:RES.symbol, range:RES.range, interval:RES.interval||'1d', capital:RES.capital, costsBp:RES.costs, slipBp:RES.slip, path, values:vals});
        RES.busySw=false; RES.sweep=r.body; if(r.body&&r.body.error) toast('err','Sweep failed', r.body.error); safeRender(); } }
    if(x==='res-csv'){ const trs=(RES.result&&RES.result.trades)||[];
      if(!trs.length){ toast('warn','Export','no trades to export'); }
      else { const head='entry_time,exit_time,side,qty,entry,exit,pnl,r,why';
        const rows=trs.map(t=>[fmtTs(t.entry_t),fmtTs(t.exit_t),t.side,t.qty,t.entry,t.exit,t.pnl,t.r,'"'+String(t.why).replace(/"/g,'\"')+'"'].join(','));
        const blob=new Blob([head+'\n'+rows.join('\n')],{type:'text/csv'});
        const a=document.createElement('a'); a.href=URL.createObjectURL(blob); a.download='algohub-trades-'+RES.stratId+'.csv'; a.click();
        RES.csvNote='exported '+trs.length+' trades'; safeRender(); } }
  }catch(err){ toast('err','Action failed', err.message); }
});

/* ---------- keyboard shortcuts (b-* / res-* change handlers live in their views) ---------- */
document.addEventListener('keydown', e=>{
  if(e.key==='Escape'){ closeModal(); const nav=$('#sidenav'); if(nav) nav.classList.remove('open'); }
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='k'){ e.preventDefault(); toast('info','Command palette','Use the side navigation in this build.'); }
  if((e.ctrlKey||e.metaKey)&&e.key.toLowerCase()==='b' && S.token){ e.preventDefault(); setSidebar(navMode()==='icon'? 'full':'icon', {quiet:true}); }
});
/* icons.js is an ES module — it may finish loading after the first nav paint; repaint once it lands */
document.addEventListener('ah-icons-ready', ()=>{ if(S.token){ renderNav(); renderTop(); } });

/* ---------- modals (killModal + limitModal live in views/risk.js; ticketModal in views/orders.js) ---------- */
async function deployModal(preselect){
  let strats = [], conns = [];
  try{ strats = ((await api('GET','/strategies')).body.strategies||[]); }catch(e){}
  /* mirror the server's real deployment gates (POST /api/deployments): mode LIVE
     (always, real-brokers-only) + IP-verified + step-up. Session status flips
     ACTIVE/PENDING daily with the broker token — it must not hide an IP-verified
     connector here, otherwise the Deploy modal is dead UI between logins. */
  try{ conns = ((await api('GET','/brokers')).body.connectors||[]).filter(b=>b.ip_status==='VERIFIED'); }catch(e){}
  if(!strats.length || !conns.length){ toast('err','Cannot deploy yet','need ≥1 validated strategy and ≥1 IP-verified connector'); return; }
  const selId = strats.some(s=>s.id===preselect)? preselect : strats[0].id;
  openModal('<div class="mhead">'+ic.zap+'<h2>New deployment</h2></div><div class="mbody">'+
  '<div class="frow"><div><label class="lbl2">Strategy</label><select class="sel" id="dpstrat">'+strats.map(s=>'<option value="'+s.id+'"'+(s.id===selId?' selected':'')+'>'+esc(s.name)+' v'+s.version+'</option>').join('')+'</select></div>'+
  '<div><label class="lbl2">Connector</label><select class="sel" id="dpconn">'+conns.map(b=>'<option value="'+b.id+'">'+esc(b.broker)+' ('+esc(b.status)+')</option>').join('')+'</select></div></div>'+
  '<div class="frow mt8"><div><label class="lbl2">Capital (₹)</label><input class="inp mono" id="dpcap" type="number" value="300000"></div></div>'+
  '<div class="xs dim mt8">The runner evaluates the strategy on real bars and routes entries through the risk engine. LIVE requires password confirmation and a verified IP.</div></div>'+
  '<div class="mfoot"><button class="btn" data-x="close-ovl">Cancel</button><button class="btn pri" id="dpgo">Create deployment</button></div>');
  $('#dpgo').onclick = ()=>{
    const create = async cap=>{
      const r = await api('POST','/deployments',{strategyId:$('#dpstrat').value, connectorId:$('#dpconn').value, capital:+$('#dpcap').value||300000, mode:'LIVE', stepUpCap:cap});
      if(r.status===200){ closeModal(); toast('ok','Deployment created','starts RUNNING — Pause any time; stops stay exchange-resident'); safeRender(); }
      else toast('err','Cannot deploy',(r.body&&r.body.error)||('HTTP '+r.status));
    };
    stepUpThen(cap=>create(cap), 'create a LIVE deployment');
  };
}

/* ---------- research actions imported from views/research.js ---------- */
/* ---------- builder actions live in views/builder.js (own listeners) ---------- */
/* ---------- dep-perf / dep-webhook live in views/deployments.js (own listener) ---------- */

/* ---------- ctx registration (state.js hooks back into the orchestrator) ---------- */
ctx.render = render; ctx.renderTop = renderTop; ctx.renderStatus = renderStatus;
ctx.safeRender = safeRender; ctx.deployModal = deployModal;
ctx.feedTick = (ts)=>{ S.feedTick = ts; };

/* ---------- boot ---------- */
async function boot(){
  const theme = localStorage.getItem('ah-web-theme'); if(theme) document.documentElement.setAttribute('data-theme', theme);
  renderShell();
  wsConnect();
  const [h, mk, ins] = await Promise.all([api('GET','/health',undefined,{toast:false}).catch(()=>null), api('GET','/brokers',undefined,{toast:false}).catch(()=>({body:{connectors:[]}})), api('GET','/market/quotes',undefined,{toast:false}).catch(()=>null)]);
  S.health = h&&h.body; S.brokers = mk.body.connectors||[];
  if(ins&&ins.body) S.quotes = ins.body.quotes||{};
  const iq = await api('GET','/market/status',undefined,{toast:false}).catch(()=>null);
  if(iq&&iq.body) applyMarketStatus(iq.body);   // ONE endpoint for session + feed, shared by header & status bar
  const inr = await api('GET','/market/instruments',undefined,{toast:false}).catch(()=>null);
  S.instruments = (inr && inr.body && inr.body.instruments) || [];   // feeds the chart watchlist + order ticket symbol select
  const first = location.hash||'#/cc';
  S.route = (first.slice(2) || 'cc');
  safeRender(); refreshBell();
  // engine/ws poll — merged so it never clobbers the session flag that /market/status owns.
  // v9.2: re-login must NOT stack a second interval (logout → login used to double-poll).
  if(boot._healthTimer) clearInterval(boot._healthTimer);
  const healthPoll = ()=>api('GET','/health',undefined,{toast:false}).then(r=>{ S.health = {...(S.health||{}), ...(r.body||{})}; renderStatus(); }).catch(()=>{});
  healthPoll();
  boot._healthTimer = setInterval(healthPoll, 10000);
}
(async function init(){
  const theme = localStorage.getItem('ah-web-theme'); if(theme) document.documentElement.setAttribute('data-theme', theme);
  if(!S.token){ renderLogin(); }
  else {
    try{ const r = await api('GET','/me'); S.me = r.body.user; boot(); }
    catch(e){ renderLogin(); }
  }
  // single market-status poll drives BOTH the header chip and the bottom status bar
  setInterval(()=>{ if(S.token) api('GET','/market/status',undefined,{toast:false}).then(r=>{ applyMarketStatus(r.body); renderStatus(); renderTop(); if(S.route==='chart') window.drawChart && window.drawChart(); }).catch(()=>{}); }, 15000);
})();
window.ticketModal = ticketModal;   // chart legend quick BUY/SELL + dock reuse
/* v11: window bridge for the classic scripts (chart.js / brokers.js still consume
   the shell helpers through the global object — they cannot import ES modules) */
window.render = render; window.safeRender = safeRender; window.renderApp = render;
window.renderTop = renderTop; window.renderStatus = renderStatus; window.renderNav = renderNav;
window.renderShell = renderShell; window.renderLogin = renderLogin; window.loginForm = loginForm;
window.setSidebar = setSidebar; window.navMode = navMode; window.navIcon = navIcon;
window.applyMarketStatus = applyMarketStatus; window.deployModal = deployModal;
window.modeChip = modeChip; window.stateChip = stateChip; window.kpi = kpi;   // brokers.js classic script consumes these
window.doLogin = doLogin; window.doSignup = doSignup; window.killModal = killModal;
window.limitModal = limitModal; window.orderDrawer = orderDrawer; window.runBacktest = runBacktest;
window.inspectOnChart = inspectOnChart; window.scrChart = scrChart; window.stepUpThen = stepUpThen;
