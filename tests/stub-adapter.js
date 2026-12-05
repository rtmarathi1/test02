'use strict';
/* Test-only adapter standing in for a real broker: synchronous fills at a configured
   price with the 2bp-slippage + ₹0.05-tick fill model the suite's price assertions
   expect. Registered into ADAPTERS as 'STUB' by server.test.js — never shipped in
   the product (the broker registry only carries real-broker adapters). */
const {BaseAdapter} = require('../server/brokers/base');
class StubAdapter extends BaseAdapter {
  constructor(conn, db, config){ super(conn, db, config); this.orders = new Map(); }
  async health(){ return {ok:true, mode:'LIVE', note:'test stub — no network'}; }
  async place(o){
    await this.rl.wait();
    const px0 = Number(this.config && this.config.fillPrice) || 100;
    let px = px0 * (1 + (o.side === 'BUY' ? 1 : -1) * 2 / 10000);
    if(o.type === 'LIMIT') px = o.side === 'BUY' ? Math.min(px, o.limitPrice) : Math.max(px, o.limitPrice);
    px = Math.round(px * 20) / 20;
    const brokerOrderId = 'STUB-' + Date.now().toString(36).toUpperCase();
    this.orders.set(brokerOrderId, {...o, status:'FILLED'});
    return {brokerOrderId, status:'FILLED', fillQty:o.qty, fillPrice:px, fees:0, raw:{mode:'STUB'}};
  }
  async cancel(){ return {ok:true}; }
  async positions(){ return this.db.all(`select symbol, product, qty from positions where connector_id=? and qty != 0`, this.conn.id); }
  async funds(){ return {available: this.db.get(`select value from settings where key='workspace_funds'`)?.value || '0'}; }
  async lookupByTag(clientKey){ const r = this.db.get('select * from orders where client_key=?', clientKey); return r && r.broker_order_id ? {status:r.status, brokerOrderId:r.broker_order_id, qty:r.filled, price:r.avg} : null; }
}
module.exports = {StubAdapter};
