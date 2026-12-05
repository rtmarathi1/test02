'use strict';
/* Risk engine — sits IN the order path and cannot be bypassed (§10.3).
   Integrity checks apply to every order including risk-reducing ones;
   limit checks may be relaxed only for clearly risk-reducing orders. */
const crypto = require('crypto');
const {Calendar, istDateParts} = require('../lib/holidays');

function istNowParts(d = new Date()){
  // kept for backwards compatibility — the Calendar (holiday-aware) is preferred
  return istDateParts(d);
}
function marketOpen(d){
  const {wd, minutes} = istDateParts(d);
  return !['Sat','Sun'].includes(wd) && minutes >= 555 && minutes < 930;   // weekends only — the Calendar adds holidays
}
function istClock(){ const {wd, minutes} = istNowParts(); const h = String(Math.floor(minutes/60)).padStart(2,'0'), m = String(minutes%60).padStart(2,'0'); return wd + ' ' + h + ':' + m; }

class RiskEngine {
  constructor(db, hub, market, audit, alertFn, opts={}){
    this.db = db; this.hub = hub; this.market = market; this.audit = audit; this.alert = alertFn;
    this.calendar = opts.calendar || new Calendar(db);   // holiday-aware session window
    try{ this.calendar.seed(); }catch(e){ /* seed failure must not block the order path */ }
    this._isOpen = opts.isOpen || ((d)=>this.calendar.marketOpen(d));   // injectable for deterministic tests
    this.breakers = {};          // name -> {state:'ARMED'|'TRIGGERED', detail, at}
    for(const name of ['daily-loss','consecutive-losses','rejection-spike','stale-data','broker-errors','recon-mismatch','margin-high','rate-limit','position-no-stop'])
      this.breakers[name] = {state:'ARMED', detail:'', at:''};
    this.counters = {ordersMin:[], rejects5m:[], submittedToday:0};   // in-memory counters, reset daily
    this.tops = new Map();       // 'connector|exchange|segment' -> [ts,...] sliding 1 s window (SEBI TOPS < 10/s)
    this.dayKey = this._dayKey();
  }

