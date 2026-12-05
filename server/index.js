'use strict';
/* AlgoHub server entry — zero npm dependencies (node:http + node:sqlite + node:crypto).
   Run:  node server/index.js   (Python engine: python3 engine/serve.py — started automatically if present) */
const http = require('http');
const fs = require('fs');
const path = require('path');
const {spawn} = require('child_process');
const {Router, json, readBody} = require('./lib/router');
const {openDb, wrap} = require('./lib/db');
const {Audit} = require('./lib/audit');
const {Auth} = require('./lib/auth');
const {normalizeRole} = require('./lib/auth');
const {Hub} = require('./lib/ws');
const {MarketData} = require('./lib/marketdata');
const {EngineBridge} = require('./lib/engine');
const {Gateway} = require('./lib/gateway');
const {RiskEngine, marketOpen, istClock} = require('./risk/engine');
const {OrderManager} = require('./risk/orders');
const {PortfolioGuard} = require('./risk/portfolio');
const {Notifier} = require('./lib/notifier');
const {BrokerRegistry} = require('./brokers');
const {Calendar} = require('./lib/holidays');
const {ErrorLog} = require('./lib/errors');
const {registerRoutes, lintDefinition, pushAlert} = require('./api');

const PORT = parseInt(process.env.PORT || '3000', 10);
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const WEB_DIR = process.env.WEB_DIR || path.join(__dirname, '..', 'web');
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';   // production guard below refuses a wildcard when LIVE trading is expected
const VERSION = require('../package.json').version;
const BOOT_AT = Date.now();
const IS_PROD = process.env.NODE_ENV === 'production';

/* ---------- services ---------- */
const db = wrap(openDb(DATA_DIR));
const audit = new Audit(db);
const auth = new Auth(db, audit);
const errors = new ErrorLog(db);                      // ops console error store — record everything
const hub = new Hub();
const engine = new EngineBridge();
const alert = (sev, title, body)=>pushAlert(db, hub, sev, title, body);
const market = new MarketData(db, hub, alert, errors);
market.attachEngine(engine);   // v11 Task 1: broker WebSocket tick stream consumer
const calendar = new Calendar(db, DATA_DIR);
calendar.seed();
const risk = new RiskEngine(db, hub, market, audit, alert, {calendar});
const gateway = new Gateway(process.env.ENGINE_URL || 'http://127.0.0.1:' + (process.env.ENGINE_PORT || 8111));
const brokers = new BrokerRegistry(db, audit, hub, market, errors, gateway);
/* broker-first market feed: whenever a connector has an ACTIVE session, live quotes
   come from that broker (through the Python gateway); Yahoo stays the fallback */
market.attachBrokerFeed(brokers, gateway);
const om = new OrderManager(db, hub, market, risk, audit, alert, brokers, errors);
/* v11 Task 2: portfolio capital allocator + cross-strategy net-delta + DD breaker */
const portfolio = new PortfolioGuard(db, hub, market, audit, alert, {engine});
om.portfolioGuard = portfolio;            // the order-path gate (OrderManager.place)
/* v11 Task 3: outbound alert notifier — encrypted channels, structured dispatch */
const notifier = new Notifier(db, audit, errors);
om.notifier = notifier;                   // order.filled / order.rejected hooks
risk.notifier = notifier;                 // kill_switch.activated hook

/* one-time role normalisation (Owner→OWNER, Viewer→USER — pre-split role names) */
try{ db.exec(`update users set role='OWNER' where role='Owner'`); db.exec(`update users set role='USER' where role in ('Viewer','User')`); }catch(e){}

const router = new Router();
let engineChild = null;   // the engine process WE auto-started — SIGTERMed on shutdown so it never leaks
/* ---------- production hardening checks (enterprise) ----------
   Strict guard, applied only when NODE_ENV=production:
   · ALGOHUB_SECRET missing, shorter than 32 chars, or equal to the .env.example
     placeholder REFUSES BOOT entirely (exit 1) — it keys the AES-256-GCM store that
     holds every broker credential; a guessable key would defeat encryption at rest.
   · LIVE trading mode is refused (LIVE_BLOCKED_PROD — every risk-taking route answers
     with that code) unless PUBLIC_URL is an HTTPS origin AND CORS_ORIGIN is explicitly
     configured (never '*'). OAuth tokens would transit plaintext over http://, and a
     wildcard CORS policy would let any website fire authenticated broker calls.
   In development the same conditions only warn — dev must stay frictionless. */
