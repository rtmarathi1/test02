'use strict';
/* Research Lab — backtest, walk-forward/Monte-Carlo robustness, sweep,
   Inspect-on-Chart + the v10 Options Chain & Multi-Leg Builder */
import { $, $$, esc, fmtN, fmtINR, fmtC, fmtPx, fmtP, istNow, istFmt, ic, S, api, toast, openModal, closeModal, banner, go, ctx, stepUpThen } from '../lib/state.js';
import { kpi } from './command.js';

/* ---------- screen: research ---------- */
const RES = {stratId:'', symbol:'NIFTY', range:'2y', capital:300000, costs:6, slip:2, result:null, busy:false};
/* IST (Asia/Kolkata) timestamp for the trade log — the old formatter leaked UTC ISO strings */
const istTsFmt = new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Kolkata', day:'2-digit', month:'short', hour:'2-digit', minute:'2-digit', hour12:false});
function istTs(ms){
  if(typeof ms === 'string'){ const n = Date.parse(ms); if(isFinite(n)) return istTsFmt.format(new Date(n)).replace(',', ''); return ms.slice(0,16).replace('T',' '); }
  if(!ms) return '—';
  return istTsFmt.format(new Date(ms)).replace(',', '');
}
/* ---------- screen: research lab ---------- */
async function scrResearch(){
  const r = await api('GET','/strategies'); const list = ((r.body||{}).strategies)||[];
  if(!RES.stratId && list[0]) RES.stratId = list[0].id;
  if(RES.stratId && !list.some(s=>s.id===RES.stratId)) RES.stratId = list[0]? list[0].id : '';
  const bt = RES.result;
  const noStrats = !list.length;
  return '<div class="pagehead"><div><h1>Research Lab</h1><div class="sub">Backtests run on the Python engine with REAL historical bars (broker-first when a broker session is active, Yahoo fallback — NSE instruments) — costs and slippage applied per fill; execution at next open; no look-ahead. Robustness tools: walk-forward, Monte Carlo bootstrap, parameter sweep.</div></div></div>'+
  '<div class="grid g23"><div class="card"><h3>Configuration</h3><div class="frow mt8">'+
  '<div><label class="lbl2">Strategy</label><select class="sel" data-x="res-strat">'+list.map(s=>'<option value="'+s.id+'"'+(RES.stratId===s.id?' selected':'')+'>'+esc(s.name)+' v'+s.version+'</option>').join('')+'</select></div>'+
  '<div><label class="lbl2">Symbol</label><select class="sel" data-x="res-sym">'+['NIFTY','BANKNIFTY','RELIANCE','HDFCBANK','TCS','INFY','SBIN'].map(s=>'<option'+(RES.symbol===s?' selected':'')+'>'+s+'</option>').join('')+'</select></div>'+
  '<div><label class="lbl2">Range</label><select class="sel" data-x="res-range">'+['1y','2y','5y'].map(s=>'<option'+(RES.range===s?' selected':'')+'>'+s+'</option>').join('')+'</select></div>'+
  '<div><label class="lbl2">Interval</label><select class="sel" data-x="res-int">'+['1d','1h','15m'].map(s=>'<option'+((RES.interval||'1d')===s?' selected':'')+'>'+s+'</option>').join('')+'</select></div></div>'+
  '<div class="frow mt8"><div><label class="lbl2">Capital</label><input class="inp mono" data-x="res-cap" value="'+RES.capital+'"></div><div><label class="lbl2">Costs (bp)</label><input class="inp mono" data-x="res-costs" value="'+RES.costs+'"></div><div><label class="lbl2">Slippage (bp)</label><input class="inp mono" data-x="res-slip" value="'+RES.slip+'"></div></div>'+
  '<div class="flex wrap mt14">'+(noStrats
    ? '<div class="banner amber" style="flex:1"><span>'+ic.warn+'</span><div class="bd"><b>No strategies yet</b><div class="sub">Create one in the Builder first — Research Lab backtests a saved strategy definition.</div></div><div class="ax"><button class="btn pri" data-go="builder">Open Builder</button></div></div>'
    : '<button class="btn pri" data-x="res-run">'+(RES.busy? '<span class="spin"></span> Running…' : ic.play+' Run backtest (real data)')+'</button>')+
  '<button class="btn" data-x="res-options">'+ic.zap+' Options Chain &amp; Multi-Leg Builder</button></div>'+
  '</div>'+
  '<div class="card"><h3>Honesty guardrails</h3><div class="sm tx1" style="line-height:1.7">Signals evaluate on closed bars only (structurally no look-ahead) · execution at next bar open + slippage · fees deducted per fill · daily-loss circuit breaker and max-trades per day honoured · EOD square-off for intraday schedules · walk-forward OOS discipline · trades stay private; no leaderboards, no return claims.</div></div></div>'+
  (RES.err? '<div class="banner red mt14"><span>'+ic.err+'</span><div class="bd"><b>Backtest failed</b><div class="sub">'+esc(RES.err)+'</div></div></div>':'')+
  (bt? researchResults(bt) : '');
}
/* zero-trade explanation — the diagnostics array the engine now always attaches (v9.2) */
function diagnosticsBanner(bt){
  const m = bt.metrics || {};
  if(m.trades > 0) return '';
  const items = (bt.diagnostics || []).slice(0, 8);
  const list = items.length
    ? '<ul style="margin:6px 0 0 18px">' + items.map(d=>'<li class="sm tx1">'+esc(d)+'</li>').join('') + '</ul>'
    : '<div class="sm tx1">'+esc(bt.note || 'no closed trades — the strategy never signalled an entry')+'</div>';
  return '<div class="banner amber mt14"><span>'+ic.warn+'</span><div class="bd"><b>No trades fired — the engine explains why</b><div class="sub">Zero-trade runs are valid results: every signal was evaluated on closed bars and honestly rejected or blocked.</div>'+list+'</div></div>';
}
function researchResults(bt){
  const m = bt.metrics||{};
  const bhRow = m.bhCagr !== undefined? kpi('Benchmark B&H', fmtP(m.bhCagr), 'same symbol, same window', 'var(--tx2)') : kpi('Benchmark', '—', 'buy & hold unavailable', 'var(--tx2)');
  const srcNote = (bt.meta && bt.meta.provider && bt.meta.provider !== 'supplied')
    ? '<span class="xs dim" style="align-self:center">history: <b>'+esc(bt.meta.provider)+'</b>'+(bt.meta.resampled? ' · '+esc(bt.meta.resampled):'')+'</span>' : '';
  return diagnosticsBanner(bt) +
  '<div class="flex mt14 mb14 wrap" style="gap:8px">'+
  '<button class="btn pri" data-x="res-inspect">'+ (window.CHART_ICONS?window.CHART_ICONS.navChart(15):'') +' Inspect on Chart</button>'+
  '<button class="btn" data-x="res-deploy">'+ic.zap+' Deploy Strategy</button>'+ srcNote +
  '<span class="xs dim" style="align-self:center">Inspect loads '+(RES.symbol||'NIFTY')+' on the Chart tab with the strategy\'s studies and every entry/exit as markers · Deploy walks the same path as Deployments (LIVE asks for password step-up).</span></div>'+
  '<div class="grid g5">'+kpi('CAGR', fmtP(m.cagr), 'net of costs', 'var(--acc)')+kpi('Sharpe', m.sharpe, 'daily returns', 'var(--info)')+kpi('Sortino', m.sortino, 'downside-adjusted', 'var(--info)')+kpi('Max DD', fmtP(m.maxDD), 'peak-to-trough', 'var(--dn)')+kpi('Calmar', m.calmar, 'CAGR ÷ |DD|', 'var(--acc2)')+'</div>'+
  '<div class="grid g5 mt14">'+kpi('Trades', m.trades, 'net of costs', 'var(--acc2)')+kpi('Win rate', fmtP(m.winRate,1), 'PF '+m.profitFactor, 'var(--up)')+kpi('Expectancy', m.expectancyR+' R', 'avg edge per trade', 'var(--up)')+kpi('Exposure', fmtP(m.exposure,1), 'time in market', 'var(--tx)')+bhRow+'</div>'+
  '<div class="grid g23 mt14"><div class="card"><h3>Equity curve &amp; drawdown <span class="xs dim" style="font-weight:400">— strategy vs buy &amp; hold · drawdown sub-pane</span></h3><div id="eqlwc" style="height:320px"></div><div class="xs dim mt8"><span style="color:var(--acc)">■ strategy</span> · <span style="color:var(--tx2)">■ buy &amp; hold</span> · max DD '+fmtP(m.maxDD)+' vs B&H '+fmtP(m.bhMaxDD??0)+' · recovery factor '+m.recoveryFactor+'</div></div>'+
  '<div class="card"><h3>Monthly P&L heatmap</h3>'+monthlyHeat(bt.monthly||[])+'</div></div>'+
  '<div class="grid g23 mt14"><div class="card"><h3>Trade statistics</h3><div class="grid g2"><div>'+
  '<div class="kv"><span class="k">Average win</span><span class="v up">'+fmtINR(m.avgWin||0)+'</span></div>'+
  '<div class="kv"><span class="k">Average loss</span><span class="v dn">'+fmtINR(m.avgLoss||0)+'</span></div>'+
  '<div class="kv"><span class="k">Best trade</span><span class="v up">'+fmtINR(m.best||0)+'</span></div>'+
  '<div class="kv"><span class="k">Worst trade</span><span class="v dn">'+fmtINR(m.worst||0)+'</span></div></div><div>'+
  '<div class="kv"><span class="k">Max consecutive losses</span><span class="v">'+m.maxConsecLoss+'</span></div>'+
  '<div class="kv"><span class="k">Recovery factor</span><span class="v">'+m.recoveryFactor+'</span></div>'+
  '<div class="kv"><span class="k">Expectancy</span><span class="v">'+m.expectancyR+' R</span></div>'+
  '<div class="kv"><span class="k">Final equity</span><span class="v b">'+fmtC(m.finalEquity)+'</span></div></div></div></div>'+
  '<div class="card"><h3>Robustness — every strategy must survive these before deployment</h3>'+
  '<div class="flex wrap"><button class="btn sm" data-x="res-wf">'+(RES.busyWf?'<span class="spin"></span> ':'')+ic.play+' Walk-forward (6 windows, IS vs OOS)</button>'+
  '<button class="btn sm" data-x="res-mc">'+(RES.busyMc?'<span class="spin"></span> ':'')+ic.play+' Monte Carlo (bootstrap '+ (bt.trades||[]).length +' trades)</button>'+
  '<button class="btn sm" data-x="res-sweep">'+(RES.busySw?'<span class="spin"></span> ':'')+ic.play+' Parameter sweep</button>'+
  '<button class="btn sm pri" data-x="res-robust">'+(RES.busyRob?'<span class="spin"></span> ':'')+ic.shield+' Robustness &amp; Monte Carlo Lab (v10)</button>'+
  '<button class="btn sm" data-x="res-options">Options Chain &amp; Multi-Leg Builder</button></div>'+
  '<div class="frow mt8"><div><label class="lbl2">Sweep path (dot notation)</label><input class="inp mono" data-x="res-sweep-path" value="'+esc(RES.sweepPath||'sizing.p.riskPct')+'"></div>'+
  '<div><label class="lbl2">Values (comma-separated)</label><input class="inp mono" data-x="res-sweep-values" value="'+esc(RES.sweepValues||'0.25,0.5,1,1.5')+'"></div></div>'+
  '<div class="xs dim">Examples: <span class="mono">sizing.p.riskPct</span> · <span class="mono">conditions.0.p.fast</span> · <span class="mono">exits.0.p.mult</span> — numeric segments index into lists.</div>'+
  (RES.wf? wfTable(RES.wf) : '')+(RES.mc? mcPanel(RES.mc) : '')+(RES.sweep? sweepTable(RES.sweep) : '')+(RES.rob? robustPanel(RES.rob) : '')+'</div></div>'+
  '<div class="card mt14 pad0"><h3 style="padding:12px 16px 0">Trade Log <span class="r">'+(bt.trades||[]).length+'</span> <span class="xs dim" style="font-weight:400">— every fill in IST with side, regime tag and the exit reason</span></h3><div class="flex" style="padding:8px 16px"><button class="btn sm" data-x="res-csv">'+ic.dl+' Export CSV</button><span class="xs dim" style="align-self:center">'+((RES.csvNote)||'first 40 shown · export includes every trade')+'</span></div><div class="sx"><table class="t dense"><thead><tr><th>#</th><th>Side</th><th>Entry (IST)</th><th class="n">Qty</th><th class="n">Entry</th><th>Exit (IST)</th><th class="n">Exit</th><th class="n">Net P&L</th><th class="n">R</th><th>Regime</th><th>Exit reason</th></tr></thead><tbody>'+
  ((bt.trades||[]).length? (bt.trades||[]).slice(0,40).map((t,i)=>'<tr><td class="mono">'+(i+1)+'</td><td class="'+(String(t.side||'LONG').includes('SHORT')?'dn':'up')+' b">'+esc(t.side||'LONG')+'</td><td class="mono xs">'+fmtTs(t.entry_t)+'</td><td class="n">'+t.qty+'</td><td class="n">'+fmtPx(t.entry)+'</td><td class="mono xs">'+fmtTs(t.exit_t)+'</td><td class="n">'+fmtPx(t.exit)+'</td><td class="n '+((t.pnl||0)>=0?'up':'dn')+'">'+(((t.pnl||0)>=0?'+':'')+fmtINR(t.pnl))+'</td><td class="n">'+t.r+'</td><td>'+(t.regime? '<span class="chip '+(String(t.regime).includes('trend')?'acc':'info')+'">'+esc(t.regime)+'</span>':'<span class="xs dim">—</span>')+'</td><td class="sm tx1">'+esc(t.why||'')+'</td></tr>').join('')
    : '<tr><td colspan="11" class="dim">No closed trades — see the diagnostics banner above</td></tr>')+
  '</tbody></table></div></div>';
}
function fmtTs(ms){
  return istTs(ms);   // IST (Asia/Kolkata) — v9.2: the trade log never shows UTC
}
function monthlyHeat(monthly){
  if(!monthly.length) return '<div class="xs dim">no closed trades — nothing to heat-map</div>';
  const maxAbs = Math.max(...monthly.map(r=>Math.abs(r.pnl))) || 1;
  return '<div style="display:grid; grid-template-columns:repeat(auto-fill,minmax(84px,1fr)); gap:6px">'+monthly.map(r=>{
    const inten = Math.min(0.85, Math.abs(r.pnl)/maxAbs*0.85 + 0.12);
    const bg = r.pnl>=0? 'rgba(52,211,153,'+inten+')' : 'rgba(248,113,113,'+inten+')';
    return '<div style="background:'+bg+'; border-radius:8px; padding:8px 6px; text-align:center"><div class="xs" style="color:var(--tx2)">'+r.month+'</div><div class="b sm" style="font-variant-numeric:tabular-nums">'+((r.pnl>=0?'+':'')+fmtINR(r.pnl))+'</div><div class="xs" style="color:var(--tx2)">'+fmtP(r.pct)+'</div></div>';}).join('')+'</div>';
}
function wfTable(wf){
  const rows = wf.windows||[];
  if(!rows.length) return '<div class="xs dim mt8">'+esc(wf.note||'no windows')+'</div>';
  const passed = rows.filter(w=>w.verdict==='pass').length;
  return '<div class="mt14"><h3 style="font-size:13px">Walk-forward — '+passed+'/'+rows.length+' windows pass (OOS ≥ 50% of IS)</h3><div class="sx"><table class="t dense"><thead><tr><th>Window</th><th class="n">IS P&L</th><th class="n">OOS P&L</th><th class="n">Ratio</th><th>Verdict</th></tr></thead><tbody>'+
  rows.map(w=>'<tr><td>'+w.window+'</td><td class="n">'+((w.isPnl>=0?'+':'')+fmtINR(w.isPnl??0))+'</td><td class="n">'+((w.oosPnl>=0?'+':'')+fmtINR(w.oosPnl??0))+'</td><td class="n">'+(w.ratio??'—')+'</td><td><span class="chip '+(w.verdict==='pass'?'ok':'warn')+'">'+(w.verdict||'error')+'</span></td></tr>').join('')+'</tbody></table></div>'+
  '<div class="xs dim">A strategy whose OOS result collapses vs in-sample is overfit — do not deploy it.</div></div>';
}
function mcPanel(mc){
  if(!mc.runs) return '<div class="xs dim mt8">'+esc(mc.note||'monte carlo unavailable')+'</div>';
  const span = Math.max(1, mc.p95 - mc.p5);
  const pos = v => Math.max(0, Math.min(100, (v - mc.p5)/span*100));
  return '<div class="mt14"><h3 style="font-size:13">Monte Carlo — bootstrap of realized trade P&L ('+mc.runs+' runs, horizon '+mc.horizon+' trades)</h3>'+
  '<div class="ubar" style="height:10px; margin-top:6px"><span class="ok" style="width:'+pos(mc.p50)+'%"></span><span class="warn" style="width:'+(pos(mc.p75)-pos(mc.p50))+'%; margin-left:auto; display:none"></span></div>'+
  '<div class="grid g5 mt8">'+kpi('p5 (bad luck)', fmtC(mc.p5), '5th percentile', 'var(--dn)')+kpi('p25', fmtC(mc.p25), '', 'var(--warn)')+kpi('Median', fmtC(mc.p50), '50th', 'var(--acc)')+kpi('p75', fmtC(mc.p75), '', 'var(--up)')+kpi('p95 (good luck)', fmtC(mc.p95), '95th percentile', 'var(--up)')+'</div>'+
  '<div class="xs dim mt8">Probability of ending below 80% of starting capital: <b>'+fmtP(mc.probLoss20,1)+'</b> — '+mc.note+'</div></div>';
}
function sweepTable(sw){
  const rows = sw.rows||[];
  if(sw.error) return '<div class="xs dim mt8">'+esc(sw.error)+'</div>';
  if(!rows.length) return '<div class="xs dim mt8">no rows</div>';
  const best = rows.reduce((b,r)=> (r.totalPnl!=null && (b==null || r.totalPnl>b.totalPnl))? r.totalPnl : b, null);
  return '<div class="mt14"><h3 style="font-size:13px">Parameter sweep — best total P&L highlighted</h3><div class="sx"><table class="t dense"><thead><tr><th class="n">Value</th><th class="n">CAGR</th><th class="n">Sharpe</th><th class="n">Max DD</th><th class="n">Trades</th><th class="n">Win rate</th><th class="n">PF</th><th class="n">Total P&L</th></tr></thead><tbody>'+
  rows.map(r=>'<tr'+(r.totalPnl===best&&r.totalPnl!=null?' style="outline:1px solid var(--acc)"':'')+'><td class="n b">'+r.value+'</td><td class="n">'+(r.cagr??'—')+'</td><td class="n">'+(r.sharpe??'—')+'</td><td class="n">'+(r.maxDD??'—')+'</td><td class="n">'+(r.trades??'—')+'</td><td class="n">'+(r.winRate??'—')+'</td><td class="n">'+(r.profitFactor??'—')+'</td><td class="n '+((r.totalPnl||0)>=0?'up':'dn')+'">'+(r.totalPnl!=null? fmtINR(r.totalPnl):'—')+'</td></tr>').join('')+'</tbody></table></div>'+
  '<div class="xs dim">Single-parameter fragility (one value good, neighbours bad) is an overfitting signature.</div></div>';
}
/* Equity curve & drawdown — Lightweight Charts (area curve + drawdown sub-pane),
   theme-reactive; falls back to the old 2-D canvas when the chart lib is unavailable. */