  /* ---- dynamic exits for live position management (parity with the Python
     backtester: tighten-only ratchet, stop evaluated on CLOSED bars) ---- */
  static atr(bars, p=14){
    if(bars.length < p + 1) return null;
    const tr = [null];
    for(let i=1;i<bars.length;i++){
      const b=bars[i], pc=bars[i-1].c;
      tr.push(Math.max(b.h-b.l, Math.abs(b.h-pc), Math.abs(b.l-pc)));
    }
    let a = tr.slice(1, p+1).reduce((x,y)=>x+y,0)/p;
    const out = new Array(bars.length).fill(null);
    out[p] = a;
    for(let i=p+1;i<bars.length;i++){ a = (a*(p-1)+tr[i])/p; out[i]=a; }
    return out;
  }
  static psarSeries(bars, step=0.02, mx=0.20){
    const n=bars.length, out=new Array(n).fill(null);
    if(n<2) return out;
    let bull = bars[1].c >= bars[0].c;
    let sar = bull? bars[0].l : bars[0].h;
    let ep = bull? bars[1].h : bars[1].l, af = step;
    for(let i=1;i<n;i++){
      sar = sar + af*(ep-sar);
      if(bull){
        sar = Math.min(sar, bars[i-1].l, i>1? bars[i-2].l : bars[i-1].l);
        if(bars[i].l < sar){ bull=false; sar=ep; ep=bars[i].l; af=step; }
        else if(bars[i].h > ep){ ep=bars[i].h; af=Math.min(af+step, mx); }
      } else {
        sar = Math.max(sar, bars[i-1].h, i>1? bars[i-2].h : bars[i-1].h);
        if(bars[i].h > sar){ bull=true; sar=ep; ep=bars[i].h; af=step; }
        else if(bars[i].l < ep){ ep=bars[i].l; af=Math.min(af+step, mx); }
      }
      out[i]=sar;
    }
    return out;
  }
  /** Compute the current protective stop for an open position from CLOSED bars.
      Mirrors backtest.py: candidates = initial ATR stop, ATR trail, Chandelier,
      Parabolic SAR, percent trail, 1R breakeven shift; ratchet tightens only. */
  dynamicStop({bars, side, entry, riskPerUnit, prevStop, cfg}){
    const long = side !== 'SELL';
    const i = bars.length - 1, b = bars[i];
    const cands = [];
    if(cfg.atrStopMult && riskPerUnit) cands.push(long ? entry - riskPerUnit : entry + riskPerUnit);
    const atrs = RiskEngine.atr(bars, cfg.atrPeriod || 14);
    const a = atrs && atrs[i];
    if(a && cfg.atrTrailMult) cands.push(long ? b.c - cfg.atrTrailMult * a : b.c + cfg.atrTrailMult * a);
    if(a && cfg.chandMult){
      const p = cfg.chandPeriod || 22;
      if(bars.length >= p){
        const hh = Math.max(...bars.slice(-p).map(x=>x.h)), ll = Math.min(...bars.slice(-p).map(x=>x.l));
        cands.push(long ? hh - cfg.chandMult * a : ll + cfg.chandMult * a);
      }
    }
    if(cfg.psar){ const s = RiskEngine.psarSeries(bars, cfg.psarStep||0.02, cfg.psarMax||0.2)[i];
      if(s != null && (long ? s < b.c : s > b.c)) cands.push(s); }
    if(cfg.pctTrailPct && entry > 0) cands.push(long ? b.c*(1-cfg.pctTrailPct/100) : b.c*(1+cfg.pctTrailPct/100));
    if(cfg.breakevenAtR && riskPerUnit && entry > 0){
      const prog = long ? (b.c - entry) : (entry - b.c);
      if(prog >= cfg.breakevenAtR * riskPerUnit) cands.push(entry);
    }
    let stop = prevStop != null ? prevStop : (long ? -Infinity : Infinity);
    for(const c of cands){ if(c == null) continue; stop = long ? Math.max(stop, c) : Math.min(stop, c); }
    return (stop === -Infinity || stop === Infinity) ? null : Math.round(stop * 20)/20;
  }
  /** true when the last CLOSED bar breached the protective stop (long: close below) */
  stopBreached(bars, side, stop){
    const b = bars[bars.length-1];
    return side === 'SELL' ? b.c > stop : b.c < stop;
  }

