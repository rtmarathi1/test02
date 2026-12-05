'use strict';
/* Deployments (Algo-IDs, perf guard, v10 Webhook Trigger drawer) */
import { $, $$, esc, fmtN, fmtINR, fmtC, fmtPx, fmtP, ic, S, api, toast, openModal, closeModal, drawer, banner, killBanner, stageChip, ctx } from '../lib/state.js';
import { modeChip, stateChip } from './command.js';

/* ---------- screen: deployments ---------- */
async function scrDeployments(){
  const [r, conn] = await Promise.all([api('GET','/deployments'), api('GET','/brokers')]);
  const deps = r.body.deployments||[]; S.brokers = conn.body.connectors||[];
  const rk = (await api('GET','/risk')).body;
  return '<div class="pagehead"><div><h1>Deployments</h1><div class="sub">The runner evaluates RUNNING deployments on real bars via the engine; entries flow through the risk engine to the connector. Pause any time — exchange-resident stops stay.</div></div><div class="actions"><button class="btn pri" data-x="new-deployment">'+ic.plus+' New deployment</button></div></div>'+
  killBanner(rk.kill)+
  (deps.length? deps.map(d=>'<div class="card mb14"><div class="flex mb8"><div><div class="b" style="font-size:14px">'+esc((d.strategy||{}).name||d.strategy_id)+' <span class="mono dim">v'+d.version+'</span>'+(d.algo_id? ' <span class="mono chip" title="SEBI exchange algo identifier — stamped on every order audit record">'+esc(d.algo_id)+'</span>':'')+'</div><div class="xs dim">'+esc(d.mode)+' · capital '+fmtC(d.capital)+' · ×'+d.multiplier+'</div></div><div style="margin-left:auto" class="flex">'+modeChip(d.mode)+stateChip(d.state)+'</div></div>'+
  '<div class="flex wrap">'+(d.signals||[]).slice(0,3).map(s=>'<span class="chip"><span class="d"></span>signal '+esc((s.created_at||'').slice(11,19))+'</span>').join('')+( (d.signals||[]).length? '':'<span class="xs dim">no signals yet — the runner checks every 60 s while the market is open</span>')+'</div>'+
  '<div class="flex mt14 wrap">'+(d.state==='RUNNING'?'<button class="btn sm" data-x="dep-op" data-id="'+d.id+'" data-op="pause">Pause</button>':'<button class="btn sm pri" data-x="dep-op" data-id="'+d.id+'" data-op="resume">Resume</button>')+'<button class="btn sm" data-x="dep-op" data-id="'+d.id+'" data-op="stop">Stop</button><button class="btn sm" data-x="dep-perf" data-id="'+d.id+'">Performance guard</button><button class="btn sm" data-x="dep-webhook" data-id="'+d.id+'">'+ic.zap+' Webhook trigger</button></div>'+
  '<div id="perf-'+d.id+'" class="mt8"></div></div>').join('') : '<div class="card">No deployments yet.</div>');
}

/* ==================== v10: Webhook Trigger drawer ==================== */
/* ==================== v10: Webhook Trigger drawer (Deployments) ==================== */
async function webhookDrawer(id){
  const r = await api('GET','/deployments');
  const d = ((r.body||{}).deployments||[]).find(x=>x.id===id);
  if(!d){ toast('err','Deployment gone','refresh and retry'); return; }
  const url = location.origin + '/api/webhooks/tv/' + d.id;
  drawer('<div class="dhead"><div><h2 class="b">Webhook trigger</h2><div class="xs dim">'+esc((d.strategy||{}).name||d.strategy_id)+' · '+esc(d.algo_id||'')+'</div></div><button class="btn xs" style="margin-left:auto" data-x="close-ovl">✕</button></div>'+
  '<div class="dbody">'+
  '<div class="kv"><span class="k">Live URL (copy into TradingView webhook)</span></div>'+
  '<div class="rawbox" id="wh-url">'+esc(url)+'</div><div class="flex mt8"><button class="btn sm" id="wh-copy-url">Copy URL</button></div>'+
  '<div class="mt14"><b class="sm">Secret (HMAC-SHA256)</b><div class="xs dim mb8">The secret signs <span class="mono">timestamp.nonce.rawBody</span>; it is stored encrypted at rest and shown exactly ONCE. Rotate any time — the old secret stops working immediately.</div></div>'+
  '<div id="wh-secret" class="mb8"><div class="xs dim">Not generated yet — rotate to issue one.</div></div>'+
  '<div class="flex"><button class="btn sm pri" id="wh-rotate">'+ic.zap+' '+(d._hasSecret? 'Rotate secret':'Generate secret')+'</button></div>'+
  '<div class="mt14"><b class="sm">Ready-to-paste alert template</b><div class="xs dim mb8">TradingView cannot set dynamic headers — put timestamp/nonce/signature in the body; the server accepts both. The snippet below computes all three.</div></div>'+
  '<div class="rawbox" style="white-space:pre; overflow-x:auto">POST '+esc(url)+'\nContent-Type: application/json\n\nX-AlgoHub-Timestamp: {{utc_unix_seconds}}\nX-AlgoHub-Nonce: {{uuid}}\nX-AlgoHub-Signature: {{hmac_sha256(secret, "{{ts}}.{{nonce}}.{{rawBody}}")}}\n\n{"secret_check":"never put the secret in the body","symbol":"NIFTY","side":"BUY","qty":75,"price":151.5}\n\n// side: BUY | SELL | EXIT — EXIT flattens the deployment\'s positions\n// every valid trigger routes through RiskEngine → MPP collar → TOPS → OrderManager\n// and is audited as webhook.executed with the deployment Algo-ID.</div>'+
  '<div class="mt14 banner amber"><span>'+ic.warn+'</span><div class="bd"><b>Replay protection is automatic</b><div class="sub">Timestamps outside ±60 s are refused (401 STALE_TIMESTAMP); a reused nonce is dropped (409 REPLAY_DETECTED). Privacy guard: payloads carrying forbidden fields (passwords, PINs, TOTP secrets, PAN…) are hard-rejected.</div></div></div>'+
  '</div>');
  $('#wh-copy-url').onclick = ()=>{ navigator.clipboard && navigator.clipboard.writeText(url); toast('ok','URL copied','paste it into your alerting tool'); };
  $('#wh-rotate').onclick = async ()=>{
    const s = await api('POST','/deployments/'+id+'/webhook-secret', {});
    if(s.body && s.body.secret){
      $('#wh-secret').innerHTML = '<div class="rawbox" style="word-break:break-all">'+esc(s.body.secret)+'</div><div class="flex mt8"><button class="btn sm" id="wh-copy-sec">Copy secret</button></div><div class="xs dim mt8">'+esc(s.body.note||'')+'</div>';
      const c = $('#wh-copy-sec'); if(c) c.onclick = ()=>{ navigator.clipboard && navigator.clipboard.writeText(s.body.secret); toast('ok','Secret copied','store it in your alerting tool — it is never shown again'); };
      auditNote();
    } else toast('err','Secret failed', (s.body&&s.body.error||'').slice(0,140));
  };
  function auditNote(){ /* secret issuance is already in the audit chain */ }
}

