'use strict';
/* Risk Center + kill-switch / limit modals (moved from the monolith) */
import { $, $$, esc, fmtN, fmtINR, fmtC, fmtPx, fmtP, ic, S, api, toast, openModal, closeModal, banner, killBanner, ctx, stepUpThen } from '../lib/state.js';
import { kpi } from './command.js';
import { allocPanel } from './portfolio.js';

async function scrRisk(){
  const r = await api('GET','/risk'); const d = r.body;
  return '<div class="pagehead"><div><h1>Risk Center</h1><div class="sub">The risk engine sits in the order path and cannot be bypassed. Limit changes are audited; kill switches require password confirmation.</div></div><div class="actions"><button class="btn" data-x="set-funds">Set funds</button><button class="btn dng" data-x="kill">'+ic.stop+' Kill switch…</button></div></div>'+
  killBanner(d.kill)+
  '<div class="grid g4 mb14">'+kpi('Day P&L','<span class="'+((d.dayPnl||0)>=0?'up':'dn')+'">'+((d.dayPnl||0)>=0?'+':'')+fmtINR(d.dayPnl)+'</span>','realised + MTM','var(--up)')+kpi('Exposure',fmtC(d.exposure),'cap from limits','var(--acc2)')+kpi('Breakers',(d.breakers||[]).filter(b=>b.state==='TRIGGERED').length+' / '+(d.breakers||[]).length,'triggered','var(--warn)')+kpi('Kill switch',d.kill&&d.kill.active?'ACTIVE':'armed',esc(d.kill&&d.kill.scope||''),'var(--dn)')+'</div>'+
  '<div class="grid g2 mb14"><div class="card pad0"><h3 style="padding:12px 16px 0">Limits (workspace · connection · strategy)</h3><div class="sx"><table class="t dense"><thead><tr><th>Scope</th><th>Key</th><th class="n">Value</th><th></th></tr></thead><tbody>'+((d.limits||[]).map(l=>'<tr><td>'+esc(l.scope)+'</td><td class="b">'+esc(l.key)+'</td><td class="n mono">'+(l.value_num??'—')+'</td><td><button class="btn xs" data-x="limit-edit" data-id="'+l.id+'" data-v="'+l.value_num+'">Edit</button></td></tr>').join('')||'<tr><td colspan="4" class="dim">no limits set — add workspace daily-loss-pct etc.</td></tr>')+'</tbody></table></div><div style="padding:8px 16px 12px"><button class="btn sm" data-x="limit-add">'+ic.plus+' Add limit</button> <span class="xs dim">keys: daily-loss-pct · exposure-cap · price-band-pct · margin-buffer-pct · order-rate-min</span></div></div>'+
  '<div class="card"><h3>Circuit breakers</h3>'+(d.breakers||[]).map(b=>'<div class="kv"><span class="k">'+esc(b.name)+'</span><span class="v '+(b.state==='TRIGGERED'?'dn':'up')+'">'+b.state+'</span></div>').join('')+'</div></div>'+
  allocPanel()+
  '<div class="card pad0"><h3 style="padding:12px 16px 0">Risk events</h3><div class="sx"><table class="t dense"><thead><tr><th>Time</th><th>Kind</th><th>Scope</th><th>Detail</th></tr></thead><tbody>'+((d.events||[]).map(e=>'<tr><td class="mono xs">'+esc((e.ts||'').slice(5,19))+'</td><td>'+esc(e.kind)+'</td><td>'+esc(e.scope)+'</td><td class="sm tx1">'+esc(e.detail||'')+'</td></tr>').join('')||'<tr><td colspan="4" class="dim">clean</td></tr>')+'</tbody></table></div></div>';
}

/* v11: allocator state loads when the screen mounts (app.js calls loadAllocations) */
function killModal(){
  openModal('<div class="mhead"><span style="color:var(--dn)">'+ic.stop+'</span><h2>Kill switch</h2></div><div class="mbody">'+
  banner('red','This pauses real risk-taking immediately','New entries blocked · exchange-resident stops keep working · resume requires confirmation.')+
  '<label class="lbl2">Scope</label><select class="sel" id="kscope"><option value="platform">Platform (everything)</option>'+S.brokers.map(b=>'<option value="connection:'+b.id+'">Connection — '+esc(b.broker)+'</option>').join('')+'</select>'+
  '<label class="lbl2 mt14">Effect</label><select class="sel" id="keffect"><option value="pause">Pause entries only (stops retained)</option><option value="flatten">Pause + square-off intraday</option></select>'+
  '<div class="xs dim mt8">Requires password confirmation — the capability token lives 5 minutes.</div></div>'+
  '<div class="mfoot"><button class="btn" data-x="close-ovl">Cancel</button><button class="btn dng" id="killgo">Trigger kill switch</button></div>');
  $('#killgo').onclick = ()=>{ stepUpThen(async cap=>{ const r=await api('POST','/risk/kill',{scope:$('#kscope').value, effect:$('#keffect').value, stepUpCap:cap}); closeModal(); toast('err','Kill switch triggered', JSON.stringify(r.body).slice(0,120)); ctx.safeRender(); }, 'trigger the kill switch'); };
}

function limitModal(id, cur){
  openModal('<div class="mhead">'+ic.zap+'<h2>'+(id?'Edit limit':'Add limit')+'</h2></div><div class="mbody">'+
  (id? '<input class="inp mono" id="lmv" type="number" value="'+esc(cur??'')+'" step="0.1">'
      : '<div class="frow"><div><label class="lbl2">Scope</label><select class="sel" id="lms"><option>workspace</option><option>connection</option><option>strategy</option></select></div><div><label class="lbl2">Key</label><input class="inp" id="lmk" placeholder="daily-loss-pct"></div><div><label class="lbl2">Value</label><input class="inp mono" id="lmv" type="number" step="0.1"></div></div>')+
  '<div class="xs dim mt8">Changes are audit-logged immediately.</div></div><div class="mfoot"><button class="btn" data-x="close-ovl">Cancel</button><button class="btn pri" id="lmgo">Save</button></div>');
  $('#lmgo').onclick = async ()=>{
    let r;
    if(id){ const row=(await api('GET','/risk')).body.limits.find(l=>l.id===id); r=await api('POST','/risk/limits',{scope:row.scope, key:row.key, scopeRef:row.scope_ref, value:parseFloat($('#lmv').value)}); }
    else r=await api('POST','/risk/limits',{scope:$('#lms').value, key:$('#lmk').value, scopeRef:'*', value:parseFloat($('#lmv').value)});
    closeModal(); toast('ok','Limit saved'); ctx.safeRender();
  };
}

/* ---------- module exports ---------- */
export { scrRisk, killModal, limitModal };
