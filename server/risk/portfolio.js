'use strict';
/* Portfolio Capital Allocator & Cross-Strategy Net-Delta Guard (v11 Task 2).
   Sits IN the order path (called by OrderManager.place after the RiskEngine verdict)
   and enforces three PORTFOLIO-level (not per-order) gates:

     1. Per-Strategy Capital Cap   — deployed notional/margin per deployment_id is
        tracked against the strategy's allocated budget; a new entry that would push
        the deployment past its cap is rejected (PORTFOLIO_CAPITAL_CAP).
     2. Cross-Strategy Net-Delta Cap — open Equity positions contribute delta = ±1.0
        per unit; open Options positions contribute their Black-Scholes delta
        (engine/algohub_engine/options.py via the engine /options/enrich endpoint),
        aggregated per UNDERLYING across ALL strategies/connectors. An order whose
        projected net delta breaches the user's max_net_delta is rejected
        (PORTFOLIO_NET_DELTA).
     3. Trailing Portfolio Equity Drawdown Guard — peak equity is tracked; once the
        drawdown from the peak exceeds drawdown_pct, entries pause automatically
        (PORTFOLIO_DD_BREAKER) until the operator clears the breaker.

   The pure math lives in static functions so every rule is unit-testable without a
   network; the engine delta lookup is injectable (opts.deltaProvider). */
const crypto = require('crypto');
const {isOptionSymbol, underlyingOf} = require('./baskets');

/** NIFTY-20261231.24000.CE / NIFTY24000CE / NIFTY-20261231.24000.PE → {strike: 24000, right: 'CE'} */
function parseOptionSymbol(sym){
  const s = String(sym || '').toUpperCase();
  if(!isOptionSymbol(s)) return null;
  let strike = null, right = null;
  if(s.includes('.')){
    const parts = s.split('.');
    strike = parseFloat(parts[1]);
    right = parts[2] && parts[2].startsWith('CE') ? 'CE' : 'PE';
  } else {
    const m = /(\d+(?:\.\d+)?)([CP]E)$/.exec(s);
    if(m){ strike = parseFloat(m[1]); right = m[2]; }
  }
  return (strike != null && isFinite(strike) && right) ? {strike, right, underlying: underlyingOf(s)} : null;
}

/** delta contribution of ONE position row (units: ₹-delta per 1.00 underlying move).
    Equity: ±1.0 per unit. Options: BS delta per unit (proxy ±0.5 when unknown). */
function positionDelta(position, greek){
  const qty = Math.abs(Number(position.qty) || 0);
  if(!qty) return 0;
  const dir = String(position.side).toUpperCase() === 'SHORT' ? -1 : 1;   // LONG=+1, SHORT=-1
  if(isOptionSymbol(position.symbol)){
    const p = parseOptionSymbol(position.symbol);
    if(!p) return 0;
    const d = (greek && isFinite(greek.delta)) ? greek.delta
      : (p.right === 'CE' ? 0.5 : -0.5);             // documented fallback proxy (flagged upstream)
    return d * qty * dir;
  }
  return 1.0 * qty * dir;
}

/** projected delta of an ORDER on its underlying (equity ±1/unit; option from BS) */
function orderDelta(ctx, greek){
  const qty = Math.abs(Number(ctx.qty) || 0);
  if(!qty) return 0;
  const dir = String(ctx.side).toUpperCase() === 'BUY' ? 1 : -1;
  if(isOptionSymbol(ctx.symbol)){
    const p = parseOptionSymbol(ctx.symbol);
    if(!p) return 0;
    const d = (greek && isFinite(greek.delta)) ? greek.delta : (p.right === 'CE' ? 0.5 : -0.5);
    return d * qty * dir;
  }
  return 1.0 * qty * dir;
}