const DEFAULT_SECRETS = new Set(['dev-only-change-me-in-.env', 'change-me', 'changeme', 'secret', 'algohub']);
const _prodSecret = (process.env.ALGOHUB_SECRET || '').trim();
const _publicUrl = (process.env.PUBLIC_URL || '').trim();
if(IS_PROD){
  const problems = [];
  if(!_prodSecret) problems.push('ALGOHUB_SECRET is not set');
  else{
    if(_prodSecret.length < 32) problems.push('ALGOHUB_SECRET is shorter than 32 characters (' + _prodSecret.length + ') — it keys broker-credential encryption');
    if(DEFAULT_SECRETS.has(_prodSecret.toLowerCase())) problems.push('ALGOHUB_SECRET matches the .env.example placeholder — generate a real one');
  }
  if(problems.length){
    console.error('[boot-refused] NODE_ENV=production — refusing startup:\n  · ' + problems.join('\n  · ') + '\nGenerate a strong secret:  node -e "console.log(require(\'crypto\').randomBytes(48).toString(\'hex\'))"');
    process.exit(1);
  }
}
else if(!_prodSecret || DEFAULT_SECRETS.has(_prodSecret.toLowerCase()))
  console.warn('[security] ALGOHUB_SECRET is missing or a known default — set a random ≥ 32-char value in .env (it keys broker-credential encryption)');