const EQ = { chart:null };
function eqPts(arr){
  return (arr||[]).map(p=>({ time: Math.floor(((typeof p.t==='number'? p.t : Date.parse(p.t))||0)/1000), value: p.v }))
    .filter(p=>isFinite(p.time) && isFinite(p.value));
}
function mountResearchChart(){
  const el = $('#eqlwc');
  if(!el || !RES.result) return;
  if(!window.LightweightCharts){ drawEq(); return; }   // canvas fallback (offline)
  if(EQ.chart){ try{ EQ.chart.remove(); }catch(e){} EQ.chart=null; }
  const L = window.LightweightCharts;
  const dark = (document.documentElement.getAttribute('data-theme')||'dark')==='dark';
  const css = getComputedStyle(document.documentElement); const C = n=>css.getPropertyValue(n).trim();
  const bg = C('--bg2') || (dark?'#0f131c':'#ffffff');
  const acc = C('--acc'), bh = C('--tx2'), dn = C('--dn');
  EQ.chart = L.createChart(el, {
    layout:{ background:{type:'solid', color:bg}, textColor:C('--tx1'), fontSize:11, attributionLogo:false,
      panes:{ separatorColor:C('--line'), separatorHoverColor:'rgba(41,98,255,.28)', enableResizeHandles:true } },
    grid:{ vertLines:{color:C('--line')}, horzLines:{color:C('--line')} },
    rightPriceScale:{ borderColor:C('--line') },
    timeScale:{ borderColor:C('--line'), timeVisible:false, secondsVisible:false },
    crosshair:{ mode:L.CrosshairMode.Normal },
    autoSize:true,
  });
  const eq = eqPts(RES.result.equity);
  const eqS = EQ.chart.addSeries(L.AreaSeries, { lineColor:acc, topColor:(dark?'rgba(79,142,247,.32)':'rgba(47,111,228,.22)'), bottomColor:(dark?'rgba(79,142,247,.03)':'rgba(47,111,228,.02)'), lineWidth:2, priceLineVisible:false, lastValueVisible:true });
  eqS.setData(eq);
  const bhArr = eqPts(RES.result.benchmark);
  if(bhArr.length>1){
    const bS = EQ.chart.addSeries(L.LineSeries, { color:bh, lineWidth:1.2, priceLineVisible:false, lastValueVisible:false, crosshairMarkerVisible:false });
    bS.setData(bhArr);
  }
  let peak = -Infinity;
  const dd = (RES.result.equity||[]).map(p=>{
    peak = Math.max(peak, p.v);
    const t = Math.floor(((typeof p.t==='number'? p.t : Date.parse(p.t))||0)/1000);
    return { time:t, value: peak>0 ? (p.v/peak - 1)*100 : 0 };
  }).filter(p=>isFinite(p.time));
  if(dd.length>1){
    const ddS = EQ.chart.addSeries(L.AreaSeries, { lineColor:dn, topColor:(dark?'rgba(240,82,95,.22)':'rgba(212,61,76,.16)'), bottomColor:(dark?'rgba(240,82,95,.02)':'rgba(212,61,76,.01)'), lineWidth:1.5, priceLineVisible:false, lastValueVisible:false }, 1);
    ddS.setData(dd);
    try{ EQ.chart.panes()[1].setHeight(110); }catch(e){}
  }
  EQ.chart.timeScale().fitContent();
}
function researchRetheme(){ if(S.route==='research' && RES.result) mountResearchChart(); }
function drawEq(){
  const cv = $('#eqcv'); if(!cv || !RES.result) return;
  const eq = RES.result.equity||[]; if(eq.length<2) return;
  const bh = RES.result.benchmark||null;
  const W = cv.parentElement.clientWidth, H=240, dpr=window.devicePixelRatio||1;
  cv.width=W*dpr; cv.height=H*dpr;
  const ctx = cv.getContext('2d'); ctx.setTransform(dpr,0,0,dpr,0,0);
  const css=getComputedStyle(document.documentElement); const C=n=>css.getPropertyValue(n).trim();
  const vs = eq.map(p=>p.v).concat(bh? bh.map(p=>p.v):[]);
  const hi=Math.max(...vs), lo=Math.min(...vs);
  ctx.clearRect(0,0,W,H);
  const drawLine = (arr, color, width, dash)=>{
    if(!arr || arr.length<2) return;
    ctx.strokeStyle=color; ctx.lineWidth=width; ctx.setLineDash(dash||[]);
    ctx.beginPath();
    arr.forEach((p,i)=>{ const x=10+i/(arr.length-1)*(W-20), y=10+(hi-p.v)/(hi-lo||1)*(H-20); i?ctx.lineTo(x,y):ctx.moveTo(x,y); });
    ctx.stroke(); ctx.setLineDash([]);
  };
  drawLine(bh, C('--tx2'), 1.4, [4,3]);
  drawLine(eq, C('--acc'), 1.8);
  ctx.lineWidth=1;
  ctx.fillStyle=C('--tx2'); ctx.font='10px monospace';
  ctx.fillText(fmtN(hi,0), W-70, 12); ctx.fillText(fmtN(lo,0), W-70, H-4);
  if(bh) ctx.fillText('B&H '+(RES.result.metrics.bhCagr>0?'+':'')+RES.result.metrics.bhCagr+'%', W-130, 22);
}

