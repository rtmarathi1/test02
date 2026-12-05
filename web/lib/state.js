'use strict';
/* ============================================================================
   AlgoHub web/lib/state.js — the centralized front-end core (v11 Task 4).
   ONE session store, the ONE apiFetch wrapper, the WebSocket event bus, toast
   & modal helpers, formatters and the icon set. Every view module imports from
   here; the classic scripts (views/brokers.js, chart/*.js) keep working through
   the window.* compat bridge installed at the bottom of this file.

   Router/render hooks live in `ctx` — app.js registers its render() /
   renderTop() / safeRender() implementations here at boot, so state.js never
   needs a circular import back into the orchestrator.
   ============================================================================ */

/* ---------- tiny helpers ---------- */
export const $ = (s,r)=> (r||document).querySelector(s);
export const $$ = (s,r)=> Array.from((r||document).querySelectorAll(s));
export const esc = s => String(s==null?'':s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');
export const fmtN = (v,d=0)=> v==null||isNaN(v)?'—':Number(v).toLocaleString('en-IN',{minimumFractionDigits:d,maximumFractionDigits:d});
export const fmtINR = (v,d=0)=> v==null||isNaN(v)?'—':(v<0?'-':'')+'₹'+fmtN(Math.abs(v),d);
export const fmtC = v=>{ if(v==null||isNaN(v)) return '—'; const a=Math.abs(v), s=v<0?'-':''; return a>=1e7? s+'₹'+(a/1e7).toFixed(2)+' Cr' : a>=1e5? s+'₹'+(a/1e5).toFixed(2)+' L' : s+'₹'+fmtN(a); };
export const fmtPx = (v,d=2)=> v==null?'—':Number(v).toLocaleString('en-IN',{minimumFractionDigits:d,maximumFractionDigits:d});
export const fmtP = (v,d=2)=> (v==null||isNaN(v))?'—':(v>0?'+':'')+Number(v).toFixed(d)+'%';
export const istFmt = new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Kolkata',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false});
export const istNow = ()=> istFmt.format(new Date());
export const uid = p => p + Math.random().toString(36).slice(2,8).toUpperCase();

/* ---------- toast + overlay primitives ---------- */
export function toast(type, title, sub){
  const el = document.createElement('div');
  el.className = 'toast '+type;
  el.innerHTML = '<b>'+esc(title)+'</b>'+(sub?'<div class="sub">'+esc(sub)+'</div>':'');
  $('#toasts').appendChild(el);
  setTimeout(()=>{ el.style.opacity='0'; el.style.transition='opacity .3s'; setTimeout(()=>el.remove(),320); }, 4600);
}
export function openModal(html, cls=''){ closeModal(); const o=document.createElement('div'); o.className='ovl'; o.innerHTML='<div class="modal '+cls+'">'+html+'</div>';
  o.addEventListener('mousedown',e=>{ if(e.target===o) closeModal(); }); $('#ovlroot').appendChild(o); return o; }
export function closeModal(){ $('#ovlroot').innerHTML=''; }
export function drawer(html){ $('#ovlroot').innerHTML='<div class="ovl" style="justify-content:flex-end;padding:0;align-items:stretch"><div class="drawer">'+html+'</div></div>';
  $('#ovlroot .ovl').addEventListener('mousedown',e=>{ if(e.target.classList.contains('ovl')) closeModal(); }); }

/* ---------- API + WS + session store ---------- */
export const S = { token: localStorage.getItem('ah-token')||'', me:null, route:'cc', quotes:{}, feed:null, health:null, instruments:[], brokers:[], dayKey:'', mkt:null, feedTick:null };
/* ---------- apiFetch — the ONE centralized fetch wrapper (v9.2) ---------- */
export async function apiFetch(method, path, body, opts = {}){
  let res;
  try{
    res = await fetch('/api'+path, {method, headers:{'Content-Type':'application/json', ...(S.token?{Authorization:'Bearer '+S.token}:{})}, body: body!==undefined? JSON.stringify(body): undefined});
  }catch(e){
    const soft = {status:0, body:{error:'Network unreachable — the server may be restarting. Try again in a few seconds.', offline:true}};
    if(opts.toast !== false) toast('err','Connection lost', soft.body.error);
    return soft;
  }
  if(res.status === 401 && S.token){        // authenticated session died — reset to login
    localStorage.removeItem('ah-token'); S.token='';
    toast('warn','Session ended','sign in again to continue');
    go('login'); throw new Error('session expired — sign in again');
  }
  let j = null;
  try{ j = await res.json(); }catch(e){
    j = res.ok ? null : {error: 'HTTP ' + res.status + (res.statusText? (' ' + res.statusText):'') + ' — the server returned no readable body'};
  }
  if(j && typeof j === 'object' && !res.ok && !j.error)
    j.error = 'Request failed (HTTP ' + res.status + ')' + (j.code? ' — ' + j.code : '');
  if(!res.ok && (res.status >= 500 || res.status === 0) && opts.toast !== false)
    toast('err', 'Server error (HTTP ' + res.status + ')', String((j && j.error) || 'the request failed — check the engine status').slice(0, 180));
  return {status:res.status, body:j};
}
export async function api(method, path, body, opts){ return apiFetch(method, path, body, opts); }
window.apiFetch = apiFetch;

let ws = null;
export let wsOk = false;
export function wsConnect(){
  if(ws) { try{ws.close();}catch(e){} }
  ws = new WebSocket((location.protocol==='https:'?'wss://':'ws://')+location.host+'/ws');
  ws.onopen = ()=>{ wsOk = true; ws.send(JSON.stringify({type:'subscribe', channels:['ticks','stream','orders','alerts','risk','connections','deployments','signals']})); paintWs(); };
  ws.onclose = ()=>{ wsOk = false; paintWs(); setTimeout(wsConnect, 2500); };
  ws.onmessage = m=>{ try{ const d = JSON.parse(m.data); onStream(d); }catch(e){} };
}
export function onStream(d){
  if(d.type==='tick'){ S.quotes[d.symbol] = {...(S.quotes[d.symbol]||{}), ltp:d.ltp, chg:d.chg, ts:d.ts, bid:d.bid, ask:d.ask, volume:d.volume};
    $$('[data-q="'+CSS.escape(d.symbol)+'"]').forEach(el=>{
      const q = S.quotes[d.symbol]; const cls = q.chg>=0?'up':'dn';
      el.innerHTML = '<span class="lp">'+fmtPx(q.ltp)+'</span> <span class="ch '+cls+'">'+fmtP(q.chg)+'</span>';
      el.classList.add('flash'); setTimeout(()=>el.classList.remove('flash'), 300);
    });
    if(S.route==='chart' && window.CH && window.CH.sym===d.symbol) window.CH.lastTick = d;
    ctx.feedTick && (ctx.feedTick(Date.now()));
  }
  if(d.type==='alert'){ toast(d.severity==='CRITICAL'||d.severity==='ERR'?'err':d.severity==='WARN'?'warn':'ok', d.title, d.body); if(S.route==='alerts') ctx.render(); refreshBell(); }
  if(d.type==='fill'){ toast('ok','Fill', d.qty+' @ '+fmtPx(d.price)+' ('+d.symbol+')'); if(['orders','cc'].includes(S.route)) ctx.render(); }
  if(d.type==='broker.order_event'){ toast('info','Broker order event', (d.source||'broker')+': '+(d.brokerOrderId||'')+' '+(d.status||'')); }
  if(d.type==='order.rejected'){ toast('err','Order rejected','Open Orders for details.'); if(['orders','cc'].includes(S.route)) ctx.render(); }
  if(d.type==='killswitch'){ toast('err','KILL SWITCH ACTIVE', d.scope+' · '+d.effect); ctx.renderTop(); ctx.render(); }
  if(d.type==='killswitch-cleared'){ toast('ok','Kill switch cleared'); ctx.renderTop(); ctx.render(); }
  if(d.type==='risk.breach'){ toast('warn','Circuit breaker', d.detail||d.breaker); if(S.route==='risk') ctx.render(); }
  if(d.type==='PORTFOLIO_DD_BREAKER'){ toast('err','Portfolio drawdown breaker', d.detail||('entries paused — '+(d.drawdownPct||0)+'% off the equity peak')); if(S.route==='risk') ctx.render(); }
  if(d.type==='PORTFOLIO_DD_BREAKER.cleared'){ toast('ok','Drawdown breaker cleared','entries may resume'); if(S.route==='risk') ctx.render(); }
  if(d.type==='deployment.pause'||d.type==='deployment.resume'){ if(S.route==='deployments') ctx.render(); }
}
export function paintWs(){ $$('.wsdot').forEach(e=>{ e.style.background = wsOk? 'var(--up)':'var(--dn)'; e.title = wsOk? 'stream connected':'stream reconnecting…'; }); }
export function refreshBell(){ api('GET','/alerts',undefined,{toast:false}).then(r=>{ const unread=((r.body||{}).alerts||[]).filter(a=>!a.read).length; const b=$('#bellbtn'); if(b){ b.innerHTML = ic.bell + (unread? '<span class="badge">'+unread+'</span>':''); } }).catch(()=>{}); }

/* ---------- router/render hook registry (registered by app.js at boot) ---------- */
export const ctx = {render:null, renderTop:null, renderStatus:null, safeRender:null, deployModal:null, feedTick:null};

/* ---------- icons (same system as the reference app) ---------- */
export const ic = {bell:'<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a1.9 1.9 0 0 0 3.4 0"/></svg>',
 stop:'<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="2"/></svg>',
 plus:'<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 5v14"/><path d="M5 12h14"/></svg>',
 dl:'<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><path d="m7 10 5 5 5-5"/><path d="M12 15V3"/></svg>',
 ok:'<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 11.1V12a10 10 0 1 1-5.9-9.1"/><path d="m9 11 3 3L22 4"/></svg>',
 warn:'<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"/><path d="M12 9v4"/><path d="M12 17h.01"/></svg>',
 err:'<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></svg>',
 play:'<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor"><path d="M6 4l14 8-14 8z"/></svg>',
 eye:'<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"/><circle cx="12" cy="12" r="3"/></svg>',
 zap:'<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M13 2 3 14h9l-1 8 10-12h-9l1-8z"/></svg>',
 plug:'<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 22v-5"/><path d="M9 8V2"/><path d="M15 8V2"/><path d="M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8z"/></svg>',
 refresh:'<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-2.6-6.4"/><path d="M21 3v6h-6"/></svg>',
 sqoff:'<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="18" height="18" rx="3"/><path d="m9 9 6 6"/><path d="m15 9-6 6"/></svg>',
 moon:'<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>',
 sun:'<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M6.3 17.7l-1.4 1.4M19.1 4.9l-1.4 1.4"/></svg>',
 shield:'<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 3l7.5 3v5.5c0 4.7-3.2 8-7.5 9.5-4.3-1.5-7.5-4.8-7.5-9.5V6L12 3z"/><path d="M12 8.5v4M12 15.5h.01"/></svg>',
 trash:'<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18"/><path d="M8 6V4a1 1 0 0 1 1-1h6a1 1 0 0 1 1 1v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/><path d="M10 11v6M14 11v6"/></svg>'};

/* ---------- shared navigation ---------- */
export const NAV = [['cc','Command Center','navCc'],['strategies','Strategies','navStrategies'],['builder','Builder','navBuilder'],['chart','Chart','navChart'],['research','Research Lab','navResearch'],['deployments','Deployments','navDeploy'],['orders','Orders & Trades','navOrders'],['portfolio','Portfolio','navPortfolio'],['risk','Risk Center','navRisk'],['brokers','Brokers','navBrokers'],['audit','Audit','navAudit'],['alerts','Alerts','navAlerts'],['account','Account','navAccount']];
export function go(route){ location.hash = '#/'+route; }

/* ---------- shared fragments ---------- */
export function stageChip(st){ return '<span class="ladderchip l-'+String(st).toLowerCase().replace(/[^a-z0-9]/g,'')+'">'+esc(st)+'</span>'; }
export function banner(sev, title, sub, actions=''){
  const cls = sev==='red'?'red':sev==='amber'?'amber':sev==='green'?'green':'blue';
  return '<div class="banner '+cls+'"><span class="ic">'+(sev==='red'?ic.err:sev==='amber'?ic.warn:sev==='green'?ic.ok:ic.ok)+'</span><div class="bd"><b>'+title+'</b><div class="sub">'+sub+'</div></div><div class="ax">'+actions+'</div></div>';
}
export function killBanner(kill){
  if(!kill || !kill.active) return '';
  return banner('red','Kill switch ACTIVE — '+esc(kill.scope||'platform')+' · effect '+esc(kill.effect||'pause'),
    'Triggered '+esc((kill.at||'').slice(0,19).replace('T',' '))+' by '+esc(kill.by||'')+'. New entries blocked; exchange-resident stops retained.',
    '<button class="btn sm" data-x="clear-kill">Clear (step-up)</button>');
}
/* password step-up confirmation — shared by kill switch, LIVE orders, deployments */
export function stepUpThen(fn, what){
  openModal('<div class="mhead">'+ic.zap+'<h2>Confirm your password</h2></div><div class="mbody"><p class="sm tx1">Sensitive action: <b>'+esc(what)+'</b>. Re-enter your password to authorise it.</p><input class="inp" id="steppass" type="password" style="margin-top:10px"></div><div class="mfoot"><button class="btn" data-x="close-ovl">Cancel</button><button class="btn pri" id="stepgo">Confirm</button></div>');
  $('#stepgo').onclick = async ()=>{ const r=await api('POST','/auth/stepup',{password:$('#steppass').value}); if(r.body&&r.body.cap){ closeModal(); fn(r.body.cap); } else toast('err','Not confirmed',(r.body&&r.body.error)||''); };
}

/* ============================================================================
   window.* compat bridge — the classic scripts (web/views/brokers.js and the
   web/chart/* stack) cannot import ES modules; they consume the SAME shared
   objects through these window assignments. S stays ONE object identity.
   ============================================================================ */
window.esc = esc; window.$ = $; window.$$ = $$;
window.fmtN = fmtN; window.fmtINR = fmtINR; window.fmtC = fmtC; window.fmtPx = fmtPx; window.fmtP = fmtP;
window.istNow = istNow;
window.toast = toast; window.openModal = openModal; window.closeModal = closeModal; window.drawer = drawer;
window.banner = banner; window.stageChip = stageChip; window.killBanner = killBanner; window.stepUpThen = stepUpThen;
window.apiFetch = apiFetch; window.api = apiFetch;
window.S = S;
window.go = go;
window.ic = ic;
window.refreshBell = refreshBell;
window.AH = {S, api: apiFetch, esc, toast, openModal, closeModal, drawer, banner, go, ic, fmtN, fmtINR, fmtC, fmtPx, fmtP, istNow, ctx, wsConnect, refreshBell};