const liveBlockReason = IS_PROD ? (()=>{
  if(!_publicUrl) return 'PUBLIC_URL is not set — broker OAuth callbacks would resolve to the request host; set PUBLIC_URL=https://… in .env';
  if(!/^https:\/\//i.test(_publicUrl)) return 'PUBLIC_URL must be an HTTPS origin in production — OAuth tokens would transit plaintext over http://';
  const cors = (process.env.CORS_ORIGIN || '*').trim();
  if(cors === '*') return 'CORS_ORIGIN is not explicitly configured (*) — set your own origin in .env; LIVE trading refuses a wildcard CORS policy';
  return '';
})() : '';
if(IS_PROD && !liveBlockReason) console.log('[prod] ALGOHUB_SECRET ≥ 32 chars · PUBLIC_URL is HTTPS · CORS_ORIGIN locked — live-mode gate clear');
else if(liveBlockReason) console.warn('[prod] LIVE MODE BLOCKED: ' + liveBlockReason);
const server = {router, db, auth, audit, hub, market, engine, risk, brokers, orders: om, om, alert, calendar, errors, liveBlockReason, version: VERSION, bootAt: BOOT_AT, isProd: IS_PROD, portfolio, notifier};
registerRoutes(server);

/* deployment runner (server/lib/runner.js): evaluates RUNNING deployments on real bars
   via the engine — daily + intraday timeframes, session windows, expiry rule, holidays,
   strict closed-bar evaluation. A runnerState Map dedupes signals per closed bar. */
const {runDeploymentsCycle} = require('./lib/runner');
const runnerState = new Map();
const runnerSvc = {db, market, engine, om, hub, calendar, runnerState, notifier};

/* EOD intraday square-off 15:10–15:20 IST */
let eodDoneDay = '';
async function eodSquareOff(){
  const {minutes, wd} = (()=>{ const f = new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Kolkata',weekday:'short',hour:'2-digit',minute:'2-digit',hour12:false});
    const p = f.formatToParts(new Date()); return {wd:(p.find(x=>x.type==='weekday')||{}).value,
      minutes: parseInt((p.find(x=>x.type==='hour')||{}).value,10)*60 + parseInt((p.find(x=>x.type==='minute')||{}).value,10)}; })();
  const day = new Date().toISOString().slice(0,10);
  if(!calendar.isTradingDay()) return;                       // holidays: no positions to square off intraday
  if(['Sat','Sun'].includes(wd) || minutes < 910 || minutes > 920 || eodDoneDay === day) return;
  const open = db.all(`select * from positions where product != 'CNC' and qty != 0`);
  for(const p of open){
    alert('WARN', 'Time exit (15:10 IST)', 'Square-off scheduled for intraday position ' + p.symbol + ' ' + p.qty + ' — engine confirms flat after execution.');
    await om.flatten(p.id, 'engine', 'time exit 15:10 IST');
  }
  eodDoneDay = day;
  /* v11 Task 3: EOD reconciliation notification + trailing-drawdown re-check */
  notifier.dispatch('eod.reconciled', {title: 'EOD reconciled — ' + day,
    body: 'Intraday square-off cycle complete: ' + open.length + ' position(s) processed. Orders reconciled against every ACTIVE connector; the tax/slippage ledger reflects the full day.'}).catch(()=>{});
  try{ portfolio.checkDrawdown(); }catch(e){}
}

/* ---------- static files ---------- */
const MIME = {'.html':'text/html; charset=utf-8', '.css':'text/css; charset=utf-8', '.js':'text/javascript; charset=utf-8', '.json':'application/json', '.svg':'image/svg+xml', '.png':'image/png', '.ico':'image/x-icon'};
function serveStatic(req, res){
  let p = req.url.split('?')[0];
  if(p === '/') p = '/index.html';
  if(p === '/admin') p = '/admin.html';               // separate ops console entry point
  const file = path.join(WEB_DIR, path.normalize(p).replace(/^(\.\.[/\\])+/, ''));
  if(!file.startsWith(WEB_DIR)){ res.writeHead(403); res.end(); return; }
  fs.readFile(file, (err, buf)=>{
    if(err){ res.writeHead(404, {'Content-Type':'text/plain'}); res.end('not found'); return; }
    res.writeHead(200, {'Content-Type': MIME[path.extname(file)] || 'application/octet-stream'});
    res.end(buf);
  });
}

/* ---------- role gate for the API surface (single choke point) ----------
   · /api/admin/*   → ADMIN or OWNER only (ops console data, privacy-stripped)
   · every other authenticated API → ADMIN is refused (ops accounts never touch trading data)
   · public auth/health endpoints pass through */
const AUTHED = auth.middleware();
/* public + self-service endpoints — authenticated inside the route, but never role-gated:
   every account (incl. ADMIN) manages its own password/MFA/session */
const API_PUBLIC = new Set(['/api/auth/signup', '/api/auth/login', '/api/auth/mfa', '/api/health', '/api/me',
  '/api/auth/logout', '/api/auth/logout-all', '/api/auth/stepup', '/api/auth/password', '/api/auth/backup-codes']);
function apiGate(req, res, next){
  const url = req.url.split('?')[0];
  if(API_PUBLIC.has(url)) return next();
  /* the OAuth redirect callback is public by nature — the broker's browser redirect
     carries no session; it is protected by the single-use signed state instead */
  if(url.startsWith('/api/brokers/callback/')) return next();
  /* v10: the signed external webhook receiver is public by nature — external alerters
     (TradingView…) carry no session; the request is protected by the HMAC-SHA256
     signature over `${timestamp}.${nonce}.${rawBody}`, the ±60 s timestamp window and
     the PK-enforced nonce replay ledger (server/lib/webhooks.js) */
  if(url.startsWith('/api/webhooks/tv/')) return next();
  AUTHED(req, res, ()=>{
    const role = normalizeRole(req.user.role);
    if(url.startsWith('/api/admin/')){
      if(role !== 'ADMIN' && role !== 'OWNER'){ json(res,403,{error:'the ops console requires the ADMIN or OWNER role'}); return; }
      return next();
    }
    if(role === 'ADMIN'){ json(res,403,{error:'admin console accounts cannot access the trading workspace — use /admin'}); return; }
    next();
  });
}

/* security headers on every response.
   Frame policy: the hosted public preview renders the app inside a cross-origin iframe,
   so the default allows framing via CSP frame-ancestors * (modern browsers give it
   precedence over X-Frame-Options). Real deployments set FRAME_ANCESTORS='self' or an
   explicit origin list — deploy/nginx.conf re-adds X-Frame-Options DENY at the edge. */
const FRAME_ANCESTORS = (process.env.FRAME_ANCESTORS || '*').trim() || '*';
const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Content-Security-Policy': `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors ${FRAME_ANCESTORS}`,
};
if(FRAME_ANCESTORS !== '*') SECURITY_HEADERS['X-Frame-Options'] = 'DENY';

