'use strict';
/* Order manager — the real state machine (§10.2):
   CREATED → RISK_APPROVED → SUBMITTING → SUBMITTED → OPEN → PARTIALLY_FILLED → FILLED
   terminal: REJECTED · CANCELLED · EXPIRED · FAILED · special UNKNOWN (never blind-resubmitted) */
const crypto = require('crypto');

class OrderManager {
  constructor(db, hub, market, risk, audit, alertFn, brokerRegistry){
    this.db = db; this.hub = hub; this.market = market; this.risk = risk; this.audit = audit;
    this.alert = alertFn; this.brokers = brokerRegistry;
    this.safePeriodMs = 40000;
    this.pendingUnknown = new Map(); // orderId -> sinceTs
    this.cooldowns = new Map();      // deploymentId -> last fill ts (cooldown after stop-outs)
  }
  ev(orderId, event, info, raw){
    const ts = new Date().toISOString();
    this.db.run(`insert into order_events (order_id, ts, event, info, raw) values (?,?,?,?,?)`, orderId, ts, event, info||'', raw? JSON.stringify(raw).slice(0,2000):'');
    this.hub.publish('orders', {type:'order.event', orderId, event, info, ts});
  }
  newClientKey(){ return 'AH-' + new Date().toISOString().slice(0,10).replace(/-/g,'') + '-' + crypto.randomBytes(4).toString('hex').toUpperCase(); }
  /** SEBI audit trail: algo identity + strategy context + regime at decision time */
  _auditMeta(ctx, request, response){
    let dep = null;
    try{ dep = ctx.deploymentId ? this.db.get('select * from deployments where id=?', ctx.deploymentId) : null; }catch(e){}
    return {
      algo_id: (dep && dep.algo_id) || (ctx.deploymentId ? 'AH-DEP-' + String(ctx.deploymentId).slice(-8) : 'AH-MANUAL'),
      strategy_id: ctx.strategyId || (dep && dep.strategy_id) || '',
      strategy_version: ctx.strategyVersion != null ? ctx.strategyVersion : (dep && dep.version) || null,
      regime_state: ctx.regimeState || '',
      basket_id: ctx.basketId || null,
      request: request || {},
      response: response || {},
    };
  }

  /** signed execution slippage in basis points: positive = the fill cost us money
      (BUY filled above the signal quote / SELL filled below it), negative = favourable. */
  static slippageBps(side, signalPrice, fillPrice){
    const s = Number(signalPrice), f = Number(fillPrice);
    if(!(s > 0) || !(f > 0)) return null;
    const raw = (String(side).toUpperCase() === 'BUY' ? (f - s) / s : (s - f) / s) * 1e4;
    return Math.round(raw * 100) / 100;
  }

