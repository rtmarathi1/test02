'use strict';
/* Performance-degradation switch (spec: "disable a strategy when live results
   drift from backtest expectancy beyond a set tolerance").
   Reconstructs FIFO round-trips per deployment from the fills journal, derives
   win rate + profit factor, and compares them with the baseline captured from
   the last backtest. Breach → deployment auto-pauses (PAUSED_PERF) with an
   alert + audit record. Every fill — manual or runner-driven — lands in the
   same journal, so the comparison works from the first live trade on. */

class PerfGuard {
  constructor(db, pushAlert, audit, notifier){
    this.db = db; this.alert = pushAlert; this.audit = audit; this.notifier = notifier;
  }
  cfg(deploymentId){
    const r = this.db.get('select value from settings where key=?', 'perfguard:' + deploymentId);
    try { return JSON.parse(r.value); } catch(e){ return {enabled:false}; }
  }
  setCfg(deploymentId, cfg){
    this.db.run('insert or replace into settings (key, value) values (?,?)',
      'perfguard:' + deploymentId, JSON.stringify(cfg));
  }
  /** FIFO round-trips from fills (long entries BUY, exits SELL; shorts inverse) */
  roundTrips(deploymentId){
    const rows = this.db.all(`select t.side, t.qty, t.price, t.fees, t.ts, o.symbol
      from trades t join orders o on o.id = t.order_id
      where o.deployment_id=? order by t.ts`, deploymentId);
    const trips = [];
    let open = null;                             // {side, qty, cost}
    for(const t of rows){
      const q = t.qty, px = t.price, fees = t.fees || 0;
      const isEntry = (t.side === 'BUY' && !open) || (t.side === 'SELL' && open && open.side === 'BUY' && open.qty === 0) ||
                      (t.side === 'SELL' && !open);
      if(!open){
        open = {side: t.side, qty: q, cost: px * q + fees, exits: 0};
      } else if(t.side === open.side){          // add to position
        open.cost += px * q + fees; open.qty += q;
      } else {                                   // reducing / closing
        let qLeft = q;
        while(qLeft > 1e-9 && open.qty > 1e-9){
          const slice = Math.min(qLeft, open.qty);
          const avgIn = open.cost / open.qty;
          const pnl = (open.side === 'BUY' ? (px - avgIn) : (avgIn - px)) * slice - fees * (slice / Math.max(q, 1e-9));
          trips.push({pnl: round2(pnl), notional: round2(avgIn * slice), side: open.side, ts: t.ts});
          open.qty -= slice; open.cost -= avgIn * slice; qLeft -= slice;
        }
        if(open.qty <= 1e-9) open = null;
        if(qLeft > 1e-9 && !open){ open = {side: t.side, qty: qLeft, cost: px * qLeft + fees}; }
      }
    }
    return trips;
  }
  stats(trips){
    if(!trips.length) return {trips: 0};
    const wins = trips.filter(t => t.pnl > 0), losses = trips.filter(t => t.pnl <= 0);
    const gw = wins.reduce((s,t)=>s+t.pnl,0), gl = Math.abs(losses.reduce((s,t)=>s+t.pnl,0));
    return {trips: trips.length,
            winRate: round2(wins.length / trips.length * 100),
            pf: gl > 0 ? round2(gw / gl) : (gw > 0 ? 99 : 0),
            totalPnl: round2(trips.reduce((s,t)=>s+t.pnl,0))};
  }
  /** evaluate the guard after each fill; returns verdict (and may auto-pause) */
  check(deploymentId){
    const cfg = this.cfg(deploymentId);
    if(!cfg.enabled) return {verdict: 'guard-off'};
    const st = this.stats(this.roundTrips(deploymentId));
    if(st.trips < (cfg.minTrades || 5)) return {...st, verdict: 'warming-up (' + st.trips + '/' + (cfg.minTrades || 5) + ' trips)'};
    const driftPf = (cfg.baselinePf || 0) - (st.pf || 0);
    const breach = driftPf > (cfg.tolerancePf == null ? 0.5 : cfg.tolerancePf);
    if(breach){
      const dep = this.db.get('select id, strategy_id, state from deployments where id=?', deploymentId);
      if(dep && dep.state !== 'PAUSED_PERF'){
        this.db.run(`update deployments set state='PAUSED_PERF' where id=?`, deploymentId);
        this.alert('warn', 'Performance degradation — deployment auto-paused',
          'Strategy ' + dep.strategy_id + ': live PF ' + st.pf + ' vs baseline ' + cfg.baselinePf +
          ' (tolerance ' + cfg.tolerancePf + ') over ' + st.trips + ' round-trips. Review the journal before re-enabling.');
        this.audit.record('perfguard', 'deployment.paused_perf', deploymentId,
          String(cfg.baselinePf), 'live PF ' + st.pf + ' over ' + st.trips + ' trips');
        /* v11 Task 3: outbound notifier — perf_guard.paused to every subscribed channel */
        if(this.notifier) this.notifier.dispatch('perf_guard.paused', {title: 'Performance guard — deployment auto-paused',
          body: 'Deployment ' + deploymentId + ': live PF ' + st.pf + ' vs baseline ' + cfg.baselinePf + ' (tolerance ' + cfg.tolerancePf + ') over ' + st.trips + ' round-trips. Entries paused — review the journal before re-enabling.'}).catch(()=>{});
      }
      return {...st, verdict: 'BREACH — auto-paused', driftPf: round2(driftPf)};
    }
    return {...st, verdict: 'within tolerance', driftPf: round2(driftPf)};
  }
}

function round2(x){ return Math.round(x * 100) / 100; }

module.exports = {PerfGuard};