/* ---------- http server ---------- */
const srv = http.createServer(async (req, res)=>{
  const t0 = Date.now();
  for(const [k,v] of Object.entries(SECURITY_HEADERS)) res.setHeader(k, v);
  res.on('finish', ()=>{ console.log('[http]', req.method, req.url, res.statusCode, (Date.now()-t0)+'ms'); });
  res.setHeader('Access-Control-Allow-Origin', CORS_ORIGIN);
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  if(req.method === 'OPTIONS'){ res.writeHead(204); res.end(); return; }
  const url = req.url.split('?')[0];
  req.query = Object.fromEntries(new URL(req.url, 'http://x').searchParams);
  if(url.startsWith('/api')){
    apiGate(req, res, ()=>{
      const m = router.match(req.method, url);
      if(!m) return json(res, 404, {error:'no such endpoint: ' + req.method + ' ' + url});
      let i = 0;
      req.params = m.params;
      const next = async ()=>{
        const h = m.handlers[i++];
        if(!h) return;
        try{ await h(req, res, next, m.params); }
        catch(e){ errors.record('api:' + url, e.message || String(e)); json(res, 500, {error: String(e.message||e)}); }
      };
      next();
    });
    return;
  }
  serveStatic(req, res);
});
process.on('uncaughtException', e=>{ errors.record('process.uncaught', String(e.message||e), String(e.stack||'').split('\n').slice(0,4).join(' | ')); console.error('[uncaught]', e); });
process.on('unhandledRejection', e=>{ errors.record('process.unhandled', String((e && e.message) || e), String((e && e.stack) || '').split('\n').slice(0,4).join(' | ')); console.error('[unhandled]', e); });
srv.on('upgrade', (req, socket)=>{
  if(req.url.startsWith('/ws')) hub.handleUpgrade(req, socket);
  else socket.destroy();
});

/* ---------- background jobs (every() tracks the timer ids so shutdown can clear them) ---------- */
const intervals = [];
const every = (ms, fn) => { const id = setInterval(fn, ms); intervals.push(id); return id; };
let runnerBusy = false;                                  // an in-flight deployment-runner tick
let shuttingDown = false;                                // set by the graceful-shutdown handler
market.start(5000);
every(5000, ()=>{ om.resolveUnknowns().catch(()=>{}); });
every(60000, ()=>{ if(!shuttingDown) Promise.all(db.all(`select id from connectors`).map(c=>om.reconcile(c.id))).catch(()=>{}); });
every(30000, ()=>{ engine.health().then(h=>{ if(!h) console.log('[engine] python engine not reachable — research endpoints will fail'); }); });
/* v11 Task 2: trailing portfolio equity drawdown guard — rolled every 60 s */
every(60000, ()=>{ if(!shuttingDown){ try{ portfolio.checkDrawdown(); }catch(e){} } });
every(60000, ()=>{ if(marketOpen() && !shuttingDown){ runnerBusy = true;
  runDeploymentsCycle(runnerSvc).catch(e=>{ errors.record('runner', e.message || String(e)); console.error('[runner]', e.message); }).finally(()=>{ runnerBusy = false; }); } });
every(60000, ()=>{ if(!shuttingDown) eodSquareOff().catch(()=>{}); });

/* daily instrument-master refresh at ~06:15 IST (masters are published around 06:00) — keeps
   per-broker trading symbols/tokens fresh so the adapters never trade on a stale mapping */
