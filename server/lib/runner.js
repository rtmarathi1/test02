'use strict';
/* Deployment runner — evaluates RUNNING deployments on real bars via the engine.
   Supports daily (1d) and intraday (5m/15m) timeframes, session entry-windows,
   an expiry-day rule, holiday awareness and strict closed-bar evaluation
   (each closed bar produces at most one entry signal per deployment).
   Extracted from index.js so the cycle is unit-testable with stub adapters. */

/** one full evaluation cycle over all RUNNING deployments; now() injectable for tests */
async function runDeploymentsCycle(svc, now = new Date()){
  const {db, market, engine, om, hub, calendar} = svc;
  const deps = db.all(`select * from deployments where state='RUNNING'`).filter(d=>d.mode !== 'MANUAL');
  if(!deps.length) return [];
  const {date, wd, minutes} = calendar.istDate(now);
  if(!calendar.isTradingDay(now)) return [];                       // weekends + NSE holidays: nothing runs
  // morning session pre-flight: reject runners whose broker 2FA/OAuth token expired overnight
  await preflightSessions(svc, deps, now);
  const toMin = (x)=>{ const [h, m] = String(x||'0:0').split(':').map(v=>parseInt(v,10)||0); return h*60+m; };
  const placed = [];
  for(const d of deps){
    const st = db.get('select * from strategies where id=?', d.strategy_id);
    if(!st) continue;
    let definition; try{ definition = JSON.parse(st.definition||'{}'); }catch(e){ continue; }
    const symbol = (definition.universe||{}).inst || 'NIFTY';
    const known = db.get('select 1 from instruments where symbol=?', symbol);
    if(!known) continue;
    const sched = definition.schedule || {};
    const tf = sched.timeframe || '1d';
    // session entry window (IST minutes from midnight). Daily evaluates at/after the 15:25 close;
    // intraday defaults to 09:20–15:05 so entries never run into the auction/square-off.
    const win = sched.entryWindow || (tf === '1d' ? {from:'15:25', to:'15:29'} : {from:'09:20', to:'15:05'});
    if(minutes < toMin(win.from) || minutes > toMin(win.to)) continue;
    // expiry-day rule: skip new entries on the weekly-expiry weekday (expiryWeekday:'TUE'|'THU', case-insensitive)
    if(sched.expiryDay === 'skip' && sched.expiryWeekday && String(sched.expiryWeekday).toLowerCase() === wd.toLowerCase()) continue;
    // guardrail: max trades/day per deployment
    const tradesToday = db.get(`select count(*) as c from orders where deployment_id=? and created_at like ? and tag like 'deploy%'`, d.id, date+'%').c;
    const maxTrades = (definition.risk||{}).maxTrades || 4;
    if(tradesToday >= maxTrades) continue;
    try{
      let bars;
      if(tf === '1d'){
        bars = await market.bars(symbol, '1d', '1d');              // real daily bars
        if(bars.length < 210) continue;                            // need 200-DMA context
      } else {
        bars = await market.bars(symbol, '5d', tf);
        // drop the still-forming last bar so we evaluate strictly on CLOSED bars
        const tfMs = parseInt(tf, 10) * 60000;
        if(bars.length && now.getTime() - bars[bars.length-1].t < tfMs) bars = bars.slice(0, -1);
        if(bars.length < 60) continue;
      }
      const ev = await engine.post('/evaluate', {bars: bars.slice(-260), definition, timeframe: tf});
      if(ev && ev.signal){
        const seen = svc.runnerState.get(d.id);
        if(seen === ev.bar_time) continue;                         // same closed bar — never double-fire
        svc.runnerState.set(d.id, ev.bar_time);
        const q = market.quotes.get(symbol);
        if(!q) continue;
        const inst = db.get('select * from instruments where symbol=?', symbol);
        const lot = inst.lot || 1;
        const riskPct = (definition.sizing&&definition.sizing.p&&definition.sizing.p.riskPct)||0.5;
        const capital = d.capital || 300000;
        const evAtr = ev.atr || 0;
        const qty = Math.max(lot, Math.floor((capital*riskPct/100) / Math.max(0.01, evAtr*2)) / lot) * lot;
        const side = (ev.side || 'long') === 'short' ? 'SELL' : 'BUY';
        const sig = 'sig_' + require('crypto').randomBytes(5).toString('hex');
        db.run(`insert into signals (id, deployment_id, symbol, side, reason, bar_time, created_at) values (?,?,?,?,?,?,?)`,
          sig, d.id, symbol, side, JSON.stringify({why: ev.why, conditions: ev.conditions, timeframe: tf, regime: ev.regime}), ev.bar_time, new Date().toISOString());
        if(hub) hub.publish('signals', {type:'signal.created', deployment:d.id, symbol, side, why:ev.why, timeframe:tf});
        const entry = await om.place({symbol, side, qty, type:'MARKET', product: symbol==='NIFTY'||symbol==='BANKNIFTY' ? 'NRML' : 'MIS',
          connectorId:d.connector_id, deploymentId:d.id, tag:'deploy', userId:'engine@'+d.id, riskReducing:false,
          regimeState: ev.regime, strategyId: d.strategy_id, strategyVersion: d.version});
        placed.push({deployment:d.id, symbol, side, qty, bar:ev.bar_time});
        // ---- exchange-resident protective stop the moment the entry is working ----
        if(entry && (entry.status === 'FILLED' || entry.status === 'OPEN' || entry.status === 'SUBMITTED')){
          const atr = ev.atr || 0;
          const stopMult = (definition.exits||[]).find(e=>/ATR stop/i.test(e.b||''));
          const mult = (stopMult && stopMult.p && stopMult.p.mult) || 2;
          const entryPx = entry.avg || (market.quotes.get(symbol)||{}).ltp || 0;
          const riskPerUnit = mult * atr;
          if(entryPx > 0 && riskPerUnit > 0){
            const trig = Math.round((side === 'BUY' ? entryPx - riskPerUnit : entryPx + riskPerUnit) * 20)/20;
            const sl = await om.place({symbol, side: side === 'BUY' ? 'SELL' : 'BUY', qty, type: 'SL-M', trigger: trig,
              product: entry.product, connectorId:d.connector_id, deploymentId:d.id, tag:'deploy-stop',
              userId:'engine@'+d.id, riskReducing:true, regimeState: ev.regime, strategyId: d.strategy_id, strategyVersion: d.version});
            svc.runnerState.set('stop:'+d.id, trig);
            svc.runnerState.set('risk:'+d.id, {riskPerUnit, entry: entryPx, side});
            if(sl && sl.status !== 'REJECTED') db.run(`insert into signals (id, deployment_id, symbol, side, reason, bar_time, created_at) values (?,?,?,?,?,?,?)`,
              'sig_' + require('crypto').randomBytes(5).toString('hex'), d.id, symbol, side === 'BUY' ? 'SELL' : 'BUY',
              JSON.stringify({why:'protective SL-M placed at ' + trig + ' (' + mult + 'x ATR)'}), ev.bar_time, new Date().toISOString());
          }
        }
      }
    }catch(e){ /* engine or data hiccup — deployment keeps running safely */ }
  }
  await managePositionsCycle(svc, deps, now);
  return placed;
}

