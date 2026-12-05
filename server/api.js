'use strict';
/* All REST routes. Auth routes are public; everything else requires a session. */
const crypto = require('crypto');
const {json, readBody, readRawBody, esc} = require('./lib/router');
const webhooks = require('./lib/webhooks');
const {marketOpen, istClock} = require('./risk/engine');
const {encSecret, decSecret} = require('./lib/auth');
const {rejectForbiddenSecrets, minimalPayload, OAUTH_META, slugFor, brokerForSlug} = require('./lib/privacy');

/* pending OAuth handshakes: state → {connId, broker, redirectUri, exp} — short-lived, bounded.
   v9.2: the authoritative copy lives in the oauth_states TABLE (exact redirect_uri persisted)
   so a server restart or a reverse-proxy Host rewrite can never break the token exchange. */
const pendingOauth = new Map();
/* ---------- live deployment origin (v9.2) ----------
   ONE resolver for every public-URL consumer (OAuth callbacks, readiness rows,
   the brokers meta). Order of truth:
     1. PUBLIC_URL env — an explicit operator pin (authoritative, source 'env')
     2. x-forwarded-proto + x-forwarded-host (nginx/ingress style, source 'forwarded')
     3. x-forwarded-proto + host, then a bare proto+host guess (source 'headers')
   publicUrlSourceOf() lets the UI know whether the server URL is a hard pin or a
   derived guess — a derived guess NEVER overrides the browser's own origin. */
function getPublicBaseUrl(req){
  const env = String(process.env.PUBLIC_URL || '').trim().replace(/\/+$/,'');
  if(env) return env;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim()
    || 'http';
  const fwdHost = String(req.headers['x-forwarded-host'] || '').split(',')[0].trim();
  const host = fwdHost || String(req.headers.host || '').trim() || 'localhost:3000';
  return proto + '://' + host;
}
function publicUrlSourceOf(){
  return String(process.env.PUBLIC_URL || '').trim() ? 'env' : 'forwarded';
}
/* back-compat alias used across the routes */
function publicUrlOf(req){ return getPublicBaseUrl(req); }

/* ---------- outbound egress IP resolver (v9) — cached 5 minutes ----------
   The broker static-IP whitelist story needs ONE authoritative answer: the address
   every outbound broker call originates from. Echo services are shared infrastructure —
   the resolver caches the answer (and coalesces concurrent callers) instead of being
   hammered once per readiness row per request. */
const EGRESS_TTL_MS = 300000;
let egressCache = {ip:null, at:0, inflight:null};
async function egressIp(){
  if(egressCache.ip && Date.now() - egressCache.at < EGRESS_TTL_MS) return egressCache.ip;
  if(egressCache.inflight) return egressCache.inflight;
  egressCache.inflight = (async ()=>{
    for(const url of ['https://api.ipify.org?format=text', 'https://ifconfig.me/ip']){
      try{
        const r = await fetch(url, {signal: AbortSignal.timeout(5000), headers:{'User-Agent':'algohub/1.0'}});
        if(r.ok){ const ip = (await r.text()).trim();
          if(/^(\d{1,3}\.){3}\d{1,3}$/.test(ip)){ egressCache = {ip, at:Date.now(), inflight:null}; return ip; } }
      }catch(e){ /* try next mirror */ }
    }
    egressCache.inflight = null;          // failed — allow an immediate retry
    return null;
  })();
  return egressCache.inflight;
}

function lintDefinition(d){
  const E = [], W = [];
  const def = d || {};
  const conds = def.conditions || [];
  if(!conds.length) E.push('No entry conditions defined.');
  if(!(def.exits || []).length) E.push('No exit block — the strategy can never close a position.');
  if(!def.risk || !def.risk.dailyLossPct) E.push('Risk contract missing — required before any run.');
  if(!def.failure || Object.keys(def.failure).length < 5) E.push('Failure policy missing or incomplete — required.');
  if(!(def.schedule && def.schedule.days || []).length) E.push('No trading days scheduled.');
  if(conds.length === 1) W.push('Only one entry condition — expect very few trades.');
  if(conds.filter(c=>/EMA|SMA|RSI|ADX|Supertrend|Bollinger|VWAP/i.test(c.b + JSON.stringify(c.p||{}))).length > 4) W.push('More than 4 indicators — overfitting risk.');
  if(def.exits && def.exits.some(e=>e.b==='ATR stop' && e.p && e.p.mult < 1)) W.push('ATR stop multiple < 1 — tighter than typical spread.');

  /* ---- spec guardrails (multi-broker spec §4) ---- */
  const CLASS_OF = {
    trend: /EMA|SMA|MACD|Supertrend|Golden cross|Donchian|ADX|200-DMA|Keltner|HMA|TEMA|WMA|TRIX|Parabolic|Higher-TF|VHF/i,
    momentum: /RSI|Stochastic|Stoch RSI|ROC|DeMarker|Doji|Pin bar/i,
    volatility: /ATR|Bollinger|Keltner|Choppiness|Bandwidth|Volatility breakout/i,
    volume: /OBV|MFI|Volume|PVT|CMF|Chaikin/i,
  };
  const regimeBlocks = (def.regime && def.regime.enabled) ? [...(def.trendRules||[]), ...(def.rangeRules||[])] : [];
  const allBlocks = [...conds, ...regimeBlocks].map(c=>String(c.b||''));
  const classes = new Set();
  for(const b of allBlocks) for(const [cls,re] of Object.entries(CLASS_OF)) if(re.test(b)) classes.add(cls);
  // anti-stacking: >3 indicators, or ≥2 from the same class without a trend/volatility filter alongside
  if(allBlocks.length > 3) W.push('Anti-stacking rule: ' + allBlocks.length + ' indicator blocks — keep it to 2–3 from different classes.');
  const dup = [...classes].filter(cls => allBlocks.filter(b => CLASS_OF[cls].test(b)).length >= 2);
  if(dup.length && !(classes.has('trend') || classes.has('volatility')))
    W.push('Two or more indicators from the same class (' + dup.join(', ') + ') without a trend or volatility filter — confirmation quality drops.');
  // regime mismatch: trend tools with a ranging regime, oscillators with a strong-trend regime
  if(def.regime && def.regime.enabled){
    const tr = (def.trendRules||[]).map(c=>String(c.b||''));
    const rr = (def.rangeRules||[]).map(c=>String(c.b||''));
    const trendMin = Number(def.regime.trendMin || 25), rangeMax = Number(def.regime.rangeMax || 20);
    if(rangeMax < 25 && tr.some(b=>CLASS_OF.trend.test(b)))
      W.push('Regime mismatch: trend indicators (' + tr.filter(b=>CLASS_OF.trend.test(b)).join(', ') + ') are gated to range mode (ADX ≤ ' + rangeMax + ') — trend tools fail in sideways markets.');
    if(trendMin > 30 && tr.concat(rr).some(b=>CLASS_OF.momentum.test(b) && /RSI below|Stochastic|Stoch RSI|MFI/i.test(b)))
      W.push('Regime mismatch: oversold-entry oscillators are gated to trend mode (ADX ≥ ' + trendMin + ') — overbought/oversold entries expect ranges.');
  }
  // intraday volume filter: volume indicators misfire at session edges
  const windows = (def.schedule && def.schedule.windows) || [];
  if(windows.length && classes.has('volume')){
    const start = String((windows[0]||[])[0]||''), sq = String(def.schedule.squareOff||'');
    if(start && start < '09:30') W.push('Volume indicators misfire in the opening 15 minutes (heavy session-edge volume) — start the entry window at 09:30 or later.');
    if(sq && sq > '15:00') W.push('Volume indicators misfire in the closing 15 minutes — set square-off at 15:00 or earlier.');
  }
  return {E, W};
}
function pushAlert(db, hub, severity, title, body){
  const id = 'a_' + crypto.randomBytes(5).toString('hex');
  db.run(`insert into alerts (id, ts, severity, title, body) values (?,?,?,?,?)`, id, new Date().toISOString(), severity, title, body);
  hub.publish('alerts', {type:'alert', id, severity, title, body, ts:new Date().toISOString()});
  return id;
}