/** FIFO realized P&L over a trade list [{symbol, side, qty, price, fees}] */
function fifoRealized(trades){
  let realized = 0, fees = 0;
  const st = {};
  for(const tr of (trades || [])){
    fees += Number(tr.fees) || 0;
    const q = (Number(tr.qty) || 0) * (String(tr.side).toUpperCase() === 'BUY' ? 1 : -1);
    if(!q) continue;
    const s = st[tr.symbol] = st[tr.symbol] || {qty: 0, avg: 0};
    if(s.qty !== 0 && Math.sign(s.qty) !== Math.sign(q)){
      const closeQty = Math.min(Math.abs(q), Math.abs(s.qty));
      realized += (Number(tr.price) - s.avg) * closeQty * (s.qty > 0 ? 1 : -1);
      const rem = s.qty + q;
      if(rem === 0) s.avg = 0; else if(Math.sign(rem) !== Math.sign(s.qty)) s.avg = Number(tr.price);
      s.qty = rem;
    } else {
      s.avg = (s.avg * Math.abs(s.qty) + Number(tr.price) * Math.abs(q)) / (Math.abs(s.qty) + Math.abs(q));
      s.qty += q;
    }
  }
  return {realized: realized - fees, fees, open: st};
}

class PortfolioGuard {
  constructor(db, hub, market, audit, alertFn, opts={}){
    this.db = db; this.hub = hub; this.market = market; this.audit = audit; this.alert = alertFn || (()=>{});
    this.engine = opts.engine || null;                 // EngineBridge — option Greeks
    this.deltaProvider = opts.deltaProvider || null;   // test seam: async (optionSymbol, spot) -> {delta}
    this._greekCache = new Map();                      // optionSymbol -> {delta, at}
    this._greekTtlMs = 60000;
  }

  /* ---------------- settings ---------------- */
  settings(){
    let r = null;
    try{ r = this.db.get('select * from portfolio_settings where id=1'); }catch(e){}
    if(!r){ r = {id:1, max_net_delta:0, drawdown_pct:0, peak_equity:0, breaker_active:0, breaker_reason:null, breaker_at:null}; }
    return r;
  }
  setSettings(patch, by){
    const cur = this.settings();
    const maxNetDelta = patch.maxNetDelta != null ? Math.max(0, Number(patch.maxNetDelta) || 0) : cur.max_net_delta;
    const drawdownPct = patch.drawdownPct != null ? Math.max(0, Math.min(95, Number(patch.drawdownPct) || 0)) : cur.drawdown_pct;
    this.db.run(`update portfolio_settings set max_net_delta=?, drawdown_pct=?, updated_at=? where id=1`,
      maxNetDelta, drawdownPct, new Date().toISOString());
    this.audit.record(by || 'system', 'portfolio.settings', 'max_net_delta=' + maxNetDelta + ' drawdown_pct=' + drawdownPct,
      'max_net_delta=' + cur.max_net_delta + ' drawdown_pct=' + cur.drawdown_pct, '');
    return this.settings();
  }

  /* ---------------- per-strategy capital allocations ---------------- */
  allocations(){
    return this.db.all(`select a.*, d.algo_id, d.state as deployment_state, d.capital as deployment_capital,
      s.name as strategy_name, d.strategy_id
      from portfolio_allocations a
      left join deployments d on d.id = a.deployment_id
      left join strategies s on s.id = d.strategy_id
      order by a.deployment_id`);
  }
  allocation(deploymentId){
    return this.db.get('select * from portfolio_allocations where deployment_id=?', deploymentId);
  }
  setAllocation(deploymentId, capitalCap, note, by){
    const dep = this.db.get('select id, algo_id from deployments where id=?', deploymentId);
    if(!dep){ const e = new Error('no such deployment'); e.status = 404; e.code = 'NO_DEPLOYMENT'; throw e; }
    const cap = Math.max(0, Number(capitalCap) || 0);
    const now = new Date().toISOString();
    this.db.run(`insert into portfolio_allocations (deployment_id, capital_cap, note, active, updated_at)
                 values (?,?,?,?,?)
                 on conflict(deployment_id) do update set capital_cap=excluded.capital_cap, note=excluded.note,
                 active=excluded.active, updated_at=excluded.updated_at`,
      deploymentId, cap, note || null, 1, now);
    this.audit.record(by || 'system', 'portfolio.allocation', (dep.algo_id || deploymentId), '', 'cap ₹' + cap);
    return this.allocation(deploymentId);
  }
  removeAllocation(deploymentId, by){
    const a = this.allocation(deploymentId);
    if(!a) return false;
    this.db.run('delete from portfolio_allocations where deployment_id=?', deploymentId);
    this.audit.record(by || 'system', 'portfolio.allocation.removed', deploymentId, '₹' + a.capital_cap, '');
    return true;
  }