  async place(ctx){
    // ctx: {symbol, side, qty, type, product, limit_price, trigger, connectorId, deploymentId, tag, userId, riskReducing, basketId}
    const inst = this.db.get('select * from instruments where symbol=?', ctx.symbol);
    const id = 'o_' + crypto.randomBytes(7).toString('hex');
    let clientKey;
    do { clientKey = this.newClientKey(); }   // idempotency: unique per connection before insert
    while (this.db.get('select 1 from orders where client_key=?', clientKey));
    const now = new Date().toISOString();
    /* v10 Task 4: the SIGNAL price (quote at decision time) is frozen at creation —
       the fill path later computes slippage_bps against THIS number, never against
       the possibly-moved live quote. */
    const q = this.market.quotes.get(ctx.symbol);
    const signalPrice = ctx.signalPrice != null && isFinite(parseFloat(ctx.signalPrice))
      ? parseFloat(ctx.signalPrice)
      : (q && q.ltp > 0 ? q.ltp
        : (ctx.limit_price != null && parseFloat(ctx.limit_price) > 0 ? parseFloat(ctx.limit_price) : null));   // option legs: the leg's own LIMIT price is the decision-time reference
    this.db.run(`insert into orders (id, client_key, deployment_id, connector_id, symbol, side, qty, filled, type, product,
      limit_price, trigger, status, tag, created_at, updated_at, basket_id, signal_price) values (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, clientKey, ctx.deploymentId||'', ctx.connectorId, ctx.symbol, ctx.side, ctx.qty, 0,
      ctx.type||'MARKET', ctx.product||'NRML', ctx.limit_price||null, ctx.trigger||null, 'CREATED', ctx.tag||'', now, now,
      ctx.basketId||null, signalPrice);
    this.ev(id, 'CREATED', 'client key ' + clientKey + ' registered (idempotency)' + (signalPrice? ' · signal ' + signalPrice : '') + (ctx.basketId? ' · basket ' + ctx.basketId : ''));
    const ord = this.db.get('select * from orders where id=?', id);

    // risk engine gate
    const verdict = this.risk.preTrade({...ctx, clientKey, orderId:id, connector:ctx.connectorId, deployment:ctx.deploymentId});
    if(!verdict.ok){
      this.db.run(`update orders set status='REJECTED', reject_reason=? where id=?`, 'risk: ' + verdict.checks.filter(c=>!c.pass).map(c=>c.name).join('; '), id);
      this.ev(id, 'RISK_REJECTED', verdict.checks.filter(c=>!c.pass).map(c=>c.name + ' (' + c.detail + ')').join(' · '));
      this.hub.publish('orders', {type:'order.rejected', orderId:id});
      this.audit.record(ctx.userId||'engine', 'order.risk_rejected', clientKey, '', verdict.checks.filter(c=>!c.pass).map(c=>c.name).join('; '),
        this._auditMeta(ctx, {...ord}, {rejected: 'risk engine', checks: verdict.checks.filter(c=>!c.pass).map(c=>c.name)}));
      return {...ord, status:'REJECTED', reject_reason:'risk', checks:verdict.checks};
    }
    if(this.risk.pausedForRejections() && !ctx.riskReducing){
      this.db.run(`update orders set status='REJECTED', reject_reason=? where id=?`, 'rejection-spike breaker: submissions paused 90 s', id);
      this.ev(id, 'REJECTED', 'breaker: submissions paused'); 
      return {...ord, status:'REJECTED'};
    }
    /* v11 Task 2: PORTFOLIO-LEVEL gates — per-strategy capital cap, cross-strategy
       net-delta cap (options via engine BS Greeks) and the trailing equity
       drawdown breaker. Runs AFTER the per-order RiskEngine verdict. */
    let pv = null;
    if(this.portfolioGuard){
      pv = await this.portfolioGuard.preTrade({...ctx, orderId:id, clientKey});
      if(!pv.ok){
        const failed = pv.checks.filter(c=>!c.pass);
        this.db.run(`update orders set status='REJECTED', reject_reason=? where id=?`, 'portfolio: ' + failed.map(c=>c.name).join('; '), id);
        this.ev(id, 'PORTFOLIO_REJECTED', failed.map(c=>c.name + ' (' + c.detail + ')').join(' · '));
        this.hub.publish('orders', {type:'order.rejected', orderId:id});
        this.audit.record(ctx.userId||'engine', 'order.portfolio_rejected', clientKey, '', failed.map(c=>c.name).join('; '),
          this._auditMeta(ctx, {...ord}, {rejected: 'portfolio guard', checks: failed.map(c=>c.name)}));
        if(this.notifier) this.notifier.dispatch('order.rejected', {title:'Order rejected by the portfolio guard',
          body: ord.symbol + ' ' + ord.side + ' ' + ord.qty + ' — ' + failed.map(c=>c.name).join('; ') + '. No capital moved.'}).catch(()=>{});
        return {...ord, status:'REJECTED', reject_reason:'portfolio', checks: verdict.checks.concat(pv.checks)};
      }
    }
    this.db.run(`update orders set status='RISK_APPROVED' where id=?`, id);
    this.ev(id, 'RISK_APPROVED', verdict.checks.map(c=>c.name + (c.pass?'✓':'✕')).join(' · ') + ' — ' + verdict.latencyMs + ' ms' + (pv && pv.checks ? ' + portfolio ' + pv.checks.length + ' checks' : ''));
    this.hub.publish('orders', {type:'order.risk_approved', orderId:id, checks:verdict.checks});
    return this._submit(id, ctx);
  }

  async _submit(id, ctx){
    let ord = this.db.get('select * from orders where id=?', id);
    const adapter = this.brokers.adapterFor(ctx.connectorId);
    if(!adapter){ this.db.run(`update orders set status='REJECTED', reject_reason=? where id=?`, 'no connector', id); return ord; }
    this.db.run(`update orders set status='SUBMITTING' where id=?`, id);
    this.ev(id, 'SUBMITTING', 'via ' + (typeof adapter.label === 'function' ? adapter.label() : 'adapter'));
    this.risk.recordSubmit(ctx.connectorId, ctx._topsKey && ctx._topsKey.exchange, ctx._topsKey && ctx._topsKey.segment);
    // ---- Market Price Protection: brokers/exchanges that reject naked MARKET orders ----
    // convert MARKET → LIMIT at a protective collar (±0.5%) before the adapter sees it
    if(ord.type === 'MARKET' && typeof adapter.mppRequired === 'function' && adapter.mppRequired(ord)){
      const q = this.market.quotes.get(ord.symbol);
      if(q && q.ltp > 0){
        const collar = 0.005;
        const lp = Math.round((ord.side === 'BUY' ? q.ltp * (1 + collar) : q.ltp * (1 - collar)) * 20) / 20;
        this.db.run(`update orders set type='LIMIT', limit_price=? where id=?`, lp, id);
        this.ev(id, 'MPP_CONVERTED', 'MARKET → LIMIT ' + lp + ' (±0.5% protection collar) — broker requires price protection');
        ord = this.db.get('select * from orders where id=?', id);
        this.audit.record(ctx.userId||'engine', 'order.mpp_converted', ord.client_key, 'MARKET', 'LIMIT ' + lp, this._auditMeta(ctx, {symbol:ord.symbol, side:ord.side, qty:ord.qty, from:'MARKET'}, {limit_price:lp}));
      }
    }
    let ack = null;
    try{
      ack = await adapter.place({
        clientKey: ord.client_key, symbol: ord.symbol, side: ord.side, qty: ord.qty, type: ord.type,
        product: ord.product, limitPrice: ord.limit_price, trigger: ord.trigger, tag: ord.tag || ord.client_key.slice(-8)
      });
    }catch(e){
      const msg = String(e.message||e);
      if(/timeout|abort/i.test(msg)){
        // UNKNOWN flow: never resubmit blindly — query by tag
        this.db.run(`update orders set status='UNKNOWN' where id=?`, id);
        this.ev(id, 'UNKNOWN', 'timeout waiting for ack — NOT resubmitted; querying broker book by tag…');
        this.pendingUnknown.set(id, Date.now());
        this.hub.publish('orders', {type:'order.unknown', orderId:id});
        return this.db.get('select * from orders where id=?', id);
      }
      this.db.run(`update orders set status='REJECTED', reject_reason=? where id=?`, msg.slice(0,300), id);
      this.ev(id, 'REJECTED', msg.slice(0,300));
      this.risk.recordRejection(ctx.connectorId, msg);
      this.hub.publish('orders', {type:'order.rejected', orderId:id});
      this.audit.record(ctx.userId||'engine', 'order.broker_rejected', ord.client_key, '', msg.slice(0,300),
        this._auditMeta(ctx, {...ord}, {rejected: msg.slice(0,300)}));
      if(this.notifier) this.notifier.dispatch('order.rejected', {title:'Order rejected by the broker',
        body: ord.symbol + ' ' + ord.side + ' ' + ord.qty + ' — ' + msg.slice(0, 200)}).catch(()=>{});
      return this.db.get('select * from orders where id=?', id);
    }
    this.db.run(`update orders set status='SUBMITTED', broker_order_id=? where id=?`, ack.brokerOrderId||'', id);
    this.ev(id, 'SUBMITTED', 'ack from ' + adapter.label(), ack.raw);
    this.audit.record(ctx.userId||'engine', 'order.submitted', ord.client_key, '', ack.brokerOrderId||'',
      this._auditMeta(ctx, {client_key: ord.client_key, symbol: ord.symbol, side: ord.side, qty: ord.qty, type: ord.type,
        product: ord.product, limit_price: ord.limit_price, trigger: ord.trigger, tag: ord.tag},
        {brokerOrderId: ack.brokerOrderId||'', status: ack.status||'', raw: ack.raw||{}}));
    // adapters that fill synchronously report fills immediately
    if(ack.status === 'FILLED'){ await this._applyFill(id, ack.fillQty ?? ord.qty, ack.fillPrice ?? ord.limit_price ?? (this.market.quotes.get(ord.symbol)||{}).ltp, ack.fees ?? 0, ctx); }
    else if(ack.status === 'OPEN'){ await this._resting(id, ack.raw); }
    return this.db.get('select * from orders where id=?', id);
  }

  async _resting(id, raw){ this.db.run(`update orders set status='OPEN' where id=?`, id); this.ev(id, 'OPEN', 'resting at venue', raw); }
  async _applyFill(orderId, qty, price, fees, ctx=null){
    const ord = this.db.get('select * from orders where id=?', orderId); if(!ord) return;
    qty = Math.round(qty); price = Number(price)||0;
    const filled = Math.min(ord.qty, ord.filled + qty);
    // performance-degradation switch: evaluate after every fill (spec §RISK)
    try{
      const {PerfGuard} = require('./perf-guard');
      this.perfGuard = this.perfGuard || new PerfGuard(this.db, (sev,title,body)=>{
        try{
          const id = 'a_' + require('crypto').randomBytes(5).toString('hex');
          this.db.run('insert into alerts (id, ts, severity, title, body) values (?,?,?,?,?)', id, new Date().toISOString(), sev, title, body);
          this.hub.publish('alerts', {type:'alert', id, severity:sev, title, body, ts:new Date().toISOString()});
        }catch(e2){ /* alerting must never break fills */ }
      }, this.audit, this.notifier);
      if(this.perfGuard && ctx && ctx.deploymentId) this.perfGuard.check(ctx.deploymentId);
      else if(!ctx || !ctx.deploymentId){ const dep = this.db.get('select deployment_id from orders where id=?', orderId); if(dep && dep.deployment_id) this.perfGuard.check(dep.deployment_id); }
    }catch(e){ /* guard must never break the fill path */ }
    /* v10 Task 4: execution slippage ledger — signal price (frozen at decision time),
       fill price and the signed slippage in bps land on BOTH the order and the trade. */
    const slipBps = OrderManager.slippageBps(ord.side, ord.signal_price, price);
    this.db.run(`update orders set filled=?, avg=?, status=?, slippage_bps=? where id=?`,
      filled, price, filled >= ord.qty ? 'FILLED' : 'PARTIALLY_FILLED', slipBps, orderId);
    const tid = 't_' + crypto.randomBytes(6).toString('hex');
    this.db.run(`insert into trades (id, order_id, connector_id, symbol, side, qty, price, fees, ts, signal_price, fill_price, slippage_bps) values (?,?,?,?,?,?,?,?,?,?,?,?)`,
      tid, orderId, ord.connector_id, ord.symbol, ord.side, qty, price, fees||0, new Date().toISOString(),
      ord.signal_price ?? null, price, slipBps);
    this.ev(orderId, filled >= ord.qty ? 'FILLED' : 'PARTIALLY_FILLED', qty + ' @ ' + price + ' (fees ' + (fees||0) + ')' + (slipBps!=null? ' · slippage ' + slipBps + ' bps':''));
    /* v11 Task 3: outbound notifier — order.filled to every subscribed channel */
    if(this.notifier){
      this.notifier.dispatch('order.filled', {title: 'Order filled — ' + ord.symbol,
        body: ord.side + ' ' + qty + ' @ ₹' + price + (slipBps != null ? ' · slippage ' + slipBps + ' bps' : '') +
          (ord.deployment_id ? ' · deployment ' + ord.deployment_id : ' · manual ticket') }).catch(()=>{});
    }
    // maintain position (per connector, per product) — broker truth adopted locally
    this._upsertPosition(ord, qty, price);
    this.hub.publish('orders', {type:'fill', orderId, qty, price, symbol:ord.symbol});
    this.audit.record('engine', 'fill.recorded', ord.client_key, '', qty + ' @ ' + price);
    this._checkStops();
  }
  _upsertPosition(ord, qty, price){
    const dir = ord.side === 'BUY' ? 1 : -1;
    const ex = this.db.get(`select * from positions where connector_id=? and symbol=? and product=?`, ord.connector_id, ord.symbol, ord.product);
    if(!ex || ex.qty === 0){
      const pid = 'p_' + crypto.randomBytes(6).toString('hex');
      this.db.run(`insert or replace into positions (id, connector_id, symbol, product, side, qty, avg, updated_at) values (?,?,?,?,?,?,?,?)`,
        pid, ord.connector_id, ord.symbol, ord.product, dir > 0 ? 'LONG':'SHORT', dir*qty, price, new Date().toISOString());
    } else {
      const oldQty = ex.qty, newQty = oldQty + dir*qty;
      const oldSide = oldQty > 0 ? 1 : -1;
      if(oldQty * newQty <= 0 || Math.sign(newQty) !== oldSide){
        // flip / close
        if(newQty === 0) this.db.run(`update positions set qty=0, updated_at=? where id=?`, new Date().toISOString(), ex.id);
        else this.db.run(`update positions set qty=?, side=?, avg=?, updated_at=? where id=?`, newQty, newQty>0?'LONG':'SHORT', price, new Date().toISOString(), ex.id);
      } else {
        const avg = (Math.abs(oldQty)*ex.avg + qty*price) / (Math.abs(oldQty)+qty);
        this.db.run(`update positions set qty=?, side=?, avg=?, updated_at=? where id=?`, newQty, newQty>0?'LONG':'SHORT', avg, new Date().toISOString(), ex.id);
      }
    }
  }
  _checkStops(){
    // position-without-stop breaker (§10.4)
    const naked = this.db.all(`select * from positions where qty != 0 and product != 'CNC'`).filter(p=>{
      const hasStop = this.db.get(`select 1 from orders where symbol=? and connector_id=? and tag like '%stop%' and status in ('OPEN','SUBMITTED','PARTIALLY_FILLED')`, p.symbol, p.connector_id);
      return !hasStop;
    });
    if(naked.length && this.risk.breakers['position-no-stop'].state !== 'TRIGGERED'){
      this.triggerNoStop(naked);
    } else if(!naked.length && this.risk.breakers['position-no-stop'].state === 'TRIGGERED'){
      this.risk.armBreaker('position-no-stop');
    }
  }
  triggerNoStop(naked){
    this.risk.breakers['position-no-stop'] = {state:'TRIGGERED', detail: naked.map(n=>n.symbol + ' ' + n.qty).join(', '), at: new Date().toISOString()};
    this.db.run(`insert into risk_events (id,ts,kind,scope,detail) values (?,?,?,?,?)`, 'r_'+crypto.randomBytes(5).toString('hex'), new Date().toISOString(), 'breaker', 'position-no-stop', naked.map(n=>n.symbol).join(','));
    this.alert('CRITICAL', 'Position without a stop — act now', naked.map(n=>`${n.symbol} ${Math.abs(n.qty)} qty (${n.product}) has no protective order. Policy: place a stop immediately or flatten.`).join(' · '));
    this.hub.publish('risk', {type:'position-no-stop', positions:naked.map(n=>n.id)});
  }
  async placeStop(positionId, userId){
    const p = this.db.get('select * from positions where id=?', positionId); if(!p) return {error:'no such position'};
    const q = this.market.quotes.get(p.symbol); const ltp = q ? q.ltp : p.avg;
    const trigger = p.side === 'LONG' ? Math.round(ltp * 0.97 * 20)/20 : Math.round(ltp * 1.03 * 20)/20;
    const r = await this.place({symbol:p.symbol, side: p.side==='LONG'?'SELL':'BUY', qty: Math.abs(p.qty), type:'SL-M', product:p.product,
      trigger, connectorId:p.connector_id, tag:'stop', userId, riskReducing:true});
    if(!r.error && r.status !== 'REJECTED'){
      this.db.run(`insert or replace into settings (key,value) values (?,?)`, 'stop:' + positionId, String(trigger));
      this.risk.armBreaker('position-no-stop');
    }
    return r;
  }
  async flatten(positionId, userId, reason){
    const p = this.db.get('select * from positions where id=?', positionId); if(!p || p.qty === 0) return {error:'no position'};
    const r = await this.place({symbol:p.symbol, side: p.side==='LONG'?'SELL':'BUY', qty: Math.abs(p.qty), type:'MARKET', product:p.product,
      connectorId:p.connector_id, tag:'flatten', userId, riskReducing:true});
    // orphaned-SL guard: the exit removes the position — its resting SL-M must not survive
    const resting = this.db.all(`select * from orders where connector_id=? and symbol=? and tag like '%stop%' and status in ('OPEN','SUBMITTED','PARTIALLY_FILLED')`, p.connector_id, p.symbol);
    let cancelledStops = 0;
    for(const o of resting){ const c = await this.cancel(o.id, userId, 'flatten: position closed'); if(c && c.ok) cancelledStops++; }
    this.db.run(`delete from settings where key=?`, 'stop:' + positionId);
    this.audit.record(userId||'engine', 'position.flattened', p.symbol, 'qty ' + p.qty, (reason||'manual/policy') + ' · resting SL cancelled: ' + cancelledStops);
    return {ok: r.ok !== false && !r.error, order: r, cancelledStops};
  }
  /* ---------- v10 Task 1: atomic multi-leg basket execution ----------
     Everything that can fail is validated BEFORE leg 1 is submitted (spec rule):
       · 2-4 legs, sane sides/qty (baskets.js normalizeLegs)
       · SEBI TOPS: the WHOLE basket must fit inside the trailing-1 s burst window
         per exchange/segment (preValidateTops across all legs, not per leg)
       · combined margin: long premium + short SPAN proxy + buffer vs funds
     Then legs are submitted sequentially, every leg tagged with the same basket_id
     and (through _auditMeta) the deployment's Algo-ID — one SHA-256 audit record
     per leg in the same hash chain. If a subsequent leg fails mid-basket, the
     compensating unwind cancels every earlier live leg (BASKET_UNWOUND). */
  async placeBasket(rawLegs, ctx){
    const baskets = require('./baskets');
    const conn = this.db.get('select * from connectors where id=?', ctx.connectorId);
    if(!conn) return {error:'connector not found', code:'NO_CONNECTOR'};
    // ---- leg validation (2-4 legs, whole lots, LIMIT prices present) ----
    // lot size comes from the UNDERLYING row (NIFTY-…CE → NIFTY lot 75); option legs
    // themselves are not required to exist in the local instruments master
    const {underlyingOf} = require('./baskets');
    const firstSym = rawLegs && rawLegs[0] ? String(rawLegs[0].symbol||'').toUpperCase() : '';
    const lotRow = this.db.get('select * from instruments where symbol=?', underlyingOf(firstSym));
    const norm = baskets.normalizeLegs(rawLegs, {lotSize: lotRow && lotRow.lot > 0 ? lotRow.lot : null});
    if(norm.errors.length) return {error:'invalid basket: ' + norm.errors.join(' · '), code:'INVALID_LEGS', errors:norm.errors};
    const legs = norm.legs;
    if(legs.length < 2 || legs.length > 4)
      return {error:'a basket takes 2-4 legs — got ' + legs.length, code:'BASKET_LEG_COUNT'};
    const basketId = 'bk_' + crypto.randomBytes(4).toString('hex');
    const basketCtx = {...ctx, basketId};
    // ---- SEBI TOPS pre-validation across ALL legs BEFORE submitting leg 1 ----
    const tops = baskets.preValidateTops(this.risk, ctx.connectorId, legs, {consume:false});
    if(!tops.ok) return {error:'basket rejected BEFORE leg 1 — ' + tops.errors.join(' · '),
      code:'TOPS_LIMIT', topsKeys: tops.keys, basketId};
    // ---- combined margin pre-validation ----
    const margin = baskets.preValidateMargin(this.risk, ctx.connectorId, legs);
    if(!margin.ok) return {error:'basket rejected BEFORE leg 1 — ' + margin.errors.join(' · '),
      code:'MARGIN_EXCEEDED', margin: {required: margin.required, funds: margin.funds, details: margin.details}, basketId};
    const mpp = baskets.mppPreview(this.brokers.adapterFor(ctx.connectorId), legs);
    this.audit.record(ctx.userId||'engine', 'basket.validated', basketId, '', legs.length + ' legs · TOPS ok · margin ₹' + margin.required + ' / funds ₹' + margin.funds,
      this._auditMeta(basketCtx, {legs: legs.map(l=>({symbol:l.symbol, side:l.side, qty:l.qty, type:l.type, limit_price:l.limit_price}))}, {margin: margin.required}));
    // ---- sequential submission with compensating unwind ----
    const results = [];
    const submitted = [];
    let failed = null;
    for(let i=0;i<legs.length;i++){
      const leg = legs[i];
      let r;
      try{ r = await this.place({...leg, connectorId: ctx.connectorId, deploymentId: ctx.deploymentId,
        tag: (ctx.tag||'basket') + ':' + basketId + ':' + (i+1), userId: ctx.userId, basketId, riskReducing: ctx.riskReducing}); }
      catch(e){ r = {error: String(e.message||e).slice(0,300), status:'FAILED'}; }
      const okStatus = r && !r.error && !['REJECTED','FAILED'].includes(r.status);
      results.push({leg: i+1, symbol: leg.symbol, side: leg.side, qty: leg.qty,
        orderId: r && r.id, status: r ? (r.status || (r.error ? 'FAILED':'UNKNOWN')) : 'FAILED',
        error: r && r.error ? String(r.error).slice(0,200) : undefined});
      if(okStatus) submitted.push(r);
      else { failed = results[results.length-1]; break; }
    }
    let unwound = [];
    if(failed && submitted.length){
      // compensating action: a basket is atomic — pull the legs already working at the
      // broker; legs the broker already EXECUTED are closed with a reverse LIMIT order
      // at the fill price (never a naked MARKET on an unquoted option leg)
      for(const o of submitted){
        const ord = this.db.get('select * from orders where id=?', o.id);
        if(ord && ord.status === 'FILLED'){
          try{
            const rev = await this.place({symbol: ord.symbol, side: ord.side === 'BUY' ? 'SELL' : 'BUY',
              qty: Math.max(1, ord.filled || ord.qty), type: 'LIMIT', product: ord.product,
              limit_price: ord.avg || ord.limit_price, connectorId: ord.connector_id,
              deploymentId: ord.deployment_id, tag: 'unwind:' + basketId, userId: ctx.userId,
              basketId, riskReducing: true});
            const revOk = rev && !rev.error && !['REJECTED','FAILED'].includes(rev.status);
            unwound.push({orderId: o.id, action: 'reversed', ok: !!revOk, reverseOrderId: rev && rev.id});
          }catch(e){ unwound.push({orderId: o.id, action: 'reversed', ok: false, error: String(e.message||e).slice(0,120)}); }
        } else {
          try{ const c = await this.cancel(o.id, ctx.userId, 'basket unwind: leg failed mid-basket');
            unwound.push({orderId: o.id, action: 'cancelled', ok: !!(c && c.ok), error: c && c.error}); }
          catch(e){ unwound.push({orderId: o.id, action: 'cancelled', ok: false, error: String(e.message||e).slice(0,120)}); }
        }
      }
      const undone = unwound.filter(u=>u.ok).length;
      this.audit.record(ctx.userId||'engine', 'basket.unwound', basketId, 'submitted ' + submitted.length,
        'leg ' + failed.leg + ' (' + failed.symbol + ') ' + failed.status + ' — ' + undone + ' leg(s) reversed/cancelled',
        this._auditMeta(basketCtx, {failedLeg: failed}, {unwound}));
      return {error:'basket failed at leg ' + failed.leg + ' (' + failed.symbol + '): ' + (failed.error || failed.status)
        + ' — ' + undone + ' earlier leg(s) reversed/cancelled', code:'BASKET_UNWOUND',
        basketId, results, unwound, margin: {required: margin.required, funds: margin.funds}, mpp};
    }
    if(failed && !submitted.length){
      return {error:'basket failed at leg 1 before any leg was working: ' + (failed.error || failed.status),
        code: failed.error? 'LEG_REJECTED':'LEG_FAILED', basketId, results, margin: {required: margin.required, funds: margin.funds}, mpp};
    }
    this.audit.record(ctx.userId||'engine', 'basket.executed', basketId, '', legs.length + ' legs accepted' + (ctx.deploymentId? ' · Algo-ID stamped per leg':''),
      this._auditMeta(basketCtx, {legCount: legs.length}, {orders: results.map(r=>r.orderId)}));
    this.hub.publish('orders', {type:'basket.executed', basketId, legs: results.length});
    return {ok:true, basketId, results, margin: {required: margin.required, funds: margin.funds, details: margin.details}, mpp};
  }

  async cancel(orderId, userId, reason){
    const ord = this.db.get('select * from orders where id=?', orderId); if(!ord) return {error:'no order'};
    if(!['SUBMITTED','OPEN','PARTIALLY_FILLED','UNKNOWN'].includes(ord.status)) return {error:'not cancellable in ' + ord.status};
    const adapter = this.brokers.adapterFor(ord.connector_id);
    try{ if(adapter && ord.broker_order_id) await adapter.cancel(ord.broker_order_id, ord.symbol); }catch(e){ /* still mark — recon will confirm */ }
    this.db.run(`update orders set status='CANCELLED' where id=?`, orderId);
    this.ev(orderId, 'CANCELLED', (reason||'user') + ' via ' + (userId||'operator'));
    this.audit.record(userId||'engine', 'order.cancelled', ord.client_key, ord.status, 'CANCELLED');
    this.hub.publish('orders', {type:'order.cancelled', orderId});
    return {ok:true};
  }
  /** periodic: resolve UNKNOWN orders by querying the broker book by tag (never resubmit) */
  async resolveUnknowns(){
    for(const [id, since] of this.pendingUnknown){
      const ord = this.db.get('select * from orders where id=?', id);
      const adapter = this.brokers.adapterFor(ord.connector_id);
      let found = null;
      try{ found = adapter ? await adapter.lookupByTag(ord.client_key, ord.symbol) : null; }catch(e){}
      if(found){
        this.pendingUnknown.delete(id);
        this.db.run(`update orders set status=?, broker_order_id=? where id=?`, found.status, found.brokerOrderId||'', id);
        this.ev(id, 'RESOLVED_BY_TAG', 'broker book: ' + found.status, found.raw);
        if(found.status === 'FILLED') await this._applyFill(id, found.qty ?? ord.qty, found.price ?? ord.limit_price ?? 0, found.fees ?? 0);
      } else if(Date.now() - since > this.safePeriodMs){
        this.pendingUnknown.delete(id);
        this.db.run(`update orders set status='FAILED', reject_reason=? where id=?`, 'UNKNOWN safe period elapsed — terminal FAILED; strategy may retry with a NEW client key', id);
        this.ev(id, 'FAILED', 'safe period elapsed; no broker order found for tag ' + ord.client_key);
        this.hub.publish('orders', {type:'order.failed', orderId:id});
      } else {
        this.ev(id, 'UNKNOWN', 'safe period pending — broker book clean so far');
      }
    }
  }
  /** reconciliation: adapter positions vs local (§10.6) */
  async reconcile(connectorId){
    const adapter = this.brokers.adapterFor(connectorId);
    if(!adapter || !adapter.positions) return null;
    let broker = [];
    try{ broker = await adapter.positions(); }catch(e){ return {connector:connectorId, error:String(e.message)}; }
    const local = this.db.all(`select symbol, product, qty from positions where connector_id=? and qty != 0`, connectorId);
    const map = {}; local.forEach(p=>{ map[p.symbol + '|' + p.product] = p.qty; });
    const mismatches = [];
    for(const bp of broker){
      const key = bp.symbol + '|' + bp.product;
      if(map[key] === undefined){ if(bp.qty !== 0) mismatches.push({symbol:bp.symbol, product:bp.product, broker:bp.qty, local:0}); }
      else if(map[key] !== bp.qty) mismatches.push({symbol:bp.symbol, product:bp.product, broker:bp.qty, local:map[key]});
      delete map[key];
    }
    for(const key of Object.keys(map)) { const [s,pr] = key.split('|'); if(map[key] !== 0) mismatches.push({symbol:s, product:pr, broker:0, local:map[key]}); }
    const ok = mismatches.length === 0;
    this.db.run(`update connectors set last_health=? where id=?`, JSON.stringify({recon: ok?'MATCHED':'MISMATCH', at:new Date().toISOString()}), connectorId);
    if(!ok){
      this.risk.triggerBreaker('recon-mismatch', connectorId + ': ' + JSON.stringify(mismatches));
    }
    this.hub.publish('risk', {type:'reconciliation', connector:connectorId, ok, mismatches});
    return {connector:connectorId, ok, mismatches};
  }
  portfolio(){
    const pos = this.db.all(`select * from positions where qty != 0`).map(p=>{
      const q = this.market.quotes.get(p.symbol);
      const ltp = q ? q.ltp : p.avg;
      const mtm = (p.side === 'LONG' ? 1 : -1) * (ltp - p.avg) * Math.abs(p.qty);
      const stop = this.db.get(`select value from settings where key=?`, 'stop:' + p.id);
      return {...p, ltp, mtm, stop_price: stop? parseFloat(stop.value) : null};
    });
    const realized = this.db.all(`select symbol, side, qty, price, fees, ts from trades order by ts desc limit 200`);
    const pnl = pos.reduce((s,p)=>s+p.mtm, 0);
    const funds = this.risk._workspaceFunds();
    return {positions:pos, dayPnl: pnl, funds, exposure: this.risk.exposure(), recentTrades: realized};
  }
}
module.exports = {OrderManager};
