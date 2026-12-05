'use strict';
/* Audit trail, Alerts inbox, Account (self-service security) */
import { $, $$, esc, fmtN, fmtINR, fmtC, fmtPx, fmtP, ic, S, api, toast, ctx } from '../lib/state.js';

async function scrAudit(){
  const r = await api('GET','/audit');
  const recs = r.body.records||[];
  return '<div class="pagehead"><div><h1>Audit</h1><div class="sub">Append-only, hash-chained (SHA-256: each record hashes the previous hash + record). Export for compliance.</div></div><div class="actions"><button class="btn" data-x="audit-verify">'+ic.ok+' Verify chain</button><button class="btn" data-x="audit-export">'+ic.dl+' Export JSON</button></div></div>'+
  '<div id="auditverdict" class="mb14"></div>'+
  '<div class="card pad0"><div class="sx" style="max-height:520px; overflow-y:auto"><table class="t dense"><thead><tr><th>Time</th><th>Actor</th><th>Action</th><th>Subject</th><th>Before → After</th><th>Hash</th></tr></thead><tbody>'+recs.map(a=>'<tr><td class="mono xs">'+esc((a.ts||'').slice(0,19).replace('T',' '))+'</td><td class="sm">'+esc(a.actor)+'</td><td class="b sm">'+esc(a.action)+'</td><td class="mono xs">'+esc(a.subject)+'</td><td class="sm tx1">'+esc((a.before||'—')+(a.after?' → '+a.after:''))+'</td><td class="mono xs dim">'+esc((a.hash||'').slice(0,10))+'…</td></tr>').join('')+'</tbody></table></div></div>';
}

/* ---------- screen: alerts + v11 outbound notification channels ---------- */
const NCH = {channels:null, events:[], busy:false, err:null};
async function loadChannels(){
  const r = await api('GET','/alerts/channels', undefined, {toast:false}).catch(()=>null);
  if(r && r.status===200){ NCH.channels = r.body.channels||[]; NCH.events = r.body.events||[]; }
  else { NCH.err = (r && r.body && r.body.error) || 'channels unavailable'; }
}
function channelsCard(){
  const rows = (NCH.channels||[]).map(c=>'<tr><td class="b">'+esc(c.label||c.kind)+'</td><td><span class="chip acc">'+esc(c.kind)+'</span></td><td class="sm mono">'+esc(JSON.stringify(c.dest||{}))+'</td><td class="xs dim">'+esc(String(c.events||'*').replace(/,/g,' · '))+'</td><td>'+(c.active?'<span class="chip ok"><span class="d"></span>active</span>':'<span class="chip">off</span>')+'</td><td>'+(c.lastTestOk==null? '<span class="xs dim">untested</span>' : c.lastTestOk? '<span class="chip ok">test OK</span>' : '<span class="chip err">test failed</span>')+'</td><td><div class="acts"><button class="btn xs pri" data-x="nch-test" data-id="'+c.id+'">Test</button><button class="btn xs dng" data-x="nch-del" data-id="'+c.id+'">Remove</button></div></td></tr>').join('');
  return '<div class="card mt14 pad0"><h3 style="padding:12px 16px 0">Outbound notification channels <span class="xs dim" style="font-weight:400">— encrypted destinations · masked on read · dispatch on order.filled / order.rejected / runner.token_expired / perf_guard.paused / kill_switch.activated / eod.reconciled</span></h3>'+
  '<div class="sx"><table class="t dense"><thead><tr><th>Label</th><th>Kind</th><th>Destination (masked)</th><th>Events</th><th>State</th><th>Test</th><th></th></tr></thead><tbody>'+(rows||'<tr><td colspan="7" class="dim">no channels configured — alerts stay inside AlgoHub until you add one</td></tr>')+'</tbody></table></div>'+
  '<div class="frow" style="padding:8px 16px 14px">'+
  '<div><label class="lbl2">Kind</label><select class="sel" id="nch-kind"><option value="telegram">Telegram (Bot Token + Chat ID)</option><option value="discord">Discord webhook</option><option value="webhook">Custom HTTPS webhook (HMAC-signed)</option></select></div>'+
  '<div><label class="lbl2">Label</label><input class="inp" id="nch-label" placeholder="Desk alerts"></div>'+
  '<div style="align-self:end"><button class="btn sm pri" id="nch-add">'+(NCH.busy?'<span class="spin"></span>':'Add channel')+'</button></div></div>'+
  '<div id="nch-fields" style="padding:0 16px 12px" class="xs dim">Destination secrets are stored encrypted (AES-256-GCM), shown masked, never exported and never rendered in the ops console.</div>'+
  '</div>';
}
function nchFields(){
  const kind = ($('#nch-kind')||{}).value || 'telegram';
  const f = kind==='telegram'
    ? '<div class="frow"><div><label class="lbl2">Bot token (from @BotFather)</label><input class="inp mono" id="nch-dest-botToken" type="password" placeholder="123456789:AA…"></div><div><label class="lbl2">Chat ID</label><input class="inp mono" id="nch-dest-chatId" placeholder="123456789 or @channel"></div></div>'
    : kind==='discord'
    ? '<div class="frow"><div><label class="lbl2">Discord webhook URL</label><input class="inp mono" id="nch-dest-webhookUrl" type="password" placeholder="https://discord.com/api/webhooks/…"></div></div>'
    : '<div class="frow"><div><label class="lbl2">HTTPS URL (https:// required)</label><input class="inp mono" id="nch-dest-url" placeholder="https://ops.example.com/alerts"></div><div><label class="lbl2">HMAC secret (≥16 chars, optional)</label><input class="inp mono" id="nch-dest-secret" type="password" placeholder="signs timestamp.nonce.body"></div></div>';
  const box = $('#nch-fields'); if(box){ box.className=''; box.innerHTML = f; }
}
function bindChannels(){
  const k = $('#nch-kind'); if(k) k.onchange = nchFields;
  const add = $('#nch-add'); if(add) add.onclick = async ()=>{
    const kind = ($('#nch-kind')||{}).value || 'telegram';
    const dest = {};
    document.querySelectorAll('#nch-fields [id^=nch-dest-]').forEach(i=>{ const key = i.id.replace('nch-dest-',''); if(i.value.trim()) dest[key] = i.value.trim(); });
    NCH.busy = true;
    const r = await api('POST','/alerts/channels',{kind, label: ($('#nch-label')||{}).value || kind, dest});
    NCH.busy = false;
    if(r.status===200){ toast('ok','Channel added', kind+' destination stored encrypted — run a Test to verify delivery'); }
    else toast('err','Channel rejected', (r.body&&r.body.error||'').slice(0,160));
    await loadChannels(); ctx.safeRender();
  };
  document.querySelectorAll('[data-x=nch-test]').forEach(b=> b.onclick = async ()=>{
    const r = await api('POST','/alerts/channels/'+b.getAttribute('data-id')+'/test');
    toast(r.body&&r.body.ok?'ok':'err','Test dispatch', (r.body&&r.body.detail||'').slice(0,140));
    await loadChannels(); ctx.safeRender();
  });
  document.querySelectorAll('[data-x=nch-del]').forEach(b=> b.onclick = async ()=>{
    await api('DELETE','/alerts/channels/'+b.getAttribute('data-id'));
    toast('ok','Channel removed','destination wiped (audited)');
    await loadChannels(); ctx.safeRender();
  });
}