  /** deployed capital for ONE deployment = signed net position (from its FILLED orders,
      avg-cost aggregated) valued at margin: options at premium notional, equity at a
      20% margin proxy — PLUS resting unfilled entry order notional */
  deployedCapital(deploymentId){
    let used = 0;
    const depOrders = this.db.all(`select symbol, side, qty, filled, avg from orders where deployment_id=? and status in ('FILLED','PARTIALLY_FILLED')`, deploymentId);
    const st = {};
    for(const o of depOrders){
      const dir = o.side === 'BUY' ? 1 : -1;
      const q = (o.filled || 0) * dir;
      if(!q) continue;
      const s = st[o.symbol] = st[o.symbol] || {qty: 0, avg: 0};
      if(s.qty !== 0 && Math.sign(s.qty) !== Math.sign(q)){
        s.qty += q;                                     // closing leg reduces exposure
        if(s.qty !== 0 && Math.sign(s.qty) !== Math.sign(q)) s.avg = o.avg || s.avg;
      } else {
        s.avg = (s.avg * Math.abs(s.qty) + (o.avg || 0) * Math.abs(q)) / (Math.abs(s.qty) + Math.abs(q));
        s.qty += q;
      }
    }
    for(const [sym, s] of Object.entries(st)){
      if(!s.qty) continue;
      used += Math.abs(s.qty) * (s.avg || 0) * (isOptionSymbol(sym) ? 1 : 0.2);   // options: premium notional; equity: 20% margin proxy
    }
    // resting (unfilled) entry orders also consume the budget until filled/cancelled
    for(const o of this.db.all(`select symbol, side, qty, limit_price, tag from orders where deployment_id=? and status in ('OPEN','SUBMITTED')`, deploymentId)){
      const px = o.limit_price || (this.market.quotes.get(o.symbol) || {}).ltp || 0;
      if(px > 0 && !/stop/i.test(o.tag || '')){
        used += Math.abs(o.qty) * px * (isOptionSymbol(o.symbol) ? 1 : 0.2);
      }
    }
    return Math.round(used);
  }

  /* ---------------- equity tracking + trailing drawdown breaker ---------------- */
  portfolioEquity(){
    const funds = (()=>{ const r = this.db.get(`select value from settings where key='workspace_funds'`); return r ? parseFloat(r.value) : 1000000; })();
    const trades = this.db.all(`select symbol, side, qty, price, fees from trades`);
    const fifo = fifoRealized(trades);
    let mtm = 0;
    for(const [sym, s] of Object.entries(fifo.open)){
      if(!s.qty) continue;
      const q = this.market.quotes.get(sym);
      if(!q || !q.ltp) continue;
      mtm += (s.qty > 0 ? (q.ltp - s.avg) : (s.avg - q.ltp)) * Math.abs(s.qty);
    }
    return {funds, realized: fifo.realized, mtm, equity: funds + fifo.realized + mtm};
  }
  /** roll the trailing peak and fire PORTFOLIO_DD_BREAKER when breached */
  checkDrawdown(){
    const cfg = this.settings();
    const eq = this.portfolioEquity();
    const peak = Math.max(cfg.peak_equity || 0, eq.equity);
    if(peak !== (cfg.peak_equity || 0))
      this.db.run(`update portfolio_settings set peak_equity=? where id=1`, peak);
    const drawdownPct = Number(cfg.drawdown_pct) || 0;
    const out = {equity: eq.equity, peak, drawdownPct: 0, breached: false, breakerActive: !!cfg.breaker_active};
    if(drawdownPct > 0 && peak > 0){
      const dd = (peak - eq.equity) / peak * 100;
      out.drawdownPct = Math.max(0, Math.round(dd * 100) / 100);
      if(dd >= drawdownPct && !cfg.breaker_active){
        this.db.run(`update portfolio_settings set breaker_active=1, breaker_reason=?, breaker_at=? where id=1`,
          'drawdown ' + out.drawdownPct + '% from peak ₹' + Math.round(peak) + ' exceeds the ' + drawdownPct + '% guard',
          new Date().toISOString());
        this.db.run(`insert into risk_events (id,ts,kind,scope,detail) values (?,?,?,?,?)`,
          'r_' + crypto.randomBytes(5).toString('hex'), new Date().toISOString(), 'breaker', 'PORTFOLIO_DD_BREAKER',
          'drawdown ' + out.drawdownPct + '% ≥ ' + drawdownPct + '%');
        this.audit.record('engine', 'portfolio.dd_breaker', 'PORTFOLIO_DD_BREAKER', 'armed', out.drawdownPct + '% drawdown');
        this.alert('CRITICAL', 'Portfolio drawdown breaker', 'Entries are PAUSED (PORTFOLIO_DD_BREAKER): ' + out.drawdownPct + '% off the ₹' + Math.round(peak) + ' equity peak (guard ' + drawdownPct + '%). Clear it in the Risk Center after review.');
        this.hub.publish('risk', {type:'PORTFOLIO_DD_BREAKER', drawdownPct: out.drawdownPct, guard: drawdownPct});
        out.breached = true; out.breakerActive = true;
      } else if(cfg.breaker_active){
        out.breached = true;
      }
    }
    return out;
  }
  clearBreaker(by){
    this.db.run(`update portfolio_settings set breaker_active=0, breaker_reason=null, breaker_at=null where id=1`);
    this.audit.record(by || 'system', 'portfolio.dd_breaker.cleared', 'PORTFOLIO_DD_BREAKER', 'active', 'armed');
    this.hub.publish('risk', {type:'PORTFOLIO_DD_BREAKER.cleared'});
    return this.settings();
  }