/* ---------- deployment listeners (dep-perf + dep-webhook, moved from the monolith) ---------- */
document.addEventListener('click', async e=>{
  const el = e.target.closest('[data-x]'); if(!el) return;
  const x = el.getAttribute('data-x');
  if(x==='dep-webhook'){ webhookDrawer(el.getAttribute('data-id')); }
  if(x==='dep-perf'){ const id=el.getAttribute('data-id');
    const r = await api('GET','/deployments/'+id+'/perf'); const g = r.body;
    openModal('<div class="mhead">'+ic.shield+'<h2>Performance-degradation guard</h2></div><div class="mbody">'+
    '<div class="sm tx1 mb8">Spec requirement: the strategy auto-pauses when live results drift from the backtest baseline beyond a set tolerance. Capture the baseline from the Research Lab (profit factor + win rate of the last backtest), then the guard watches live round-trips.</div>'+
    '<div class="kv"><span class="k">Live round-trips</span><span class="v">'+((g.stats||{}).trips||0)+'</span></div>'+
    '<div class="kv"><span class="k">Live PF / win rate</span><span class="v">'+((g.stats||{}).pf||'—')+' · '+((g.stats||{}).winRate||'—')+'%</span></div>'+
    '<div class="kv"><span class="k">Verdict</span><span class="v">'+esc((g.check&&g.check.verdict)||'guard off')+'</span></div>'+
    '<div class="frow mt8"><div><label class="lbl2">Baseline PF (backtest)</label><input class="inp mono" id="pg-pf" value="'+((g.cfg||{}).baselinePf||'')+'"></div>'+
    '<div><label class="lbl2">Baseline win rate %</label><input class="inp mono" id="pg-wr" value="'+((g.cfg||{}).baselineWinRate||'')+'"></div>'+
    '<div><label class="lbl2">PF tolerance</label><input class="inp mono" id="pg-tol" value="'+((g.cfg||{}).tolerancePf==null?'0.5':(g.cfg.tolerancePf))+'"></div>'+
    '<div><label class="lbl2">Min round-trips</label><input class="inp mono" id="pg-min" value="'+((g.cfg||{}).minTrades||5)+'"></div></div></div>'+
    '<div class="mfoot"><button class="btn" data-x="close-ovl">Cancel</button><button class="btn pri" id="pg-save">Save + arm guard</button></div>');
    $('#pg-save').onclick = async ()=>{
      await api('POST','/deployments/'+id+'/perf-baseline',{pf:parseFloat($('#pg-pf').value)||0, winRate:parseFloat($('#pg-wr').value)||0,
        tolerancePf:$('#pg-tol').value, minTrades:parseInt($('#pg-min').value)||5});
      const c = await api('POST','/deployments/'+id+'/perf-check');
      closeModal(); toast(c.body&&String(c.body.verdict).includes('BREACH')?'err':'ok','Performance guard', String((c.body||{}).verdict||'armed')); ctx.safeRender();
    };
  }
});

/* ---------- module exports ---------- */
export { scrDeployments, webhookDrawer };
