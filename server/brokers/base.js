'use strict';
/* Broker adapter interface + per-connection rate limiter.
   Every adapter implements: label(), health(), place(), cancel(), positions(), funds(), lookupByTag().
   Adapters NEVER get to bypass the risk engine — they are called only by the order manager. */
class RateLimit {
  constructor({perSecond=5, perMinute=100}={}){
    this.ps = []; this.pm = []; this.limits = {perSecond, perMinute};
  }
  _trim(arr, ms){ const now = Date.now(); const out = arr.filter(t=>now-t < ms); return out; }
  take(){
    const now = Date.now();
    this.ps = this._trim(this.ps, 1000); this.pm = this._trim(this.pm, 60000);
    if(this.ps.length >= this.limits.perSecond || this.pm.length >= this.limits.perMinute) return false;
    this.ps.push(now); this.pm.push(now); return true;
  }
  async wait(){
    while(!this.take()) await new Promise(r=>setTimeout(r, 120));
  }
}
class BaseAdapter {
  constructor(conn, db, config){ this.conn = conn; this.db = db; this.config = config || {}; this.rl = new RateLimit({perSecond: 5, perMinute: 100}); this.frozen = false; }
  /** Morning session check: daily 2FA/OAuth tokens (Zerodha/Upstox/Fyers/Angel expire at
      ~3:30–8:00 AM IST) must be fresh before the runner trades. Adapters override with
      real token-expiry logic; base config without expiry fields is treated as valid. */
  async sessionValid(){
    const exp = this.config && (this.config.tokenExpiresAtMs || this.config.expiresAtMs);
    if(exp && Number(exp) < Date.now()) return {valid:false, reason:'access token expired ' + new Date(Number(exp)).toISOString()};
    const tokDate = this.config && (this.config.tokenDate || this.config.loginDate);
    if(tokDate && String(tokDate) !== new Date().toISOString().slice(0,10)){
      return {valid:false, reason:'daily ' + (this.conn? this.conn.broker : 'broker') + ' session was issued ' + tokDate + ' — re-login required (2FA/OAuth)'};
    }
    return {valid:true};
  }
  /** brokers/exchanges that require Market Price Protection — naked MARKET orders are
      converted to LIMIT inside a ±0.5% collar before submission (order manager handles it) */
  mppRequired(ord){ return false; }
  label(){ return (this.conn? this.conn.broker : 'adapter') + ' [' + (this.conn? this.conn.mode : 'LIVE') + ']'; }
  /** human-readable error: what happened, what to do (§8.7) */
  static humanError(e){
    const m = String(e.message||e);
    if(/429/.test(m)) return new Error('Broker rate limit reached (HTTP 429). The circuit breaker paused submissions automatically. Retry after the pause — no action needed.');
    if(/DH-905|Invalid IP/i.test(m)) return new Error('Broker rejected the order: order API must be called from the whitelisted static IP. Action: verify egress IP in Brokers → connection settings.');
    if(/token|auth/i.test(m)) return new Error('Broker authentication failed or token expired. Action: use one-tap re-login on the connection.');
    return e;
  }
}
module.exports = {BaseAdapter, RateLimit};
