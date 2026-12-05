'use strict';
/* AlgoHub Admin Console — separate ops panel (served at /admin).
   · Own session (localStorage 'ah-admin-token') so an ops tab and a trading tab coexist.
   · Talks ONLY to /api/admin/* — the server refuses every trading endpoint for ADMIN
     accounts, and admin responses are privacy-stripped (masked identities, no credentials,
     no TOTP secrets, no backup codes, no password hashes — enforced server-side). */
const $ = s => document.querySelector(s);
const esc = s => String(s==null?'':s).replace(/[&<>"']/g, c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const S = { token: localStorage.getItem('ah-admin-token') || '', me: null, route: 'system', err: null, errorsAll: false };

const OPSNAV = [['system','System'],['errors','Errors'],['users','Users'],['connectors','Connectors'],['instruments','Instruments'],['audit','Audit'],['guards','Perf-Guard']];
const maskEmail = e => { const [l, d] = String(e||'').split('@'); return d ? l.slice(0,2) + '***@' + d : '***'; };

async function api(method, path, body){
  const res = await fetch('/api' + path, {method, headers:{'Content-Type':'application/json', ...(S.token?{'Authorization':'Bearer '+S.token}:{})}, body: body===undefined?undefined:JSON.stringify(body)});
  const text = await res.text();
  let json = {}; try{ json = JSON.parse(text); }catch(e){}
  if(res.status === 401 && S.token){ S.token=''; localStorage.removeItem('ah-admin-token'); renderLogin(); throw new Error('session expired'); }
  return {status: res.status, body: json};
}
function toast(kind, title, msg){
  const el = document.createElement('div');
  el.className = 'toast ' + (kind==='ok'?'green':kind==='err'?'red':'amber');
  el.style.cssText = 'position:fixed; right:16px; bottom:16px; z-index:90; max-width:420px; box-shadow:0 8px 30px rgba(0,0,0,.4)';
  el.innerHTML = '<div class="b sm">'+esc(title)+'</div><div class="xs tx1">'+esc(msg||'')+'</div>';
  document.body.appendChild(el);
  setTimeout(()=>el.remove(), kind==='err'?6000:3800);
}
const fmtN = n => Number(n||0).toLocaleString('en-IN');
const fmtT = t => esc(String(t||'').slice(0,19).replace('T',' '));
function kpi(label, value, sub, color){ return '<div class="card"><div class="xs dim">'+esc(label)+'</div><div class="b" style="font-size:22px; color:'+(color||'inherit')+'">'+value+'</div><div class="xs dim">'+esc(sub||'')+'</div></div>'; }

/* ---------- auth ---------- */
function renderLogin(msg){
  $('#opsapp').style.display = 'none';
  const el = $('#opslogin'); el.style.display = 'block';
  el.innerHTML = '<div class="opsmask"><div class="card"><h2>Admin Console — sign in</h2>'+
  '<div class="xs dim mb8">This console is for server operations only. Trading accounts are refused here; admin accounts are refused in the trading workspace.</div>'+
  '<div class="field"><label class="lbl2">Email</label><input class="inp" id="ol-email" type="email"></div>'+
  '<div class="field mt8"><label class="lbl2">Password</label><input class="inp" id="ol-pass" type="password"></div>'+
  '<div class="field mt8" id="ol-mfafield" style="display:none"><label class="lbl2">6-digit TOTP code</label><input class="inp mono" id="ol-mfa" inputmode="numeric" maxlength="6"></div>'+
  '<button class="btn pri" style="width:100%; margin-top:14px" id="ol-go">Sign in</button>'+
  (msg? '<div class="banner red mt14" style="margin-bottom:0"><div class="bd b">'+esc(msg)+'</div></div>':'')+
  '</div></div>';
  $('#ol-go').onclick = async ()=>{
    const email = $('#ol-email').value.trim(), password = $('#ol-pass').value;
    const r = await api('POST','/auth/login',{email, password});
    if(r.body.error) return renderLogin(r.body.error);
    // simple password login (2FA removed platform-wide): the token arrives immediately
    if(r.body.token){
      const role = String((r.body.user||{}).role||'').toUpperCase();
      if(role !== 'ADMIN' && role !== 'OWNER'){
        localStorage.removeItem('ah-admin-token');
        return renderLogin('this console requires the ADMIN or OWNER role (you are ' + esc(role || 'USER') + ')');
      }
      S.token = r.body.token; localStorage.setItem('ah-admin-token', S.token); S.me = r.body.user;
      return S.route = 'system', renderApp();
    }
    // legacy path — only if a deployment ever re-enables MFA
    if(!r.body.mfaRequired) return renderLogin(r.body.error || 'login failed');
    $('#ol-mfafield').style.display = 'block';
    $('#ol-go').textContent = 'Verify TOTP';
    $('#ol-go').onclick = async ()=>{
      const v = await api('POST','/auth/mfa',{userId:r.body.userId, code:$('#ol-mfa').value.trim()});
      if(v.body.error) return renderLogin(v.body.error);
      const role = String((v.body.user||{}).role||'').toUpperCase();
      if(role !== 'ADMIN' && role !== 'OWNER'){
        localStorage.removeItem('ah-admin-token');
        return renderLogin('this console requires the ADMIN or OWNER role (you are ' + esc(role) + ')');
      }
      S.token = v.body.token; localStorage.setItem('ah-admin-token', S.token); S.me = v.body.user;
      S.route = 'system'; renderApp();
    };
  };
}

/* ---------- screens ---------- */
async function scrSystem(){
  const r = await api('GET','/admin/overview');
  if(r.status !== 200) return '<div class="banner red"><div class="bd">'+esc(r.body.error||'unavailable')+'</div></div>';
  const o = r.body, c = o.counters||{}, st = o.stack||{};
  const chip = (state, on, off)=>'<span class="chip '+(state?'ok':'err')+'"><span class="d"></span>'+(state?on:off)+'</span>';
  return '<div class="pagehead"><div><h1>System</h1><div class="sub">Live platform health · market '+(o.marketOpen?'OPEN':'closed')+' · '+esc(o.clock||'')+' IST'+(o.tradingDay===false?' · non-trading day':'')+(o.holiday?' · '+esc(o.holiday):'')+'</div></div></div>'+
  '<div class="grid g4 mb14">'+
  kpi('Errors (open)', fmtN(c.errors && c.errors.total), fmtN(c.errors && c.errors.occurrences) + ' occurrences', (c.errors&&c.errors.total? 'var(--dn)':'var(--up)'))+
  kpi('Users', fmtN(c.users), (c.disabledUsers||0) + ' disabled')+
  kpi('Orders today', fmtN(c.ordersToday), fmtN(c.fillsToday)+' filled · '+fmtN(c.rejectsToday)+' rejected')+
  kpi('Open positions', fmtN(c.openPositions), fmtN(c.unreadAlerts)+' unread alerts')+
  '</div>'+
  '<div class="grid g2 mb14">'+
  '<div class="card"><h3>Stack</h3>'+
  '<div class="kv"><span class="k">Python engine</span><span class="v">'+chip(st.engine, 'running :8111', 'offline — research/replay degraded')+'</span></div>'+
  '<div class="kv"><span class="k">Market feed</span><span class="v">'+chip(!(st.feed&&st.feed.stale), 'yahoo · '+fmtN(st.feed&&st.feed.symbols)+' symbols'+(st.feed&&st.feed.lastError?' (lastErr: '+esc(String(st.feed.lastError).slice(0,40))+')':''), 'STALE')+'</span></div>'+
  '<div class="kv"><span class="k">WebSocket clients</span><span class="v">'+fmtN(st.ws)+'</span></div>'+
  '<div class="kv"><span class="k">Database</span><span class="v">SQLite WAL · chmod 600 · TOTP secrets AES-256-GCM at rest</span></div>'+
  '<div class="kv"><span class="k">Kill switch</span><span class="v">'+(o.kill&&o.kill.active? '<span class="chip err"><span class="d"></span>ACTIVE ('+esc(o.kill.effect)+')</span>':'<span class="chip ok"><span class="d"></span>clear</span>')+'</span></div></div>'+
  '<div class="card"><h3>Risk breakers</h3>'+((o.breakers||[]).map(b=>'<div class="kv"><span class="k">'+esc(b.name)+'</span><span class="v">'+(b.state==='TRIGGERED'?'<span class="chip err"><span class="d"></span>TRIGGERED</span>':'<span class="chip ok"><span class="d"></span>armed</span>')+'</span></div>').join('')||'<div class="xs dim">none registered</div>')+'</div>'+
  '</div>'+
  '<div class="card"><h3>Connector states (read-only — credentials never leave the server)</h3><div class="sx"><table class="t dense"><thead><tr><th>Broker</th><th>Label</th><th>Mode</th><th>Status</th><th>IP status</th><th>Last health</th></tr></thead><tbody>'+
  ((o.connectors||[]).map(x=>'<tr><td class="b sm">'+esc(x.broker)+'</td><td class="sm">'+esc(x.label||'')+'</td><td class="sm">'+esc(x.mode)+'</td><td><span class="chip '+(x.status==='ACTIVE'?'ok':x.status==='RELOGIN_REQUIRED'?'warn':'')+'"><span class="d"></span>'+esc(x.status)+'</span></td><td class="sm">'+esc(x.ip_status)+'</td><td class="xs dim">'+fmtT(x.last_health)+'</td></tr>').join('')||'<tr><td colspan="6" class="dim">no connectors</td></tr>')+
  '</tbody></table></div></div>';
}

async function scrErrors(){
  const r = await api('GET','/admin/errors' + (S.errorsAll?'?all=1':''));
  const rows = r.body.errors||[], counts = r.body.counts||{};
  return '<div class="pagehead"><div><h1>Errors</h1><div class="sub">Every caught server failure, deduplicated per scope+message with a running count. '+(counts.total||0)+' open · '+fmtN(counts.occurrences||0)+' occurrences.</div></div>'+
  '<div class="actions"><button class="btn" data-x="err-test">Generate test error</button><button class="btn" data-x="err-toggle">'+(S.errorsAll?'Hide acknowledged':'Show acknowledged')+'</button><button class="btn dng" data-x="err-clear">Clear all</button></div></div>'+
  '<div class="card pad0"><div class="sx" style="max-height:560px; overflow-y:auto"><table class="t dense"><thead><tr><th>Scope</th><th>Message</th><th>Count</th><th>First</th><th>Last</th><th>Detail</th><th></th></tr></thead><tbody>'+
  (rows.map(e=>'<tr><td class="mono xs">'+esc(e.scope)+'</td><td class="sm b tx1" style="max-width:380px">'+esc(e.message)+'</td><td class="b">'+fmtN(e.count)+'</td><td class="xs dim">'+fmtT(e.first_at)+'</td><td class="xs dim">'+fmtT(e.last_at)+'</td><td class="xs dim tx1" style="max-width:220px">'+esc(e.detail||'')+'</td><td>'+(e.ack?'<span class="xs dim">acked</span>':'<button class="btn xs" data-x="err-ack" data-id="'+esc(e.id)+'">Ack</button>')+'</td></tr>').join('')||'<tr><td colspan="7" class="dim">no errors recorded — the platform is clean</td></tr>')+
  '</tbody></table></div></div>';
}

async function scrUsers(){
  const r = await api('GET','/admin/users');
  const rows = r.body.users||[];
  return '<div class="pagehead"><div><h1>Users</h1><div class="sub">Emails are masked here by design — the console never shows identities in full, credentials, TOTP secrets or backup codes. Actions: disable/enable (kills sessions), unlock (login lockout), reset MFA (user re-enrols privately).</div></div></div>'+
  '<div class="card pad0"><div class="sx"><table class="t dense"><thead><tr><th>Email</th><th>Role</th><th>MFA</th><th>State</th><th>Sessions</th><th>Last login</th><th>Actions</th></tr></thead><tbody>'+
  (rows.map(u=>'<tr><td class="mono sm">'+esc(u.email)+'</td><td><span class="chip '+(u.role==='OWNER'?'acc':u.role==='ADMIN'?'warn':'')+'">'+esc(u.role)+'</span></td><td>'+(u.mfa_enabled?'<span class="up">enrolled</span>':'<span class="warn">pending</span>')+'</td><td>'+(u.disabled?'<span class="chip err"><span class="d"></span>disabled</span>':'<span class="chip ok"><span class="d"></span>active</span>')+'</td><td>'+fmtN(u.sessions)+'</td><td class="xs dim">'+fmtT(u.last_login)+'</td><td class="flex wrap" style="gap:4px">'+
  (u.disabled? '<button class="btn xs pri" data-x="usr-enable" data-id="'+esc(u.id)+'">Enable</button>' : '<button class="btn xs" data-x="usr-disable" data-id="'+esc(u.id)+'">Disable</button>')+
  '<button class="btn xs" data-x="usr-unlock" data-id="'+esc(u.id)+'">Unlock</button>'+
  (String(u.role).toUpperCase()!=='OWNER' ? '<button class="btn xs dng" data-x="usr-resetmfa" data-id="'+esc(u.id)+'">Reset MFA</button>' : '')+
  '</td></tr>').join('')||'<tr><td colspan="7" class="dim">no users</td></tr>')+
  '</tbody></table></div></div>';
}

async function scrConnectors(){
  const r = await api('GET','/admin/overview');
  const cs = (r.body&&r.body.connectors)||[];
  return '<div class="pagehead"><div><h1>Connectors</h1><div class="sub">Ops view of every broker connection. Encrypted configuration, client ids and secrets are NOT exposed here — manage connections from the trading workspace.</div></div></div>'+
  '<div class="card pad0"><div class="sx"><table class="t"><thead><tr><th>Broker</th><th>Label</th><th>Mode</th><th>Status</th><th>IP status</th><th>Last health</th></tr></thead><tbody>'+
  (cs.map(x=>'<tr><td class="b">'+esc(x.broker)+'</td><td>'+esc(x.label||'')+'</td><td>'+esc(x.mode)+'</td><td><span class="chip '+(x.status==='ACTIVE'?'ok':x.status==='RELOGIN_REQUIRED'?'warn':'err')+'"><span class="d"></span>'+esc(x.status)+'</span></td><td>'+esc(x.ip_status)+'</td><td class="xs dim">'+fmtT(x.last_health)+'</td></tr>').join('')||'<tr><td colspan="6" class="dim">no connectors</td></tr>')+
  '</tbody></table></div></div>'+
  '<div class="card mt14"><h3>What the ops console deliberately cannot do</h3><div class="sm tx1" style="line-height:1.8">'+
  '· No broker credentials, client ids or tokens — stored AES-256-GCM, decrypted only inside trading calls.<br>'+
  '· No order placement, cancels or position actions — admins are refused on every trading route.<br>'+
  '· No user TOTP secrets or backup codes — MFA reset re-issues enrolment to the user, never to the admin.<br>'+
  '· No full identities — emails masked; the trading workspace remains the only place users are identified.</div></div>';
}

async function scrInstruments(){
  const r = await api('GET','/admin/instruments');
  const rows = (r.body&&r.body.rows)||[];
  const cols = rows.length ? Object.keys(rows[0]).filter(k=>!['symbol','kind','lot'].includes(k)) : [];
  return '<div class="pagehead"><div><h1>Instruments</h1><div class="sub">Per-broker symbol/token mapping — ✓ means the column is filled from that broker\'s public master. The daily job refreshes these at ~06:15 IST.</div></div></div>'+
  '<div class="card pad0"><div class="sx"><table class="t dense"><thead><tr><th>Symbol</th><th>Kind</th><th>Lot</th>'+cols.map(c=>'<th>'+esc(c)+'</th>').join('')+'</tr></thead><tbody>'+
  (rows.map(rw=>'<tr><td class="b sm">'+esc(rw.symbol)+'</td><td class="sm">'+esc(rw.kind)+'</td><td class="sm">'+fmtN(rw.lot)+'</td>'+cols.map(c=>'<td class="center">'+(rw[c]?'<span class="up">✓</span>':'<span class="dim">—</span>')+'</td>').join('')+'</tr>').join('')||'<tr><td colspan="8" class="dim">no instruments</td></tr>')+
  '</tbody></table></div></div>';
}

async function scrAudit(){
  const r = await api('GET','/admin/audit?limit=300');
  const recs = r.body.records||[];
  return '<div class="pagehead"><div><h1>Audit</h1><div class="sub">Hash-chained operational trail (append-only, SHA-256 over prev hash + record). Actors are masked here; the full identity lives in the trading workspace.</div></div><div class="actions"><button class="btn" data-x="aud-verify">Verify chain</button></div></div>'+
  '<div id="opsaudverdict" class="mb14"></div>'+
  '<div class="card mb14"><h3>Algo-ID lookup (SEBI exchange identifier)</h3><div class="frow"><div style="flex:2"><input class="inp mono" id="algoid" placeholder="AH-DEP-XXXXXX — the algo_id stamped on every order audit record"></div><div style="flex:0"><button class="btn pri" id="algogo" data-x="algogo" style="margin-top:18px">Look up</button></div></div><div id="algoout" class="mt14"></div></div>'+
  '<div class="card pad0"><div class="sx" style="max-height:520px; overflow-y:auto"><table class="t dense"><thead><tr><th>Time</th><th>Actor</th><th>Action</th><th>Subject</th><th>Before → After</th><th>Hash</th></tr></thead><tbody>'+
  (recs.map(a=>'<tr><td class="mono xs">'+fmtT(a.ts)+'</td><td class="sm">'+esc(maskEmail(a.actor))+'</td><td class="b sm">'+esc(a.action)+'</td><td class="mono xs">'+esc(String(a.subject||'').slice(0,60))+'</td><td class="sm tx1">'+esc(String(a.before||'—').slice(0,30)+(a.after?' → '+String(a.after).slice(0,40):''))+'</td><td class="mono xs dim">'+esc(String(a.hash||'').slice(0,10))+'…</td></tr>').join('')||'<tr><td colspan="6" class="dim">no records</td></tr>')+
  '</tbody></table></div></div>';
}

/* performance-degradation guard fleet panel — ops monitoring + reset only */
async function scrGuards(){
  const r = await api('GET','/admin/perfguard');
  const gs = r.body.guards||[];
  return '<div class="pagehead"><div><h1>Perf-Guard</h1><div class="sub">Performance-degradation guards: live round-trips drift-checked against the backtest baseline (PF tolerance). The auto-pause fires in the trading workspace; this console monitors and can reset (disable) a guard.</div></div></div>'+
  '<div class="card pad0"><div class="sx"><table class="t"><thead><tr><th>Strategy</th><th>Algo-ID</th><th>Mode</th><th>State</th><th>Guard</th><th class="n">Round-trips</th><th class="n">Live PF / WR</th><th>Verdict</th><th></th></tr></thead><tbody>'+
  (gs.map(g=>{
    const on = g.cfg && g.cfg.enabled;
    const c = g.check || {};
    return '<tr><td class="b">'+esc(g.strategy||g.id)+'</td><td class="mono xs">'+esc(g.algoId||'—')+'</td><td>'+esc(g.mode)+'</td><td>'+esc(g.state)+'</td>'+
    '<td>'+(on? '<span class="chip ok"><span class="d"></span>armed</span>' : '<span class="chip"><span class="d"></span>off</span>')+'</td>'+
    '<td class="n">'+fmtN((g.stats||{}).trips||0)+'</td><td class="n">'+((g.stats||{}).pf??'—')+' / '+((g.stats||{}).winRate??'—')+'%</td>'+
    '<td><span class="chip '+(/BREACH/.test(String(c.verdict))?'err':/WARM/.test(String(c.verdict))?'warn':'ok')+'">'+esc(c.verdict||'—')+'</span></td>'+
    '<td>'+(on? '<button class="btn xs dng" data-x="pg-reset" data-id="'+esc(g.id)+'">Reset</button>':'')+'</td></tr>';
  }).join('')||'<tr><td colspan="9" class="dim">no deployments</td></tr>')+
  '</tbody></table></div></div>'+
  '<div class="xs dim mt8">Reset disables the guard (monitoring off). Re-arm it from Deployments → Performance guard in the trading workspace with a fresh backtest baseline.</div>';
}

/* ---------- render ---------- */
const SCREENS = {system:scrSystem, errors:scrErrors, users:scrUsers, connectors:scrConnectors, instruments:scrInstruments, audit:scrAudit, guards:scrGuards};
function renderNav(){
  $('#opsnav').innerHTML = OPSNAV.map(([r, label])=>'<button class="btn xs ghost '+(S.route===r?'':'')+'" data-x="ops-nav" data-r="'+r+'" style="'+(S.route===r?'color:var(--ops); border-color:rgba(240,166,60,.5)':'')+'">'+esc(label)+'</button>').join('');
  $('#opsme').textContent = (S.me ? maskEmail(S.me.email) + ' · ' + S.me.role : '');
}
async function renderApp(){
  $('#opslogin').style.display = 'none';
  $('#opsapp').style.display = 'block';
  renderNav();
  try{
    $('#opsmain').innerHTML = await (SCREENS[S.route]||scrSystem)();
  }catch(e){ $('#opsmain').innerHTML = '<div class="banner red"><div class="bd"><b>Screen failed</b><div class="sub">'+esc(e.message)+'</div></div></div>'; }
}
document.addEventListener('click', async e=>{
  const el = e.target.closest('[data-x]');
  if(!el) return;
  const x = el.getAttribute('data-x');
  try{
    if(x==='ops-nav'){ S.route = el.getAttribute('data-r'); renderApp(); }
    if(x==='ops-logout'){ await api('POST','/auth/logout',{}).catch(()=>{}); S.token=''; localStorage.removeItem('ah-admin-token'); S.me=null; renderLogin(); }
    if(x==='err-toggle'){ S.errorsAll = !S.errorsAll; renderApp(); }
    if(x==='err-ack'){ await api('POST','/admin/errors/ack',{id:el.getAttribute('data-id')}); toast('ok','Acknowledged','row hidden from the default view'); renderApp(); }
    if(x==='err-clear'){ await api('POST','/admin/errors/ack',{clear:true}); toast('ok','Cleared','error log emptied'); renderApp(); }
    if(x==='err-test'){ await api('POST','/admin/errors/test'); toast('ok','Synthetic error recorded','verify it appears below — this proves the pipeline'); renderApp(); }
    if(x==='aud-verify'){ const r = await api('GET','/admin/audit?limit=1');
      $('#opsaudverdict').innerHTML = r.body.ok? '<div class="banner green" style="margin-bottom:0"><div class="bd"><b>Chain intact — '+fmtN(r.body.count)+' records verified</b></div></div>' : '<div class="banner red" style="margin-bottom:0"><div class="bd"><b>CHAIN BROKEN at record '+(r.body.brokenAt||'?')+'</b></div></div>'; }
    if(x==='pg-reset'){ await api('POST','/admin/perfguard/'+el.getAttribute('data-id')+'/reset',{}); toast('ok','Guard reset','disabled — re-arm from the trading workspace'); renderApp(); }
    if(x==='algogo'){
      const id = ($('#algoid')||{value:''}).value.trim().toUpperCase();
      const out = $('#algoout');
      if(!out) return;
      if(!id){ out.innerHTML = '<div class="banner amber" style="margin-bottom:0"><div class="bd b">Enter an Algo-ID first (format AH-…)</div></div>'; return; }
      const r = await api('GET','/admin/algo/' + encodeURIComponent(id));
      if(r.body.error){ out.innerHTML = '<div class="banner red" style="margin-bottom:0"><div class="bd b">'+esc(r.body.error)+'</div></div>'; return; }
      const d = r.body.deployment;
      out.innerHTML = (d? '<div class="banner blue" style="margin-bottom:10px"><div class="bd"><b>'+esc(d.strategy_name||d.id)+' — '+esc(d.algo_id)+'</b><div class="xs dim">'+esc(d.mode)+' · '+esc(d.state)+' · capital ₹'+fmtN(d.capital)+' · broker '+esc(d.broker||'—')+' · created '+fmtT(d.created_at)+'</div></div></div>' : '<div class="banner amber" style="margin-bottom:10px"><div class="bd b">No deployment carries this Algo-ID (it may predate deployments or be mistyped)</div></div>') +
        '<div class="xs dim mb8">'+r.body.recordCount+' audit record(s) reference this identifier:</div>'+
        '<div class="sx" style="max-height:260px; overflow-y:auto"><table class="t dense"><thead><tr><th>Time</th><th>Action</th><th>Subject</th><th>Detail</th></tr></thead><tbody>'+
        ((r.body.records||[]).map(a=>'<tr><td class="mono xs">'+fmtT(a.ts)+'</td><td class="b sm">'+esc(a.action)+'</td><td class="mono xs">'+esc(String(a.subject||'').slice(0,40))+'</td><td class="sm tx1">'+esc(String(a.after||'').slice(0,60))+'</td></tr>').join('')||'<tr><td colspan="4" class="dim">no matching audit records</td></tr>')+'</tbody></table></div>';
    }
    if(x==='usr-disable' || x==='usr-enable' || x==='usr-unlock' || x==='usr-resetmfa'){
      const op = {['usr-disable']:'disable',['usr-enable']:'enable',['usr-unlock']:'unlock',['usr-resetmfa']:'reset-mfa'}[x];
      if(op==='reset-mfa' && !confirm('Reset MFA for this user? They re-enrol on their next login; no secret is shown to you.')) return;
      const r = await api('POST','/admin/users/'+el.getAttribute('data-id')+'/'+op, {});
      if(r.body.error) toast('err','Refused', r.body.error);
      else toast('ok','Done', r.body.note || 'updated');
      renderApp();
    }
  }catch(err){ toast('err','Action failed', String(err.message||err).slice(0,160)); }
});

/* auto-refresh System + Errors every 15 s */
setInterval(()=>{ if(S.token && (S.route==='system'||S.route==='errors')) renderApp(); }, 15000);

(async ()=>{
  if(!S.token){ renderLogin(); return; }
  const me = await api('GET','/me').catch(()=>({status:401}));
  if(me.status !== 200 || !['ADMIN','OWNER'].includes(String((me.body.user||{}).role||'').toUpperCase())){ localStorage.removeItem('ah-admin-token'); S.token=''; renderLogin(); return; }
  S.me = me.body.user;
  renderApp();
})();