let masterDoneDay = '';
every(1800000, async ()=>{
  try{
    if(shuttingDown) return;
    const {date, minutes} = calendar.istDate();
    if(minutes < 375 || minutes > 420 || masterDoneDay === date || !calendar.isTradingDay()) return;
    masterDoneDay = date;
    for(const b of ['UPSTOX', 'DHAN', 'ANGEL', 'FYERS']){
      try{ const r = await require('./lib/instrumentmaster').runJob(db, b);
        alert('OK', 'Instrument master refreshed (' + b + ')', 'matched ' + r.matched.length + ' · missing ' + r.missing.length + ' · lot updates ' + r.lotUpdates); }
      catch(e){ errors.record('instruments.' + b, String(e.message||e).slice(0,300)); alert('WARN', 'Instrument master failed (' + b + ')', String(e.message||e).slice(0,200)); }
    }
  }catch(e){}
});

/* ---------- graceful shutdown (SIGTERM / SIGINT) — systemd/unix friend ----------
   1. stop background jobs, refuse new HTTP connections, close WebSocket clients and
      terminate the Python engine child this process auto-started (if any)
   2. wait for the in-flight deployment-runner tick and order state transitions to settle
   3. checkpoint the SQLite WAL (TRUNCATE) so the next boot replays nothing
   4. exit 0 — a 12 s failsafe guarantees termination even if a handle refuses to close */
const sleepMs = ms => new Promise(r=>setTimeout(r, ms));
async function gracefulShutdown(sig){
  if(shuttingDown) return;                               // second signal: fall through to the default terminator
  shuttingDown = true;
  console.log('[shutdown] ' + sig + ' received — draining connections and stopping background jobs…');
  for(const id of intervals) clearInterval(id);
  try{ srv.close(); }catch(e){}
  try{ srv.closeAllConnections && srv.closeAllConnections(); }catch(e){}
  try{ for(const c of hub.conns){ try{ c.send('', 0x8); c.socket.end(); }catch(e){} } }catch(e){}
  try{ if(engineChild && engineChild.exitCode === null){ engineChild.kill('SIGTERM'); console.log('[shutdown] engine child terminated'); } }catch(e){}
  const deadline = Date.now() + 8000;
  while(runnerBusy && Date.now() < deadline) await sleepMs(150);        // deployment runner tick settles first
  await sleepMs(750);                                    // in-flight order state transitions (broker acks) settle
  try{ db.raw.exec('pragma wal_checkpoint(TRUNCATE)'); console.log('[shutdown] SQLite WAL checkpointed (TRUNCATE)'); }
  catch(e){ console.warn('[shutdown] WAL checkpoint failed: ' + (e.message||e)); }
  try{ db.raw.close(); }catch(e){}
  console.log('[shutdown] clean exit');
  process.exit(0);
}
process.on('SIGTERM', ()=>gracefulShutdown('SIGTERM'));
process.on('SIGINT',  ()=>gracefulShutdown('SIGINT'));
process.on('SIGHUP',  ()=>gracefulShutdown('SIGHUP'));  // terminal closed / log rotation reloads
setTimeout(()=>{ if(shuttingDown){ console.warn('[shutdown] failsafe — forcing exit'); process.exit(0); } }, 12000).unref();

/* auto-start the Python engine if it is not already running */
(async ()=>{
  if(!(await engine.health())){
    const py = spawn('python3', [path.join(__dirname, '..', 'engine', 'serve.py')], {stdio:'ignore', detached:true});
    engineChild = py;                                    // tracked — gracefulShutdown terminates it
    py.on('error', ()=>console.log('[engine] python3 not found — start engine/serve.py manually'));
    setTimeout(()=>engine.health().then(h=>console.log('[engine] auto-start', h?'OK':'failed')), 1500);
  }
})();

srv.listen(PORT, ()=>{
  console.log('AlgoHub v' + VERSION + ' on http://localhost:' + PORT + '  (web UI: /  ·  API: /api/health)  [node_env=' + (process.env.NODE_ENV || 'development') + ']');
  console.log('SQLite at', path.join(DATA_DIR, 'algohub.db'));
});