/* ---------- backtest actions (moved from the monolith) ---------- */
async function runBacktest(){
  RES.busy=true; RES.err=null; RES.result=null; RES.wf=null; RES.mc=null; RES.sweep=null; ctx.safeRender();
  const r = await api('POST','/research/backtest',{strategyId:RES.stratId, symbol:RES.symbol, range:RES.range, interval:RES.interval||'1d', capital:RES.capital, costsBp:RES.costs, slipBp:RES.slip});
  RES.busy=false;
  if(r.status===200){ RES.result=r.body; toast('ok','Backtest complete', r.body.bars_used+' real bars · '+(r.body.metrics||{}).trades+' trades'); }
  else RES.err = (r.body&&r.body.error)||('HTTP '+r.status);
  ctx.safeRender();
}
/* Inspect on Chart: jump to the Chart tab on the backtest's symbol/timeframe with the
   strategy's studies loaded and every entry/exit drawn as de-clustered markers. */
const RES_TF = {'1d':'1D','1h':'1H','60m':'1H','15m':'15m','30m':'30m','5m':'5m','1m':'1m'};
async function inspectOnChart(){
  if(!RES.result) return;
  const trades = RES.result.trades||[];
  const sideOf = t => String(t.side||'long').toLowerCase().startsWith('short') ? 'SELL' : 'BUY';
  const toS = v => { if(v==null) return null; const n = typeof v==='number'? v : Date.parse(v); return isFinite(n)? Math.floor(n/1000) : null; };
  const marks = [];
  trades.forEach(t=>{
    const tin = toS(t.entry_t), tout = toS(t.exit_t);
    if(tin!=null) marks.push({ t:tin, side:sideOf(t), kind:'entry', price:t.entry });
    if(tout!=null) marks.push({ t:tout, side:sideOf(t)==='BUY'?'SELL':'BUY', kind:'exit', price:t.exit });
  });
  marks.sort((a,b)=>a.t-b.t);
  window.CHC.inspectTrades = marks;
  window.CTO.tradeMeta = [];
  window.CH.sym = RES.symbol; window.CH.tf = RES_TF[RES.interval||'1d'] || '1D'; window.CH.loadedFor='';
  window.CHC.clearCompares();
  window.CTD.load();
  window.CHC._algoLoaded = false;
  // studies from the strategy definition (best-effort mapping, capped at 4)
  try{
    const s = (await api('GET','/strategies/'+RES.stratId)).body.strategy;
    const def = JSON.parse(s.definition||'{}');
    const conds = [...(def.conditions||[]), ...((def.regime&&def.regime.enabled)? [...(def.trendRules||[]), ...(def.rangeRules||[])] : [])];
    const exits = def.exits||[];
    window.CTP.clearAll();
    let n = 0;
    const add = (kind, p) => { if(n<4){ window.CTP.add(kind, p||{}); n++; } };
    for(const c of conds){
      if(/EMA cross/i.test(c.b) && c.p){ add('ema', {p:+c.p.fast||9}); add('ema', {p:+c.p.slow||21}); }
      else if(/RSI/i.test(c.b)){ add('rsi', {p:+(c.p&&c.p.period)||14}); }
      else if(/Bollinger/i.test(c.b)){ add('bollinger', {}); }
      else if(/Stochastic/i.test(c.b) && !/Stoch RSI/i.test(c.b)){ add('stochastic', {}); }
      else if(/VWAP/i.test(c.b)){ add('vwap', {}); }
      else if(/Supertrend/i.test(c.b)){ add('supertrend', {}); }
      else if(/ADX/i.test(c.b)){ add('adx', {}); }
    }
    if(exits.some(e=>/ATR stop|Trailing|Chandelier/i.test(e.b))) add('atr_trail', {mult:3, p:14});
    if(!n) add('ema', {p:21});
  }catch(e){ /* chart still loads with defaults */ }
  location.hash='#/chart'; S.route='chart';
  ctx.safeRender();
  toast('ok','Inspecting on Chart', RES.symbol+' · '+(RES_TF[RES.interval||'1d']||'1D')+' · '+marks.length+' trade markers loaded');
}

