'use strict';
/* Broker registry — the Node-side THIN PROXY for the Python broker gateway.

   Since the broker consolidation, ALL broker HTTP implementations live in
   engine/algohub_engine/brokers/ (Python, one module per broker + registry.py as
   the single source of truth for metadata). This file keeps only:
     · connector CRUD on the encrypted store (AES-256-GCM)
     · ONE GatewayAdapter class that proxies every broker action to the engine
     · a cached copy of the Python registry meta (GET /gateway/meta) served to the
       UI via /api/brokers/meta, with an offline fallback mirror (privacy.js)
     · strict broker-slug resolution — unknown/missing slugs NEVER default to
       Zerodha; they raise {status:400, code:'INVALID_BROKER'}.

   Real brokers only — every adapter routes orders through the Python gateway;
   connectors activate with the user's own API credentials, a whitelisted static IP,
   and (for order-taking) the certification checklist + step-up MFA. */
const crypto = require('crypto');
const {encSecret, decSecret} = require('../lib/auth');
const {BaseAdapter} = require('./base');
const {OAUTH_META, ALLOWED_FIELDS} = require('../lib/privacy');

/* ---------- ONE adapter class for every broker (thin proxy) ----------
   Per-broker differences (label, MPP collar requirement, auth mode) come from the
   Python registry meta — the frontend and this proxy can never drift from it. */
class GatewayAdapter extends BaseAdapter {
  constructor(conn, db, config, instruments, gateway, meta){
    super(conn, db, config);
    this.instruments = instruments; this.gateway = gateway; this.meta = meta || {};
    this.broker = conn.broker;
  }
  mppRequired(ord){ return this.meta.mppRequired !== false; }   // registry-driven (all current brokers: collar ON)
  async sessionValid(){
    const r = await super.sessionValid(); if(!r.valid) return r;
    return this.config && (this.config.tokenDate || this.config.tokenExpiresAtMs || this.config.expiresAtMs) ? r
      : {valid:false, reason:'no daily 2FA/OAuth session recorded — one-tap login required before the runner trades'};
  }
  label(){ return (this.meta.label || this.broker) + ' · Python gateway'; }
  /** instrument rows for the gateway's symbol mapping (only the symbol(s) this call touches) */
  _inst(extra){ const s = (extra && extra.order && extra.order.symbol) || (extra && extra.symbol) || '';
    return s ? {[s]: (this.instruments && this.instruments.get(s)) || {}} : {}; }
  _gw(action, extra={}){
    const {instruments, ...rest} = extra;
    return this.gateway.call(this.broker, action, {
      config:this.config, connectionId:this.conn.id,
      instruments: instruments !== undefined ? instruments : this._inst(rest),
      ...rest });
  }
  _persist(resp, status){
    if(resp && resp.persist){
      this.config = {...this.config, ...resp.persist};
      this.db.run('update connectors set config_enc=?, status=? where id=?', encSecret(this.config), status || 'ACTIVE', this.conn.id);
    }
  }
  /** direct login (Angel One SmartAPI / Upstox TOTP+PIN — executed by Python) */
  async login(){
    const r = await this._gw('login', {instruments: {}});
    this._persist(r);
    return {ok:true, ...(r && r.validUntil ? {validUntil:r.validUntil} : {}), userId:(r && r.userId) || '',
            note: (r && r.note) || 'session acquired via the Python gateway and stored encrypted; re-login daily'};
  }
  /** OAuth code-exchange step (after the browser dialog redirects back with ?code=…) */
  async exchangeAuthCode(authCode, redirectUri){
    const r = await this._gw('exchange_auth_code', {authCode, redirectUri, instruments: {}});
    this._persist(r);
    return {ok:true};
  }
  /** Zerodha: exchange the redirect ?request_token=… for the day's access token */
  async exchangeRequestToken(requestToken){
    const r = await this._gw('exchange_request_token', {requestToken, instruments: {}});
    this._persist(r);
    return {ok:true};
  }
  async health(){ return this._gw('health'); }
  async place(o){ return this._gw('place', {order: o}); }
  async cancel(brokerOrderId){ return this._gw('cancel', {brokerOrderId}); }
  async modify(o){ return this._gw('modify', {order: o}); }
  async orders(){ return this._gw('orders'); }
  async positions(){ return this._gw('positions'); }
  async funds(){ return this._gw('funds'); }
  /** live broker quotes for the broker-first market feed */
  async quotes(symbols){ return this._gw('quotes', {symbols, instruments: {}}); }
  /** live option chain (v10): raw strikes/OI/LTP from the broker; the Python engine
      (/options/enrich) attaches Black-Scholes Greeks, IV, PCR and Max Pain */
  async optionChain(symbol, expiry){ return this._gw('option_chain', {symbol, expiry, instruments: this._inst({symbol})}); }
  /** UNKNOWN resolution: the gateway queries the order book by our tag (never blind-retry) */
  async lookupByTag(clientKey, symbol){ return this._gw('lookup_by_tag', {clientKey, symbol}); }
  /** historical candles (Fyers/Upstox expose documented endpoints) */
  /** historical candles (Fyers/Upstox expose documented endpoints) — the instrument row
      for THIS symbol flows through so the adapter can map to the broker's own symbol key */
  async historicalCandles(symbol, interval, range){ return this._gw('historical_candles', {symbol, interval, range, instruments: this._inst({symbol})}); }
  /** v11 Task 1: connection descriptor for the Python broker WebSocket streamer
      (engine/algohub_engine/ws_stream.py). The DECRYPTED config crosses localhost
      only — the same trust boundary every gateway call already uses. */
  streamInfo(symbols){
    const inst = {};
    for(const s of (symbols || [])) inst[s] = (this.instruments && this.instruments.get(s)) || {};
    return {broker: String(this.broker || '').toLowerCase(), connectorId: this.conn.id,
            config: this.config || {}, instruments: inst};
  }
}

