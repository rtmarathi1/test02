'use strict';
/* 7-stage strategy Builder — state (B), palette, lint panel + its own listeners */
import { $, $$, esc, fmtN, fmtINR, fmtC, fmtPx, fmtP, ic, S, api, toast, openModal, closeModal, banner, stageChip, go, ctx, stepUpThen } from '../lib/state.js';
import { BLOCKS, BLOCK_DEFAULTS, SIZING_DEFAULTS, CATALOGUE, TEMPLATES, blockClass } from './strategies.js';

/* ---------- screen: builder ---------- */
export let B = null;
export function setB(v){ B = v; }
function newDef(){ return {universe:{inst:'NIFTY'},schedule:{days:['MON','TUE','WED','THU','FRI'],windows:[['09:20','14:45']],squareOff:'15:10',expiryRule:'No new entries on expiry day'},conditions:[],actions:[{b:'Buy',p:{inst:'NIFTY',type:'MARKET',product:'NRML'}}],sizing:{mode:'Fixed risk',p:{riskPct:0.5,capLots:2}},exits:[{b:'ATR stop',p:{mult:2,period:14,}},{b:'Time exit',p:{bars:10}}],risk:{dailyLossPct:1,weeklyLossPct:3,maxTrades:4,maxLots:4,priceBand:'±2%',marginBuffer:30,slippageGuard:'0.5%',cooldown:15},failure:{stale:'Pause entries, keep stops',disconnect:'Pause all, keep stops',token:'Alert + pause entries',partial:'Accept rest, cancel remainder',reject:'Pause after 3 in 5 min',stopReject:'Flatten immediately',leg:'Roll back all legs',restart:'Safe mode (exits only)'}}; }
function condBlock(c, i, list){
  const params = Object.entries(c.p||{});
  return '<div class="rulecard"><div class="rh"><span class="tag">'+esc(list)+'</span><b>'+esc(c.b)+'</b><span class="rm"><button class="btn xs ghost" data-x="b-del" data-list="'+list+'" data-i="'+i+'">✕</button></span></div><div class="rulep">'+
  params.map(([k,v])=>'<div class="f narrow"><label class="lbl2">'+esc(k)+'</label><input class="inp mono" data-x="b-param" data-list="'+list+'" data-i="'+i+'" data-k="'+esc(k)+'" value="'+esc(String(v))+'"></div>').join('')+'</div></div>';
}
async function scrBuilder(id){
  if(!B || B.id !== id){
    if(id && id !== 'new'){ const r = await api('GET','/strategies/'+id); B = {id, name:r.body.strategy.name, def:JSON.parse(r.body.strategy.definition||'{}'), stage:3, lint:null}; }
    else { B = {id:'new', name:'Untitled strategy', def:newDef(), stage:1, lint:null}; }
  }
  const st = B.def;
  const stages = ['Universe','Schedule','Conditions','Actions','Sizing','Exits','Risk & failure'];
  return '<div class="pagehead"><div><h1>Strategy Builder — '+esc(B.name)+'</h1></div><div class="actions"><button class="btn" data-x="b-validate">'+ic.ok+' Validate (server)</button><button class="btn pri" data-x="b-save">Save version</button></div></div>'+
  '<div class="stepper">'+stages.map((s,i)=>'<button class="step'+(B.stage===i+1?' active':'')+'" data-x="b-stage" data-i="'+(i+1)+'"><span class="num">'+(i+1)+'</span><span>'+s+'</span></button>').join('')+'</div>'+
  '<div class="builder"><div class="bpal"><h3>Block library</h3>'+
  Object.entries(BLOCKS).map(([cat,items])=>'<div class="bcat">'+esc(cat)+'</div>'+items.map(it=>{const cls=blockClass(it); return '<button class="blk" data-x="b-add" data-cat="'+esc(cat)+'" data-b="'+esc(it)+'">'+esc(it)+(cls?' <span class="xs" style="color:var(--tx2)">· '+cls+'</span>':'')+'</button>';}).join('')).join('')+'</div>'+
  '<div class="bwork" id="bwork">'+bStageWork()+'</div>'+
  '<div class="inspector" id="binsp">'+(B.lint? bLintPanel() : '<div class="card"><h3>Validation</h3><div class="sm tx1">Run “Validate” to lint (server) and compile (Python engine).</div></div>')+
  '<div class="card"><h3>Plain-language summary</h3>'+bSummary()+'</div></div></div>'+
  '<div id="bvalidate-out" class="mt14"></div>';
}
function bStageWork(){
  const d = B.def;
  if(B.stage===1) return '<h2 class="mb8">1 · Universe</h2><div class="frow"><div><label class="lbl2">Instrument</label><select class="sel" data-x="b-uni"><option'+(d.universe.inst==='NIFTY'?' selected':'')+'>NIFTY</option><option'+(d.universe.inst==='BANKNIFTY'?' selected':'')+'>BANKNIFTY</option><option'+(d.universe.inst==='RELIANCE'?' selected':'')+'>RELIANCE</option><option'+(d.universe.inst==='HDFCBANK'?' selected':'')+'>HDFCBANK</option><option'+(d.universe.inst==='TCS'?' selected':'')+'>TCS</option></select></div></div>'+
  '<div class="card mt14"><h3>Instrument master fields</h3><div class="sm tx1">Symbol · exchange · lot size · tick · expiry — loaded from the daily master job. Whole lots only.</div></div>';
  if(B.stage===2) return '<h2 class="mb8">2 · Schedule</h2><label class="lbl2">Days</label><div class="flex wrap mb14">'+['MON','TUE','WED','THU','FRI'].map(day=>'<button class="chip '+((d.schedule.days||[]).includes(day)?'acc':'')+'" data-x="b-day" data-d="'+day+'">'+day+'</button>').join('')+'</div><div class="frow"><div><label class="lbl2">Entry window</label><input class="inp mono" data-x="b-win" value="'+esc((d.schedule.windows||[['','']])[0].join('–'))+'"></div><div><label class="lbl2">Square-off</label><input class="inp mono" data-x="b-sq" value="'+esc(d.schedule.squareOff||'')+'"></div><div><label class="lbl2">Expiry rule</label><input class="inp" data-x="b-exp" value="'+esc(d.schedule.expiryRule||'')+'"></div></div>';
  if(B.stage===3){ const reg=d.regime&&d.regime.enabled;
    const listName = B.condTarget||'conditions';
    const list = reg? (listName==='trendRules'? (d.trendRules=d.trendRules||[]) : listName==='rangeRules'? (d.rangeRules=d.rangeRules||[]) : (d.conditions=d.conditions||[])) : (d.conditions=d.conditions||[]);
    return '<h2 class="mb8">3 · Conditions — when to enter (closed bars only)</h2>'+
    '<div class="flex mb14"><button class="chip '+(reg?'acc':'')+'" data-x="b-regime">'+(reg? 'Two-mode regime switch ON — ADX '+(d.regime.adxN||14)+': trend ≥ '+(d.regime.trendMin||25)+' · range ≤ '+(d.regime.rangeMax||20)+' · dead band trades nothing':'Enable two-mode regime switch (ADX trend/range)')+'</button>'+
    (reg? '<button class="chip '+(listName==='trendRules'?'acc':'')+'" data-x="b-rtarget" data-l="trendRules">Trend rules ('+((d.trendRules||[]).length)+')</button><button class="chip '+(listName==='rangeRules'?'acc':'')+'" data-x="b-rtarget" data-l="rangeRules">Range rules ('+((d.rangeRules||[]).length)+')</button>':'')+'</div>'+
    (reg? '<div class="card mt8 mb14"><div class="sm tx1">Spec core (all three sources agree): <b>regime first</b>. ADX ≥ trendMin → trend rules fire · ADX ≤ rangeMax → range rules fire · between = no trade. Thresholds are configurable.</div>'+
    '<div class="frow mt8"><div><label class="lbl2">ADX period</label><input class="inp mono" data-x="b-regp" data-k="adxN" value="'+(d.regime.adxN||14)+'"></div><div><label class="lbl2">Trend ≥</label><input class="inp mono" data-x="b-regp" data-k="trendMin" value="'+(d.regime.trendMin||25)+'"></div><div><label class="lbl2">Range ≤</label><input class="inp mono" data-x="b-regp" data-k="rangeMax" value="'+(d.regime.rangeMax||20)+'"></div></div></div>':'')+
    list.map((c,i)=>condBlock(c,i,listName)).join('')+'<div class="xs dim">'+(reg? 'Palette blocks go into the ACTIVE list (select Trend rules / Range rules above).' : 'Add blocks from the left palette.')+'</div>'; }
  if(B.stage===4) return '<h2 class="mb8">4 · Actions</h2>'+(d.actions||[]).map((c,i)=>condBlock(c,i,'actions')).join('');
  if(B.stage===5){ const modes=['Fixed risk','Fixed quantity','Fixed capital','Percent of equity','ATR risk'];
    const expl = {'Fixed risk':'qty = (equity × risk%) ÷ stop distance — constant-risk position sizing','Fixed quantity':'every entry uses exactly qty units (whole lots)','Fixed capital':'qty = capital ÷ entry price — fixed notional per entry','Percent of equity':'qty = (equity × pct%) ÷ entry price — grows/shrinks with equity','ATR risk':'qty = (equity × risk%) ÷ (mult × ATR) — volatility-normalized'};
    const adds = d.sizing.p.adds;
    return '<h2 class="mb8">5 · Sizing — how much to trade</h2><div class="frow"><div><label class="lbl2">Mode</label><select class="sel" data-x="b-szmode">'+modes.map(m=>'<option'+(d.sizing.mode===m?' selected':'')+'>'+m+'</option>').join('')+'</select></div>'+
    Object.entries(d.sizing.p||{}).filter(([k])=>k!=='adds').map(([k,v])=>'<div><label class="lbl2">'+esc(k)+'</label><input class="inp mono" data-x="b-szp" data-k="'+esc(k)+'" value="'+esc(String(v))+'"></div>').join('')+'</div>'+
    '<div class="flex mt8"><button class="chip '+(adds?'acc':'')+'" data-x="b-szadds">'+(adds? 'Scale-in ON — add '+adds.max+'× after '+adds.afterR+'R':'Enable scale-in (pyramiding)')+'</button></div>'+
    '<div class="card mt14"><h3>How sizing runs</h3><div class="sm tx1">'+esc(expl[d.sizing.mode]||'qty from the selected mode, rounded to whole lots, capped by capLots (0 = uncapped)')+'</div><div class="xs dim mt8">Every mode floors to whole lots; capLots caps the position. The risk engine re-checks exposure and margin at order time.</div></div>'; }
  if(B.stage===6) return '<h2 class="mb8">6 · Exits</h2>'+(d.exits||[]).map((c,i)=>condBlock(c,i,'exits')).join('');
  return '<h2 class="mb8">7 · Risk contract & failure policy (required)</h2><div class="grid g2"><div class="card"><h3>Risk contract</h3>'+
  [['dailyLossPct','Daily loss %'],['weeklyLossPct','Weekly loss %'],['maxTrades','Max trades/day'],['maxLots','Max lots'],['marginBuffer','Margin buffer %']].map(([k,l])=>'<div class="frow" style="margin-bottom:6px"><div><label class="lbl2">'+l+'</label><input class="inp mono" data-x="b-risk" data-k="'+k+'" value="'+esc(d.risk[k]??'')+'"></div></div>').join('')+'</div>'+
  '<div class="card"><h3>Failure policy — explicit choices</h3>'+Object.entries(d.failure||{}).map(([k,v])=>'<div class="frow" style="margin-bottom:6px"><div><label class="lbl2">'+k+'</label><input class="inp" data-x="b-fail" data-k="'+k+'" value="'+esc(v)+'"></div></div>').join('')+'</div></div>';
}
function bSummary(){
  const d = B.def; const L=[];
  L.push('Trade '+(d.universe||{}).inst+'.');
  L.push('Days: '+((d.schedule||{}).days||[]).join(', ')+', square-off '+(d.schedule||{}).squareOff+'.');
  if((d.conditions||[]).length) L.push('Enter when: '+d.conditions.map(c=>c.b).join(' AND ')+'.');
  L.push('Size with '+(d.sizing||{}).mode+'.');
  L.push('Exits: '+(d.exits||[]).map(e=>e.b).join(', ')+'.');
  return L.map((s,i)=>'<div class="sumline"><span class="n">'+(i+1)+'</span><span>'+esc(s)+'</span></div>').join('');
}
function bLintPanel(){
  const body = B.lint||{}; const L = body.lint || body;   // route returns {lint:{E,W}, plan}
  const out = [];
  (L.E||[]).forEach(e=>out.push('<div class="lintit err">'+ic.err+'<span>'+esc(e)+'</span></div>'));
  (L.W||[]).forEach(w=>out.push('<div class="lintit warn">'+ic.warn+'<span>'+esc(w)+'</span></div>'));
  if(!(L.E||[]).length && !(L.W||[]).length) out.push('<div class="lintit ok">'+ic.ok+'<span>All clear — 0 errors, 0 warnings.</span></div>');
  if(L.plan) out.push('<div class="card mt8" style="background:var(--bg1)"><b class="sm">Python engine compiled the plan ✓</b><div class="xs dim mt8">'+esc(JSON.stringify(L.plan).slice(0,220))+'…</div></div>');
  return '<div class="card"><h3>Validation</h3>'+out.join('')+'</div>';
}