function registerRoutes(server){
  const {router, db, auth, audit, hub, market, engine, risk, brokers, orders, om, portfolio, notifier} = server;
  const errors = server.errors;                        // ErrorLog (ops console) — optional in tests
  const rec = (scope, e, detail)=>{ if(errors) errors.record(scope, String((e && e.message) || e), detail); };
  const {roleGate, normalizeRole} = require('./lib/auth');
  const isOwner = req => normalizeRole(req.user.role) === 'OWNER';
  /* ops-console responses never carry confidential material — strip deny-listed keys
     recursively (defence in depth on top of the SELECT-level whitelists) */
  const CONFIDENTIAL = new Set(['totp_secret','hash','salt','backup_codes','config_enc','secrets','password','client_id','token','stepupcap','mfaenroll','dest_enc','webhook_secret','secret_enc']);
  function maskEmail(e){ const [loc, dom] = String(e||'').split('@'); return dom ? loc.slice(0,2) + '***@' + dom : '***'; }
  function jsonSafe(res, status, obj){
    const strip = (o)=>{
      if(Array.isArray(o)) return o.map(strip);
      if(o && typeof o === 'object'){
        const out = {};
        for(const [k,v] of Object.entries(o)){ if(CONFIDENTIAL.has(k.toLowerCase())) continue; out[k] = strip(v); }
        return out;
      }
      return o;
    };
    return json(res, status, strip(obj));
  }

  /* ---------- public ---------- */
  router.post('/api/auth/signup', async (req,res)=>{
    const b = await readBody(req);
    if(!b.email || !b.password || String(b.password).length < 8) return json(res,400,{error:'email and a password ≥ 8 chars required'});
    if(db.get('select 1 from users where email=?', String(b.email).toLowerCase())) return json(res,409,{error:'email exists'});
    // role is NEVER taken from the request — self-signup always lands at USER; OWNER/ADMIN are provisioned
    const u = auth.createUser({email:String(b.email).slice(0,120), name:String(b.name||'').slice(0,60), password:String(b.password).slice(0,200)});
    audit.record('signup', 'user.created', u.email, '', u.role);
    // 2FA is opt-in now — no authenticator wall at signup. Users enable it later
    // in Account → Security (TOTP + one-time backup codes as the recovery factor).
    json(res,200,{ok:true, userId:u.id, mfaOptional:true,
                  note:'account created — 2FA (TOTP) is optional; enable it in Account → Security'});
  });
  router.post('/api/auth/login', async (req,res)=>{
    const b = await readBody(req);
    const r = auth.login(b.email, b.password, req.socket.remoteAddress, req.headers['user-agent']);
    if(r.error) return json(res,401,r);
    json(res,200,r);
  });
  /* 2FA is disabled on this deployment — the route stays for API compat and explains itself */
  router.post('/api/auth/mfa', async (req,res)=>{
    json(res,400,{error:'2FA is disabled — simple email + password login only'});
  });
  /* ---------- operational health (enterprise) ----------
     Version · uptime · environment · engine state · SQLite WAL integrity · the cached
     egress IP — everything ops needs on a status page, and nothing that could leak
     secret material (no credential fields, no connection config, no client ids). */
  router.get('/api/health', (req,res)=>{
    let dbWalOk = true;
    try{ db.raw.prepare('pragma wal_checkpoint(PASSIVE)').get(); }catch(e){ dbWalOk = false; }
    json(res,200,{
      ok:true,
      version: server.version || null,
      uptime_sec: Math.max(0, Math.round((Date.now() - (server.bootAt || Date.now())) / 1000)),
      node_env: process.env.NODE_ENV || 'development',
      engine: engine.healthy,                                     // legacy boolean (UI compat)
      engine_status: engine.healthy ? 'RUNNING' : 'OFFLINE',
      feed: market.status(), ws: hub.count(), kill: risk.killState(),
      db_wal_ok: dbWalOk,
      detected_egress_ip: (typeof egressCache === 'object' && egressCache.ip) || null,
      live_mode: server.liveBlockReason ? 'BLOCKED' : 'ENABLED',
    });
  });

  /* ---------- authed ---------- */
  const A = auth.middleware();
  router.get('/api/me', A, (req,res)=>json(res,200,{user:req.user}));
  router.post('/api/auth/stepup', A, async (req,res)=>{
    const b = await readBody(req);
    const r = auth.stepUp(req.user.uid, b.password);
    if(r.error) return json(res,401,r);
    json(res,200,r);
  });
  /* ---- 2FA lifecycle routes kept for API compat — all return the disabled notice ---- */
  router.get('/api/auth/mfa/status', A, (req,res)=>json(res,200, auth.mfaStatus(req.user.uid)));
  router.post('/api/auth/mfa/enable', A, (req,res)=>json(res,400, auth.enableMfa(req.user.uid)));
  router.post('/api/auth/mfa/confirm', A, (req,res)=>json(res,400, auth.confirmMfa(req.user.uid)));
  router.post('/api/auth/mfa/disable', A, (req,res)=>json(res,400, auth.disableMfa(req.user.uid)));
  /* account security: password change (kills other sessions), backup codes, logout */
  router.post('/api/auth/password', A, async (req,res)=>{
    const b = await readBody(req);
    const curHash = require('./lib/auth').sha256(req.token || '');
    const r = auth.changePassword(req.user.uid, b.current||'', b.next||'', curHash);
    if(r.error) return json(res,400,r);
    audit.record(req.user.email, 'auth.password_changed', req.user.email, '', 'self-service (other sessions revoked)');
    json(res,200,r);
  });
  router.post('/api/auth/backup-codes', A, (req,res)=>{
    json(res,400,{error:'2FA is disabled — backup codes are not issued on this deployment'});
  });
  router.post('/api/auth/logout', A, (req,res)=>{
    const r = auth.logout(require('./lib/auth').sha256(req.token));
    json(res,200,r);
  });
  router.post('/api/auth/logout-all', A, (req,res)=>json(res,200, auth.logoutAll(req.user.uid)));

  /* market */
  router.get('/api/market/quotes', A, (req,res)=>json(res,200,{quotes:market.snapshot(), status:market.status()}));
  router.get('/api/market/status', A, (req,res)=>{ const feed = market.status();
    json(res,200,{feed, feedSource: feed.feedSource || 'yahoo', engine:engine.healthy, marketOpen:marketOpen(), clock:istClock(),
    tradingDay: server.calendar.isTradingDay(), holiday: server.calendar.holidayName(server.calendar.istDate().date) || null,
    upcomingHolidays: server.calendar.upcoming(5)}); });
  /* v11 Task 1: live broker stream status (engine-side sockets + Node consumer) */
  router.get('/api/stream/status', A, async (req,res)=>{
    const engineStatus = await engine.streamStatus();
    json(res,200,{node: market.streamStatus(), engine: engineStatus || null,
                  hub: hub.stats(), feedSource: (market.status() || {}).feedSource || 'yahoo'});
  });
  router.get('/api/market/holidays', A, (req,res)=>json(res,200,{holidays: server.calendar.upcoming(20)}));
  router.get('/api/market/instruments', A, (req,res)=>json(res,200,{instruments: db.all('select * from instruments order by symbol')}));

  /* instrument master job: fill per-broker symbol/token columns (Owner only — it mutates the instrument table) */
  router.post('/api/instruments/master/:broker', A, async (req,res)=>{
    if(!isOwner(req)) return json(res,403,{error:'Owner role required'});
    const t0 = Date.now();
    try{
      const r = await require('./lib/instrumentmaster').runJob(db, req.params.broker.toUpperCase());
      audit.record(req.user.email, 'instruments.master.' + req.params.broker, r.source||'', '', 'matched ' + r.matched.length + ' · missing ' + r.missing.length + ' · lot updates ' + r.lotUpdates + ' (' + (Date.now()-t0) + ' ms)');
      json(res,200,r);
    }catch(e){ rec('instruments.' + req.params.broker, e); json(res,502,{error:String(e.message||e).slice(0,400)}); }
  });
  router.post('/api/instruments/import', A, async (req,res)=>{
    if(!isOwner(req)) return json(res,403,{error:'Owner role required'});
    try{
      const r = require('./lib/instrumentmaster').importGeneric(db, {csv:String(req.body.csv||''), columnMap:req.body.columnMap||{}, targetCol:req.body.targetCol});
      audit.record(req.user.email, 'instruments.import', r.broker, '', 'matched ' + r.matched.length + ' · missing ' + r.missing.length);
      json(res,200,r);
    }catch(e){ json(res,400,{error:String(e.message||e).slice(0,400)}); }
  });
  router.get('/api/instruments/status', A, (req,res)=>json(res,200,{rows: require('./lib/instrumentmaster').status(db)}));
  router.get('/api/market/bars/:symbol', A, async (req,res)=>{
    try{ const bars = await market.bars(req.params.symbol, req.query.range||'1d', req.query.interval||'1m');
      json(res,200,{symbol:req.params.symbol, interval:req.query.interval||'1m', bars}); }
    catch(e){ json(res,502,{error:String(e.message||e)}); }
  });

  /* ---------- GET /api/options/chain (v10 Task 1) ----------
     Live chain = broker truth, analytics = engine math. The strike/OI/LTP rows come
     from an ACTIVE connected broker adapter (structured 400 BROKER_FEED_REQUIRED when
     no live session exists); the Python engine (/options/enrich) enriches EVERY strike
     with Black-Scholes Greeks + implied vol and computes chain-level PCR + Max Pain.
     No live broker → no fabricated chain: a synthetic chain would be worse than none. */
  router.get('/api/options/chain', A, async (req,res)=>{
    const symbol = String(req.query.symbol || 'NIFTY').toUpperCase().slice(0,20);
    const expiry = String(req.query.expiry || '').trim().slice(0,10);
    let conn = null;
    if(req.query.connectorId) conn = db.get('select * from connectors where id=?', String(req.query.connectorId).slice(0,40));
    if(!conn) conn = db.get(`select * from connectors where status='ACTIVE' order by created_at desc limit 1`);
    if(!conn || conn.status !== 'ACTIVE')
      return json(res,400,{error:'no live broker session — option chains are live broker feeds; connect a broker (Brokers tab) first',
        code:'BROKER_FEED_REQUIRED'});
    try{
      const a = brokers.adapterFor(conn.id);
      if(!a || typeof a.optionChain !== 'function')
        return json(res,400,{error:'connector has no option-chain capability', code:'BROKER_FEED_REQUIRED'});
      const raw = await a.optionChain(symbol, expiry || null);
      const enriched = await engine.post('/options/enrich', {
        strikes: Array.isArray(raw.strikes) ? raw.strikes.slice(0, 240) : [],
        spot: raw.spot, expiryTs: raw.expiryTs, r: 0.065, q: 0.0});
      audit.record(req.user.email, 'options.chain', symbol + (expiry? ' ' + expiry : ''),
        '', conn.broker + ' · ' + (enriched.strikes||[]).length + ' strikes · PCR ' + enriched.pcr);
      json(res,200,{symbol, expiry: expiry || raw.expiry || null, expiryTs: raw.expiryTs || null,
        connector:{id:conn.id, broker:conn.broker, label:conn.label},
        strikes: enriched.strikes || [], pcr: enriched.pcr, maxPain: enriched.maxPain,
        spot: enriched.spot, atm: enriched.atm, T: enriched.T,
        diagnostics: enriched.diagnostics || [], source: conn.broker + ' → engine/options.py'});
    }catch(e){
      rec('options.chain', e, conn.id);
      json(res,502,{error:'option chain unavailable: ' + String(e.message||e).slice(0,300),
        code: e.code || 'CHAIN_FETCH_FAILED',
        note:'live chains require the broker chain API; Angel One/Groww/INDmoney do not expose one in the gateway yet'});
    }
  });

  /* Chart terminal indicator pack — all values computed by the PYTHON engine
     (engine/algohub_engine/chartpack.py using indicators.py) so chart lines have
     100% parity with backtest.py / live.py. Accepts posted bars (offline tests)
     or resolves symbol+interval+range from the server feed. */
  router.post('/api/chart/indicators', A, async (req,res)=>{
    try{
      const b = await readBody(req);
      let bars = b.bars;
      if(!bars || !Array.isArray(bars) || !bars.length){
        bars = await market.bars(b.symbol || 'NIFTY', b.range || '5d', b.interval || '1m');
      }
      const pack = await engine.post('/chart-pack', {bars, list: b.list || [], overlays: b.overlays});
      json(res,200,{symbol: b.symbol || (bars===undefined? '' : 'given'), interval: b.interval || null,
        bars, series: pack.series || {}, overlays: pack.overlays || {}, source: 'engine'});
    }catch(e){ json(res,502,{error:'engine chart-pack failed: ' + String(e.message||e)}); }
  });

  /* strategies */
  router.get('/api/strategies', A, (req,res)=>json(res,200,{strategies:db.all('select * from strategies order by updated_at desc')}));
  router.post('/api/strategies', A, async (req,res)=>{
    const b = await readBody(req);
    const lint = lintDefinition(b.definition);
    if(lint.E.length) return json(res,422,{error:'linter errors', lint});
    const id = 's_' + crypto.randomBytes(5).toString('hex');
    const hash = require('./lib/auth').sha256(JSON.stringify(b.definition));
    db.run(`insert into strategies (id,name,family,stage,version,definition,updated_at,updated_by) values (?,?,?,?,1,?,?,?)`,
      id, b.name||'Untitled', b.family||'Custom', 'DRAFT', JSON.stringify(b.definition), new Date().toISOString(), req.user.email);
    db.run(`insert into strategy_versions values (?,?,?,?,?,?,?)`, id, 1, hash, JSON.stringify(b.definition), 'initial version', new Date().toISOString(), req.user.email);
    audit.record(req.user.email, 'strategy.created', id + ' ' + (b.name||''), '', 'v1 ' + hash.slice(0,10));
    json(res,200,{id, lint});
  });
  router.get('/api/strategies/:id', A, (req,res)=>{
    const s = db.get('select * from strategies where id=?', req.params.id);
    if(!s) return json(res,404,{error:'not found'});
    json(res,200,{strategy:s, versions: db.all('select * from strategy_versions where strategy_id=? order by version desc', req.params.id)});
  });
  router.post('/api/strategies/:id/save', A, async (req,res)=>{
    const s = db.get('select * from strategies where id=?', req.params.id);
    if(!s) return json(res,404,{error:'not found'});
    const b = await readBody(req);
    const lint = lintDefinition(b.definition);
    if(lint.E.length) return json(res,422,{error:'linter errors', lint});
    const ver = s.version + 1;
    const hash = require('./lib/auth').sha256(JSON.stringify(b.definition));
    db.run(`update strategies set version=?, definition=?, stage=?, updated_at=?, updated_by=? where id=?`,
      ver, JSON.stringify(b.definition), s.stage==='LIVE'?'DRAFT':s.stage, new Date().toISOString(), req.user.email, req.params.id);
    db.run(`insert into strategy_versions values (?,?,?,?,?,?,?)`, req.params.id, ver, hash, JSON.stringify(b.definition), b.note||'edited in builder', new Date().toISOString(), req.user.email);
    audit.record(req.user.email, 'strategy.version.created', req.params.id + ' v' + ver, 'v' + s.version, 'hash ' + hash.slice(0,10));
    json(res,200,{version:ver, hash, lint, note: s.stage==='LIVE' ? 'Live strategies are immutable — v'+ver+' re-enters the ladder at DRAFT' : ''});
  });
  router.post('/api/strategies/validate', A, async (req,res)=>{
    const b = await readBody(req);
    const lint = lintDefinition(b.definition);
    let plan = null;
    try{ plan = await engine.compile(b.definition); }catch(e){ lint.E.push('compiler: ' + String(e.message).slice(0,200)); }
    json(res,200,{lint, plan});
  });

  /* deployments */
  router.get('/api/deployments', A, (req,res)=>{
    const deps = db.all('select * from deployments order by created_at desc').map(d=>{
      const st = db.get('select * from strategies where id=?', d.strategy_id);
      const sigs = db.all('select * from signals where deployment_id=? order by created_at desc limit 10', d.id);
      return {...d, strategy: st?{name:st.name, stage:st.stage, definition:JSON.parse(st.definition||'{}')}:{}, signals:sigs};
    });
    json(res,200,{deployments:deps});
  });
  /* performance-degradation guard: baseline from the last backtest, drift check */
  const perfGuard = new (require('./risk/perf-guard').PerfGuard)(db, (sev,title,body)=>pushAlert(db,hub,sev,title,body), audit);
  router.get('/api/deployments/:id/perf', A, (req,res)=>{
    const trips = perfGuard.roundTrips(req.params.id);
    json(res,200,{stats: perfGuard.stats(trips), cfg: perfGuard.cfg(req.params.id),
                  check: perfGuard.check(req.params.id), trips: trips.slice(-20)});
  });
  router.post('/api/deployments/:id/perf-baseline', A, async (req,res)=>{
    const b = await readBody(req);
    perfGuard.setCfg(req.params.id, {enabled: b.enabled !== false, baselinePf: Number(b.pf)||0,
      baselineWinRate: Number(b.winRate)||0, tolerancePf: b.tolerancePf===''||b.tolerancePf==null? 0.5 : Number(b.tolerancePf),
      minTrades: Number(b.minTrades)||5});
    audit.record(req.user.email, 'perfguard.baseline', req.params.id, '', 'PF ' + b.pf + ' · winRate ' + b.winRate + '% from last backtest');
    json(res,200,{ok:true});
  });
  router.post('/api/deployments/:id/perf-check', A, (req,res)=>json(res,200, perfGuard.check(req.params.id)));

  router.post('/api/deployments', A, async (req,res)=>{
    const b = await readBody(req);
    const s = db.get('select * from strategies where id=?', b.strategyId);
    if(!s) return json(res,404,{error:'strategy not found'});
    const lint = lintDefinition(JSON.parse(s.definition||'{}'));
    if(lint.E.length) return json(res,422,{error:'strategy has linter errors — fix before deploy', lint});
    const conn = db.get('select * from connectors where id=?', b.connectorId);
    if(!conn) return json(res,404,{error:'connector not found'});
    /* every deployment trades real money through a real broker — the LIVE gates are
       unconditional (no simulation mode exists). This also closes the old hole where a
       non-LIVE deployment on a real connector skipped step-up/IP checks while the
       runner still placed real orders. */
    if(server.liveBlockReason) return json(res,422,{error:'live mode blocked by production checks: ' + server.liveBlockReason, code:'LIVE_BLOCKED_PROD'});
    if(conn.ip_status !== 'VERIFIED') return json(res,422,{error:'connection cannot trade until IP status is verified (§19.6)'});
    if(!auth.hasStepUp(b.stepUpCap)) return json(res,403,{error:'step-up MFA required for deployment', how:'POST /api/auth/stepup'});
    if(conn.mode !== 'LIVE') return json(res,422,{error:'connector trading is not enabled (mode ' + conn.mode + ') — reconnect the connector to enable it'});
    const id = 'd_' + crypto.randomBytes(5).toString('hex');
    const algoId = 'AH-DEP-' + String(id).replace(/[^a-z0-9]/gi,'').slice(-6).toUpperCase();
    db.run(`insert into deployments (id,strategy_id,version,connector_id,mode,capital,multiplier,state,schedule,created_at,started_at,algo_id) values (?,?,?,?,?,?,?,?,?,?,?,?)`,
      id, b.strategyId, s.version, b.connectorId, 'LIVE', b.capital||300000, b.multiplier||1, 'RUNNING', JSON.stringify(b.schedule||{}), new Date().toISOString(), new Date().toISOString(), algoId);
    audit.record(req.user.email, 'deployment.created', id + ' ' + s.name + ' v' + s.version, '', 'LIVE on ' + conn.broker);
    json(res,200,{id, algoId});
  });
  /* ---------- v10 Task 3: signed external webhook receiver ----------
     POST /api/deployments/:id/webhook-secret — generates (or rotates) the deployment's
     HMAC-SHA256 secret, stores it ENCRYPTED at rest, and returns it ONCE — the API can
     never re-read it afterwards, only replace it. */
  router.post('/api/deployments/:id/webhook-secret', A, async (req,res)=>{
    const d = db.get('select * from deployments where id=?', req.params.id);
    if(!d) return json(res,404,{error:'no such deployment'});
    const secret = crypto.randomBytes(32).toString('hex');
    const now = new Date().toISOString();
    const ex = db.get('select deployment_id from webhook_secrets where deployment_id=?', d.id);
    if(ex) db.run('update webhook_secrets set secret_enc=?, rotated_at=? where deployment_id=?', encSecret({secret}), now, d.id);
    else db.run('insert into webhook_secrets (deployment_id, secret_enc, created_at) values (?,?,?)', d.id, encSecret({secret}), now);
    audit.record(req.user.email, 'webhook.secret.' + (ex? 'rotated':'issued'), d.id + (d.algo_id? ' ('+d.algo_id+')':''), ex? 'rotated':'new', 'HMAC-SHA256 secret stored encrypted (AES-256-GCM) — shown once');
    json(res,200,{ok:true, secret, rotatedAt: now, note: ex
      ? 'secret ROTATED — the previous secret stopped working immediately; update TradingView alert webhooks'
      : 'secret issued — copy it now, it is never displayed again'});
  });
  router.post('/api/deployments/:id/:op', A, async (req,res)=>{
    const d = db.get('select * from deployments where id=?', req.params.id);
    if(!d) return json(res,404,{error:'not found'});
    const op = req.params.op;
    if(op==='pause'){ db.run(`update deployments set state='PAUSED' where id=?`, d.id); audit.record(req.user.email,'deployment.paused', d.id,'RUNNING','PAUSED'); }
    else if(op==='resume'){
      const ks = risk.killState();
      if(ks.active) return json(res,422,{error:'kill switch active — clear it before resuming'});
      db.run(`update deployments set state='RUNNING' where id=?`, d.id); audit.record(req.user.email,'deployment.resumed', d.id,'PAUSED','RUNNING'); }
    else if(op==='stop'){ db.run(`update deployments set state='STOPPED' where id=?`, d.id); audit.record(req.user.email,'deployment.stopped', d.id, d.state, 'STOPPED'); }
    else return json(res,400,{error:'op must be pause|resume|stop'});
    hub.publish('deployments', {type:'deployment.'+op, id:d.id});
    json(res,200,{ok:true});
  });

  /* the live alert endpoint — PUBLIC by nature, protected by the HMAC signature,
     the ±60 s timestamp window and the PK-enforced nonce replay ledger. Valid
     BUY/SELL/EXIT payloads route through RiskEngine → MPP collar → TOPS limiter →
     OrderManager, tagged with the deployment Algo-ID and audited as webhook.executed. */
  router.post('/api/webhooks/tv/:deploymentId', async (req,res)=>{
    const d = db.get('select * from deployments where id=?', req.params.deploymentId);
    if(!d) return json(res,404,{error:'no such deployment'});
    if(d.state !== 'RUNNING') return json(res,423,{error:'deployment is ' + d.state + ' — resume it before accepting webhook triggers', code:'DEPLOYMENT_NOT_RUNNING'});
    let secret = null;
    try{ const row = db.get('select secret_enc from webhook_secrets where deployment_id=?', d.id);
      secret = row ? decSecret(row.secret_enc).secret : null; }catch(e){ secret = null; }
    let raw = '';
    try{ raw = (await readRawBody(req)).toString('utf8'); }
    catch(e){ return json(res,413,{error:'webhook body too large (64 KB cap)', code:'BODY_TOO_LARGE'}); }
    // timestamp + nonce: headers win, JSON body fields are the fallback for alerters
    // that cannot set dynamic headers
    let bodyJson = null;
    try{ bodyJson = raw.trim() ? JSON.parse(raw) : null; }catch(e){ bodyJson = null; }
    const timestamp = req.headers['x-algohub-timestamp'] != null ? req.headers['x-algohub-timestamp'] : (bodyJson && bodyJson.timestamp);
    const nonce = req.headers['x-algohub-nonce'] != null ? req.headers['x-algohub-nonce'] : (bodyJson && bodyJson.nonce);
    const signature = req.headers['x-algohub-signature'] != null ? req.headers['x-algohub-signature'] : (bodyJson && bodyJson.signature);
    const verdict = webhooks.verifyWebhookSignature({secret, timestamp, nonce, rawBody: raw, signature});
    if(!verdict.ok){
      audit.record('webhook:' + d.id, 'webhook.rejected', d.id + (d.algo_id? ' ('+d.algo_id+')':''), '', verdict.code + ' — ' + String(verdict.reason).slice(0,180));
      return json(res, verdict.status, {error: verdict.reason, code: verdict.code});
    }
    if(!webhooks.claimNonce(db, d.id, verdict.nonce)){
      audit.record('webhook:' + d.id, 'webhook.rejected', d.id + (d.algo_id? ' ('+d.algo_id+')':''), '', 'REPLAY_DETECTED — nonce reused');
      return json(res,409,{error:'replay detected — this nonce was already accepted (a repeated alert is dropped)', code:'REPLAY_DETECTED'});
    }
    if(!bodyJson) return json(res,400,{error:'webhook payload must be JSON', code:'INVALID_PAYLOAD'});
    try{ rejectForbiddenSecrets(bodyJson); }
    catch(e){ return json(res, e.status||422, {error:String(e.message||e).slice(0,300), code:e.code, fields:e.fields}); }
    const side = String(bodyJson.side || bodyJson.action || '').trim().toUpperCase();
    if(!['BUY','SELL','EXIT'].includes(side))
      return json(res,400,{error:'side must be BUY, SELL or EXIT — got ' + String(side).slice(0,12), code:'INVALID_SIDE'});
    const symbol = String(bodyJson.symbol || bodyJson.ticker || '').trim().toUpperCase().slice(0,40);
    const inst = symbol ? db.get('select * from instruments where symbol=?', symbol) : null;
    let qty = parseInt(bodyJson.qty, 10);
    if(!(qty > 0)){
      const lots = Math.max(1, parseInt(bodyJson.lots, 10) || 1);
      const lotSize = inst && inst.lot > 0 ? inst.lot : (symbol && /(\d|\.)[CP]E$/i.test(symbol) ? 75 : 1);
      qty = lots * lotSize;
    }
    try{
      const orderCtx = {symbol: symbol || undefined, side: side === 'EXIT' ? undefined : side, qty,
        type: String(bodyJson.type || (bodyJson.price ? 'LIMIT' : 'MARKET')).toUpperCase(),
        product: String(bodyJson.product || 'NRML').toUpperCase(),
        limit_price: bodyJson.price != null ? parseFloat(bodyJson.price) : null,
        connectorId: d.connector_id, deploymentId: d.id, tag: 'webhook', userId: 'webhook:' + d.id,
        signalPrice: bodyJson.price != null ? parseFloat(bodyJson.price) : undefined};
      if(side === 'EXIT'){
        // close every OPEN position this deployment created (symbol-scoped when given)
        const open = db.all(`select * from positions where connector_id=? and qty != 0`, d.connector_id)
          .filter(p => !symbol || p.symbol === symbol);
        if(!open.length) return json(res,200,{ok:true, note:'no open positions to exit', deploymentId: d.id, algoId: d.algo_id});
        const closed = [];
        for(const p of open){ closed.push(await om.flatten(p.id, 'webhook:' + d.id, 'webhook EXIT for ' + (d.algo_id||d.id))); }
        audit.record('webhook:' + d.id, 'webhook.executed', d.id + (d.algo_id? ' ('+d.algo_id+')':''), '', 'EXIT — ' + closed.length + ' position(s) flattened',
          {algo_id: d.algo_id, strategy_id: d.strategy_id, nonce: verdict.nonce, side:'EXIT'});
        return json(res,200,{ok:true, action:'EXIT', closed: closed.length, deploymentId: d.id, algoId: d.algo_id});
      }
      if(!symbol) return json(res,400,{error:'symbol is required for BUY/SELL webhook triggers', code:'SYMBOL_REQUIRED'});
      const r = await om.place(orderCtx);
      const accepted = r && !r.error && r.status !== 'REJECTED';
      audit.record('webhook:' + d.id, accepted? 'webhook.executed':'webhook.order_rejected',
        (r && r.client_key) || d.id, '', side + ' ' + qty + ' ' + symbol + (r && r.status? ' → ' + r.status : ''),
        {algo_id: d.algo_id, strategy_id: d.strategy_id, strategy_version: d.version, nonce: verdict.nonce,
         request: {side, qty, symbol, type: orderCtx.type, price: orderCtx.limit_price}, response: {status: r && r.status}});
      json(res, accepted? 200 : 422, {ok: !!accepted, action: side, orderId: r && r.id, status: r && r.status,
        deploymentId: d.id, algoId: d.algo_id, note: accepted? 'routed through RiskEngine → MPP → TOPS → OrderManager' : (r && (r.reject_reason || r.error))});
    }catch(e){
      rec('webhook', e, d.id);
      json(res,502,{error:'webhook execution failed: ' + String(e.message||e).slice(0,300), code:'WEBHOOK_EXEC_FAILED'});
    }
  });

  /* orders & positions */
  router.get('/api/orders', A, (req,res)=>{
    const clauses = [], params = [];
    if(req.query.status){ clauses.push('status=?'); params.push(req.query.status); }
    if(req.query.connector){ clauses.push('connector_id=?'); params.push(req.query.connector); }
    const rows = db.all(`select * from orders ${clauses.length?'where '+clauses.join(' and '):''} order by created_at desc limit 200`, ...params);
    json(res,200,{orders:rows});
  });
  router.get('/api/orders/:id', A, (req,res)=>{
    const o = db.get('select * from orders where id=?', req.params.id);
    if(!o) return json(res,404,{error:'not found'});
    json(res,200,{order:o, events: db.all('select * from order_events where order_id=? order by id asc', req.params.id)});
  });
  router.post('/api/orders', A, async (req,res)=>{
    const b = await readBody(req);
    const conn = db.get('select * from connectors where id=?', b.connectorId);
    if(!conn) return json(res,404,{error:'connector not found'});
    if(conn.mode === 'LIVE'){
      if(server.liveBlockReason) return json(res,422,{error:'live mode blocked by production checks: ' + server.liveBlockReason, code:'LIVE_BLOCKED_PROD'});
      if(!auth.hasStepUp(b.stepUpCap)) return json(res,403,{error:'step-up MFA required for orders on a LIVE connector'});
    }
    const r = await om.place({symbol:b.symbol, side:b.side, qty:parseInt(b.qty,10), type:b.type||'MARKET', product:b.product||'NRML',
      limit_price:b.limitPrice?parseFloat(b.limitPrice):null, trigger:b.trigger?parseFloat(b.trigger):null,
      connectorId:b.connectorId, deploymentId:b.deploymentId, tag:b.tag||'manual', userId:req.user.email});
    json(res,200,{order:r});
  });
  router.post('/api/orders/:id/cancel', A, async (req,res)=>{
    const r = await om.cancel(req.params.id, req.user.email, 'user');
    json(res, r.error?400:200, r);
  });

  /* ---------- POST /api/orders/basket (v10 Task 1) ----------
     Atomic 2-4 leg option baskets (Straddle / Strangle / Iron Condor / Verticals).
     Either the UI sends explicit legs, or a named preset + strikes and the server
     builds them. EVERYTHING that can fail is validated before leg 1: leg sanity
     (whole lots of the underlying), SEBI TOPS across ALL legs (<10 orders/s per
     exchange/segment) and the combined margin (long premium + short SPAN proxy +
     buffer). Legs carry the same basket_id and the deployment Algo-ID through the
     SHA-256 audit chain; a mid-basket failure triggers compensating cancel/reverse. */
  router.post('/api/orders/basket', A, async (req,res)=>{
    const b = await readBody(req);
    const conn = db.get('select * from connectors where id=?', b.connectorId);
    if(!conn) return json(res,404,{error:'connector not found'});
    if(conn.mode === 'LIVE'){
      if(server.liveBlockReason) return json(res,422,{error:'live mode blocked by production checks: ' + server.liveBlockReason, code:'LIVE_BLOCKED_PROD'});
      if(!auth.hasStepUp(b.stepUpCap)) return json(res,403,{error:'step-up MFA required for basket orders on a LIVE connector', how:'POST /api/auth/stepup'});
    }
    let legs = b.legs;
    if(!legs && b.preset){
      const inst = db.get('select * from instruments where symbol=?', String(b.symbol||'').toUpperCase());
      const built = require('./risk/baskets').buildPresetLegs(b.preset, {
        symbol: b.symbol, lots: b.lots||1, strikes: b.strikes||[], product: b.product||'NRML',
        lotSize: inst && inst.lot > 0 ? inst.lot : 1, expiry: b.expiry});
      if(built.error) return json(res,400,{error: built.error, code: built.code});
      legs = built.legs;
    }
    if(!Array.isArray(legs) || !legs.length) return json(res,400,{error:'legs[] (2-4 legs) or preset + symbol + strikes required'});
    try{
      const r = await om.placeBasket(legs, {connectorId:b.connectorId, deploymentId:b.deploymentId||null,
        userId:req.user.email, tag:b.tag||'basket', riskReducing: b.riskReducing === true});
      json(res, r.error? (r.code==='NO_CONNECTOR'?404:422) : 200, r);
    }catch(e){ rec('orders.basket', e); json(res,502,{error:String(e.message||e).slice(0,300)}); }
  });
  router.post('/api/positions/:id/stop', A, async (req,res)=>{
    const r = await om.placeStop(req.params.id, req.user.email);
    json(res, r.error?400:200, r);
  });
  router.post('/api/positions/:id/flatten', A, async (req,res)=>{
    const r = await om.flatten(req.params.id, req.user.email, 'user request');
    json(res, r.error?400:200, r);
  });
  router.get('/api/portfolio', A, (req,res)=>json(res,200,om.portfolio()));
  /* fan-out portfolio sync: pull funds + positions from every ACTIVE connector concurrently.
     Real broker payloads are returned as the brokers ship them (the user owns this data);
     the panel renders ok/error per connection. */
  router.get('/api/portfolio/sync-all', A, async (req,res)=>{
    const list = db.all(`select id, broker, mode, status from connectors where status='ACTIVE'`);
    const t0 = Date.now();
    const settled = await Promise.allSettled(list.map(async c=>{
      const a = brokers.adapterFor(c.id);
      const s = Date.now();
      const out = {id:c.id, broker:c.broker, mode:c.mode, ms:0};
      try{ const p = await a.positions(); out.positions = Array.isArray(p) ? p.length : null; }
      catch(e){ out.positionsError = String(e.message||e).slice(0,160); }
      try{ await a.funds(); out.fundsOk = true; }
      catch(e){ out.fundsError = String(e.message||e).slice(0,160); }
      out.ms = Date.now()-s;
      return out;
    }));
    const results = settled.map((r,i)=> r.status==='fulfilled' ? r.value
      : {id:list[i].id, broker:list[i].broker, mode:list[i].mode, positionsError:String((r.reason && r.reason.message) || r.reason).slice(0,160)});
    for(const r of results){ if(r.positionsError) rec('broker:' + r.broker, r.positionsError); if(r.fundsError) rec('broker:' + r.broker + ':funds', r.fundsError); }
    json(res,200,{tookMs: Date.now()-t0, results});
  });
  router.get('/api/trades', A, (req,res)=>json(res,200,{trades: db.all('select * from trades order by ts desc limit 300')}));

  /* ---------- GET /api/reports/tax-ledger (v10 Task 4) ----------
     Execution slippage + Indian tax/turnover ledger over a date range: realised P&L
     (FIFO), §44AB speculative (equity intraday) vs non-speculative (F&O) turnover,
     brokerage, STT, exchange transaction charges, SEBI turnover fees, stamp duty and
     GST — plus average slippage per broker. format=json|csv. PII/KYC fields are
     STRUCTURALLY EXCLUDED (only trade economics + broker label travel). */
  router.get('/api/reports/tax-ledger', A, (req,res)=>{
    const dateOf = v => /^\d{4}-\d{2}-\d{2}$/.test(String(v||'')) ? String(v) : null;
    const from = dateOf(req.query.from), to = dateOf(req.query.to);
    const clauses = [], params = [];
    if(from){ clauses.push('date(ts) >= date(?)'); params.push(from); }
    if(to){ clauses.push('date(ts) <= date(?)'); params.push(to); }
    const trades = db.all(`select t.*, c.broker as connector_broker from trades t
      left join connectors c on c.id = t.connector_id
      ${clauses.length? 'where ' + clauses.join(' and '):''} order by ts asc`, ...params);
    const connectorsById = {};
    for(const c of db.all('select id, broker, label from connectors')) connectorsById[c.id] = {broker:c.broker, label:c.label};
    const {buildLedger, ledgerToCsv} = require('./lib/tax');
    const ledger = buildLedger(trades, {connectorsById});
    if(String(req.query.format).toLowerCase() === 'csv'){
      const body = ledgerToCsv(ledger);
      const stamp = (from||'start') + '_' + (to||'today');
      res.writeHead(200, {'Content-Type':'text/csv; charset=utf-8',
        'Content-Disposition':'attachment; filename="algohub-tax-ledger-' + stamp + '.csv"'});
      return res.end(body);
    }
    audit.record(req.user.email, 'report.tax_ledger', (from||'start') + '..' + (to||'today'), '', ledger.rows.length + ' fills · realized ' + ledger.totals.realizedPnl);
    json(res,200,{from: from||null, to: to||null, ...ledger});
  });

  /* risk */
  router.get('/api/risk', A, (req,res)=>json(res,200,{
    limits: db.all('select * from risk_limits order by scope, key'),
    breakers: risk.breakersSnapshot(),
    kill: risk.killState(),
    dayPnl: risk.dayPnl(), exposure: risk.exposure(),
    events: db.all('select * from risk_events order by ts desc limit 100')}));
  router.post('/api/risk/limits', A, async (req,res)=>{
    const b = await readBody(req);
    if(!b.scope || !b.key) return json(res,400,{error:'scope and key required'});
    const ex = db.get('select * from risk_limits where scope=? and key=? and (scope_ref=? or scope_ref="*")', b.scope, b.key, b.scopeRef||'*');
    if(ex) db.run(`update risk_limits set value_num=? where id=?`, parseFloat(b.value)||0, ex.id);
    else db.run(`insert into risk_limits (id,scope,scope_ref,key,value_num) values (?,?,?,?,?)`, 'rl_'+crypto.randomBytes(4).toString('hex'), b.scope, b.scopeRef||'*', b.key, parseFloat(b.value)||0);
    audit.record(req.user.email, 'risk.limit.updated', b.scope + '.' + b.key, ex?ex.value_num:'', b.value);
    json(res,200,{ok:true});
  });
  router.post('/api/risk/kill', A, async (req,res)=>{
    const b = await readBody(req);
    if(!auth.requireStepUp(b.stepUpCap, 'kill switch', res)) return;
    const r = await risk.kill(b.scope||'platform', b.effect||'pause', req.user.email, om);
    json(res,200,r);
  });
  router.post('/api/risk/clear-kill', A, async (req,res)=>{
    if(!auth.requireStepUp((await readBody(req)).stepUpCap, 'clear kill switch', res)) return;
    risk.clearKill(req.user.email);
    json(res,200,{ok:true});
  });
  router.post('/api/risk/funds', A, async (req,res)=>{
    const b = await readBody(req);
    risk.setFunds(parseFloat(b.value)||1000000);
    audit.record(req.user.email, 'risk.funds.set', 'workspace_funds', '', b.value);
    json(res,200,{ok:true});
  });

  /* ==================== v11 Task 2: portfolio capital allocator + net-delta guard ==================== */
  router.get('/api/risk/portfolio', A, async (req,res)=>{
    try{ jsonSafe(res,200, await portfolio.status()); }
    catch(e){ json(res,500,{error:'portfolio status failed: ' + String(e.message||e).slice(0,200)}); }
  });
  router.put('/api/risk/portfolio', A, async (req,res)=>{
    const b = await readBody(req);
    try{
      if(b.action === 'clear-breaker'){
        portfolio.clearBreaker(req.user.email);
        return jsonSafe(res,200, {ok:true, cleared:'PORTFOLIO_DD_BREAKER', ...(await portfolio.status())});
      }
      if(b.allocation){
        const a = b.allocation;
        if(!a.deploymentId){ const e = new Error('allocation.deploymentId is required'); e.status = 422; e.code='MISSING_FIELD'; throw e; }
        const row = portfolio.setAllocation(a.deploymentId, a.capitalCap, a.note, req.user.email);
        return jsonSafe(res,200, {ok:true, allocation: row});
      }
      if(b.removeAllocation){
        const ok = portfolio.removeAllocation(b.removeAllocation, req.user.email);
        return jsonSafe(res,200, {ok, removed: !!ok});
      }
      const cfg = portfolio.setSettings({maxNetDelta: b.maxNetDelta, drawdownPct: b.drawdownPct}, req.user.email);
      jsonSafe(res,200, {ok:true, settings: {maxNetDelta: cfg.max_net_delta, drawdownPct: cfg.drawdown_pct}});
    }catch(e){
      json(res, (e && e.status) || 400, {error: String(e.message||e).slice(0,200), code: e.code || 'INVALID'});
    }
  });

  /* ==================== v11 Task 3: outbound alert channels ==================== */
  router.get('/api/alerts/channels', A, (req,res)=>{
    jsonSafe(res,200, {channels: notifier.channels(), events: require('./lib/notifier').EVENTS});
  });
  router.post('/api/alerts/channels', A, async (req,res)=>{
    const b = await readBody(req);
    try{
      const ch = notifier.addChannel({kind: b.kind, label: b.label, dest: b.dest, events: b.events}, req.user.email);
      audit.record(req.user.email, 'notifier.channel.created', ch.id + ' (' + ch.kind + ')', '', 'events ' + ch.events);
      json(res,200,{ok:true, channel: ch});
    }catch(e){ json(res, (e && e.status) || 400, {error: String(e.message||e).slice(0,300), code: e.code || 'INVALID'}); }
  });
  router.put('/api/alerts/channels/:id', A, async (req,res)=>{
    const b = await readBody(req);
    try{ json(res,200,{ok:true, channel: notifier.updateChannel(req.params.id, b, req.user.email)}); }
    catch(e){ json(res, (e && e.status) || 400, {error: String(e.message||e).slice(0,300), code: e.code || 'INVALID'}); }
  });
  router.delete('/api/alerts/channels/:id', A, (req,res)=>{
    const ok = notifier.removeChannel(req.params.id, req.user.email);
    json(res, ok ? 200 : 404, {ok});
  });
  router.post('/api/alerts/channels/:id/test', A, async (req,res)=>{
    try{ json(res,200, await notifier.testChannel(req.params.id, req.user.email)); }
    catch(e){ json(res, (e && e.status) || 400, {error: String(e.message||e).slice(0,300), code: e.code || 'TEST_FAILED'}); }
  });

  /* ==================== v11 Task 3: pre-market ops readiness ==================== */
  router.get('/api/ops/premarket-checklist', A, async (req,res)=>{
    const items = [];
    const add = (id, title, status, detail, action) => items.push({id, title, status, detail: String(detail||'').slice(0,300), action: action || null});
    try{
      /* 1. production env guard / live_mode */
      const liveOk = !server.liveBlockReason;
      add('live-mode', 'Production env guard (live_mode)', liveOk ? 'green' : 'amber',
        liveOk ? 'live gate clear — PUBLIC_URL https + explicit CORS' : ('LIVE BLOCKED: ' + server.liveBlockReason),
        liveOk ? null : {route: '/admin', label: 'Open ops console'});
      /* 2. SQLite WAL health */
      try{
        const jm = db.get('pragma journal_mode').journal_mode;
        const walOk = String(jm).toLowerCase() === 'wal';
        let walPages = 0;
        try{ walPages = db.get('pragma wal_checkpoint(PASSIVE)').busy || 0; }catch(e){}
        add('sqlite-wal', 'SQLite WAL health', walOk ? 'green' : 'red',
          walOk ? ('journal_mode=wal active' + (errors ? (' · error-log scopes ' + (errors.ring ? errors.ring.length : 0)) : '')) : ('journal_mode=' + jm + ' — WAL disabled, concurrent writes will fail'),
          walOk ? null : {route: '/admin', label: 'Inspect in ops console'});
      }catch(e){ add('sqlite-wal', 'SQLite WAL health', 'amber', 'pragma check failed: ' + String(e.message||e).slice(0,120)); }
      /* 3. egress IP vs registered broker static IPs */
      let eip = null;
      try{ eip = await egressIp(); }catch(e){}
      const conns = db.all('select id, broker, label, status, ip_status, certified_at, last_health from connectors order by created_at');
      const pendingIp = conns.filter(c => c.ip_status !== 'VERIFIED').length;
      add('egress-ip', 'Detected egress IP vs broker static-IP whitelists',
        eip ? (pendingIp === 0 ? 'green' : 'amber') : 'amber',
        (eip ? ('egress ' + eip) : 'egress IP unavailable (both mirrors failed)') +
          ' · ' + pendingIp + ' connector(s) not IP-VERIFIED at their broker console',
        pendingIp ? {route: '#/brokers', label: 'Verify connector IPs'} : null);
      /* 4. per-connector daily OAuth token validity */
      for(const c of conns){
        const active = c.status === 'ACTIVE';
        add('token:' + c.id, (c.label || c.broker) + ' session', active ? 'green' : (c.status === 'PENDING_LOGIN' ? 'amber' : 'red'),
          active ? 'daily token ACTIVE — order + feed APIs available'
                 : (c.status || 'UNKNOWN') + ' — complete the daily authorization before the bell',
          active ? null : {route: '#/brokers', label: 'Authorize ' + (c.broker || '')});
      }
      if(!conns.length) add('token:none', 'Connector sessions', 'amber', 'no broker connectors configured yet', {route: '#/brokers', label: 'Connect a broker'});
      /* 5. adapter certification status */
      const certified = conns.filter(c => c.certified_at).length;
      add('certification', 'Adapter certification status',
        conns.length && certified === conns.length ? 'green' : (certified ? 'amber' : 'amber'),
        certified + '/' + conns.length + ' connector(s) carry a certification verdict (contract-tested order path)',
        certified < conns.length ? {route: '#/brokers', label: 'Run certification'} : null);
      /* 6. SHA-256 audit chain integrity */
      const av = audit.verify();
      add('audit-chain', 'SHA-256 audit chain integrity', av.ok ? 'green' : 'red',
        av.ok ? ('intact — ' + av.count + ' records verified') : ('CHAIN BROKEN at ' + (av.brokenAt || '?') + ' — treat records from that point as untrusted'),
        av.ok ? null : {route: '#/audit', label: 'Inspect audit trail'});
      /* 7. broker WebSocket stream (v11) */
      const feed = market.status();
      add('broker-stream', 'Broker tick stream', feed.stream && feed.stream.active ? 'green' : 'amber',
        feed.stream && feed.stream.active ? ('WebSocket stream live from ' + feed.stream.broker + ' (' + (feed.stream.ticks||0) + ' ticks consumed)')
          : ('no broker WebSocket stream — feed served via ' + (feed.feedSource || 'yahoo')),
        {route: '#/brokers', label: 'Brokers & feeds'});
      const green = items.filter(i => i.status === 'green').length;
      const amber = items.filter(i => i.status === 'amber').length;
      const red = items.filter(i => i.status === 'red').length;
      json(res,200,{ok: red === 0, verdict: red ? 'NOT READY' : (amber ? 'READY WITH WARNINGS' : 'READY'),
        counts: {green, amber, red, total: items.length}, items, generatedAt: new Date().toISOString(),
        egressIp: eip, feedSource: feed.feedSource || 'yahoo'});
    }catch(e){
      json(res,500,{error:'premarket checklist failed: ' + String(e.message||e).slice(0,200)});
    }
  });

  /* brokers */
  router.get('/api/brokers', A, (req,res)=>json(res,200,{connectors: brokers.summary()}));
  /* ---------- GET /api/brokers/meta — the Python registry, verbatim ----------
     Single source of truth for the UI: slugs, display names, auth modes (oauth vs
     direct), MPP collar flags, allowlisted fields, the OAuth authorize URL templates
     and the EXACT redirect/callback URL per broker. The frontend builds the Connect
     modal from this response — frontend and backend metadata can never drift. */
  router.get('/api/brokers/meta', A, async (req,res)=>{
    const pub = publicUrlOf(req);
    try{
      const all = await brokers.meta();
      const out = {};
      for(const [name, m] of Object.entries(all.brokers || {}))
        out[name] = {...m, redirectUrl: pub.replace(/\/+$/,'') + (m.redirectPath || ('/api/brokers/callback/' + m.slug))};
      json(res,200,{source: all.source || 'python-registry', publicUrl: pub, publicUrlSource: publicUrlSourceOf(),
                    redirectPathTemplate: all.redirectPathTemplate,
                    slugs: all.slugs || Object.values(out).map(m=>m.slug), brokers: out});
    }catch(e){ json(res,502,{error:String(e.message||e).slice(0,200)}); }
  });
  /* pre-market readiness per connection: daily token status, MPP collar requirement,
     static-IP whitelist status and the live SEBI TOPS burst usage (orders / trailing 1 s). */
  router.get('/api/brokers/readiness', A, async (req,res)=>{
    const usage = risk.topsUsage();
    const pub = publicUrlOf(req);
    const egress = await egressIp();          // cached 5 min — one echo call per TTL window
    const metaAll = await brokers.meta();     // Python registry (or its offline mirror)
    const rows = [];
    for(const c of db.all('select * from connectors order by created_at')){
      let mpp = false;
      try{ const a = brokers.adapterFor(c.id); mpp = !!(a && typeof a.mppRequired === 'function' && a.mppRequired({})); }catch(e){}
      const tokenStatus = c.status==='ACTIVE' ? 'ACTIVE'
        : c.status==='RELOGIN_REQUIRED' ? 'TOKEN_EXPIRED'
        : c.status==='PENDING_LOGIN' ? 'PENDING_LOGIN' : (c.status||'UNKNOWN');
      let lh = {}; try{ lh = c.last_health? JSON.parse(c.last_health) : {}; }catch(e){}
      const om = (metaAll.brokers || {})[c.broker] || null;
      /* static-IP cross-check (v9): the IP the operator registered at the broker console
         (stored encrypted in the connection config) vs this server's detected egress IP */
      let registeredStaticIp = null;
      try{ const cfg = c.config_enc ? decSecret(c.config_enc) : {};
        registeredStaticIp = cfg.publicIp || cfg.staticIp || cfg.egressIp || null; }catch(e){}
      const ipMatch = !!(egress && registeredStaticIp && egress === registeredStaticIp);
      rows.push({ id:c.id, broker:c.broker, mode:c.mode, status:c.status, tokenStatus,
        ipStatus:c.ip_status, mpp, topsUsed: usage[c.id]||0, topsLimit:10,
        lastHealthAt: lh.at||null, lastHealthOk: lh.ok===true,
        tokenMode: om ? om.authMode : 'direct',
        callbackUrl: om ? pub + '/api/brokers/callback/' + om.slug : null,
        oauthNote: om ? om.setupNote : null,
        detectedEgressIp: egress, registeredStaticIp, ipMatch,
        symbol: 'python gateway' });
    }
    json(res,200,{rows, publicUrl: pub, publicUrlSource: publicUrlSourceOf(), detectedEgressIp: egress, marketOpen: marketOpen(), clock: istClock()});
  });
  /* fan-out: health-test EVERY connector concurrently — one broken broker cannot fail the
     batch (Promise.allSettled); each adapter's own rate limiter keeps its host polite */
  router.post('/api/brokers/health-all', A, async (req,res)=>{
    const list = db.all('select id, broker from connectors');
    const t0 = Date.now();
    const settled = await Promise.allSettled(list.map(async c=>{
      const s = Date.now();
      const r = await brokers.health(c.id);
      return {id:c.id, broker:c.broker, ms: Date.now()-s, ...r};
    }));
    const results = settled.map((r,i)=> r.status==='fulfilled' ? r.value
      : {id:list[i].id, broker:list[i].broker, ok:false, error:String((r.reason && r.reason.message) || r.reason).slice(0,200)});
    for(const r of results) if(!r.ok) rec('broker:' + r.broker, r.error || 'health check failed');
    json(res,200,{tookMs: Date.now()-t0, results});
  });
  router.post('/api/brokers', A, async (req,res)=>{
    const b = await readBody(req);
    try{
      /* STRICT slug validation: the request MUST carry one of the 7 supported lowercase
         slugs (or the exact internal name) — an unknown or missing broker is answered
         400 INVALID_BROKER, never silently defaulted to Zerodha. */
      const brokerName = brokers.resolveBroker(b.broker);
      rejectForbiddenSecrets(b);                                  // never accept broker passwords/PINs/TOTP secrets/PII
      const {secrets, dropped} = minimalPayload(brokerName, b.secrets);  // strict per-broker allowlist
      const c = brokers.create(brokerName, b.label, b.clientId, secrets, b.mode);
      json(res,200,{connector:c, dropped, slug: ((await brokers.metaFor(brokerName, null)) || {}).slug,
        note: dropped.length? 'non-allowlisted fields dropped — AlgoHub collects only app-level API fields':'ok'});
    }
    catch(e){ json(res, e.status||400, {error:String(e.message), code:e.code || (String(e.message||'').includes('unknown broker')?'INVALID_BROKER':undefined), fields:e.fields}); }
  });
  /* credentials update — same privacy contract; merged into the encrypted config so
     OAuth-delivered daily tokens survive an API-key edit (and vice versa) */
  router.post('/api/brokers/:id/credentials', A, async (req,res)=>{
    const b = await readBody(req);
    try{
      rejectForbiddenSecrets(b);
      const conn = db.get('select broker from connectors where id=?', req.params.id);
      if(!conn) return json(res,404,{error:'no such connection'});
      const {secrets, dropped} = minimalPayload(conn.broker, b.secrets||{});
      if(b.accessToken !== undefined && !('accessToken' in secrets)) secrets.accessToken = String(b.accessToken).slice(0,400);
      brokers.updateSecrets(req.params.id, secrets);
      audit.record(req.user.email, 'connector.credentials.set', req.params.id, '', 'encrypted at rest (AES-256-GCM)' + (dropped.length? ' · dropped: '+dropped.join(','):''));
      json(res,200,{ok:true, dropped});
    }
    catch(e){ json(res, e.status||400, {error:String(e.message), code:e.code, fields:e.fields}); }
  });
  router.post('/api/brokers/:id/health', A, async (req,res)=>json(res,200, await brokers.health(req.params.id)));
  /* ---------- disconnect / remove a broker connector ----------
     DELETE /api/brokers/:id — removes a stale or unconfigured connection and wipes its
     encrypted secrets. Guards:
       · the built-in local PAPER connector template can never be deleted (CANNOT_DELETE_PAPER)
       · a connector with a RUNNING deployment bound to it is refused (CONNECTOR_IN_USE) —
         pause/stop the deployment first (Deployments → Pause/Stop), then remove it
     The removal itself wipes config_enc, evicts the cached adapter and appends an
     immutable `broker.disconnected` record to the hash-chained audit trail. */
  router.delete('/api/brokers/:id', A, (req,res)=>{
    const conn = db.get('select * from connectors where id=?', req.params.id);
    if(!conn) return json(res,404,{error:'no such connection'});
    if(String(conn.broker||'').toUpperCase() === 'PAPER')
      return json(res,400,{error:'the built-in PAPER connector cannot be deleted', code:'CANNOT_DELETE_PAPER'});
    const running = db.get(`select count(*) as c from deployments where connector_id=? and state='RUNNING'`, conn.id).c;
    if(running > 0) return json(res,409,{
      error: running + ' RUNNING deployment(s) still trade on this connection — pause or stop them first (Deployments → Pause/Stop), then remove the connector',
      code:'CONNECTOR_IN_USE', running});
    const removed = brokers.remove(conn.id);
    audit.record(req.user.email, 'broker.disconnected', conn.id + ' (' + conn.broker + ')', conn.status, 'removed — encrypted credentials wiped');
    hub.publish('connections', {type:'connection.removed', id:conn.id, broker:conn.broker});
    json(res,200,{ok:true, removed:conn.id, broker:removed.broker,
      note:'connection removed — encrypted credentials wiped and the removal was recorded in the audit chain'});
  });
  /* ---------- OAuth redirect flow (zero-secret daily authentication) ----------
     POST /api/brokers/:id/oauth/start  → one-time state + the broker authorize URL
     GET  /api/brokers/callback/:broker → the broker redirects here with code+state;
          the state is validated, the daily token is exchanged server-side through the
          Python gateway adapter and stored encrypted. Broker passwords/PINs/TOTP
          secrets never transit AlgoHub. */
  router.post('/api/brokers/:id/oauth/start', A, async (req,res)=>{
    const conn = db.get('select * from connectors where id=?', req.params.id);
    if(!conn) return json(res,404,{error:'no such connection'});
    const meta = await brokers.metaFor(conn.broker, publicUrlOf(req));   // Python registry (fallback mirror kept in sync)
    if(!meta || !meta.authorize) return json(res,400,{error:'this broker uses direct-token mode — paste the 24h access token issued by its web console', tokenMode:'direct', authMode: meta ? meta.authMode : 'direct'});
    const config = conn.config_enc ? decSecret(conn.config_enc) : {};
    const apiKey = config.apiKey || config.appId || '';
    const cb = meta.redirectUrl || (publicUrlOf(req) + meta.redirectPath);
    const state = crypto.randomBytes(12).toString('hex');
    if(pendingOauth.size > 100) for(const [k,v] of pendingOauth) if(v.exp < Date.now()) pendingOauth.delete(k);
    pendingOauth.set(state, {connId: conn.id, broker: conn.broker, redirectUri: cb, exp: Date.now() + 600000});
    /* v9.2: persist the handshake + the EXACT redirect_uri in oauth_states — the callback
       exchange replays THIS string verbatim, so a reverse proxy presenting a different
       Host/X-Forwarded-Host header can never cause redirect_uri_mismatch. */
    try{
      db.run(`insert or replace into oauth_states (state, conn_id, broker, redirect_uri, created_at, expires_at, consumed) values (?,?,?,?,?,?,0)`,
        state, conn.id, conn.broker, cb, new Date().toISOString(), new Date(Date.now() + 600000).toISOString());
    }catch(e){ rec('oauth.state', e, conn.id); }
    brokers.setStatus(conn.id, 'PENDING_AUTH');
    audit.record(req.user.email, 'connector.oauth.start', conn.id + ' (' + conn.broker + ')', '', 'redirect flow initiated (state + exact redirect_uri persisted, expires 10 min)');
    json(res,200,{ok:true, broker:conn.broker, slug: meta.slug, authUrl: meta.authorize
        .replace('{APIKEY}', encodeURIComponent(apiKey))
        .replace('{CB}', encodeURIComponent(cb))
        .replace('{STATE}', state),
      callbackUrl: cb, state, expiresAt: new Date(Date.now()+600000).toISOString(), note: meta.setupNote});
  });
  /* the browser redirect target — public by nature, protected by the one-time state.
     The slug is resolved STRICTLY through the registry: an unknown slug answers
     400 INVALID_BROKER (JSON) / a clear page (browser) — never a Zerodha default. */
  router.get('/api/brokers/callback/:broker', async (req,res)=>{
    const slug = String(req.params.broker||'').toLowerCase();
    let broker = null, meta = null;
    try{ broker = brokers.resolveBroker(slug); meta = await brokers.metaFor(broker, publicUrlOf(req)); }
    catch(e){ broker = null; }
    const wantsHtml = String(req.headers.accept||'').includes('text/html');
    const backLink = '<p style="margin-top:14px"><a href="/brokers">← Back to AlgoHub Brokers</a></p>';
    const html = (title, body) => { res.writeHead(200, {'Content-Type':'text/html'}); res.end('<!doctype html><html><head><meta charset="utf-8"><title>' + title + '</title><link rel="icon" href="data:,"><link rel="stylesheet" href="/style.css"></head><body style="display:flex;align-items:center;justify-content:center;min-height:100vh"><div class="card" style="max-width:560px;width:92%"><h2 style="margin-bottom:8px">' + title + '</h2><div class="sm tx1">' + body + '</div>' + backLink + '</div></body></html>'); };
    const fail = (status, msg, code) => wantsHtml ? html('Broker connection — not completed', esc(msg)) : json(res, status, {ok:false, error: msg, ...(code?{code}:{})});
    if(!meta) return fail(400, "unknown broker callback slug '" + slug.slice(0,40) + "' — expected one of: "
      + Object.values((await brokers.meta()).brokers || {}).map(m=>m.slug).join(', '), 'INVALID_BROKER');
    const st = String(req.query.state || '');
    /* v9.2: the persisted oauth_states row is the source of truth (it carries the EXACT
       redirect_uri the start step sent to the broker); the in-memory Map is a fast-path mirror. */
    let stateRow = null;
    try{ stateRow = st ? db.get('select * from oauth_states where state=?', st) : null; }catch(e){ stateRow = null; }
    if(stateRow && stateRow.consumed) stateRow = null;
    if(stateRow && new Date(stateRow.expires_at).getTime() < Date.now()) stateRow = null;
    const pend = (stateRow
      ? {connId: stateRow.conn_id, broker: stateRow.broker, redirectUri: stateRow.redirect_uri, exp: new Date(stateRow.expires_at).getTime()}
      : (st && pendingOauth.get(st))) || null;
    if(!pend || pend.exp < Date.now()) return fail(400, 'invalid or expired OAuth state — start the authorization again from the Brokers tab (state is single-use and lives 10 minutes)');
    pendingOauth.delete(st);
    try{ if(stateRow) db.run('update oauth_states set consumed=1, consumed_at=? where state=?', new Date().toISOString(), st); }catch(e){}
    const code = String(req.query[meta.codeParam] || req.query.code || req.query.request_token || req.query.access_token || '');
    if(!code) return fail(400, 'broker did not deliver an authorization parameter — complete the sign-in at the broker, or paste the daily token from the Brokers tab');
    const conn = db.get('select * from connectors where id=?', pend.connId);
    if(!conn) return fail(404, 'connection no longer exists');
    try{
      const a = brokers.adapterFor(conn.id);
      /* the callback exchange is chosen by the REGISTRY (callbackExchange), not by a
         hardcoded broker-name if-chain — adding a broker needs no new branch here.
         redirect_uri: the EXACT stored string from oauth/start (v9.2) — never a
         re-derived value, so proxies cannot drift it into redirect_uri_mismatch. */
      if(meta.callbackExchange === 'exchange_request_token' && typeof a.exchangeRequestToken === 'function'){
        await a.exchangeRequestToken(code);
      } else if(meta.callbackExchange === 'exchange_auth_code' && typeof a.exchangeAuthCode === 'function'){
        await a.exchangeAuthCode(code, pend.redirectUri || meta.redirectUrl || (publicUrlOf(req) + meta.redirectPath));
      } else {
        // token delivered directly by the redirect (Angel One web auth / Dhan console): store encrypted
        brokers.updateSecrets(conn.id, {accessToken: code});
      }
      brokers.setStatus(conn.id, 'ACTIVE');
      audit.record('system', 'connector.oauth.complete', conn.id + ' (' + broker + ')', 'PENDING_AUTH', 'ACTIVE — daily token stored encrypted, never displayed');
      const okMsg = broker + ' connected — the daily access token was stored encrypted (AES-256-GCM). Run "Test connectivity" to verify.';
      if(wantsHtml) return html('Broker connected ✔', esc(okMsg));
      json(res,200,{ok:true, broker, note:okMsg});
    }catch(e){
      const msg = String(e.message||e).slice(0, 300);
      audit.record('system', 'connector.oauth.failed', conn.id + ' (' + broker + ')', '', msg);
      if(wantsHtml) return html('Broker exchange failed', esc(msg) + '<br><span class="dim">You can paste the daily token from the Brokers tab instead.</span>');
      json(res,502,{ok:false, error: msg});
    }
  });
  router.post('/api/brokers/:id/ip-verified', A, async (req,res)=>{
    brokers.setStatus(req.params.id, db.get('select status from connectors where id=?', req.params.id).status, 'VERIFIED');
    audit.record(req.user.email, 'connector.ip.verified', req.params.id, 'PENDING', 'VERIFIED (user confirms whitelisted static IP at broker console)');
    json(res,200,{ok:true});
  });
  /* ---------- live broker certification harness (v9) ----------
     POST /api/brokers/:id/certify  body: {dryRun?, confirmLive?, stepUpCap?}
     Runs the shared five-step checklist (server/lib/certify.js). A LIVE connector
     additionally requires password step-up; the live canary (place → modify 1 tick →
     cancel → broker book CANCELLED + flat) requires explicit confirmLive consent and
     also step-up on any connector — an order is about to be sent to a real broker. */
  router.post('/api/brokers/:id/certify', A, async (req,res)=>{
    const conn = db.get('select * from connectors where id=?', req.params.id);
    if(!conn) return json(res,404,{error:'no such connection'});
    const b = await readBody(req);
    const needsStepUp = conn.mode === 'LIVE' || b.confirmLive === true;
    if(needsStepUp && !auth.hasStepUp(b.stepUpCap))
      return json(res,403,{error: 'password confirmation (step-up) required to certify ' + (conn.mode === 'LIVE' ? 'a LIVE connector' : 'with a live canary order'), how:'POST /api/auth/stepup'});
    try{
      const report = await require('./lib/certify').certifyConnector(
        {db, audit, brokers, quoteOf: sym => (market.quotes && market.quotes.get && market.quotes.get(sym)) || null},
        conn.id, {dryRun: b.dryRun === true, confirmLive: b.confirmLive === true, actor: req.user.email});
      json(res,200,{ok:report.ok, report, note:report.note});
    }catch(e){
      rec('broker.certify', e, conn.id);
      json(res,502,{error:String(e.message || e).slice(0, 400)});
    }
  });
  router.post('/api/brokers/:id/angel-login', A, async (req,res)=>{
    const a = brokers.adapterFor(req.params.id);
    if(!a || !a.login) return json(res,400,{error:'adapter has no direct login'});
    try{ json(res,200, await a.login()); }catch(e){ rec('research', e); json(res,502,{error:String(e.message).slice(0,300)}); }
  });
  /* Upstox: programmatic TOTP+PIN login and OAuth code exchange (browser callback ?code=…) */
  router.post('/api/brokers/:id/upstox-login', A, async (req,res)=>{
    const a = brokers.adapterFor(req.params.id);
    if(!a || typeof a.login !== 'function' || a.label().indexOf('Upstox') === -1) return json(res,400,{error:'not an Upstox connection'});
    try{ const r = await a.login(); brokers.setStatus(req.params.id, 'ACTIVE');
      json(res,200, {...r, note:'access token valid until 3:30 AM IST — re-login daily (job can automate this)'}); }
    catch(e){ rec('research', e); json(res,502,{error:String(e.message).slice(0,300)}); }
  });
  router.post('/api/brokers/:id/upstox-auth', A, async (req,res)=>{
    const a = brokers.adapterFor(req.params.id);
    if(!a || typeof a.exchangeAuthCode !== 'function') return json(res,400,{error:'not an Upstox connection'});
    try{ const r = await a.exchangeAuthCode(String(req.body.code||''), String(req.body.redirectUri||'')); brokers.setStatus(req.params.id, 'ACTIVE');
      json(res,200,r); }
    catch(e){ rec('research', e); json(res,502,{error:String(e.message).slice(0,300)}); }
  });
  /* Zerodha: daily request_token → access_token session exchange (checksum built in the Python gateway) */
  router.post('/api/brokers/:id/zerodha-auth', A, async (req,res)=>{
    const a = brokers.adapterFor(req.params.id);
    if(!a || typeof a.exchangeRequestToken !== 'function') return json(res,400,{error:'not a Zerodha connection'});
    try{ const r = await a.exchangeRequestToken(String(req.body.requestToken||'')); brokers.setStatus(req.params.id, 'ACTIVE');
      audit.record(req.user.email, 'connector.zerodha.login', req.params.id, '', 'request_token exchanged for daily access token');
      json(res,200,r); }
    catch(e){ rec('broker:ZERODHA', e); json(res,502,{error:String(e.message).slice(0,300)}); }
  });
  /* egress IP: the exact address the broker must whitelist (2026 static-IP rule) — served from the 5-min TTL cache */
  router.get('/api/network/egress-ip', A, async (req,res)=>{
    const ip = await egressIp();
    if(ip) return json(res,200,{ip, cachedForSec: Math.max(0, Math.round((EGRESS_TTL_MS - (Date.now() - egressCache.at)) / 1000))});
    json(res,502,{error:'could not detect egress IP — check outbound internet or set it manually in the connection'});
  });
  /* Fyers: OAuth code exchange (browser callback ?code=…) — token persisted encrypted, valid for the day */
  router.post('/api/brokers/:id/fyers-auth', A, async (req,res)=>{
    const a = brokers.adapterFor(req.params.id);
    if(!a || typeof a.exchangeAuthCode !== 'function' || a.label().indexOf('FYERS') === -1) return json(res,400,{error:'not a Fyers connection'});
    try{ const r = await a.exchangeAuthCode(String(req.body.code||''), String(req.body.redirectUri||'')); brokers.setStatus(req.params.id, 'ACTIVE');
      json(res,200,r); }
    catch(e){ rec('research', e); json(res,502,{error:String(e.message).slice(0,300)}); }
  });

  /* research */
  router.post('/api/research/backtest', A, async (req,res)=>{
    const b = await readBody(req);
    let definition = b.definition;
    if(b.strategyId){
      const s = db.get('select definition from strategies where id=?', b.strategyId);
      definition = s ? JSON.parse(s.definition||'{}') : null;
    }
    if(!definition) return json(res,400,{error:'strategyId or definition required'});
    try{
      /* v9.2 broker-first history: an ACTIVE adapter's documented historical endpoint is
         tried (8 s cap, never throws) and its RAW payload handed to the engine — the
         engine parses it leniently and falls back to Yahoo when it is unusable. */
      const brokerPayload = await market.brokerRawHistory(b.symbol||'NIFTY', b.range||'2y', b.interval||'1d');
      const r = await engine.backtest({symbol:b.symbol||'NIFTY', range:b.range||'2y', interval:b.interval||'1d',
        definition, capital:b.capital||300000, costsBp:b.costsBp??6, slipBp:b.slipBp??2, lot:b.lot||1,
        ...(brokerPayload ? {brokerPayload} : {})});
      audit.record(req.user.email, 'backtest.run', b.strategyId || b.symbol, '', 'engine: ' + (r.bars_used||0) + ' bars'
        + (brokerPayload ? ' (broker-first history)' : ''));
      json(res,200,r);
    }catch(e){ rec('research', e); json(res,502,{error:String(e.message).slice(0,500), code: e.code || undefined}); }
  });
  router.post('/api/research/walkforward', A, async (req,res)=>{
    const b = await readBody(req);
    let definition = b.definition;
    if(b.strategyId){ const s = db.get('select definition from strategies where id=?', b.strategyId); definition = s? JSON.parse(s.definition||'{}') : null; }
    try{ json(res,200, await engine.post('/walkforward', {symbol:b.symbol||'NIFTY', definition, capital:b.capital||300000})); }
    catch(e){ rec('research', e); json(res,502,{error:String(e.message).slice(0,300)}); }
  });
  /* replay: the entry/exit signal stream for the chart's replay slider — same engine, closed-bar signals */
  router.post('/api/research/montecarlo', A, async (req,res)=>{
    const b = await readBody(req);
    try{ const r = await engine.post('/montecarlo', {trades: b.trades||[], capital: b.capital||300000, runs: b.runs||800});
      json(res,200,r); }
    catch(e){ rec('research', e); json(res,502,{error:String(e.message).slice(0,300)}); }
  });
  /* ---------- POST /api/backtest/robustness (v10 Task 2) ----------
     ONE call = walk-forward windows + 1000-run Monte Carlo fan chart, computed by
     the engine (ProcessPool isolation). The Research Lab passes its existing backtest
     trades so the Monte Carlo runs on exactly the trades the user is looking at;
     short histories / 0-trade strategies come back with structured diagnostics. */
  router.post('/api/backtest/robustness', A, async (req,res)=>{
    const b = await readBody(req);
    let definition = b.definition;
    if(b.strategyId){
      const s = db.get('select definition from strategies where id=?', b.strategyId);
      definition = s ? JSON.parse(s.definition||'{}') : null;
    }
    if(!definition) return json(res,400,{error:'strategyId or definition required'});
    try{
      const brokerPayload = await market.brokerRawHistory(b.symbol||'NIFTY', b.range||'2y', b.interval||'1d');
      const r = await engine.post('/robustness', {
        symbol: b.symbol||'NIFTY', range: b.range||'2y', interval: b.interval||'1d',
        definition, capital: b.capital||300000,
        windows: b.windows||4, is_ratio: b.isRatio||0.7,
        iterations: b.iterations||1000, seed: b.seed||42,
        trades: Array.isArray(b.trades)? b.trades : undefined,
        ...(brokerPayload ? {brokerPayload} : {})});
      audit.record(req.user.email, 'robustness.run', b.strategyId || b.symbol || 'NIFTY', '',
        'WF ' + ((r.walkForward||{}).windows||[]).length + ' windows (' + ((r.walkForward||{}).verdict||'—') + ') · MC ' + ((r.monteCarlo||{}).runs||0) + ' runs');
      json(res,200,r);
    }catch(e){ rec('research', e); json(res,502,{error:String(e.message||e).slice(0,400)}); }
  });
  router.post('/api/research/sweep', A, async (req,res)=>{
    const b = await readBody(req);
    let definition = b.definition;
    if(b.strategyId){
      const s = db.get('select definition from strategies where id=?', b.strategyId);
      definition = s ? JSON.parse(s.definition||'{}') : null;
    }
    if(!definition) return json(res,400,{error:'strategyId or definition required'});
    try{ const r = await engine.post('/sweep', {symbol: b.symbol||'NIFTY', range: b.range||'1y', interval: b.interval||'1d',
      definition, path: b.path||[], values: b.values||[], capital: b.capital||300000,
      costsBp: b.costsBp||6, slipBp: b.slipBp||2});
      json(res,200,r); }
    catch(e){ rec('research', e); json(res,502,{error:String(e.message).slice(0,300)}); }
  });
  router.post('/api/research/replay', A, async (req,res)=>{
    const b = await readBody(req);
    let definition = b.definition;
    if(b.strategyId){ const s = db.get('select definition from strategies where id=?', b.strategyId); definition = s? JSON.parse(s.definition||'{}') : null; }
    if(!definition) return json(res,400,{error:'strategyId or definition required'});
    try{
      const bars = await market.bars(b.symbol||'NIFTY', b.range||'1y', b.interval||'1d');
      const r = await engine.post('/replay', {bars, definition});
      audit.record(req.user.email, 'replay.run', b.strategyId || b.symbol || 'NIFTY', '', r.signals.length + ' signals over ' + bars.length + ' bars');
      json(res,200,{symbol:b.symbol||'NIFTY', interval:b.interval||'1d', bars, signals:r.signals, note:r.note});
    }catch(e){ rec('research', e); json(res,502,{error:String(e.message).slice(0,300)}); }
  });

  /* audit + alerts */
  router.get('/api/audit', A, (req,res)=>json(res,200,{records: audit.list(500)}));
  router.get('/api/audit/verify', A, (req,res)=>json(res,200, audit.verify()));
  router.get('/api/alerts', A, (req,res)=>json(res,200,{alerts: db.all('select * from alerts order by ts desc limit 100')}));
  router.post('/api/alerts/:id/read', A, (req,res)=>{ db.run('update alerts set read=1 where id=?', req.params.id); json(res,200,{ok:true}); });

  /* ---------- ops console namespace (ADMIN or OWNER only — see index.js apiGate) ----------
     Design rule: the ops console shows what ops NEEDS — system health, error aggregates,
     masked identities, connector states — and NEVER user confidential material (broker
     credentials, TOTP secrets, backup codes, password hashes, per-user order books). */
  router.get('/api/admin/overview', A, (req,res)=>{
    const today = new Date().toISOString().slice(0,10);
    const one = sql => db.get(sql).c;
    const errs = errors ? errors.counts() : {total:0, occurrences:0};
    jsonSafe(res,200,{
      now: new Date().toISOString(), marketOpen: marketOpen(), clock: istClock(),
      tradingDay: server.calendar.isTradingDay(), holiday: server.calendar.holidayName(server.calendar.istDate().date) || null,
      stack: {engine: engine.healthy, feed: market.status(), ws: hub.count(), db: 'SQLite WAL · chmod 600'},
      kill: risk.killState(),
      breakers: risk.breakersSnapshot(),
      connectors: brokers.summary().map(c=>({id:c.id, broker:c.broker, label:c.label, mode:c.mode, status:c.status, ip_status:c.ip_status, last_health:c.last_health})),
      counters: {users: one('select count(*) as c from users'), disabledUsers: one('select count(*) as c from users where disabled=1'),
        ordersToday: one(`select count(*) as c from orders where created_at >= '${today}'`),
        fillsToday: one(`select count(*) as c from orders where status='FILLED' and updated_at >= '${today}'`),
        rejectsToday: one(`select count(*) as c from orders where status='REJECTED' and updated_at >= '${today}'`),
        openPositions: one('select count(*) as c from positions where qty != 0'),
        unreadAlerts: one('select count(*) as c from alerts where read=0'),
        errors: errs},
    });
  });
  router.get('/api/admin/errors', A, (req,res)=>{
    if(!errors) return jsonSafe(res,200,{errors:[], counts:{total:0,occurrences:0}});
    const limit = Math.min(parseInt(req.query.limit||'200',10)||200, 500);
    jsonSafe(res,200,{errors: errors.list(limit, req.query.all==='1'), counts: errors.counts()});
  });
  router.post('/api/admin/errors/ack', A, async (req,res)=>{
    const b = await readBody(req);
    const r = b.clear ? (errors ? errors.clear() : {ok:true}) : (errors ? errors.ack(b.id) : {ok:true});
    audit.record(req.user.email, 'admin.errors.' + (b.clear?'cleared':'acked'), b.id||'all', '', '');
    jsonSafe(res,200,r);
  });
  router.post('/api/admin/errors/test', A, (req,res)=>{
    if(!errors) return json(res,501,{error:'error log not wired'});
    const id = errors.record('ops.test', 'synthetic error from the ops console — no action needed', 'triggered by ' + req.user.email);
    audit.record(req.user.email, 'admin.errors.test', id||'', '', 'synthetic error generated to verify the pipeline');
    jsonSafe(res,200,{ok:true, id});
  });
  router.get('/api/admin/users', A, (req,res)=>{
    const now = new Date().toISOString();
    const rows = db.all(`select id, email, name, role, mfa_enabled, disabled, created_at, last_login from users order by created_at`).map(u=>({
      id:u.id, email:maskEmail(u.email), name:u.name||'', role:u.role, mfa_enabled:u.mfa_enabled, disabled:u.disabled||0,
      created_at:u.created_at, last_login:u.last_login,
      sessions: db.get('select count(*) as c from sessions where user_id=? and expires_at > ?', u.id, now).c }));
    jsonSafe(res,200,{users:rows});
  });
  router.post('/api/admin/users/:id/:op', A, async (req,res)=>{
    const {id, op} = req.params;
    const u = db.get('select id, email, role from users where id=?', id);
    if(!u) return json(res,404,{error:'no such user'});
    const role = normalizeRole(req.user.role);
    if((op==='disable' || op==='reset-mfa') && u.role==='OWNER' && role==='ADMIN') return json(res,403,{error:'an ADMIN cannot disable the workspace OWNER or reset its MFA'});
    if(op==='disable' || op==='enable'){
      db.run('update users set disabled=? where id=?', op==='disable'?1:0, id);
      if(op==='disable') db.run('delete from sessions where user_id=?', id);   // kill live sessions immediately
      audit.record(req.user.email, 'admin.user.' + op, maskEmail(u.email), '', op==='disable'?'sessions revoked':'');
      return jsonSafe(res,200,{ok:true, disabled: op==='disable'?1:0});
    }
    if(op==='unlock'){
      const r = auth.clearLockout(u.email);
      audit.record(req.user.email, 'admin.user.unlock', maskEmail(u.email), '', JSON.stringify(r));
      return jsonSafe(res,200,{ok:true, ...r});
    }
    if(op==='reset-mfa'){
      const r = auth.resetMfa(id, req.user.email);
      return jsonSafe(res,200,r);
    }
    json(res,400,{error:'op must be disable|enable|unlock|reset-mfa'});
  });
  router.get('/api/admin/audit', A, (req,res)=>{
    const limit = Math.min(parseInt(req.query.limit||'300',10)||300, 1000);
    jsonSafe(res,200,{...audit.verify(), records: audit.list(limit)});
  });
  /* SEBI audit trail: Algo-ID lookup — resolve an exchange algo identifier (AH-DEP-XXXXXX)
     to its deployment and every audit record that references it. */
  router.get('/api/admin/algo/:algoId', A, (req,res)=>{
    const algoId = String(req.params.algoId||'').trim().toUpperCase();
    if(!/^AH-[A-Z0-9-]{3,24}$/.test(algoId)) return json(res,400,{error:'algo id looks wrong — expected the AH-… form shown on the deployment'});
    const dep = db.get('select d.id, d.algo_id, d.mode, d.state, d.capital, d.created_at, s.name as strategy_name, c.broker as broker from deployments d left join strategies s on s.id=d.strategy_id left join connectors c on c.id=d.connector_id where upper(d.algo_id)=?', algoId);
    const all = audit.list(1000);
    const metaAlgoOf = a => { try{ const m = typeof a.meta==='string'? JSON.parse(a.meta) : a.meta; return String((m&&m.algo_id)||'').toUpperCase(); }catch(e){ return ''; } };
    const records = all.filter(a => String(a.algo_id||'').toUpperCase()===algoId
      || metaAlgoOf(a)===algoId
      || String(a.subject||'').toUpperCase().includes(algoId));
    jsonSafe(res,200,{algoId, deployment: dep || null, records, recordCount: records.length});
  });
  /* perf-guard fleet status + reset (ops console: monitoring only, no trading) */
  router.get('/api/admin/perfguard', A, (req,res)=>{
    const deps = db.all('select d.id, d.algo_id, d.mode, d.state, s.name as strategy_name from deployments d left join strategies s on s.id=d.strategy_id order by d.created_at desc');
    jsonSafe(res,200,{guards: deps.map(d=>{
      const trips = perfGuard.roundTrips(d.id);
      return { id:d.id, algoId:d.algo_id, strategy:d.strategy_name, mode:d.mode, state:d.state,
        cfg: perfGuard.cfg(d.id), stats: perfGuard.stats(trips), check: perfGuard.check(d.id) };
    })});
  });
  router.post('/api/admin/perfguard/:id/reset', A, (req,res)=>{
    const d = db.get('select id, algo_id from deployments where id=?', req.params.id);
    if(!d) return json(res,404,{error:'no such deployment'});
    perfGuard.setCfg(req.params.id, {enabled:false});
    audit.record(req.user.email, 'admin.perfguard.reset', req.params.id + (d.algo_id? ' ('+d.algo_id+')':''), 'enabled', 'disabled (guard off)');
    jsonSafe(res,200,{ok:true, note:'performance guard disabled — re-arm from the trading workspace with a fresh backtest baseline'});
  });
  router.get('/api/admin/instruments', A, (req,res)=>jsonSafe(res,200,{rows: require('./lib/instrumentmaster').status(db)}));
}

module.exports = {registerRoutes, lintDefinition, pushAlert, getPublicBaseUrl, publicUrlSourceOf};