/** Dynamic exit management for OPEN deployment positions — same rules as the backtester,
    evaluated strictly on CLOSED bars: ATR trail, Chandelier, Parabolic SAR, percent trail
    and the 1R breakeven shift, ratcheted (tighten-only). When the closed bar breaches the
    computed stop the position is exited MARKET (risk-reducing) and the resting SL cancelled. */
async function managePositionsCycle(svc, deps, now){
  const {db, market, engine, om, risk} = svc;
  for(const d of deps){
    try{
      const pos = db.get(`select * from positions where connector_id=? and symbol=? and qty != 0`, d.connector_id, symbolOf(d, db));
      const def = definitionOf(d, db);
      if(!pos || !def) continue;
      const sched = def.schedule || {};
      const tf = sched.timeframe || '1d';
      let bars = tf === '1d' ? await market.bars(pos.symbol, '1d', '1d') : await market.bars(pos.symbol, '5d', tf);
      const tfMs = parseInt(tf, 10) * 60000;
      if(bars.length && now.getTime() - bars[bars.length-1].t < tfMs) bars = bars.slice(0, -1);   // closed bars only
      if(bars.length < 30) continue;
      const side = (pos.side === 'SHORT' || pos.qty < 0) ? 'SELL' : 'BUY';
      const long = side === 'BUY';
      const rinfo = svc.runnerState.get('risk:'+d.id) || {};
      const entry = pos.avg || rinfo.entry || 0;
      const ev = await engine.post('/evaluate', {bars: bars.slice(-260), definition: def, timeframe: tf}).catch(()=>null);
      const exits = def.exits || [];
      const cfg = {
        atrStopMult: ((exits.find(e=>/ATR stop/i.test(e.b||''))||{}).p||{}).mult || 0,
        atrTrailMult: ((exits.find(e=>/Trailing|ATR trail/i.test(e.b||''))||{}).p||{}).mult || 0,
        atrPeriod: ((exits.find(e=>/ATR/i.test(e.b||''))||{}).p||{}).period || 14,
        chandMult: ((exits.find(e=>/Chandelier/i.test(e.b||''))||{}).p||{}).mult || 0,
        chandPeriod: ((exits.find(e=>/Chandelier/i.test(e.b||''))||{}).p||{}).period || 22,
        psar: exits.some(e=>/Parabolic/i.test(e.b||'')),
        pctTrailPct: ((exits.find(e=>/Percent trailing/i.test(e.b||''))||{}).p||{}).pct || 0,
        breakevenAtR: exits.some(e=>/Breakeven/i.test(e.b||'')) ? (((exits.find(e=>/Breakeven/i.test(e.b||''))||{}).p||{}).atR || 1) : 0,
      };
      const prevStop = svc.runnerState.get('stop:'+d.id);
      const stop = risk.dynamicStop({bars, side, entry, riskPerUnit: rinfo.riskPerUnit || 0, prevStop, cfg});
      if(stop == null) continue;
      svc.runnerState.set('stop:'+d.id, stop);
      // move the resting exchange SL if the ratchet improved it materially
      const resting = db.get(`select * from orders where deployment_id=? and tag='deploy-stop' and status in ('OPEN','SUBMITTED','PARTIALLY_FILLED') order by created_at desc limit 1`, d.id);
      if(resting && Math.abs((resting.trigger||0) - stop) >= (0.1 * (rinfo.riskPerUnit || 1)) &&
         (long ? stop > resting.trigger : stop < resting.trigger)){
        await om.cancel(resting.id, 'runner@' + d.id, 'trail-ratchet');
        const q = market.quotes.get(pos.symbol);
        if(q && !q.stale){
          await om.place({symbol: pos.symbol, side: long ? 'SELL' : 'BUY', qty: Math.abs(pos.qty), type: 'SL-M', trigger: stop,
            product: pos.product, connectorId: d.connector_id, deploymentId: d.id, tag: 'deploy-stop',
            userId: 'runner@' + d.id, riskReducing: true, regimeState: ev && ev.regime, strategyId: d.strategy_id, strategyVersion: d.version});
        }
      }
      // closed-bar breach → flatten at market (risk-reducing) + cancel the resting SL
      if(risk.stopBreached(bars, side, stop)){
        await om.place({symbol: pos.symbol, side: long ? 'SELL' : 'BUY', qty: Math.abs(pos.qty), type: 'MARKET',
          product: pos.product, connectorId: d.connector_id, deploymentId: d.id, tag: 'deploy-exit',
          userId: 'runner@' + d.id, riskReducing: true, regimeState: ev && ev.regime, strategyId: d.strategy_id, strategyVersion: d.version});
        if(resting) await om.cancel(resting.id, 'runner@' + d.id, 'exit-filled');
        svc.runnerState.delete('stop:'+d.id); svc.runnerState.delete('risk:'+d.id);
        db.run(`insert into signals (id, deployment_id, symbol, side, reason, bar_time, created_at) values (?,?,?,?,?,?,?)`,
          'sig_' + require('crypto').randomBytes(5).toString('hex'), d.id, pos.symbol, long ? 'SELL' : 'BUY',
          JSON.stringify({why: 'dynamic stop breached on closed bar — ' + (cfg.chandMult? 'chandelier/ATR ratchet' : 'trail') + ' stop ' + stop}), new Date().toISOString());
      }
    }catch(e){ /* per-deployment isolation: a data hiccup must not kill the loop */ }
  }
}

