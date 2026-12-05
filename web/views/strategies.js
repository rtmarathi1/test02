'use strict';
/* Strategies catalogue + detail (7-stage definitions, templates) */
import { $, $$, esc, fmtN, fmtINR, fmtC, fmtPx, fmtP, ic, S, api, banner, stageChip, ctx } from '../lib/state.js';
import { kpi } from './command.js';

/* ---------- screen: strategies ---------- */
const BLOCK_CLASS = {  // five functional classes from the multi-broker spec
  trend:['EMA cross','MACD cross','Supertrend flip','Donchian breakout','Golden cross','Above rising EMA','Above 200-DMA','Below 200-DMA','Higher-TF trend (daily EMA)','VHF filter','Breaks level (ORB)'],
  momentum:['RSI below','RSI above','Stochastic','Stoch RSI','Doji','Pin bar'],
  volatility:['ATR expansion','Bollinger back inside','Keltner breakout','Choppiness trending','Volatility breakout','Volume spike'],
  volume:['OBV rising','MFI','CMF positive'],
  sr:['VWAP cross','Above price level','Below price level']
};
function blockClass(b){ for(const [c, arr] of Object.entries(BLOCK_CLASS)) if(arr.includes(b)) return c; return ''; }
const BLOCKS = {
  'Data & indicators':['EMA cross','MACD cross','Supertrend flip','Donchian breakout','Golden cross','Above rising EMA','Above 200-DMA','VWAP cross','RSI below','RSI above','Stochastic','Stoch RSI','ATR expansion','Bollinger back inside','Keltner breakout','Choppiness trending','VHF filter','Volume spike','OBV rising','MFI','CMF positive','Higher-TF trend (daily EMA)','Regime filter (ADX above)'],
  'Conditions':['EMA cross','MACD cross','Supertrend flip','Donchian breakout','Golden cross','Above rising EMA','Price crosses EMA','Breaks level (ORB)','RSI below','RSI above','Stochastic','Stoch RSI','MFI','ATR expansion','Bollinger back inside','Keltner breakout','Choppiness trending','VHF filter','CMF positive','OBV rising','Rising closes','Falling closes','Above price level','Below price level','Pin bar','Doji','Gap up','Gap down','Volatility breakout','Volume spike','VWAP cross','Higher-TF trend (daily EMA)','Regime filter (ADX above)','N of M'],
  'Actions':['Buy','Sell','Exit','Reverse','Iron condor','Vertical spread','Hedge-first','Slicing (freeze-qty)'],
  'Sizing':['Fixed risk','Fixed quantity','Fixed capital','Percent of equity','ATR risk','Scale-in'],
  'Exits':['Fixed stop','ATR stop','Structure stop','Target (R-multiple)','Trailing','Chandelier','Parabolic SAR','Percent trailing','Breakeven move','Partials','Time exit','Signal exit'],
  'Risk contract':['Daily / weekly loss limits','Max trades per day','Max lots / exposure','Price band guard','Margin buffer','Slippage guard','Event guard','Kill conditions'],
  'Failure policy':['Stale data','Disconnect','Token expiry','Partial fill','Rejection','Rejected stop','Failed leg','Restart']
};
/* every palette block compiles to a real engine condition/exit — these are the defaults */
const BLOCK_DEFAULTS = {
  'EMA cross':{fast:9, slow:21},
  'MACD cross':{fast:12, slow:26, signal:9},
  'Supertrend flip':{period:10, mult:3},
  'Donchian breakout':{n:20},
  'Breaks level (ORB)':{orb_n:3, tf:'5m'},
  'RSI below':{period:2, value:10},
  'RSI above':{period:2, value:65},
  'Above 200-DMA':{period:200},
  'Below 200-DMA':{period:200},
  'Rising closes':{n:3},
  'Falling closes':{n:3},
  'Above price level':{level:0},
  'Below price level':{level:0},
  'Volume spike':{mult:2, period:20},
  'VWAP cross':{},
  'Higher-TF trend (daily EMA)':{period:20},
  'Regime filter (ADX above)':{period:14, value:20},
  'N of M':{of:2, m:2},
  'Price crosses EMA':{period:21},
  'Golden cross':{fast:50, slow:200},
  'Above rising EMA':{period:21, n:3},
  'Stochastic':{kN:14, kSmooth:3, dSmooth:3, low:20, high:80},
  'Stoch RSI':{period:14, low:20, high:80},
  'MFI':{period:14, low:20, high:80},
  'ATR expansion':{period:14, n:3},
  'Bollinger back inside':{period:20, k:2},
  'Keltner breakout':{period:20, mult:2},
  'Choppiness trending':{period:14, value:38.2},
  'VHF filter':{period:28, value:0.25},
  'CMF positive':{period:20},
  'OBV rising':{n:3},
  'Pin bar':{ratio:2, bodyMax:0.35},
  'Doji':{bodyMax:0.1},
  'Gap up':{pct:0.5},
  'Gap down':{pct:0.5},
  'Volatility breakout':{k:0.3},
  'Chandelier':{period:22, mult:3},
  'Parabolic SAR':{step:0.02, max:0.2},
  'Percent trailing':{pct:5},
  'Fixed stop':{pct:3},
  'ATR stop':{mult:2, period:14},
  'Structure stop':{n:5},
  'Target (R-multiple)':{r:2},
  'Trailing':{mult:3, period:14},
  'Breakeven move':{atR:1},
  'Partials':{pct:50, atR:1},
  'Time exit':{bars:10},
  'Signal exit':{expr:'rsi(2) > 65'}
};
const SIZING_DEFAULTS = {
  'Fixed risk':{riskPct:0.5, capLots:2},
  'Fixed quantity':{qty:75, capLots:0},
  'Fixed capital':{capital:100000, capLots:0},
  'Percent of equity':{pct:10, capLots:0},
  'ATR risk':{riskPct:0.5, mult:2, capLots:0}
};
const CATALOGUE = [['Trend','EMA crossover','Fast crosses slow'],['Trend','Donchian breakout','New N-bar highs'],['Trend','Supertrend','ATR band flips'],['Breakout','Opening range breakout','Break of first range'],['Breakout','Trend-filtered breakout','10-day high only with the daily trend (200-DMA)'],['Trend','5-8-13 EMA fan','Fast cross + rising fan, flat when converged'],['Mean reversion','RSI(2) + trend filter','Oversold bounces'],['Mean reversion','Bollinger reversion','Fade extremes'],['Mean reversion','Ranging mean-reversion','Regime-switched: Stochastic exits 20/80 only when ADX < 20'],['Intraday','VWAP reversion','Fair-value reference'],['Intraday','Pin bar scalper','Reversal candle: tail ≥ 2× body, stop beyond the wick'],['Momentum','Cross-sectional rotation','Hold leaders'],['Stat arb','Pairs spread','Z-score reversion'],['Options','Iron condor','Defined-risk income'],['Options','Debit spreads','Move or expansion'],['Avoid','Grid & martingale','Never without hard caps']];
const TEMPLATES = {
  'EMA crossover':{universe:{inst:'NIFTY'},schedule:{days:['MON','TUE','WED','THU','FRI'],windows:[['09:20','14:45']],squareOff:'15:10',expiryRule:'No new entries on expiry day'},conditions:[{b:'EMA cross',p:{fast:9,slow:21}},{b:'N of M',p:{of:1,m:1}}],actions:[{b:'Buy',p:{inst:'NIFTY',type:'MARKET',product:'NRML'}}],sizing:{mode:'Fixed risk',p:{riskPct:0.5,capLots:2}},exits:[{b:'ATR stop',p:{mult:2,period:14}},{b:'Target',p:{r:2}},{b:'Time exit',p:{bars:10}}],risk:{dailyLossPct:1,weeklyLossPct:3,maxTrades:4,maxLots:4,priceBand:'±2%',marginBuffer:30,slippageGuard:'0.5%',cooldown:15},failure:{stale:'Pause entries, keep stops',disconnect:'Pause all, keep stops',token:'Alert + pause entries',partial:'Accept rest, cancel remainder',reject:'Pause after 3 in 5 min',stopReject:'Flatten immediately',leg:'Roll back all legs',restart:'Safe mode (exits only)'}},
  'RSI(2) + trend filter':{universe:{inst:'RELIANCE'},schedule:{days:['MON','TUE','WED','THU','FRI'],windows:[['10:30','14:30']],squareOff:'15:12',expiryRule:'Trade as usual'},conditions:[{b:'RSI below',p:{period:2,value:10}},{b:'Above level',p:{period:200}}],actions:[{b:'Buy',p:{inst:'RELIANCE',type:'LIMIT',product:'MIS'}}],sizing:{mode:'Percent of equity',p:{pct:5}},exits:[{b:'Signal exit',p:{expr:'rsi(2) > 65'}},{b:'Time exit',p:{bars:5}}],risk:{dailyLossPct:1.5,weeklyLossPct:4,maxTrades:10,maxLots:9,priceBand:'±3%',marginBuffer:25,slippageGuard:'0.3%',cooldown:30},failure:{stale:'Pause entries, keep stops',disconnect:'Pause all, keep stops',token:'Alert + pause entries',partial:'Accept rest, cancel remainder',reject:'Pause after 3 in 5 min',stopReject:'Flatten immediately',leg:'n/a',restart:'Safe mode (exits only)'}},
  '5-8-13 EMA fan':{universe:{inst:'TCS'},schedule:{days:['MON','TUE','WED','THU','FRI'],windows:[['09:30','14:45']],squareOff:'15:05',expiryRule:'No new entries on expiry day'},conditions:[{b:'EMA cross',p:{fast:5,slow:13}},{b:'Above rising EMA',p:{period:8,n:2}},{b:'N of M',p:{of:2,m:2}}],actions:[{b:'Buy',p:{inst:'TCS',type:'MARKET',product:'MIS'}}],sizing:{mode:'Fixed risk',p:{riskPct:0.5,capLots:2}},exits:[{b:'ATR stop',p:{mult:2,period:14}},{b:'Trailing',p:{mult:3,period:14}},{b:'Time exit',p:{bars:25}}],risk:{dailyLossPct:1,weeklyLossPct:3,maxTrades:4,maxLots:4,priceBand:'±2%',marginBuffer:30,slippageGuard:'0.5%',cooldown:15},failure:{stale:'Pause entries, keep stops',disconnect:'Pause all, keep stops',token:'Alert + pause entries',partial:'Accept rest, cancel remainder',reject:'Pause after 3 in 5 min',stopReject:'Flatten immediately',leg:'n/a',restart:'Safe mode (exits only)'}},
  'Ranging mean-reversion':{universe:{inst:'RELIANCE'},schedule:{days:['MON','TUE','WED','THU','FRI'],windows:[['10:00','14:30']],squareOff:'15:05',expiryRule:'No new entries on expiry day'},regime:{enabled:true,adxN:14,trendMin:25,rangeMax:20},trendRules:[{b:'EMA cross',p:{fast:9,slow:21}}],rangeRules:[{b:'Stochastic',p:{kN:14,kSmooth:3,dSmooth:3,low:20,high:80}},{b:'RSI above',p:{period:14,value:50}}],conditions:[{b:'Stochastic',p:{kN:14,kSmooth:3,dSmooth:3,low:20,high:80}}],actions:[{b:'Buy',p:{inst:'RELIANCE',type:'LIMIT',product:'MIS'}}],sizing:{mode:'Fixed risk',p:{riskPct:0.5,capLots:2}},exits:[{b:'Bollinger back inside',p:{period:20,k:2}},{b:'Fixed stop',p:{pct:2}},{b:'Time exit',p:{bars:20}}],risk:{dailyLossPct:1.5,weeklyLossPct:4,maxTrades:6,maxLots:6,priceBand:'±3%',marginBuffer:25,slippageGuard:'0.3%',cooldown:20},failure:{stale:'Pause entries, keep stops',disconnect:'Pause all, keep stops',token:'Alert + pause entries',partial:'Accept rest, cancel remainder',reject:'Pause after 3 in 5 min',stopReject:'Flatten immediately',leg:'n/a',restart:'Safe mode (exits only)'}},
  'Pin bar scalper':{universe:{inst:'BANKNIFTY'},schedule:{days:['MON','TUE','WED','THU','FRI'],windows:[['09:30','14:30']],squareOff:'15:00',expiryRule:'No new entries on expiry day'},conditions:[{b:'Pin bar',p:{ratio:2,bodyMax:0.35}},{b:'Above rising EMA',p:{period:10,n:2}},{b:'N of M',p:{of:1,m:2}}],actions:[{b:'Buy',p:{inst:'BANKNIFTY',type:'MARKET',product:'MIS'}}],sizing:{mode:'ATR risk',p:{riskPct:0.5,mult:2,capLots:2}},exits:[{b:'Structure stop',p:{n:5}},{b:'Target (R-multiple)',p:{r:1.5}},{b:'Breakeven move',p:{atR:0.5}},{b:'Time exit',p:{bars:15}}],risk:{dailyLossPct:1,weeklyLossPct:3,maxTrades:5,maxLots:4,priceBand:'±2%',marginBuffer:30,slippageGuard:'0.5%',cooldown:12},failure:{stale:'Pause entries, keep stops',disconnect:'Pause all, keep stops',token:'Alert + pause entries',partial:'Accept rest, cancel remainder',reject:'Pause after 2 in 5 min',stopReject:'Flatten immediately',leg:'n/a',restart:'Safe mode (exits only)'}},
  'Trend-filtered breakout':{universe:{inst:'RELIANCE'},schedule:{days:['MON','TUE','WED','THU','FRI'],windows:[['09:35','14:45']],squareOff:'15:08',expiryRule:'Trade as usual'},conditions:[{b:'Donchian breakout',p:{n:10}},{b:'Above 200-DMA',p:{period:200}},{b:'N of M',p:{of:2,m:2}}],actions:[{b:'Buy',p:{inst:'RELIANCE',type:'MARKET',product:'MIS'}}],sizing:{mode:'Fixed risk',p:{riskPct:0.5,capLots:2}},exits:[{b:'Chandelier',p:{period:22,mult:3}},{b:'Fixed stop',p:{pct:3}},{b:'Time exit',p:{bars:30}}],risk:{dailyLossPct:1,weeklyLossPct:3,maxTrades:3,maxLots:4,priceBand:'±2.5%',marginBuffer:30,slippageGuard:'0.5%',cooldown:30},failure:{stale:'Pause entries, keep stops',disconnect:'Pause all, keep stops',token:'Alert + pause entries',partial:'Accept rest, cancel remainder',reject:'Pause after 3 in 5 min',stopReject:'Flatten immediately',leg:'n/a',restart:'Safe mode (exits only)'}},
  'Opening range breakout':{universe:{inst:'NIFTY'},schedule:{days:['MON','TUE','WED','THU','FRI'],windows:[['09:20','11:00']],squareOff:'15:10',expiryRule:'No new entries on expiry day'},conditions:[{b:'Breaks level',p:{orb_n:3,tf:'5m'}},{b:'ADX above',p:{period:14,value:20}},{b:'N of M',p:{of:2,m:2}}],actions:[{b:'Buy',p:{inst:'NIFTY',type:'MARKET',product:'NRML'}}],sizing:{mode:'Fixed risk',p:{riskPct:0.5,capLots:2}},exits:[{b:'ATR stop',p:{mult:2,period:14}},{b:'Target',p:{r:2}},{b:'Time exit',p:{bars:20}}],risk:{dailyLossPct:1,weeklyLossPct:3,maxTrades:4,maxLots:4,priceBand:'±2%',marginBuffer:30,slippageGuard:'0.5%',cooldown:15},failure:{stale:'Pause entries, keep stops',disconnect:'Pause all, keep stops',token:'Alert + pause entries',partial:'Accept rest, cancel remainder',reject:'Pause after 3 in 5 min',stopReject:'Flatten immediately',leg:'Roll back all legs',restart:'Safe mode (exits only)'}}
};
async function scrStrategies(){
  const r = await api('GET','/strategies');
  const list = r.body.strategies||[];
  return '<div class="pagehead"><div><h1>Strategies</h1><div class="sub">No-code definitions compiled and validated by the server — the same definition runs backtest, replay and live.</div></div><div class="actions"><button class="btn pri" data-x="new-strategy">'+ic.plus+' New strategy</button></div></div>'+
  '<div class="card pad0"><div class="sx"><table class="t"><thead><tr><th>Strategy</th><th>Family</th><th>Stage</th><th class="n">Version</th><th>Updated</th><th></th></tr></thead><tbody>'+
  list.map(s=>'<tr><td class="b">'+esc(s.name)+'</td><td>'+esc(s.family||'')+'</td><td>'+stageChip(s.stage)+'</td><td class="n mono">v'+s.version+'</td><td class="dim sm">'+esc((s.updated_at||'').slice(0,16).replace('T',' '))+'</td>'+
  '<td><div class="acts"><button class="btn xs" data-x="open-strategy" data-id="'+s.id+'">'+ic.eye+' Details</button><button class="btn xs pri" data-go="builder" data-id="'+s.id+'">Builder</button><button class="btn xs" data-go="research" data-id="'+s.id+'">Backtest</button></div></td></tr>').join('')+
  '</tbody></table></div></div>'+
  '<div class="card mt14"><h3>Template catalogue — editable, educational, no performance claims</h3><div class="sx"><table class="t dense"><thead><tr><th>Family</th><th>Template</th><th>Core idea</th><th></th></tr></thead><tbody>'+
  CATALOGUE.map(t=>'<tr><td>'+t[0]+'</td><td class="b">'+t[1]+'</td><td class="sm tx1">'+t[2]+'</td><td>'+(TEMPLATES[t[1]]?'<button class="btn xs" data-x="use-template" data-t="'+esc(t[1])+'">Use</button>':'<span class="xs dim">build it</span>')+'</td></tr>').join('')+'</tbody></table></div></div>';
}
async function scrStrategyDetail(id){
  const r = await api('GET','/strategies/'+id);
  const s = r.body.strategy, vs = r.body.versions||[];
  return '<div class="pagehead"><div><h1>'+esc(s.name)+' <span class="chip acc">v'+s.version+'</span></h1></div><div class="actions"><button class="btn" data-go="strategies">← All</button><button class="btn pri" data-go="builder" data-id="'+s.id+'">Open in builder</button></div></div>'+
  '<div class="grid g2"><div class="card"><h3>Version history (immutable)</h3><table class="t dense"><thead><tr><th>v</th><th>Hash</th><th>By</th><th>Note</th></tr></thead><tbody>'+vs.map(v=>'<tr><td class="mono b">'+v.version+'</td><td class="mono xs dim">'+esc(v.hash.slice(0,12))+'…</td><td class="sm">'+esc(v.created_by)+'</td><td class="sm tx1">'+esc(v.note||'')+'</td></tr>').join('')+'</tbody></table></div>'+
  '<div class="card"><h3>Definition (server-compiled)</h3><pre>'+esc(JSON.stringify(JSON.parse(s.definition||'{}'),null,1).slice(0,1800))+'</pre></div></div>';
}

/* ---------- module exports ---------- */
export { BLOCK_CLASS, blockClass, BLOCKS, BLOCK_DEFAULTS, SIZING_DEFAULTS, CATALOGUE, TEMPLATES, scrStrategies, scrStrategyDetail };