/* ---------- offline fallback mirror of the Python registry ----------
   Used only before the first successful GET /gateway/meta (e.g. engine booting);
   identical in content to engine/algohub_engine/brokers/registry.py (tested). */
const FALLBACK_META = {
  ZERODHA:  {slug:'zerodha',  name:'Zerodha',  label:'Zerodha Kite Connect v3',             authMode:'oauth',  mppRequired:true, docs:'https://kite.trade/docs/connect/v3/',   authorize:OAUTH_META.ZERODHA.authorize,   codeParam:'request_token', callbackExchange:'exchange_request_token', supports:{login:false, exchangeAuthCode:false, exchangeRequestToken:true},  fields:[{k:'apiKey',label:'API Key',required:true,secret:false,note:'from the Kite Connect developer app'},{k:'apiSecret',label:'API Secret',required:true,secret:true,note:'Kite app secret — used server-side only, to exchange the daily request_token from the redirect'},{k:'accessToken',label:'Access Token (daily)',required:false,secret:true,note:'paste directly — or leave empty and use the redirect; valid for one trading day'}], setupNote:OAUTH_META.ZERODHA.note},
  UPSTOX:   {slug:'upstox',   name:'Upstox',   label:'Upstox API v3 (orders) · v2 reads',   authMode:'oauth',  mppRequired:true, docs:'https://upstox.com/developer/api-documentation/', authorize:OAUTH_META.UPSTOX.authorize, codeParam:'code', callbackExchange:'exchange_auth_code', supports:{login:true, exchangeAuthCode:true, exchangeRequestToken:false}, fields:[{k:'apiKey',label:'App ID / Client ID',required:true,secret:false,note:'Upstox app client id'},{k:'secret',label:'Client Secret',required:true,secret:true,note:'used server-side only, to exchange the auth code from the redirect'},{k:'accessToken',label:'Access Token (alternative)',required:false,secret:true,note:'paste directly to skip the redirect; valid until 3:30 AM IST'}], setupNote:OAUTH_META.UPSTOX.note},
  FYERS:    {slug:'fyers',    name:'Fyers',    label:'FYERS API v3',                        authMode:'oauth',  mppRequired:true, docs:'https://myapi.fyers.in/docsv3',          authorize:OAUTH_META.FYERS.authorize,    codeParam:'code', callbackExchange:'exchange_auth_code', supports:{login:false, exchangeAuthCode:true, exchangeRequestToken:false}, fields:[{k:'appId',label:'App ID',required:true,secret:false,note:'e.g. XXXXXXXXXX-100'},{k:'secret',label:'Secret Key',required:true,secret:true,note:'app secret — hashed into appIdHash server-side'},{k:'accessToken',label:'Access Token',required:false,secret:true,note:'paste directly, or leave empty and use the redirect'}], setupNote:OAUTH_META.FYERS.note},
  DHAN:     {slug:'dhan',     name:'Dhan',     label:'Dhan DhanHQ v2',                      authMode:'direct', mppRequired:true, docs:'https://dhanhq.com/docs/v2/',            authorize:null, codeParam:null, callbackExchange:'direct', supports:{login:false, exchangeAuthCode:false, exchangeRequestToken:false}, fields:[{k:'clientId',label:'Client ID',required:true,secret:false,note:'your Dhan client id — sent as the client-id header'},{k:'accessToken',label:'Access Token (24 h)',required:true,secret:true,note:'issued by the DhanHQ web console — paste it below'}], setupNote:OAUTH_META.DHAN.note},
  'ANGEL ONE': {slug:'angelone', name:'Angel One', label:'Angel One SmartAPI v2',          authMode:'oauth',  mppRequired:true, docs:'https://smartapi.angelone.in/docs/',     authorize:OAUTH_META['ANGEL ONE'].authorize, codeParam:'access_token', callbackExchange:'store_token', supports:{login:true, exchangeAuthCode:false, exchangeRequestToken:false}, fields:[{k:'clientCode',label:'Client Code',required:true,secret:false,note:'your Angel One client code'},{k:'apiKey',label:'API Key (X-PrivateKey)',required:true,secret:true,note:'SmartAPI app private key'},{k:'publicIp',label:'Your whitelisted public IP',required:false,secret:false,note:'sent as X-PublicIP; must match the IP whitelisted at Angel'}], setupNote:OAUTH_META['ANGEL ONE'].note},
  GROWW:    {slug:'groww',    name:'Groww',    label:'Groww Trade API v1',                  authMode:'oauth',  mppRequired:true, docs:'https://groww.in/trade-api',             authorize:OAUTH_META.GROWW.authorize,    codeParam:'code', callbackExchange:'exchange_auth_code', supports:{login:false, exchangeAuthCode:true, exchangeRequestToken:false}, fields:[{k:'clientId',label:'Client ID',required:true,secret:false,note:'your Groww client id'},{k:'apiKey',label:'API Key',required:true,secret:false,note:'from your Groww Trade API app (Settings → Trading APIs)'},{k:'apiSecret',label:'API Secret',required:true,secret:true,note:'used server-side only, to exchange the daily token'},{k:'accessToken',label:'Access Token (daily)',required:false,secret:true,note:'paste directly or deliver via the redirect — valid for the trading day'}], setupNote:OAUTH_META.GROWW.note},
  INDMONEY: {slug:'indmoney', name:'INDmoney', label:'INDstocks (INDmoney) Trading API',    authMode:'direct', mppRequired:true, docs:'https://api-docs.indstocks.com',         authorize:null, codeParam:null, callbackExchange:'direct', supports:{login:false, exchangeAuthCode:false, exchangeRequestToken:false}, fields:[{k:'clientId',label:'Client ID (x-api-key)',required:true,secret:false,note:'static identifier from the INDstocks API dashboard — token generation itself stays at the broker'},{k:'accessToken',label:'Access Token (daily)',required:true,secret:true,note:'from indstocks.com → API trading → access tokens; valid until 07:00 IST tomorrow'}], setupNote:OAUTH_META.INDMONEY.note},
};
const REDIRECT_PATH = '/api/brokers/callback/{slug}';