/** Morning session pre-flight: a broker connector whose daily 2FA/OAuth token has expired
    must NOT run live — deployments on that connector are parked in TOKEN_EXPIRED until the
    operator re-authenticates (§10 broker adapter contract). */
async function preflightSessions(svc, deps, now){
  const {db, audit, hub, alertFn} = svc;
  const conns = [...new Set(deps.map(d=>d.connector_id))];
  for(const cid of conns){
    const adapter = svc.om && svc.om.brokers && svc.om.brokers.adapterFor(cid);
    if(!adapter || typeof adapter.sessionValid !== 'function') continue;
    let sess = {valid:true};
    try{ sess = await adapter.sessionValid(); }catch(e){ sess = {valid:false, reason:String(e.message||e)}; }
    if(sess.valid) continue;
    for(const d of deps.filter(x=>x.connector_id === cid)){
      db.run(`update deployments set state='TOKEN_EXPIRED' where id=?`, d.id);
      audit.record('runner', 'runner.token_expired', d.id, 'RUNNING', (sess.reason||'session expired') + ' — deployment parked; re-authenticate the broker and resume');
    }
    hub.publish('risk', {type:'runner.token_expired', connector:cid, reason:sess.reason});
    if(alertFn) alertFn('WARN', 'Runner blocked — broker session expired', 'Connector ' + cid + ': ' + (sess.reason||'daily 2FA/OAuth token expired') + '. Deployments parked in TOKEN_EXPIRED until re-login.');
    /* v11 Task 3: outbound notifier — runner.token_expired to every subscribed channel */
    if(svc.notifier) svc.notifier.dispatch('runner.token_expired', {title: 'Broker session expired — deployments parked',
      body: 'Connector ' + cid + ': ' + (sess.reason||'daily 2FA/OAuth token expired') + '. ' + deps.filter(x=>x.connector_id === cid).length + ' deployment(s) parked in TOKEN_EXPIRED. Re-authenticate the broker and resume.'}).catch(()=>{});
  }
}

function definitionOf(d, db){
  const st = db.get('select definition from strategies where id=?', d.strategy_id);
  try{ return JSON.parse(st.definition||'{}'); }catch(e){ return null; }
}
function symbolOf(d, db){
  const st = db.get('select definition from strategies where id=?', d.strategy_id);
  try{ return (JSON.parse(st.definition||'{}').universe||{}).inst || 'NIFTY'; }catch(e){ return 'NIFTY'; }
}
module.exports = {runDeploymentsCycle, managePositionsCycle, preflightSessions};