/* ---------- builder actions (moved from the monolith's second click listener) ---------- */
document.addEventListener('click', async e=>{
  const el = e.target.closest('[data-x]'); if(!el) return;
  const x = el.getAttribute('data-x');
  if(x==='b-stage'){ B.stage=+el.getAttribute('data-i'); ctx.safeRender(); }
  if(x==='b-szadds'){ const a=B.def.sizing.p.adds; if(a) delete B.def.sizing.p.adds; else B.def.sizing.p.adds={max:1, afterR:1}; ctx.safeRender(); }
  if(x==='b-regime'){ if(B.def.regime&&B.def.regime.enabled){ delete B.def.regime; B.condTarget='conditions'; }
    else { B.def.regime={enabled:true, adxN:14, trendMin:25, rangeMax:20}; B.condTarget='trendRules'; } ctx.safeRender(); }
  if(x==='b-rtarget'){ B.condTarget=el.getAttribute('data-l'); ctx.safeRender(); }
  if(x==='b-regp'){ B.def.regime[el.getAttribute('data-k')]=parseFloat(el.value)||0; }
  if(x==='b-day'){ const ds=B.def.schedule.days; const d=el.getAttribute('data-d'); const i=ds.indexOf(d); i>=0? ds.splice(i,1) : ds.push(d); ctx.safeRender(); }
  if(x==='b-del'){ const li=el.getAttribute('data-list'), i=+el.getAttribute('data-i'); B.def[li].splice(i,1); ctx.safeRender(); }
  if(x==='b-add'){ const cat=el.getAttribute('data-cat'), b=el.getAttribute('data-b');
    const mk = p=>({b, p});
    if(cat==='Data & indicators'||cat==='Conditions'){
      const tgt = (B.def.regime&&B.def.regime.enabled&&B.condTarget)? B.condTarget : 'conditions';
      (B.def[tgt]=B.def[tgt]||[]).push(mk({...((BLOCK_DEFAULTS[b])||{period:14, value:20})}));
    }
    else if(cat==='Actions') B.def.actions.push(mk({inst:B.def.universe.inst, type:'MARKET', product:'NRML'}));
    else if(cat==='Sizing'){
      if(b==='Scale-in'){ B.def.sizing.p.adds={max:1, afterR:1}; }
      else B.def.sizing={mode:b, p:{...(SIZING_DEFAULTS[b]||{riskPct:0.5, capLots:2})}};
    }
    else if(cat==='Exits') B.def.exits.push(mk({...((BLOCK_DEFAULTS[b])||{mult:2, period:14})}));
    else if(cat==='Risk contract'){ B.def.risk=B.def.risk||{dailyLossPct:1}; B.stage=7; }
    else if(cat==='Failure policy'){ B.def.failure=B.def.failure||{stale:'Pause entries, keep stops'}; B.stage=7; }
    B.stage = cat==='Risk contract'||cat==='Failure policy'? 7 : (cat==='Data & indicators'||cat==='Conditions')? 3 : cat==='Actions'? 4 : cat==='Sizing'? 5 : cat==='Exits'? 6 : B.stage;
    ctx.safeRender();
  }
  if(x==='b-validate'){
    const r = await api('POST','/strategies/validate',{definition:B.def});
    B.lint = r.body||{};
    ctx.safeRender();
    if(B.lint.plan) toast('ok','Server validation passed','Python engine compiled the definition.');
  }
  if(x==='b-save'){
    const r = B.id==='new'
      ? await api('POST','/strategies',{name:B.name, definition:B.def})
      : await api('POST','/strategies/'+B.id+'/save',{definition:B.def});
    if(r.status===200){ toast('ok','Saved', (B.id==='new'? 'created — '+r.body.id : 'version v'+r.body.version+' · hash '+String(r.body.hash).slice(0,8))); B=null; go('strategies'); }
    else toast('err','Save blocked — linter errors', ((r.body.lint&&r.body.lint.E)||[]).join(' · '));
  }
});
/* b-* change handlers (moved from the monolith's change listener) */
document.addEventListener('change', async e=>{
  const el=e.target; const x=el.getAttribute&&el.getAttribute('data-x');
  if(!x || !x.startsWith('b-')) return;
  try{
    if(x==='b-uni'){ B.def.universe.inst=el.value; }
    if(x==='b-param'){ const li=el.getAttribute('data-list'), i=+el.getAttribute('data-i'), k=el.getAttribute('data-k'); const num=parseFloat(el.value); B.def[li][i].p[k] = isNaN(num)? el.value : num; }
    if(x==='b-szmode'){ B.def.sizing={mode:el.value, p:{...(SIZING_DEFAULTS[el.value]||{riskPct:0.5})}}; }
    if(x==='b-szrisk'){ B.def.sizing.p.riskPct=parseFloat(el.value)||0; }
    if(x==='b-szp'){ const k=el.getAttribute('data-k'); const num=parseFloat(el.value); B.def.sizing.p[k] = isNaN(num)? el.value : num; }
    if(x==='b-regp'){ B.def.regime[el.getAttribute('data-k')]=parseFloat(el.value)||0; }
    if(x==='b-risk'){ B.def.risk[el.getAttribute('data-k')]=parseFloat(el.value)||0; }
    if(x==='b-fail'){ B.def.failure[el.getAttribute('data-k')]=el.value; }
    if(x==='b-win'){ B.def.schedule.windows=[el.value.split('–')]; }
    if(x==='b-sq'){ B.def.schedule.squareOff=el.value; }
    if(x==='b-exp'){ B.def.schedule.expiryRule=el.value; }
  }catch(err){ toast('err','Edit failed',err.message); }
});

/* ---------- module exports ---------- */
export { newDef, scrBuilder };