/* ==================== v10: Options Chain & Multi-Leg Builder ==================== */
/* ==================== v10: Options Chain & Multi-Leg Builder ==================== */
const OPT = {conn:'', sym:'NIFTY', expiry:'', greeks:true, chain:null, busy:false, err:null,
             preset:'straddle', lots:1, picked:[], submitNote:''};
function optionsBuilderModal(){
  const active = (S.brokers||[]).filter(b=>b.status==='ACTIVE');
  openModal('<div class="mhead">'+ic.zap+'<h2>Options Chain &amp; Multi-Leg Builder</h2></div><div class="mbody">'+
  '<div class="frow">'+
  '<div><label class="lbl2">Connector (live chain source)</label><select class="sel" id="opt-conn">'+
    (active.length? active.map(b=>'<option value="'+b.id+'"'+(OPT.conn===b.id?' selected':'')+'>'+esc(b.broker)+' · '+esc(b.label||'')+'</option>').join('')
      : '<option value="">— no ACTIVE broker session —</option>')+'</select></div>'+
  '<div><label class="lbl2">Underlying</label><select class="sel" id="opt-sym">'+['NIFTY','BANKNIFTY'].map(s=>'<option'+(OPT.sym===s?' selected':'')+'>'+s+'</option>').join('')+'</select></div>'+
  '<div><label class="lbl2">Expiry (YYYY-MM-DD)</label><input class="inp mono" id="opt-exp" placeholder="e.g. 2026-12-31" value="'+esc(OPT.expiry)+'"></div>'+
  '<div style="align-self:end"><label class="lbl2" style="display:flex;gap:6px;align-items:center"><input type="checkbox" id="opt-greeks"'+(OPT.greeks?' checked':'')+'> Greeks columns</label></div>'+
  '</div>'+
  '<div class="flex mt8"><button class="btn pri" id="opt-load">'+(OPT.busy?'<span class="spin"></span> Loading…':'Load live chain')+'</button>'+
  '<span class="xs dim" style="align-self:center">chains are live broker feeds — Angel One / Groww / INDmoney do not expose a chain API in the gateway</span></div>'+
  '<div id="opt-out" class="mt14">'+optionsChainInner()+'</div></div>'+
  '<div class="mfoot"><button class="btn" data-x="close-ovl">Close</button></div>', 'wide');
  $('#opt-load').onclick = loadOptionsChain;
  $('#opt-greeks').onchange = e=>{ OPT.greeks = e.target.checked; $('#opt-out').innerHTML = optionsChainInner(); bindOptTable(); };
}
function optionsChainInner(){
  if(OPT.err)
    return '<div class="banner '+(OPT.err.code==='BROKER_FEED_REQUIRED'?'amber':'red')+'"><span>'+ic.warn+'</span><div class="bd"><b>Live chain unavailable</b><div class="sub">'+esc(OPT.err.error)+'</div></div></div>';
  const ch = OPT.chain;
  if(!ch) return '<div class="xs dim">Load a chain to see strikes, Greeks, PCR and Max Pain — then pick strikes and fire a preset basket.</div>';
  const greeksCol = OPT.greeks;
  return '<div class="flex mb8 wrap">'+
    kpi('Spot', fmtPx(ch.spot), 'underlying', 'var(--acc)')+
    kpi('PCR (OI)', ch.pcr==null? '—' : String(ch.pcr), ch.pcr==null? 'no OI reported' : (ch.pcr>1.2? 'puts dominate — bearish tilt': ch.pcr<0.8? 'calls dominate — bullish tilt':'balanced'), 'var(--info)')+
    kpi('Max Pain', ch.maxPain==null? '—' : fmtPx(ch.maxPain), 'dealer pin strike', 'var(--acc2)')+
    '</div>'+
  ((ch.diagnostics||[]).length? '<div class="xs dim mb8">'+ch.diagnostics.map(esc).join(' · ')+'</div>':'')+
  '<div class="sx" style="max-height:340px; overflow-y:auto"><table class="t dense"><thead><tr>'+
  '<th>Strike</th><th class="n">CE OI</th><th class="n">CE LTP</th>'+(greeksCol? '<th class="n">CE IV</th><th class="n">CE Δ</th><th class="n">CE Θ/day</th>':'')+
  '<th class="n">PE LTP</th><th class="n">PE OI</th>'+(greeksCol? '<th class="n">PE IV</th><th class="n">PE Δ</th><th class="n">PE Θ/day</th>':'')+'<th>Pick</th></tr></thead><tbody>'+
  (ch.strikes||[]).map(s=>{
    const ce = s.ce||{}, pe = s.pe||{}, gCE = ce.greeks||{}, gPE = pe.greeks||{};
    const picked = OPT.picked.includes(s.strike);
    return '<tr'+(picked? ' style="outline:1px solid var(--acc)"':'')+'>'+
      '<td class="b mono">'+fmtPx(s.strike)+'</td>'+
      '<td class="n dim">'+(ce.oi==null?'—':fmtN(ce.oi))+'</td><td class="n">'+fmtPx(ce.ltp)+'</td>'+
      (greeksCol? '<td class="n dim">'+(ce.iv==null?'—':fmtP(ce.iv*100,1))+'</td><td class="n">'+(gCE.delta==null?'—':gCE.delta.toFixed(3))+'</td><td class="n dim">'+(gCE.theta==null?'—':gCE.theta.toFixed(1))+'</td>':'')+
      '<td class="n">'+fmtPx(pe.ltp)+'</td><td class="n dim">'+(pe.oi==null?'—':fmtN(pe.oi))+'</td>'+
      (greeksCol? '<td class="n dim">'+(pe.iv==null?'—':fmtP(pe.iv*100,1))+'</td><td class="n">'+(gPE.delta==null?'—':gPE.delta.toFixed(3))+'</td><td class="n dim">'+(gPE.theta==null?'—':gPE.theta.toFixed(1))+'</td>':'')+
      '<td><button class="btn xs opt-pick'+(picked?' pri':'')+'" data-k="'+s.strike+'">'+(picked?'picked':'pick')+'</button></td></tr>';
  }).join('')+'</tbody></table></div>'+
  '<div class="card mt14" style="background:var(--bg1)"><h3>Basket preset</h3>'+
  '<div class="frow"><div><label class="lbl2">Preset (2–4 legs)</label><select class="sel" id="opt-preset">'+
    ['straddle','short_straddle','strangle','short_strangle','iron_condor','bull_vertical','bear_vertical'].map(p=>'<option'+(OPT.preset===p?' selected':'')+'>'+p.replace(/_/g,' ')+'</option>').join('')+'</select></div>'+
  '<div><label class="lbl2">Lots</label><input class="inp mono" id="opt-lots" value="'+OPT.lots+'"></div>'+
  '<div style="align-self:end"><button class="btn pri" id="opt-submit">'+(OPT.submitBusy?'<span class="spin"></span> Submitting…':'Submit basket (risk-checked)')+'</button></div></div>'+
  '<div class="xs dim mt8">Picked strikes (<span id="opt-picked">'+(OPT.picked.map(k=>fmtPx(k)).join(' · ')||'none — pick from the table')+'</span>) — presets consume them in order: iron condor = [PE sell, PE buy, CE buy, CE sell]. Every leg is TOPS + margin pre-validated, tagged with the same basket id and the deployment Algo-ID, and a mid-basket failure auto-unwinds the earlier legs.</div>'+
  '<div id="opt-basket-out" class="mt8"></div></div>';
}
function bindOptTable(){
  $$('#opt-out .opt-pick').forEach(b=> b.onclick = ()=>{
    const k = parseFloat(b.getAttribute('data-k'));
    const i = OPT.picked.indexOf(k);
    if(i>=0) OPT.picked.splice(i,1);
    else { if(OPT.picked.length >= 4){ toast('warn','4 strikes picked','a basket takes at most 4 legs — remove one first'); return; }
      OPT.picked.push(k); OPT.picked.sort((a,b)=>a-b); }
    $('#opt-out').innerHTML = optionsChainInner(); bindOptTable();
  });
  const sb = $('#opt-submit'); if(sb) sb.onclick = submitOptionsBasket;
  const pl = $('#opt-preset'); if(pl) pl.onchange = e=>{ OPT.preset = e.target.value; };
  const lo = $('#opt-lots'); if(lo) lo.onchange = e=>{ OPT.lots = Math.max(1, parseInt(e.target.value,10)||1); };
}
async function loadOptionsChain(){
  OPT.conn = $('#opt-conn') ? $('#opt-conn').value : OPT.conn;
  OPT.sym = $('#opt-sym') ? $('#opt-sym').value : OPT.sym;
  OPT.expiry = $('#opt-exp') ? $('#opt-exp').value.trim() : OPT.expiry;
  if(!OPT.conn){ OPT.err = {error:'no ACTIVE broker session — complete a broker authorization on the Brokers tab first (chains are live broker feeds)', code:'BROKER_FEED_REQUIRED'}; $('#opt-out').innerHTML = optionsChainInner(); return; }
  OPT.busy = true; OPT.err = null;
  $('#opt-out').innerHTML = '<div class="xs dim">Loading live chain from the broker…</div>';
  const q = '/options/chain?symbol='+encodeURIComponent(OPT.sym)+(OPT.expiry? '&expiry='+encodeURIComponent(OPT.expiry):'')+'&connectorId='+encodeURIComponent(OPT.conn);
  const r = await api('GET', q, undefined, {toast:false});
  OPT.busy = false;
  if(r.status !== 200){ OPT.err = r.body || {error:'chain fetch failed'}; OPT.chain = null; }
  else { OPT.chain = r.body; OPT.err = null; OPT.expiry = r.body.expiry || OPT.expiry; }
  $('#opt-out').innerHTML = optionsChainInner(); bindOptTable();
}
async function submitOptionsBasket(){
  const need = ({straddle:1, short_straddle:1, strangle:2, short_strangle:2, iron_condor:4, condor:4, bull_vertical:2, bear_vertical:2})[OPT.preset] || 0;
  if(OPT.picked.length < need){ toast('warn','Not enough strikes', OPT.preset.replace(/_/g,' ')+' needs '+need+' — pick them from the table'); return; }
  const prices = {CE:{}, PE:{}};
  for(const s of (OPT.chain&&OPT.chain.strikes)||[]){
    if(s.ce && s.ce.ltp != null) prices.CE[s.strike] = s.ce.ltp;
    if(s.pe && s.pe.ltp != null) prices.PE[s.strike] = s.pe.ltp;
  }
  const go4 = async cap=>{
    $('#opt-basket-out').innerHTML = '<div class="xs dim">Pre-validating TOPS + margin, then submitting legs…</div>';
    const r = await api('POST','/orders/basket',{connectorId:OPT.conn, preset:OPT.preset, symbol:OPT.sym,
      expiry:OPT.expiry||null, lots:OPT.lots, strikes:OPT.picked, prices, stepUpCap:cap});
    const b = r.body||{};
    $('#opt-basket-out').innerHTML = b.error
      ? '<div class="banner '+(b.code==='BASKET_UNWOUND'?'amber':'red')+'"><span>'+ic.warn+'</span><div class="bd"><b>Basket rejected — '+esc(b.code||'')+'</b><div class="sub">'+esc(b.error)+'</div></div></div>'
      : '<div class="banner green"><span>'+ic.ok+'</span><div class="bd"><b>Basket executed — '+esc(b.basketId||'')+'</b><div class="sub">'+(b.results||[]).map(x=>x.symbol+' '+x.side+' → '+x.status).join(' · ')+' · combined margin '+fmtINR((b.margin||{}).required)+'</div></div></div>';
    refreshBell();
  };
  const conn = (S.brokers||[]).find(x=>x.id===OPT.conn);
  if(conn && conn.mode === 'LIVE') stepUpThen(go4, 'place a multi-leg basket on '+conn.broker);
  else go4('');
}