  /* ---------------- cross-strategy net delta ---------------- */
  /** cached BS delta for ONE option symbol (engine /options/enrich) */
  async optionGreek(optionSymbol){
    const hit = this._greekCache.get(optionSymbol);
    if(hit && Date.now() - hit.at < this._greekTtlMs) return hit.greek;
    let greek = null;
    try{
      const p = parseOptionSymbol(optionSymbol);
      if(p && this.deltaProvider){
        greek = await this.deltaProvider(optionSymbol, p);
      } else if(p && this.engine){
        const spotQ = this.market.quotes.get(p.underlying);
        const spot = spotQ && spotQ.ltp > 0 ? spotQ.ltp : null;
        if(spot){
          const strikeRow = {strike: p.strike, ce: {}, pe: {}};
          if(p.right === 'CE') strikeRow.ce.ltp = 1; else strikeRow.pe.ltp = 1;
          const r = await this.engine.post('/options/enrich', {strikes: [strikeRow], spot}, 4000);
          const row = (r && r.strikes && r.strikes[0]) || {};
          const side = p.right === 'CE' ? row.ce : row.pe;
          if(side && side.greeks && isFinite(side.greeks.delta)) greek = side.greeks;
        }
      }
    }catch(e){ /* engine unavailable → documented proxy below */ }
    greek = greek && isFinite(greek.delta) ? greek : null;
    this._greekCache.set(optionSymbol, {greek, at: Date.now()});
    return greek;
  }
  /** net delta per UNDERLYING across every open position (all strategies, all connectors) */
  async netDeltas(){
    const positions = this.db.all(`select * from positions where qty != 0`);
    const byUnderlying = {};       // underlying -> {delta, optionProxy: n, positions: n}
    const unknownGreeks = [];
    for(const p of positions){
      const isOpt = isOptionSymbol(p.symbol);
      const underlying = isOpt ? underlyingOf(p.symbol) : p.symbol;
      let greek = null;
      if(isOpt){
        greek = await this.optionGreek(p.symbol);
        if(!greek) unknownGreeks.push(p.symbol);
      }
      const d = positionDelta(p, greek);
      const row = byUnderlying[underlying] = byUnderlying[underlying] || {underlying, delta: 0, positions: 0, optionProxy: 0};
      row.delta += d; row.positions++;
      if(isOpt && !greek) row.optionProxy++;
    }
    return {byUnderlying: Object.values(byUnderlying), unknownGreeks};
  }
  /** projected net delta for the ORDER's underlying including the new order */
  async projectedDelta(ctx){
    const isOpt = isOptionSymbol(ctx.symbol);
    const underlying = isOpt ? underlyingOf(ctx.symbol) : ctx.symbol;
    const cur = await this.netDeltas();
    const row = cur.byUnderlying.find(r => r.underlying === underlying);
    const current = row ? row.delta : 0;
    let greek = null;
    if(isOpt){
      greek = await this.optionGreek(ctx.symbol);
      if(!greek) cur.unknownGreeks.push(ctx.symbol);
    }
    const addition = orderDelta(ctx, greek);
    return {underlying, current, addition, projected: current + addition, unknownGreeks: cur.unknownGreeks, proxyUsed: isOpt && !greek};
  }