/* mutable adapter-class registry (internal broker names) — tests register STUB classes here */
const ADAPTERS = {
  ZERODHA: GatewayAdapter, UPSTOX: GatewayAdapter, FYERS: GatewayAdapter, DHAN: GatewayAdapter,
  'ANGEL ONE': GatewayAdapter, GROWW: GatewayAdapter, INDMONEY: GatewayAdapter,
};

class BrokerRegistry {
  constructor(db, audit, hub, market, errors, gateway){
    this.db = db; this.audit = audit; this.hub = hub; this.market = market;
    // Python broker gateway — every real-broker HTTP call is executed by the engine
    this.gateway = gateway || new (require('../lib/gateway').Gateway)();
    this.cache = new Map();
    this._metaCache = {at:0, data:null, inflight:null};
    // instrument mapping helper (per-broker token columns filled by the daily master job)
    this.instruments = {
      get:(symbol)=>{ const r = db.get('select * from instruments where symbol=?', symbol); return r || null; }
    };
  }
  list(){
    return this.db.all('select id,broker,label,client_id,status,ip_status,mode,created_at,last_health,certified_at from connectors order by created_at');
  }
  /** strict slug/name resolution — the API NEVER silently defaults an unknown
      broker to Zerodha. Accepts the 7 canonical lowercase slugs, the internal
      names and the legacy 'angel-one'; anything else throws INVALID_BROKER (400). */
  resolveBroker(slugOrName){
    const v = String(slugOrName || '').trim();
    if(!v){ const e = new Error('no broker given — expected one of: ' + Object.values(FALLBACK_META).map(m=>m.slug).join(', '));
      e.status = 400; e.code = 'INVALID_BROKER'; throw e; }
    const names = Object.keys(ADAPTERS);
    if(names.includes(v)) return v;                                   // internal name
    const low = v.toLowerCase().replace(/[^a-z0-9]/g, '');
    for(const name of names){ const m = (this.metaSync() || {})[name];
      if(m && m.slug === v) return name;
      if(low === name.toLowerCase().replace(/[^a-z0-9]/g,'')) return name; }
    if(low === 'angelone' || low === 'angel-one') return 'ANGEL ONE';  // legacy alias
    const err = new Error("unknown broker '" + v.slice(0,40) + "' — supported: "
      + names.map(n=>((this.metaSync() || {})[n] || {}).slug || n).join(', '));
    err.status = 400; err.code = 'INVALID_BROKER'; throw err;
  }
  /** cached Python registry meta (10 min TTL). Falls back to the offline mirror when
      the engine has not answered yet; source is tagged honestly in the response. */
  async meta(){
    const now = Date.now();
    if(this._metaCache.data && now - this._metaCache.at < 600000) return this._metaCache.data;
    if(!this._metaCache.inflight){
      this._metaCache.inflight = (async ()=>{
        try{
          const r = await this.gateway.meta();
          if(r && r.brokers){ this._metaCache = {at:Date.now(), data:r, inflight:null}; return r; }
        }catch(e){ /* engine booting or absent — fallback below */ }
        this._metaCache.at = Date.now() - 540000;   // retry the engine in ~1 min
        const fb = this.fallbackMeta();
        this._metaCache.data = fb;
        return fb;
      })();
    }
    return this._metaCache.inflight;
  }
  /** synchronous best-effort meta (adapter construction) — cache or mirror */
  metaSync(){
    if(this._metaCache.data) return this._metaCache.data.brokers;
    return FALLBACK_META;
  }
  fallbackMeta(){
    return {source:'static-fallback', brokers: Object.fromEntries(Object.entries(FALLBACK_META).map(([name,m])=>{
      const path = REDIRECT_PATH.replace('{slug}', m.slug);
      return [name, {...m, broker:name, redirectPath:path, redirectUrl:null}];
    })), slugs: Object.values(FALLBACK_META).map(m=>m.slug), redirectPathTemplate: REDIRECT_PATH};
  }
  /** one broker row for the UI (+ absolute redirect URL for the given public origin) */
  async metaFor(broker, publicUrl){
    const all = await this.meta();
    const row = (all.brokers || {})[broker];
    if(!row){ const e = new Error("unknown broker '" + broker + "'"); e.status = 400; e.code = 'INVALID_BROKER'; throw e; }
    return publicUrl ? {...row, redirectUrl: publicUrl.replace(/\/+$/,'') + row.redirectPath} : row;
  }
  create(broker, label, clientId, secrets, mode){
    if(!ADAPTERS[broker]) { const e = new Error('unknown broker: ' + broker); e.code = 'INVALID_BROKER'; e.status = 400; throw e; }
    const id = 'c_' + crypto.randomBytes(5).toString('hex');
    this.db.run(`insert into connectors (id,broker,label,client_id,status,ip_status,config_enc,mode,created_at) values (?,?,?,?,?,?,?,?,?)`,
      id, broker, label||broker, clientId||'', 'PENDING_LOGIN', 'PENDING', secrets? encSecret(secrets):null, 'LIVE', new Date().toISOString());
    this.audit.record('system', 'connector.created', id + ' (' + broker + ')', '', 'LIVE');
    this.cache.delete(id);
    return this.db.get('select * from connectors where id=?', id);
  }
  updateSecrets(id, secrets){
    // MERGE with the existing encrypted config so OAuth-delivered daily tokens survive
    // an API-key edit (and an API-key edit survives a pasted direct token)
    const conn = this.db.get('select * from connectors where id=?', id);
    const existing = conn && conn.config_enc ? decSecret(conn.config_enc) : {};
    this.db.run('update connectors set config_enc=? where id=?', encSecret({...existing, ...secrets}), id);
    this.cache.delete(id);
  }
  /** disconnect / remove a connector — wipes the encrypted credential material from the
      row before the row itself is deleted (defence in depth: even a crashed write can
      never leave the secret on disk), evicts the cached adapter and returns the removed
      row for the audit record. The caller enforces the PAPER + RUNNING guards. */
  remove(id){
    const conn = this.db.get('select * from connectors where id=?', id);
    if(!conn) return null;
    this.db.run('update connectors set config_enc=null, certification_report=null where id=?', id);  // wipe encrypted secrets first
    this.db.run('delete from connectors where id=?', id);
    this.cache.delete(id);
    return conn;
  }
  setStatus(id, status, ipStatus){
    const c = this.db.get('select * from connectors where id=?', id);
    this.db.run('update connectors set status=?, ip_status=coalesce(?, ip_status) where id=?', status, ipStatus ?? null, id);   // undefined cannot bind — null keeps the old ip_status
    this.audit.record('system', 'connection.status_changed', id + ' (' + (c?c.broker:'') + ')', c?c.status:'', status);
    this.hub.publish('connections', {type:'connection.status_changed', id, status});
  }
  adapterFor(connId){
    if(this.cache.has(connId)) return this.cache.get(connId);
    const conn = this.db.get('select * from connectors where id=?', connId);
    if(!conn) return null;
    const Cls = ADAPTERS[conn.broker];
    if(!Cls) throw new Error('no adapter for broker: ' + conn.broker + ' (connector ' + connId + ')');
    const config = conn.config_enc ? decSecret(conn.config_enc) : {};
    const a = new Cls(conn, this.db, config, this.instruments, this.gateway, this.metaSync()[conn.broker] || {});
    this.cache.set(connId, a);
    return a;
  }
  async health(connId){
    const a = this.adapterFor(connId);
    if(!a) return {ok:false, error:'no adapter'};
    try{ const r = await a.health(); this.db.run('update connectors set status=? where id=? and status != ?', 'ACTIVE', connId, 'RELOGIN_REQUIRED');
      this.db.run('update connectors set last_health=? where id=?', JSON.stringify({at:new Date().toISOString(), ...r}), connId);
      return r; }
    catch(e){ const msg = String(e.message||e);
      if(this.errors) this.errors.record('broker.health', msg, connId);
      if(/token|auth|login/i.test(msg)) this.setStatus(connId, 'RELOGIN_REQUIRED');
      return {ok:false, error: msg.slice(0,300)}; }
  }
  /** connector-wide capability flags for the UI. The full certification_report stays in the
      DB and behind the certify route — the list carries only a compact verdict summary so
      broker responses stay free of report/error text (masking contract). */
  summary(){
    return this.list().map(c=>{
      let certification = null;
      try{
        const r = c.certified_at ? this.db.get('select certification_report from connectors where id=?', c.id) : null;
        const rep = r && r.certification_report ? JSON.parse(r.certification_report) : null;
        certification = rep ? {at:c.certified_at, ok:!!rep.ok, dryRun:!!rep.dryRun} : {at:c.certified_at, ok:false, dryRun:false};
      }catch(e){}
      return {...c, certification, adapter: ADAPTERS[c.broker]? 'python-gateway':'no-adapter'};
    });
  }
}

module.exports = {BrokerRegistry, GatewayAdapter, ADAPTERS, FALLBACK_META, REDIRECT_PATH, ALLOWED_FIELDS};