/* ==================== v10: Robustness & Monte Carlo Lab ==================== */
/* ==================== v10: Robustness & Monte Carlo Lab ==================== */
async function runRobustness(){
  if(!RES.result && !RES.stratId){ toast('warn','Nothing to test','run a backtest first'); return; }
  RES.busyRob = true; ctx.safeRender();
  const r = await api('POST','/backtest/robustness',{strategyId: RES.stratId||undefined,
    symbol: RES.symbol||'NIFTY', range: RES.range||'2y', interval: RES.interval||'1d',
    capital: RES.capital||300000, windows: 4, isRatio: 0.7, iterations: 1000, seed: 42,
    trades: (RES.result&&RES.result.trades)||[]});
  RES.busyRob = false;
  if(r.status===200){ RES.rob = r.body; ctx.safeRender(); toast('ok','Robustness lab done', 'walk-forward ' + (((r.body.walkForward||{}).windows)||[]).length + ' windows · Monte Carlo ' + ((r.body.monteCarlo||{}).runs||0) + ' runs'); }
  else { toast('err','Robustness failed', (r.body&&r.body.error||'').slice(0,140)); RES.busyRob=false; ctx.safeRender(); }
}
function robustPanel(rob){
  const wf = rob.walkForward||{}, mc = rob.monteCarlo||{};
  const vChip = v => '<span class="chip '+(v==='robust'?'ok':v==='overfit'?'err':v==='insufficient-history'?'warn':'info')+'">'+esc(v||'—')+'</span>';
  const wfRows = (wf.windows||[]).map(w=>'<tr><td class="b">'+w.window+'</td>'+
    (w.error? '<td colspan="6" class="dn sm">'+esc(w.error)+'</td>' :
    '<td class="n '+((w.is_return||0)>=0?'up':'dn')+'">'+fmtP(w.is_return)+'</td><td class="n dim">'+(w.is_sharpe??'—')+'</td>'+
    '<td class="n '+((w.oos_return||0)>=0?'up':'dn')+'">'+fmtP(w.oos_return)+'</td><td class="n dim">'+(w.oos_sharpe??'—')+'</td>'+
    '<td class="n">'+(w.ratio==null?'—':w.ratio)+'</td><td>'+vChip(w.verdict)+'</td>')+'</tr>').join('');
  const f = mc.final||{};
  return '<div class="mt14"><h3 style="font-size:13px">Robustness &amp; Monte Carlo Lab — walk-forward '+vChip(wf.verdict)+
    ' · consistency '+(wf.consistency==null?'—':fmtP(wf.consistency*100,0))+' · overfitting degradation '+(wf.degradation==null?'—':fmtP(wf.degradation*100,0))+'</h3>'+
  (wf.windows&&wf.windows.length? '<div class="sx mt8"><table class="t dense"><thead><tr><th>Window</th><th class="n">IS return</th><th class="n">IS Sharpe</th><th class="n">OOS return</th><th class="n">OOS Sharpe</th><th class="n">OOS/IS</th><th>Verdict</th></tr></thead><tbody>'+wfRows+'</tbody></table></div>':'')+
  ((rob.diagnostics||[]).length? '<div class="xs dim mt8">'+rob.diagnostics.map(esc).join(' · ')+'</div>':'')+
  (mc.runs? '<div class="grid g5 mt14">'+kpi('MC p5 (bad luck)', fmtC(f.p5), '5th pct final equity', 'var(--dn)')+
    kpi('Median', fmtC(f.p50), '50th pct', 'var(--acc)')+
    kpi('p95', fmtC(f.p95), '95th pct', 'var(--up)')+
    kpi('p99', fmtC(f.p99), '99th pct', 'var(--up)')+
    kpi('P(end &lt; 80%)', fmtP(mc.probLoss20,1), mc.runs+' runs · seed '+mc.seed, 'var(--warn)')+'</div>'+
  '<div class="card mt14" style="background:var(--bg1)"><h3>Fan chart — randomized trade-order + adverse slippage equity paths</h3>'+
  '<canvas id="fanmc" style="width:100%; height:240px"></canvas>'+
  '<div class="xs dim mt8"><span style="color:var(--acc)">— p50 median path</span> · <span style="color:var(--up)">— p95 / <span style="color:var(--dn)">p5</span> band edges</span> · <span style="color:var(--tx2)">— p99</span> · avg adverse slippage per trade '+fmtINR(mc.avgSlipPerTrade||0,2)+' · max-DD across runs: p5 '+(mc.maxDD?pctStr(mc.maxDD.p5):'—')+' → p99 '+(mc.maxDD?pctStr(mc.maxDD.p99):'—')+'</div></div>'
  : '<div class="banner amber mt14"><span>'+ic.warn+'</span><div class="bd"><b>Monte Carlo skipped</b><div class="sub">'+esc(((mc.diagnostics||[])[0])||'not enough closed trades — run a backtest with more trades')+'</div></div></div>')+
  '<div class="xs dim mt8">'+esc(mc.note||'')+'</div></div>';
}
function pctStr(v){ return v==null? '—' : (v*100).toFixed(1)+'%'; }
function mountFanChart(){
  const cv = $('#fanmc'); if(!cv || !RES.rob) return;
  const eq = ((RES.rob.monteCarlo||{}).equity)||{};
  if(!eq.p50 || !eq.p50.length) return;
  const W = cv.parentElement.clientWidth || 600, H = 240, dpr = window.devicePixelRatio||1;
  cv.width = W*dpr; cv.height = H*dpr;
  const ctx = cv.getContext('2d'); ctx.setTransform(dpr,0,0,dpr,0,0);
  const css = getComputedStyle(document.documentElement); const C = n=>css.getPropertyValue(n).trim();
  const all = [...(eq.p99||[]), ...(eq.p95||[]), ...(eq.p50||[]), ...(eq.p5||[])];
  const hi = Math.max(...all), lo = Math.min(...all);
  ctx.clearRect(0,0,W,H);
  const N = eq.p50.length;
  const X = i => 10 + i/Math.max(1,N-1)*(W-20);
  const Y = v => 10 + (hi-v)/((hi-lo)||1)*(H-20);
  ctx.globalAlpha = 0.12; ctx.fillStyle = C('--acc')||'#4f8ef7';
  ctx.beginPath();
  (eq.p95||[]).forEach((v,i)=> i? ctx.lineTo(X(i),Y(v)) : ctx.moveTo(X(i),Y(v)));
  for(let i=N-1;i>=0;i--) ctx.lineTo(X(i), Y((eq.p5||[])[i]));
  ctx.closePath(); ctx.fill(); ctx.globalAlpha = 1;
  const line = (arr,color,w,dash)=>{ if(!arr||!arr.length) return; ctx.beginPath();
    arr.forEach((v,i)=> i? ctx.lineTo(X(i),Y(v)) : ctx.moveTo(X(i),Y(v)));
    ctx.strokeStyle=color; ctx.lineWidth=w; ctx.setLineDash(dash||[]); ctx.stroke(); ctx.setLineDash([]); };
  line(eq.p99, C('--tx2')||'#888', 1, [3,3]);
  line(eq.p95, C('--up')||'#2f9e6e', 1.2);
  line(eq.p50, C('--acc')||'#4f8ef7', 2);
  line(eq.p5, C('--dn')||'#e05a5a', 1.2);
  ctx.fillStyle = C('--tx2')||'#888'; ctx.font = '10px monospace';
  ctx.fillText('p99', W-36, Y((eq.p99||[])[N-1]||hi)+3);
  ctx.fillText('p95', W-36, Y((eq.p95||[])[N-1]||hi)-2);
  ctx.fillText('p50', W-36, Y(eq.p50[N-1])+3);
  ctx.fillText('p5',  W-36, Y((eq.p5||[])[N-1]||lo)+3);
}