/* ---------- screen: alerts ---------- */
async function scrAlerts(){
  const r = await api('GET','/alerts');
  await loadChannels();
  return '<div class="pagehead"><div><h1>Alerts</h1><div class="sub">Server-generated alerts stream here live over WebSocket. Outbound channels forward the six structured events to your own destinations.</div></div></div>'+
  '<div class="card pad0"><div class="sx"><table class="t"><thead><tr><th>Severity</th><th>Alert</th><th>Detail</th><th>Time</th><th></th></tr></thead><tbody>'+((r.body.alerts||[]).map(a=>'<tr><td><span class="chip '+(a.severity==='CRITICAL'||a.severity==='ERR'?'err':a.severity==='WARN'?'warn':'ok')+'">'+a.severity+'</span></td><td class="b">'+esc(a.title)+'</td><td class="sm tx1" style="max-width:420px">'+esc(a.body||'')+'</td><td class="mono xs">'+esc((a.ts||'').slice(5,19))+'</td><td>'+(a.read?'<span class="xs dim">read</span>':'<button class="btn xs" data-x="alert-read" data-id="'+a.id+'">Ack</button>')+'</td></tr>').join('')||'<tr><td colspan="5" class="dim">no alerts</td></tr>')+'</tbody></table></div></div>'+
  channelsCard();
}

/* ---------- screen: account (self-service security — the ops console lives at /admin) ---------- */
async function scrAccount(){
  const h = await api('GET','/health').catch(()=>({body:{}}));
  const role = (S.me||{}).role || 'USER';
  return '<div class="pagehead"><div><h1>Account</h1><div class="sub">Your sign-in security and workspace guidance. Server operations live in the separate Admin Console.</div></div></div>'+
  '<div class="grid g2 mb14">'+
  '<div class="card"><h3>Profile</h3><div class="kv"><span class="k">Email</span><span class="v">'+esc((S.me||{}).email||'')+'</span></div>'+
  '<div class="kv"><span class="k">Role</span><span class="v"><span class="chip acc">'+esc(role)+'</span></span></div>'+
  '<div class="kv"><span class="k">Sign-in</span><span class="v">email + password (no second factor)</span></div>'+
  '<div class="kv"><span class="k">Session</span><span class="v">12 h · other devices revoked on password change</span></div></div>'+
  '<div class="card"><h3>Security actions</h3><div class="sm tx1 mb8">Simple login is enabled on this deployment. Sensitive actions (kill switch, LIVE deployment) ask you to re-confirm your password. Changing the password revokes every other session.</div><div class="flex wrap"><button class="btn sm" data-x="acc-pass">Change password</button><button class="btn sm dng" data-x="acc-logoutall">Log out all devices</button></div></div></div>'+
  '<div class="card mb14"><h3>Workspace stack</h3><div class="kv"><span class="k">Node API</span><span class="v up">running · :'+location.port+'</span></div>'+
  '<div class="kv"><span class="k">Python engine</span><span class="v '+(h.body.engine?'up':'dn')+'">'+(h.body.engine?'running :8111':'offline')+'</span></div>'+
  '<div class="kv"><span class="k">Market feed</span><span class="v">'+esc((h.body.feed||{}).provider||'—')+(h.body.feed&&h.body.feed.stale?' (STALE)':'')+'</span></div></div>'+
  '<div class="card"><h3>Runbook — enabling a real broker</h3><div class="sm tx1" style="line-height:1.8">1. Get API access from your broker (Kite Connect app or SmartAPI keys…).<br>2. Whitelist this machine’s static IP at the broker (2026 rule).<br>3. Brokers → Connect → choose broker; paste credentials (stored encrypted).<br>4. Run the instrument-master job per broker to map symbols/tokens.<br>5. Test connection (or “Test all” for a parallel sweep), keep limits small, and deploy only when ready — every deployment confirms with your password (step-up).<br>6. Verify with your broker’s certification checklist before real money.</div></div>';
}
/* ---------- module exports ---------- */
export { scrAudit, scrAlerts, scrAccount, loadChannels, bindChannels, nchFields };