  /* ---------------- the order-path gate ---------------- */
  /** called by OrderManager.place AFTER the RiskEngine verdict. Returns {ok, checks} —
      never throws (a guard failure must not break the order path). */
  async preTrade(ctx){
    const checks = [];
    const add = (name, pass, detail) => checks.push({name, pass, detail});
    try{
      const cfg = this.settings();
      const riskReducing = !!ctx.riskReducing;

      /* --- 1. per-strategy capital cap --- */
      if(ctx.deploymentId && !riskReducing){
        const alloc = this.allocation(ctx.deploymentId);
        if(alloc && Number(alloc.capital_cap) > 0){
          const used = this.deployedCapital(ctx.deploymentId);
          const orderNotional = Math.abs(Number(ctx.qty) || 0) *
            ((ctx.limit_price != null && ctx.limit_price > 0 ? ctx.limit_price : (this.market.quotes.get(ctx.symbol) || {}).ltp) || 0) *
            (isOptionSymbol(ctx.symbol) ? 1 : 0.2);
          const projected = used + orderNotional;
          add('strategy capital cap ₹' + alloc.capital_cap, projected <= alloc.capital_cap,
            'used ₹' + used + ' + this ₹' + Math.round(orderNotional) + ' = ₹' + Math.round(projected));
        }
      }

      /* --- 2. cross-strategy net-delta cap --- */
      if(Number(cfg.max_net_delta) > 0 && !riskReducing){
        const proj = await this.projectedDelta(ctx);
        add('portfolio net |Δ| ≤ ' + cfg.max_net_delta + ' (' + proj.underlying + ')',
          Math.abs(proj.projected) <= cfg.max_net_delta,
          'current ' + proj.current.toFixed(2) + ' + this ' + proj.addition.toFixed(2)
          + ' → ' + proj.projected.toFixed(2) + (proj.proxyUsed ? ' (option delta proxied — engine Greeks unavailable)' : ''));
      }

      /* --- 3. trailing equity drawdown breaker --- */
      const dd = this.checkDrawdown();
      add('portfolio drawdown guard', riskReducing || !dd.breakerActive,
        dd.breakerActive ? ('PORTFOLIO_DD_BREAKER active — ' + dd.drawdownPct + '% off peak (guard ' + dd.drawdownPct + '%)')
          : ('off peak ' + dd.drawdownPct + '% (guard ' + (Number(cfg.drawdown_pct) || 0) + '%)'));
    }catch(e){
      // the guard must NEVER break the order path on its own failure — fail OPEN, audited
      add('portfolio guard error (fail-open)', true, String(e.message || e).slice(0, 120));
      try{ if(this.audit) this.audit.record('engine', 'portfolio.guard_error', ctx.symbol || '', '', String(e.message || e).slice(0, 200)); }catch(e2){}
    }
    return {ok: checks.every(c => c.pass), checks};
  }

  /* ---------------- UI status payload ---------------- */
  async status(){
    const cfg = this.settings();
    const allocations = this.allocations().map(a => ({
      deploymentId: a.deployment_id, algoId: a.algo_id || null, strategy: a.strategy_name || null,
      strategyId: a.strategy_id || null, deploymentState: a.deployment_state || null,
      capitalCap: a.capital_cap, note: a.note, active: !!a.active, updatedAt: a.updated_at,
      used: this.deployedCapital(a.deployment_id),
    }));
    const deltas = await this.netDeltas();
    const eq = this.portfolioEquity();
    const dd = this.checkDrawdown();
    return {settings: {maxNetDelta: cfg.max_net_delta, drawdownPct: cfg.drawdown_pct,
        peakEquity: cfg.peak_equity, breakerActive: !!cfg.breaker_active,
        breakerReason: cfg.breaker_reason, breakerAt: cfg.breaker_at},
      allocations, deltas: deltas.byUnderlying, unknownGreeks: deltas.unknownGreeks,
      equity: {funds: eq.funds, realized: eq.realized, mtm: eq.mtm, equity: eq.equity, peak: dd.peak,
               drawdownPct: dd.drawdownPct, breakerActive: dd.breakerActive}};
  }
}

module.exports = {PortfolioGuard, parseOptionSymbol, positionDelta, orderDelta, fifoRealized};