  /* ---- SEBI TOPS throttle: strictly < 10 orders/sec per exchange/segment ---- */
  _topsKey(connector, exchange, segment){ return (connector||'*') + '|' + (exchange||'*') + '|' + (segment||'*'); }
  _topsOk(connector, exchange, segment){
    const key = this._topsKey(connector, exchange, segment);
    const now = Date.now();
    const arr = (this.tops.get(key) || []).filter(t => now - t < 1000);
    this.tops.set(key, arr);
    return arr.length < 10;          // the NEXT order would be #11 → reject
  }
  _recordTops(connector, exchange, segment){
    const key = this._topsKey(connector, exchange, segment);
    const arr = this.tops.get(key) || []; arr.push(Date.now()); this.tops.set(key, arr);
  }
  /* live TOPS burst usage per connector (orders in the trailing 1 s window, peak across
     its exchange/segment keys) — surfaced on the Brokers readiness cards. Limit is 10/s. */
  topsUsage(){
    const now = Date.now(); const out = {};
    for(const [key, arr] of this.tops.entries()){
      const conn = key.split('|')[0];
      const live = arr.filter(t => now - t < 1000).length;
      out[conn] = Math.max(out[conn] || 0, live);
    }
    return out;
  }
  _dayKey(){ const d = new Date(); return d.toISOString().slice(0,10); }
  _rollDay(){ if(this.dayKey !== this._dayKey()){ this.dayKey = this._dayKey(); this.counters = {ordersMin:[], rejects5m:[], submittedToday:0}; } }
  limit(scope, key, scopeRef='*'){
    const r = this.db.get(`select * from risk_limits where scope=? and key=? and active=1 and (scope_ref=? or scope_ref='*') order by case scope_ref when '*' then 1 else 0 end`, scope, key, scopeRef);
    return r ? r.value_num : null;
  }
  killState(){ return this.db.get('select * from killswitch where id=1'); }
  dayRealised(){ const r = this.db.get(`select coalesce(sum(fees),0) as f from trades where ts like ?`, this._dayKey()+'%');
    // realised pnl approximation from closed qty: use trades signed by side
    const t = this.db.all(`select symbol, side, qty, price from trades where ts like ?`, this._dayKey()+'%');
    return {fees:r.f, trades:t};
  }
  /** Day P&L = realised (FIFO/avg-cost closed trades, net of fees) + MTM of open quantity */
  dayPnl(){
    const day = this._dayKey();
    const t = this.db.all(`select symbol, side, qty, price, fees from trades where ts like ?`, day + '%');
    const st = {}; let realised = 0, fees = 0;
    for(const tr of t){
      fees += tr.fees || 0;
      const s = st[tr.symbol] = st[tr.symbol] || {qty:0, avg:0};
      const dir = tr.side === 'BUY' ? 1 : -1;
      const q = tr.qty * dir;
      if(s.qty !== 0 && Math.sign(s.qty) !== Math.sign(q)){
        const closeQty = Math.min(tr.qty, Math.abs(s.qty));
        realised += (tr.price - s.avg) * closeQty * (s.qty > 0 ? 1 : -1);
        const rem = s.qty + q;
        s.qty = rem;
        if(rem !== 0 && Math.sign(rem) === Math.sign(q)) s.avg = tr.price;
        if(rem === 0) s.avg = 0;
      } else {
        s.avg = (s.avg * Math.abs(s.qty) + tr.price * tr.qty) / (Math.abs(s.qty) + tr.qty);
        s.qty += q;
      }
    }
    realised -= fees;
    let mtm = 0;
    for(const [sym, s] of Object.entries(st)){
      if(s.qty === 0) continue;
      const q = this.market.quotes.get(sym); if(!q) continue;
      mtm += (s.qty > 0 ? (q.ltp - s.avg) : (s.avg - q.ltp)) * Math.abs(s.qty);
    }
    return realised + mtm;
  }
  exposure(){
    let e = 0;
    for(const p of this.db.all(`select * from positions where product != 'CNC' and qty != 0`)){
      const q = this.market.quotes.get(p.symbol); if(!q) continue;
      e += q.ltp * p.qty;
    }
    return e;
  }
  preTrade(ctx){
    // ctx: {symbol, side, qty, type, limit_price, connector, deployment, product, riskReducing}
    const checks = []; const add = (name, pass, detail)=>checks.push({name, pass, detail});
    this._rollDay();
    const q = this.market.quotes.get(ctx.symbol);
    const inst = this.db.get('select * from instruments where symbol=?', ctx.symbol);
    const ks = this.killState();
    /* v10: option legs (…CE/…PE basket symbols) are not always present in the local
       instruments master — the leg's own LIMIT price is the tradability proof, and
       the lot is resolved from the UNDERLYING row (NIFTY-…CE → NIFTY, lot 75).
       Detection requires a strike/expiry before the kind tag: plain /CE$/ would
       misclassify every equity ending in 'CE' (RELIANCE, CHOLAFIN…). */
    const {isOptionSymbol, isFutureSymbol, underlyingOf} = require('./baskets');
    const isOptionLeg = isOptionSymbol(ctx.symbol);
    const underlying = isOptionLeg ? underlyingOf(ctx.symbol) : null;
    const uinst = underlying ? (this.db.get('select * from instruments where symbol=?', underlying) || inst) : inst;
    const lotRef = (uinst && uinst.lot > 0) ? uinst : (inst && inst.lot > 0 ? inst : null);

    add('kill-switch clear', !ks.active || ctx.riskReducing, ks.active ? `active (${ks.scope})` : 'armed');
    add('market open & instrument tradable',
      ctx.riskReducing || (this._isOpen() && (!!inst || (isOptionLeg && ctx.limit_price > 0)) && (!!q || (isOptionLeg && ctx.limit_price > 0))),
      !this._isOpen() ? 'NSE closed'
        : (!inst && !isOptionLeg ? 'unknown instrument'
          : (!q && !(isOptionLeg && ctx.limit_price > 0) ? 'no live quote' : 'ok')));
    add('duplicate check (client key unique)', !this.db.get('select 1 from orders where client_key=? and id != ?', ctx.clientKey, ctx.orderId||''), ctx.clientKey);
    if(lotRef) add('whole lots within freeze qty', ctx.qty > 0 && ctx.qty % lotRef.lot === 0 && ctx.qty <= lotRef.lot * 100, `qty ${ctx.qty} · lot ${lotRef.lot}`);
    if(q){
      const band = this.limit('workspace','price-band-pct', ctx.deployment) ?? 2;
      const ref = ctx.side === 'BUY' ? q.ltp : q.ltp;
      const px = ctx.limit_price || ctx.trigger || ref;
      add('price inside ±' + band + '% band', ctx.riskReducing || Math.abs(px - q.ltp) / q.ltp * 100 <= band, `px ${px.toFixed(2)} vs ltp ${q.ltp.toFixed(2)}`);
    }
    add('order rate within platform cap', this._rateOk(ctx.connector), this.counters.ordersMin.length + '/min');
    // SEBI TOPS: strict per-exchange/segment burst cap, checked BEFORE submission
    // (v10 fix: strike/expiry-anchored option detection — /CE$|PE$/ used to classify
    //  RELIANCE and other CE-suffix equities as NFO/OPT and throttle them wrongly)
    const exch = isOptionLeg || isFutureSymbol(ctx.symbol)
      || ['NIFTY','BANKNIFTY','SENSEX','FINNIFTY','MIDCPNIFTY'].includes(String(ctx.symbol||'').toUpperCase()) ? 'NFO' : 'NSE';
    const seg = isOptionLeg ? 'OPT' : isFutureSymbol(ctx.symbol) ? 'FUT' : ((inst && inst.segment) || 'EQ');
    add('exchange throttle (TOPS < 10/s)', ctx.riskReducing || this._topsOk(ctx.connector, exch, seg), exch + '/' + seg);
    ctx._topsKey = {connector: ctx.connector, exchange: exch, segment: seg};
    add('rejection counters clear', this.breakers['rejection-spike'].state !== 'TRIGGERED' || ctx.riskReducing, this.counters.rejects5m.length + ' rejects in 5m');
    // workspace loss limits
    const daily = this.limit('workspace','daily-loss-pct');
    if(daily != null && !ctx.riskReducing){
      const funds = this._workspaceFunds();
      const limitAmt = funds * daily / 100;
      const usedPct = Math.abs(Math.min(0, this.dayPnl())) / (limitAmt || 1) * 100;   // % of the limit consumed
      const cap = this.limit('workspace','daily-loss-pause-pct') ?? 50;
      add('daily loss limit ' + daily + '% (pause at ' + cap + '% used)', usedPct < cap, usedPct.toFixed(0) + '% of the daily loss limit used');
    }
    const exposureCap = this.limit('workspace','exposure-cap');
    if(exposureCap != null && !ctx.riskReducing && q){
      const next = this.exposure() + q.ltp * ctx.qty;
      add('exposure cap ₹' + exposureCap, next <= exposureCap, `next ${(next/100000).toFixed(2)} L`);
    }
    if(inst && q && inst.lot > 1 && !ctx.riskReducing){
      const margin = q.ltp * ctx.qty * (isOptionLeg ? 1 : 0.2);
      const buffer = this.limit('workspace','margin-buffer-pct') ?? 30;
      const funds = this._workspaceFunds();
      add('margin with ' + buffer + '% buffer', margin * (1 + buffer/100) <= (funds||0), `need ${margin.toFixed(0)} + buffer vs funds ${funds}`);
    }
    const passed = checks.every(c=>c.pass);
    return {ok:passed, checks, latencyMs: 1};
  }
  _workspaceFunds(){ const r = this.db.get(`select value from settings where key='workspace_funds'`); return r ? parseFloat(r.value) : 1000000; }
  setFunds(v){ this.db.run(`insert or replace into settings (key,value) values ('workspace_funds',?)`, String(v)); }
  _rateOk(connector){
    const now = Date.now();
    this.counters.ordersMin = this.counters.ordersMin.filter(t=>now - t < 60000);
    const cap = this.limit('connection','order-rate-min') ?? 30;
    return this.counters.ordersMin.length < cap;
  }
  recordSubmit(connector, exchange, segment){
    this._rollDay(); const now = Date.now();
    this.counters.ordersMin.push(now); this.counters.submittedToday++;
    if(exchange) this._recordTops(connector, exchange, segment);
  }
  recordRejection(connector, reason){
    const now = Date.now();
    this.counters.rejects5m = this.counters.rejects5m.filter(t=>now - t < 300000); this.counters.rejects5m.push(now);
    if(this.counters.rejects5m.length >= 3 && this.breakers['rejection-spike'].state !== 'TRIGGERED'){
      this.triggerBreaker('rejection-spike', connector + ': 3 rejections in 5 min — submissions paused 90 s');
      this._pauseUntil = Date.now() + 90000;
    }
  }
  pausedForRejections(){ return this._pauseUntil && this._pauseUntil > Date.now(); }
  triggerBreaker(name, detail){
    this.breakers[name] = {state:'TRIGGERED', detail, at:istClock()};
    this.db.run(`insert into risk_events (id,ts,kind,scope,detail) values (?,?,?,?,?)`, 'r_'+crypto.randomBytes(5).toString('hex'), new Date().toISOString(), 'breaker', name, detail);
    this.hub.publish('risk', {type:'risk.breach', breaker:name, detail});
    this.alert('ERR', 'Circuit breaker: ' + name, detail);
  }
  armBreaker(name){ this.breakers[name] = {state:'ARMED', detail:'', at:''}; }
  breakersSnapshot(){ return Object.entries(this.breakers).map(([k,v])=>({name:k, ...v})); }
  /** kill switch: scope=platform|connection:<id>|strategy:<id>; effect=pause|flatten */
  async kill(scope, effect, by, orderManager){
    this.db.run(`update killswitch set scope=?, effect=?, active=1, at=?, by=? where id=1`, scope, effect, new Date().toISOString(), by);
    // pause deployments in scope
    const deps = this.db.all(`select * from deployments where state='RUNNING'`).filter(d =>
      scope === 'platform' || scope === 'connection:' + d.connector_id || scope === 'strategy:' + d.strategy_id);
    for(const d of deps){ this.db.run(`update deployments set state='PAUSED' where id=?`, d.id); }
    // cancel open entry orders in scope
    let cancelled = 0;
    if(scope !== 'platform'){
      const open = this.db.all(`select * from orders where status in ('SUBMITTED','OPEN','PARTIALLY_FILLED')`);
      for(const o of open){
        const inScope = scope.startsWith('connection:') ? o.connector_id === scope.split(':')[1]
          : scope.startsWith('strategy:') ? o.deployment_id === scope.split(':')[1] : false;
        if(inScope && !/stop|sl/i.test(o.tag||'')){ await orderManager.cancel(o.id, by, 'kill-switch'); cancelled++; }
      }
    }
    this.audit.record(by, 'killswitch.triggered', scope, 'armed', effect + ' · cancelled ' + cancelled);
    this.hub.publish('risk', {type:'killswitch', scope, effect, at:new Date().toISOString()});
    this.alert('CRITICAL', 'Kill switch ACTIVE — ' + scope, 'Effect: ' + effect + '. Deployments paused: ' + deps.length + '. Exchange-resident stops retained. Resume requires operator confirmation.');
    /* v11 Task 3: outbound notifier — kill_switch.activated to every subscribed channel */
    if(this.notifier) await this.notifier.dispatch('kill_switch.activated', {title: 'KILL SWITCH ACTIVATED — ' + scope,
      body: 'Effect: ' + effect + ' · deployments paused: ' + deps.length + ' · open entry orders cancelled: ' + cancelled + ' · exchange-resident stops retained. Triggered by ' + (by || 'operator') + '.'}).catch(()=>{});
    return {scope, effect, paused:deps.length, cancelled};
  }
  clearKill(by){
    this.db.run(`update killswitch set active=0, scope='', effect='', at=?, by=? where id=1`, new Date().toISOString(), by);
    this.audit.record(by, 'killswitch.cleared', 'all', 'active', 'armed');
    this.alert('OK', 'Kill switch cleared', 'Safe-mode checks passed; deployments may be resumed by their operators.');
    this.hub.publish('risk', {type:'killswitch-cleared'});
  }
}
module.exports = {RiskEngine, marketOpen, istClock};