/* ---------- research listeners (res-* click + change, moved from the monolith) ---------- */
document.addEventListener('click', async e=>{
  const el = e.target.closest('[data-x]'); if(!el) return;
  const x = el.getAttribute('data-x');
  try{
    if(x==='res-run'){ runBacktest(); }
    if(x==='res-inspect'){ inspectOnChart(); }
    if(x==='res-deploy'){ if(!RES.result){ toast('warn','No backtest','run a backtest first — deploy from validated results'); } else ctx.deployModal && ctx.deployModal(RES.stratId); }
    if(x==='res-wf'){ RES.busyWf=true; ctx.safeRender();
      const r = await api('POST','/research/walkforward',{strategyId:RES.stratId, symbol:RES.symbol, range:RES.range, interval:RES.interval||'1d', capital:RES.capital});
      RES.busyWf=false; RES.wf = r.body; if(!r.body.windows || !r.body.windows.length) toast('warn','Walk-forward', (r.body&&r.body.note)||'no windows'); ctx.safeRender(); }
    if(x==='res-mc'){ const trs=(RES.result&&RES.result.trades)||[];
      if(trs.length<5){ toast('warn','Monte Carlo','run a backtest first — need ≥ 5 closed trades'); }
      else { RES.busyMc=true; ctx.safeRender();
        const r = await api('POST','/research/montecarlo',{trades:trs, capital:RES.capital});
        RES.busyMc=false; RES.mc=r.body; ctx.safeRender(); } }
    if(x==='res-sweep'){ const pathEl=document.querySelector('[data-x=res-sweep-path]'), valEl=document.querySelector('[data-x=res-sweep-values]');
      const path=((pathEl&&pathEl.value)||RES.sweepPath||'sizing.p.riskPct').split('.').map(k=>/^\d+$/.test(k)? +k : k);
      const vals=((valEl&&valEl.value)||RES.sweepValues||'0.25,0.5,1,1.5').split(',').map(v=>parseFloat(v.trim())).filter(v=>!isNaN(v));
      if(!vals.length){ toast('warn','Parameter sweep','enter at least one numeric value'); }
      else { RES.busySw=true; ctx.safeRender();
        const r = await api('POST','/research/sweep',{strategyId:RES.stratId, symbol:RES.symbol, range:RES.range, interval:RES.interval||'1d', capital:RES.capital, costsBp:RES.costs, slipBp:RES.slip, path, values:vals});
        RES.busySw=false; RES.sweep=r.body; if(r.body&&r.body.error) toast('err','Sweep failed', r.body.error); ctx.safeRender(); } }
    if(x==='res-csv'){ const trs=(RES.result&&RES.result.trades)||[];
      if(!trs.length){ toast('warn','Export','no trades to export'); }
      else { const head='entry_time,exit_time,side,qty,entry,exit,pnl,r,why';
        const rows=trs.map(t=>[fmtTs(t.entry_t),fmtTs(t.exit_t),t.side,t.qty,t.entry,t.exit,t.pnl,t.r,'"'+String(t.why).replace(/"/g,'\\"')+'"'].join(','));
        const blob=new Blob([head+'\n'+rows.join('\n')],{type:'text/csv'});
        const a=document.createElement('a'); a.href=URL.createObjectURL(blob); a.download='algohub-trades-'+RES.stratId+'.csv'; a.click();
        RES.csvNote='exported '+trs.length+' trades'; ctx.safeRender(); } }
    if(x==='res-options'){ optionsBuilderModal(); setTimeout(bindOptTable, 30); }
    if(x==='res-robust'){ runRobustness(); }
  }catch(err){ toast('err','Action failed', err.message); }
});
document.addEventListener('change', async e=>{
  const el=e.target; const x=el.getAttribute&&el.getAttribute('data-x');
  if(!x || !x.startsWith('res-')) return;
  try{
    if(x==='res-strat'){ RES.stratId=el.value; }
    if(x==='res-int'){ RES.interval=el.value; }
    if(x==='res-sweep-path'){ RES.sweepPath=el.value; }
    if(x==='res-sweep-values'){ RES.sweepValues=el.value; }
    if(x==='res-sym'){ RES.symbol=el.value; }
    if(x==='res-range'){ RES.range=el.value; }
    if(x==='res-cap'){ RES.capital=parseFloat(el.value)||300000; }
    if(x==='res-costs'){ RES.costs=parseFloat(el.value)||6; }
    if(x==='res-slip'){ RES.slip=parseFloat(el.value)||2; }
  }catch(err){ toast('err','Edit failed',err.message); }
});

/* window.RES — the Research Lab session stays introspectable from the page context
   (chart-ui e2e reads backtest state; same pattern as window.CH from chart.js) */
window.RES = RES;

/* ---------- module exports ---------- */
export { RES, scrResearch, istTs, fmtTs, monthlyHeat, wfTable, mcPanel, sweepTable, mountResearchChart, researchRetheme, drawEq, runBacktest, inspectOnChart, runRobustness, robustPanel, mountFanChart, optionsBuilderModal };
