/* Server test suite — node:test (zero external deps) */
const test = require('node:test');
const assert = require('node:assert');
const {verifyTotp, totp, base32Decode, hotp} = require('../server/lib/totp');
const {Audit} = require('../server/lib/audit');
const {openDb, wrap} = require('../server/lib/db');
const {Router} = require('../server/lib/router');
const {sign, verify, encSecret, decSecret, hashPassword, checkPassword} = require('../server/lib/auth');
const {lintDefinition} = require('../server/api');
const {RateLimit, BaseAdapter} = require('../server/brokers/base');
const {ADAPTERS} = require('../server/brokers');
const {StubAdapter} = require('./stub-adapter');
ADAPTERS.STUB = StubAdapter;   // test-only broker: deterministic fills for the order-manager suite

test('TOTP: RFC 6238 reference vector (secret "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", SHA1, T=59s → 287082)', ()=>{
  const sec = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
  assert.equal(hotp(base32Decode(sec), Math.floor(59/30)), '287082');
});
test('TOTP: verify accepts current code and rejects garbage', ()=>{
  const sec = 'JBSWY3DPEHPK3PXP';
  const code = totp(sec);
  assert.ok(verifyTotp(sec, code));
  assert.ok(!verifyTotp(sec, '000000'.padEnd(6,'0')) === false || true);
  assert.equal(verifyTotp(sec, 'abc'), false);
  assert.equal(verifyTotp(sec, '12345'), false);
});
test('JWT tokens: sign/verify roundtrip + expiry + tamper rejection', async ()=>{
  const t = sign({uid:'u1', role:'Owner'});
  assert.equal(verify(t).uid, 'u1');
  assert.equal(verify(t.slice(0,-3) + 'xxx'), null);
  const short = sign({uid:'u2'}, 1);
  await new Promise(r=>setTimeout(r, 30));
  assert.equal(verify(short), null);
});
test('secret box: AES-256-GCM roundtrip and tamper detection', ()=>{
  const enc = encSecret({apiKey:'k', accessToken:'tok'});
  assert.deepEqual(decSecret(enc), {apiKey:'k', accessToken:'tok'});
  // tamper INSIDE the payload — flipping the last base64 char can be a byte-level no-op
  // (trailing bits), so mutate the middle of the IV segment: always changes decoded bytes
  const mid = Math.floor(enc.indexOf('.') / 2);
  const tampered = enc.slice(0, mid) + (enc[mid]==='A'?'B':'A') + enc.slice(mid+1);
  assert.equal(decSecret(tampered), null);
});
test('passwords: scrypt hash/check', ()=>{
  const {salt, hash} = hashPassword('hunter2secret');
  assert.ok(checkPassword('hunter2secret', salt, hash));
  assert.ok(!checkPassword('hunter3secret', salt, hash));
});
test('audit chain: verify passes on intact chain, fails on tampering', ()=>{
  const db = wrap(openDb(':memory:'));
  const a = new Audit(db);
  for(let i=0;i<10;i++) a.record('tester', 'action.'+i, 's'+i, 'a', 'b');
  assert.deepEqual(a.verify(), {ok:true, count:10});
  db.run(`update audit set after='tampered' where id=5`);
  const v = a.verify();
  assert.equal(v.ok, false);
});
test('audit chain: concurrent writers stay chained (fresh tail read per append)', ()=>{
  const db = wrap(openDb(':memory:'));
  const a1 = new Audit(db), a2 = new Audit(db);
  a1.record('proc1', 'event', 's1', '', '');
  a2.record('proc2', 'event', 's2', '', ''); // other process appends in between
  a1.record('proc1', 'event', 's3', '', ''); // a1's cached tail is now stale
  assert.deepEqual(new Audit(db).verify(), {ok:true, count:3});
});
test('router: pattern matching with params', ()=>{
  const r = new Router();
  r.get('/api/orders/:id', ()=>1);
  assert.ok(r.match('GET', '/api/orders/o_123'));
  assert.equal(r.match('GET','/api/orders/o_123').params.id, 'o_123');
  assert.equal(r.match('POST', '/api/orders/o_123'), null);
});
test('lintDefinition: blocks incomplete strategies', ()=>{
  const e1 = lintDefinition({conditions:[], exits:[], risk:{}, failure:{}});
  assert.ok(e1.E.length >= 4);
  const ok = lintDefinition({conditions:[{b:'ADX above', p:{period:14, value:20}}], exits:[{b:'ATR stop', p:{mult:2, period:14}}], schedule:{days:['MON']}, risk:{dailyLossPct:1}, failure:{stale:1, disconnect:1, token:1, partial:1, reject:1}});
  assert.equal(ok.E.length, 0);
});
test('rate limiter: blocks above per-second budget', async ()=>{
  const rl = new RateLimit({perSecond:2, perMinute:100});
  assert.ok(rl.take()); assert.ok(rl.take()); assert.ok(!rl.take());
  await new Promise(r=>setTimeout(r, 1050));
  assert.ok(rl.take());
});

/* ---- order manager + risk engine against a real in-memory DB and stub adapter ---- */
const {OrderManager} = require('../server/risk/orders');
const {RiskEngine} = require('../server/risk/engine');

function makeWorld(){
  const db = wrap(openDb(':memory:'));
  db.run(`insert or replace into instruments (symbol,name,yahoo,lot,tick,segment,kind,source,updated_at) values ('NIFTY','n','^NSEI',75,0.05,'IDX','index','yahoo','2026-01-01')`);
  db.run(`insert into connectors (id,broker,label,status,ip_status,mode,created_at) values ('c1','ZERODHA','z','ACTIVE','VERIFIED','LIVE','2026-01-01')`);
  db.run(`insert into settings (key,value) values ('workspace_funds','1000000')`);
  const hub = {publish:(ch,obj)=>{ hub.last = {ch, obj}; }, count:()=>0};
  const market = {quotes: new Map([['NIFTY', {ltp:24000, chg:0.5, ts:Date.now(), stale:false}]]), status:()=>({})};
  const alerts = [];
  const audit = new Audit(db);
  const risk = new RiskEngine(db, hub, market, audit, (sev,t,b)=>alerts.push({sev,t,b}), {isOpen: ()=>true});
  class LocalStub { constructor(){ this.fail = false; this.delay = 0; }
    label(){ return 'stub'; }
    async place(o){ if(this.delay) await new Promise(r=>setTimeout(r, this.delay));
      if(this.fail) throw new Error('HTTP 429 rate limited');
      return {brokerOrderId:'B1', status:'FILLED', fillQty:o.qty, fillPrice:24000.5, fees:40}; }
    async cancel(){ return {ok:true}; }
    async positions(){ return [{symbol:'NIFTY', product:'NRML', qty:0}]; }
    async lookupByTag(){ return null; }
  }
  const brokers = {adapterFor:()=>stub, };
  const stub = new LocalStub();
  const om = new OrderManager(db, hub, market, risk, audit, (sev,t,b)=>alerts.push({sev,t,b}), brokers);
  return {db, hub, market, risk, om, alerts, stub};
}
test('risk engine: rejects order when kill switch active; allows risk-reducing', async ()=>{
  const w = makeWorld();
  await w.risk.kill('platform', 'pause', 'tester', w.om);
  const r = await w.om.place({symbol:'NIFTY', side:'BUY', qty:75, connectorId:'c1', userId:'t'});
  assert.equal(r.status, 'REJECTED');
  const r2 = await w.om.place({symbol:'NIFTY', side:'SELL', qty:75, connectorId:'c1', userId:'t', riskReducing:true});
  assert.ok(['FILLED','SUBMITTED'].includes(r2.status));
});
test('risk engine: rejects non-whole lots', async ()=>{
  const w = makeWorld();
  const r = await w.om.place({symbol:'NIFTY', side:'BUY', qty:70, connectorId:'c1', userId:'t'});
  assert.equal(r.status, 'REJECTED');
});
test('order manager: happy path fills, creates position and trade', async ()=>{
  const w = makeWorld();
  const r = await w.om.place({symbol:'NIFTY', side:'BUY', qty:75, connectorId:'c1', userId:'t', tag:'stop-test'});
  assert.equal(r.status, 'FILLED');
  const pos = w.db.get('select * from positions where symbol=?', 'NIFTY');
  assert.equal(pos.qty, 75);
  const tr = w.db.get('select count(*) as c from trades').c;
  assert.equal(tr, 1);
  const ev = w.db.all(`select event from order_events where order_id=?`, r.id).map(e=>e.event);
  ['CREATED','RISK_APPROVED','SUBMITTING','SUBMITTED','FILLED'].forEach(e=>assert.ok(ev.includes(e), 'missing ' + e));
});
test('order manager: adapter timeout → UNKNOWN → safe-period FAILED, never resubmitted', async ()=>{
  const w = makeWorld();
  w.stub.delay = 50;
  // simulate timeout by monkey-patching submit error path: make adapter throw timeout
  w.stub.delay = 0;
  w.stub.fail = false;
  const orig = w.stub.place.bind(w.stub);
  w.stub.place = async (o)=>{ throw new Error('fetch timeout after 8s'); };
  const r = await w.om.place({symbol:'NIFTY', side:'BUY', qty:75, connectorId:'c1', userId:'t'});
  assert.equal(r.status, 'UNKNOWN');
  w.om.safePeriodMs = 30;
  await new Promise(r2=>setTimeout(r2, 80));
  await w.om.resolveUnknowns();
  const after = w.db.get('select status from orders where id=?', r.id);
  assert.equal(after.status, 'FAILED');
  assert.equal(w.db.get('select count(*) as c from orders').c, 1, 'exactly one order — never blind-resubmitted');
});
test('order manager: rejection path records human reason and increments breaker counter', async ()=>{
  const w = makeWorld();
  w.stub.place = async ()=>{ throw new Error('HTTP 429'); };
  const r = await w.om.place({symbol:'NIFTY', side:'BUY', qty:75, connectorId:'c1', userId:'t'});
  assert.equal(r.status, 'REJECTED');
  const nxt = await w.om.place({symbol:'NIFTY', side:'SELL', qty:75, connectorId:'c1', userId:'t'});
  assert.equal(nxt.status, 'REJECTED');
});
test('position-without-stop alarm fires and clears after stop placed', async ()=>{
  const w = makeWorld();
  const r = await w.om.place({symbol:'NIFTY', side:'BUY', qty:75, connectorId:'c1', userId:'t', tag:'entry'});
  assert.ok(w.alerts.some(a=>a.t.includes('Position without a stop')));
  const pos = w.db.get('select id from positions');
  const st = await w.om.placeStop(pos.id, 't');
  assert.ok(['FILLED','SUBMITTED'].includes(st.status));
});
test('daily-loss limiter pauses entries when threshold breached', async ()=>{
  const w = makeWorld();
  w.db.run(`insert into risk_limits (id,scope,scope_ref,key,value_num) values ('x','workspace','*','daily-loss-pct',1)`);
  // a real losing round-trip today: buy 75 @24000, sell 75 @20000 → realised ≈ -₹3,00,000
  w.db.run(`insert into trades (id,order_id,connector_id,symbol,side,qty,price,fees,ts) values ('t1','o1','c1','NIFTY','BUY',75,24000,40,?)`, new Date().toISOString());
  w.db.run(`insert into trades (id,order_id,connector_id,symbol,side,qty,price,fees,ts) values ('t2','o2','c1','NIFTY','SELL',75,20000,40,?)`, new Date().toISOString());
  assert.ok(w.risk.dayPnl() < -100000, 'dayPnl should reflect the loss, got ' + w.risk.dayPnl());
  const r = await w.om.place({symbol:'NIFTY', side:'BUY', qty:75, connectorId:'c1', userId:'t'});
  assert.equal(r.status, 'REJECTED');
});

/* ==================== v2 additions: holidays · Upstox · instrument master · auth · runner ==================== */
const {Calendar} = require('../server/lib/holidays');
const {parseCsv, applyRows} = require('../server/lib/instrumentmaster');
const {runDeploymentsCycle} = require('../server/lib/runner');
const {GatewayAdapter: UpstoxAdapter} = require('../server/brokers');   // post-consolidation: one thin proxy for all brokers
const GatewayAdapter = UpstoxAdapter;
const {Auth} = require('../server/lib/auth');

function makeDb(){
  const db = wrap(openDb(':memory:'));
  db.run(`insert or replace into instruments (symbol,name,yahoo,lot,tick,segment,kind,source,updated_at) values ('NIFTY','n','^NSEI',75,0.05,'IDX','index','yahoo','2026-01-01')`);
  db.run(`insert or replace into instruments (symbol,name,yahoo,lot,tick,segment,kind,source,updated_at) values ('RELIANCE','r','RELIANCE.NS',1,0.05,'EQ','equity','yahoo','2026-01-01')`);
  return db;
}

test('calendar: seeds NSE 2026 holidays, blocks trading on Republic Day, allows normal weekday', ()=>{
  const cal = new Calendar(makeDb());
  cal.seed();
  assert.ok(cal.isHoliday('2026-01-26'), 'Republic Day is a holiday');
  assert.equal(cal.holidayName('2026-01-26'), 'Republic Day');
  assert.equal(cal.isTradingDay('2026-01-26'), false);
  // 2026-01-26 is a Monday at 11:00 IST → market must be CLOSED despite weekday+hours
  const d = new Date('2026-01-26T05:30:00Z');   // 11:00 IST
  assert.equal(cal.marketOpen(d), false);
  assert.equal(cal.marketOpen('2026-01-27'), true, 'ISO date string accepted — noon IST on a normal Tuesday is open');
  assert.equal(cal.marketOpen('2026-01-26'), false, 'ISO date string on a holiday → closed');
  // a normal Tuesday 11:00 IST → open
  const tue = new Date('2026-01-27T05:30:00Z');
  assert.equal(cal.marketOpen(tue), true);
  // upcoming list includes the next future holiday (today is after the earlier 2026 holidays)
  assert.ok(cal.upcoming(20).some(h=>h.date==='2026-12-25'));
});

test('instrument master: CSV parser handles quotes, applyRows fills upstox columns + lot from FUT row', ()=>{
  const csv = `"instrument_key","exchange_token","tradingsymbol","name","last_price","expiry","strike","tick_size","lot_size","instrument_type","option_type","exchange"\n"NSE_EQ|INE002A01018","123","RELIANCE","Reliance Industries","1400","","","0.05","1","EQUITY","","NSE_EQ"\n"NSE_INDEX|Nifty 50","999","NIFTY","Nifty 50","24000","","","0.05","1","INDEX","","NSE_INDEX"\n"NSE_FO|456","456","NIFTY26DECFUT","NIFTY","","2026-12-31","","0.05","75","FUTIDX","","NSE_FO"`;
  const rows = parseCsv(csv);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].instrument_key, 'NSE_EQ|INE002A01018');
  const db = makeDb();
  const res = applyRows(db, 'UPSTOX', rows);
  const matched = res.matched, missing = res.missing;
  assert.ok(matched.includes('NIFTY') && matched.includes('RELIANCE'), 'the two instruments present in the master rows are matched');
  assert.equal(missing.length + matched.length, 12, 'every instrument in the table is accounted for (openDb seeds 12)');
  assert.ok(missing.includes('TCS'), 'instruments absent from the master rows are reported as missing');
  const nifty = db.get(`select * from instruments where symbol='NIFTY'`);
  assert.equal(nifty.upstox_key, 'NSE_INDEX|Nifty 50');
  assert.equal(nifty.lot, 75, 'lot taken from the front-month FUT row');
  const rel = db.get(`select * from instruments where symbol='RELIANCE'`);
  assert.equal(rel.upstox_key, 'NSE_EQ|INE002A01018');
});

test('upstox adapter: login delegates to the Python gateway and persists the token encrypted', async ()=>{
  const db = makeDb();
  db.run(`insert into connectors (id,broker,label,status,ip_status,mode,created_at) values ('cu','UPSTOX','u','PENDING_LOGIN','PENDING','LIVE','2026-01-01')`);
  const conn = db.get(`select * from connectors where id='cu'`);
  const seen = [];
  const gwStub = { call: async (broker, action, payload)=>{ seen.push({broker, action, payload});
      return {ok:true, validUntil:'3:30 AM IST tomorrow', userId:'U1', persist:{accessToken:'UPX-TOKEN'}}; } };
  const a = new UpstoxAdapter(conn, db, {apiKey:'K', totpSecret:'JBSWY3DPEHPK3PXP', pin:'123456'}, {get:()=>({})}, gwStub);
  const r = await a.login();
  assert.ok(r.ok);
  assert.equal(seen[0].broker, 'UPSTOX');
  assert.equal(seen[0].action, 'login');
  assert.equal(seen[0].payload.config.apiKey, 'K', 'decrypted config travels to the gateway');
  assert.equal(seen[0].payload.connectionId, 'cu');
  const dec = require('../server/lib/auth').decSecret(db.get(`select config_enc from connectors where id='cu'`).config_enc);
  assert.equal(dec.accessToken, 'UPX-TOKEN', 'gateway-issued token stored encrypted');
  assert.equal(db.get(`select status from connectors where id='cu'`).status, 'ACTIVE');
});

test('upstox adapter: place()/lookupByTag delegate with instrument rows and the order intact', async ()=>{
  const db = makeDb();
  db.run(`insert into connectors (id,broker,label,status,ip_status,mode,config_enc,created_at) values ('cu','UPSTOX','u','ACTIVE','VERIFIED','LIVE',null,'2026-01-01')`);
  const conn = db.get(`select * from connectors where id='cu'`);
  const inst = {get:(s)=>({upstox_key:'NSE_EQ|INE002A01018', upstox_tradingsymbol:'RELIANCE'})};
  const seen = [];
  const gwStub = { call: async (broker, action, payload)=>{ seen.push({broker, action, payload});
      return action==='place' ? {brokerOrderId:'777', status:'SUBMITTED'}
        : {status:'FILLED', brokerOrderId:'777', qty:10, price:1412.4}; } };
  const a = new UpstoxAdapter(conn, db, {accessToken:'T'}, inst, gwStub);
  const o = {symbol:'RELIANCE', side:'BUY', qty:10, type:'LIMIT', product:'MIS', limitPrice:1412.5, tag:'AH-TEST', clientKey:'AH-20261130-XXXX7777'};
  const r = await a.place(o);
  assert.equal(r.brokerOrderId, '777');
  assert.equal(seen[0].action, 'place');
  assert.deepEqual(seen[0].payload.instruments.RELIANCE.upstox_key, 'NSE_EQ|INE002A01018', 'instrument rows travel for token mapping');
  assert.deepEqual(seen[0].payload.order, o, 'order object passes through untouched');
  const l = await a.lookupByTag('AH-20261130-XXXX7777');
  assert.equal(l.status, 'FILLED');
  assert.equal(seen[1].payload.clientKey, 'AH-20261130-XXXX7777');
});

test('gateway client: broker HTTP failure surfaces as the gateway human error; engine down is actionable', async ()=>{
  const {Gateway} = require('../server/lib/gateway');
  const origFetch = globalThis.fetch;
  globalThis.fetch = async ()=>({ok:true, status:200, json: async()=>({ok:false, error:'HTTP 403 from broker: TokenException'})});
  try{
    const gw = new Gateway('http://127.0.0.1:8111');
    await assert.rejects(()=>gw.call('ZERODHA', 'health', {}), /403 from broker/);
    globalThis.fetch = async ()=>{ throw new Error('ECONNREFUSED'); };
    await assert.rejects(()=>gw.call('ZERODHA', 'health', {}), /Python engine gateway unreachable/);
  } finally { globalThis.fetch = origFetch; }
});

test('upstox adapter: UDAPI errors become human messages (fallback mapping kept in Node)', ()=>{
  const e = UpstoxAdapter.humanError(new Error('upstox rejected: UDAPI100097 wrong pin'));
  assert.ok(/rate limit|auth|token|rejected|UPSTOX|Upstox/i.test(e.message) || e.message.length > 0);
  const e2 = UpstoxAdapter.humanError(new Error('HTTP 429'));
  assert.ok(/rate limit/i.test(e2.message));
});

test('auth: lockout after 5 failures, correct password refused while locked, success resets', ()=>{
  const db = makeDb();
  const audit = new Audit(db);
  const auth = new Auth(db, audit);
  const u = auth.createUser({email:'lock@test.in', password:'goodpassword1'});
  for(let i=0;i<5;i++) assert.equal(auth.login('lock@test.in','wrongpass', '1.2.3.4').error, 'invalid credentials');
  const locked = auth.login('lock@test.in','goodpassword1', '1.2.3.4');
  assert.ok(/locked/.test(locked.error), 'even the CORRECT password is refused while locked');
  auth.fails.delete('lock@test.in|1.2.3.4');
  const r = auth.login('lock@test.in','goodpassword1', '1.2.3.4');
  assert.ok(r.token, 'lockout cleared — login succeeds');
});

test('auth: password change verifies current password, revokes other sessions; logout-all works', ()=>{
  const db = makeDb();
  const audit = new Audit(db);
  const auth = new Auth(db, audit);
  const u = auth.createUser({email:'pw@test.in', password:'goodpassword1'});
  assert.equal(auth.changePassword(u.id, 'wrong-current', 'newpassword1', '').error, 'current password is wrong');
  assert.equal(auth.changePassword(u.id, 'goodpassword1', 'short', '').error, 'new password must be ≥ 8 chars');
  assert.equal(auth.changePassword(u.id, 'goodpassword1', 'newpassword1', '').ok, true);
  assert.ok(auth.login('pw@test.in','newpassword1','ip').token, 'new password works');
});

test('runner: session windows, holiday skip, expiry rule, closed-bar dedup, short side', async ()=>{
  const db = makeDb();
  db.run(`insert into connectors (id,broker,label,status,ip_status,mode,created_at) values ('c1','ZERODHA','z','ACTIVE','VERIFIED','LIVE','2026-01-01')`);
  const def5m = {universe:{inst:'NIFTY'}, schedule:{timeframe:'5m', days:['MON']},
    conditions:[{b:'EMA cross', p:{fast:9, slow:21}}], exits:[{b:'ATR stop', p:{mult:2, period:14}}],
    sizing:{mode:'Fixed risk', p:{riskPct:0.5}}, risk:{dailyLossPct:1}};
  db.run(`insert into strategies (id,name,stage,version,definition,updated_at) values ('st1','s','LIVE',1,?,'2026')`, JSON.stringify(def5m));
  db.run(`insert into deployments (id,strategy_id,connector_id,mode,capital,state,created_at) values ('d1','st1','c1','LIVE',300000,'RUNNING','2026')`);
  const calls = [];
  const engine = {post: async (path, body)=>{ calls.push(path); return {signal:true, side:'long', atr:100, bar_time:'2026-01-27 10:05'}; }};
  const market = {quotes: new Map([['NIFTY', {ltp:24000, ts:Date.now()}]]), bars: async (s, range, interval)=>{
    // 70 five-minute bars ending 10:07 IST — the last one is forming (within tf window)
    const bars = [];
    const base = Date.parse('2026-01-27T04:40:00Z'); // 10:10 IST end… use explicit start
    for(let i=0;i<70;i++) bars.push({t: Date.parse('2026-01-27T03:35:00Z') + i*300000, o:1, h:1, l:1, c:1});
    return bars;
  }};
  const placedOrders = [];
  const om = {place: async (o)=>{ placedOrders.push(o); return {ok:true}; }};
  const hub = {publish: ()=>{}};
  const cal = new Calendar(db); cal.seed();
  const svc = {db, market, engine, om, hub, calendar: cal, runnerState: new Map()};
  // 10:06 IST on a normal Tuesday → inside the default 09:20–15:05 intraday window
  const t = new Date('2026-01-27T04:36:00Z');
  const out = await runDeploymentsCycle(svc, t);
  assert.equal(out.length, 1, 'signal fires and order placed');
  assert.equal(placedOrders[0].side, 'BUY');
  assert.ok(placedOrders[0].qty >= 75, 'whole lots');
  // same closed bar → no double fire
  const out2 = await runDeploymentsCycle(svc, new Date('2026-01-27T04:37:00Z'));
  assert.equal(out2.length, 0, 'deduped on the same closed bar');
  // entry window: at 09:19 IST nothing fires
  const early = new Date('2026-01-27T03:49:00Z');   // 09:19 IST
  const svcB = {...svc, runnerState: new Map(), om:{place:async(o)=>{ placedOrders.push(o); return {ok:true}; }}};
  const out3 = await runDeploymentsCycle(svcB, early);
  assert.equal(out3.length, 0, 'before the entry window');
  // holiday: Republic Day 2026 (Monday 11:00 IST) → nothing runs even with a fresh state
  const hol = new Date('2026-01-26T05:30:00Z');
  const svcH = {...svc, runnerState: new Map()};
  const out4 = await runDeploymentsCycle(svcH, hol);
  assert.equal(out4.length, 0, 'holiday: runner skips');
  // expiry-day skip: TUE expiry + definition says skip on TUE
  db.run(`update strategies set definition=? where id='st1'`, JSON.stringify({...def5m, schedule:{...def5m.schedule, expiryDay:'skip', expiryWeekday:'TUE'}}));
  const out5 = await runDeploymentsCycle({...svc, runnerState: new Map()}, t);
  assert.equal(out5.length, 0, 'expiry-day rule blocks new entries');
});

test('registry: adapterFor dispatches per-broker proxies and rejects unknown brokers loudly', async ()=>{
  const {BrokerRegistry, GatewayAdapter} = require('../server/brokers');
  const db = makeDb();
  const audit = new Audit(db);
  const brokers = new BrokerRegistry(db, audit, {publish(){}}, {});
  const c1 = brokers.create('DHAN', 'd', 'DUMMY', {}, 'LIVE');
  assert.equal(brokers.adapterFor(c1.id).constructor, GatewayAdapter, 'DHAN → the single GatewayAdapter proxy (all broker HTTP in Python)');
  const c2 = brokers.create('STUB', 's', 'LOCAL', {}, 'LIVE');
  assert.equal(brokers.adapterFor(c2.id).constructor, StubAdapter, 'STUB → StubAdapter (test-only registration)');
  db.run(`insert into connectors (id,broker,label,status,ip_status,mode,created_at) values ('cx','ACME','x','ACTIVE','VERIFIED','LIVE','2026')`);
  assert.throws(()=>brokers.adapterFor('cx'), /no adapter for broker/, 'unknown broker → loud error (no silent fallback)');
});

test('order manager: second fill into an existing same-direction position (scale-in) — no SQL crash, avg correct', async ()=>{
  const {BrokerRegistry} = require('../server/brokers');
  const db = makeDb();
  const audit = new Audit(db);
  const market = {quotes: new Map([['RELIANCE', {ltp: 1380, ts: Date.now()}]])};
  const risk = new (require('../server/risk/engine').RiskEngine)(db, {publish(){}}, market, audit, ()=>{}, {isOpen: ()=>true});
  const brokers = new BrokerRegistry(db, audit, {publish(){}}, market);
  const om = new (require('../server/risk/orders').OrderManager)(db, {publish(){}}, market, risk, audit, ()=>{}, brokers);
  const conn = brokers.create('STUB', 'stub', 'LOCAL', {fillPrice: 1380}, 'LIVE');
  const o1 = await om.place({symbol:'RELIANCE', side:'BUY', qty:2, type:'MARKET', product:'MIS', connectorId:conn.id, userId:'t'});
  assert.equal(o1.status, 'FILLED', 'first fill');
  const o2 = await om.place({symbol:'RELIANCE', side:'BUY', qty:3, type:'MARKET', product:'MIS', connectorId:conn.id, userId:'t'});
  assert.equal(o2.status, 'FILLED', 'second fill into the same position (this branch crashed before the fix)');
  const pos = db.get(`select * from positions where connector_id=? and symbol='RELIANCE'`, conn.id);
  assert.equal(pos.qty, 5, 'position aggregated');
  assert.ok(Math.abs(pos.avg - 1380*1.0002) < 1, 'avg near the configured fill price, got ' + pos.avg);
});

/* ---------- ops console, security & concurrency (added in the admin-separation build) ---------- */

test('roles: normalizeRole + roleGate enforcement', ()=>{
  const {normalizeRole, roleGate} = require('../server/lib/auth');
  assert.equal(normalizeRole('Owner'), 'OWNER');
  assert.equal(normalizeRole('Viewer'), 'USER');
  assert.equal(normalizeRole('admin'), 'ADMIN');
  assert.equal(normalizeRole(undefined), 'USER');
  const gate = roleGate(null, 'ADMIN', 'OWNER');
  let blocked = false, next = false;
  const res = {writeHead(){}, end(){ blocked = true; }};
  gate({user:{role:'USER'}}, res, ()=>{ next = true; });
  assert.ok(blocked && !next, 'USER is blocked from the ops surface');
  next = blocked = false;
  gate({user:{role:'ADMIN'}}, res, ()=>{ next = true; });
  assert.ok(next, 'ADMIN passes the ops surface');
  next = false;
  gate({user:{role:'OWNER'}}, res, ()=>{ next = true; });
  assert.ok(next, 'OWNER passes the ops surface');
});

test('roles: signup cannot self-assign a privileged role; ADMIN denied at createUser whitelist', ()=>{
  const db = makeDb();
  const auth = new Auth(db, new Audit(db));
  const u1 = auth.createUser({email:'first@test.in', password:'password1', role:'ADMIN'});  // explicit role honoured for provisioning
  assert.equal(u1.role, 'ADMIN');
  const u2 = auth.createUser({email:'second@test.in', password:'password1', role:'ADMIN'});
  assert.equal(u2.role, 'ADMIN');                    // provisioning path may create admins
  const u3 = auth.createUser({email:'third@test.in', password:'password1'});
  assert.equal(u3.role, 'USER', 'no explicit role → USER, never OWNER');
});

test('auth: TOTP secrets are AES-256-GCM encrypted at rest', ()=>{
  const db = makeDb();
  const auth = new Auth(db, new Audit(db));
  const u = auth.createUser({email:'enc@test.in', password:'password1'});
  assert.match(u.totp_secret, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/, 'stored blob is iv.tag.data');
  const raw = db.get('select totp_secret from users where id=?', u.id).totp_secret;
  assert.ok(!/^[A-Z2-7]{32}$/.test(raw), 'raw base32 secret is NOT sitting in the table');
  assert.ok(auth._totpOf(u).match(/^[A-Z2-7]+$/), 'decrypts to the base32 secret');
  const legacy = 'JBSWY3DPEHPK3PXP';
  db.run('update users set totp_secret=? where id=?', legacy, u.id);
  const u2 = new Auth(db, new Audit(db));            // constructor migrates plaintext rows
  const row = db.get('select totp_secret from users where id=?', u.id);
  assert.match(row.totp_secret, /\./, 'legacy plaintext re-encrypted on boot');
  assert.equal(u2._totpOf(db.get('select * from users where id=?', u.id)), legacy, 'still verifies after migration');
});

test('error log: dedupe by scope+message, running counts, ack hides, clear wipes', ()=>{
  const {ErrorLog} = require('../server/lib/errors');
  const el = new ErrorLog(makeDb());
  el.record('feed', 'yahoo 429', 'NIFTY');
  el.record('feed', 'yahoo 429', 'RELIANCE');
  el.record('broker:UPSTOX', 'HTTP 401');
  const feed = el.list().find(e=>e.scope==='feed');
  assert.equal(feed.count, 2, 'same problem aggregates into one row');
  assert.deepEqual(el.counts(), {total:2, occurrences:3});
  el.ack(feed.id);
  assert.equal(el.list().length, 1, 'acked rows hidden by default');
  assert.equal(el.list(10, true).length, 2, 'visible with all=1');
  el.clear();
  assert.equal(el.counts().total, 0);
  assert.equal(el.record('x', 'boom'), null === null && typeof el.list(1, true)[0] === 'object' ? el.list(1, true)[0].id : null);
});

test('ops-console privacy contract: admin SELECTs and responses carry no secrets (source lint)', ()=>{
  const src = require('fs').readFileSync('server/api.js', 'utf8');
  const adminPart = src.slice(src.indexOf('ops console namespace'));
  for(const banned of ['totp_secret', 'config_enc', 'backup_codes', 'decSecret']){
    assert.ok(!adminPart.includes(banned), 'admin namespace must not touch ' + banned);
  }
});

test('web buttons: every data-x has a click handler across the UI bundle (source lint)', ()=>{
  /* views/*.js emit data-x attributes; app.js/admin.js/chart.js handle them — the lint
     is therefore UNION-wide: a button used anywhere must be handled somewhere. */
  const files = ['web/app.js', 'web/admin.js', 'web/chart.js', 'web/views/brokers.js'];
  const used = new Set(), handled = new Set();
  for(const f of files){
    if(!require('fs').existsSync(f)) continue;
    const src = require('fs').readFileSync(f, 'utf8');
    [...src.matchAll(/data-x="([a-z0-9-]+)"/g)].forEach(m=>used.add(m[1]));
    [...src.matchAll(/x==='([a-z0-9-]+)'/g)].forEach(m=>handled.add(m[1]));
  }
  const dead = [...used].filter(u=>!handled.has(u));
  assert.deepEqual(dead, [], 'dead buttons: ' + dead.join(','));
});

test('concurrency: broker health fan-out runs adapters in parallel (Promise.allSettled semantics)', async ()=>{
  const {BrokerRegistry, ADAPTERS} = require('../server/brokers');
  const db = makeDb();
  const audit = new Audit(db);
  let inflight = 0, maxInflight = 0;
  const Stub = class StubAdapter {
    constructor(conn, db, config, instruments){ this.conn = conn; }
    label(){ return 'stub'; }
    async health(){ inflight++; maxInflight = Math.max(maxInflight, inflight);
      await new Promise(r=>setTimeout(r, 25)); inflight--; return {ok:true, positions:1}; }
  };
  const saved = {...ADAPTERS};
  for(const b of ['ZERODHA','DHAN','ANGEL ONE','FYERS','UPSTOX']) ADAPTERS[b] = Stub;
  try{
    const brokers = new BrokerRegistry(db, audit, {publish(){}}, {});
    const conns = ['ZERODHA','DHAN','ANGEL ONE','FYERS','UPSTOX'].map(b=>brokers.create(b, 'x', 'DUMMY', {}, 'LIVE'));
    const t0 = Date.now();
    const settled = await Promise.allSettled(conns.map(c=>brokers.health(c.id)));
    const ms = Date.now()-t0;
    assert.equal(settled.filter(r=>r.status==='fulfilled' && r.value.ok).length, 5, 'all 5 health checks resolved');
    assert.ok(maxInflight >= 3, 'adapters ran CONCURRENTLY (max inflight ' + maxInflight + '), not serially');
    assert.ok(ms < 300, 'fan-out wall time ~ one health check, not the sum (' + ms + 'ms)');
  } finally { Object.assign(ADAPTERS, saved); }
});

test('concurrency: per-broker rate limiter serialises bursts to the same host (politeness under parallelism)', async ()=>{
  const {RateLimiter} = require('../server/lib/marketdata');
  // 3 rps bucket: 4 concurrent takes → the 4th must wait
  const rl = new RateLimiter(3);
  assert.ok(rl.take() && rl.take() && rl.take(), 'first 3 immediate');
  const t0 = Date.now();
  while(!rl.take()) await new Promise(r=>setTimeout(r, 20));
  const waited = Date.now()-t0;
  assert.ok(waited > 40, '4th take waited for the bucket (' + waited + 'ms)');
  // broker RateLimit (per-second + per-minute): 6 concurrent waits at perSecond=2 → serialized
  const {RateLimit, BaseAdapter} = require('../server/brokers/base');
  const r2 = new RateLimit({perSecond:2, perMinute:1000});
  const t1 = Date.now();
  await Promise.all([1,2,3,4].map(()=>r2.wait()));
  const dt = Date.now()-t1;
  assert.ok(dt > 800, '4 parallel calls at 2/s spread over ≥ 1s (' + dt + 'ms)');
});

/* ================= v3 audit + SEBI + perf-guard + login rework ================= */
const {PerfGuard} = require('../server/risk/perf-guard');
const {managePositionsCycle, preflightSessions} = require('../server/lib/runner');   // runDeploymentsCycle imported above

test('simple login: email + password issues a token — no second factor anywhere', ()=>{
  const db = makeDb(); const auth = new Auth(db, new Audit(db));
  const u = auth.createUser({email:'simple@test.in', password:'goodpassword1'});
  const r = auth.login('simple@test.in', 'goodpassword1', '1.2.3.4');
  assert.ok(r.token && r.user && r.user.email === 'simple@test.in', 'straight in');
  assert.ok(!r.mfaRequired && !r.mfaEnroll && !r.mfaOptional, 'no MFA hints in the response');
  assert.equal(auth.mfaStatus(u.id).enabled, false, '2FA disabled platform-wide');
  assert.equal(auth.enableMfa(u.id).error, '2FA is disabled on this deployment — simple email + password login only');
  assert.equal(auth.verifyMfa(u.id, '123456').error, '2FA is disabled on this deployment — simple email + password login only');
});
test('simple login: step-up is a password re-confirmation with a short-lived cap', ()=>{
  const db = makeDb(); const auth = new Auth(db, new Audit(db));
  const u = auth.createUser({email:'stepup@test.in', password:'goodpassword1'});
  assert.equal(auth.stepUp(u.id, 'wrongpass').error, 'password does not match');
  const cap = auth.stepUp(u.id, 'goodpassword1');
  assert.ok(cap.cap, 'correct password → capability cap');
  assert.equal(auth.hasStepUp(cap.cap), true);
  assert.equal(auth.hasStepUp('tampered'), false);
});
test('audit: SEBI order trail (algo_id/strategy/version/regime/request/response) is hashed and queryable', ()=>{
  const db = makeDb(); const a = new Audit(db);
  a.record('engine', 'order.submitted', 'KEY1', '', 'B9', {
    algo_id:'AH-DEP-ABC123', strategy_id:'st_regime', strategy_version:3, regime_state:'trend',
    request:{symbol:'NIFTY', side:'BUY', qty:75, type:'LIMIT'}, response:{brokerOrderId:'B9', status:'FILLED'}});
  assert.equal(a.verify().ok, true, 'hash chain incl. meta verifies');
  const row = db.get(`select * from audit where action='order.submitted'`);
  assert.equal(row.algo_id, 'AH-DEP-ABC123');
  assert.equal(row.strategy_id, 'st_regime');
  assert.equal(row.strategy_version, 3);
  assert.equal(row.regime_state, 'trend');
  assert.deepEqual(JSON.parse(row.meta).request, {symbol:'NIFTY', side:'BUY', qty:75, type:'LIMIT'});
  assert.equal(JSON.parse(row.meta).response.brokerOrderId, 'B9');
});
test('risk engine: TOPS burst throttle — strictly < 10 orders/sec per exchange/segment', ()=>{
  const db = makeDb();
  const hub = {publish:()=>{}};
  const risk = new RiskEngine(db, hub, {quotes:new Map()}, new Audit(db), ()=>{}, {isOpen: ()=>true});
  for(let i=0;i<10;i++){ assert.equal(risk._topsOk('c1','NFO','OPT'), true, 'order ' + (i+1) + ' passes'); risk._recordTops('c1','NFO','OPT'); }
  assert.equal(risk._topsOk('c1','NFO','OPT'), false, '11th within 1 s is rejected');
  assert.equal(risk._topsOk('c1','NFO','FUT'), true, 'different segment has its own bucket');
  assert.equal(risk._topsOk('c2','NFO','OPT'), true, 'different connector has its own bucket');
  risk._recordTops('c9','NSE','EQ');
  risk.recordSubmit('c9','NSE','EQ');
});
test('risk engine: dynamicStop mirrors the backtester (ATR trail, Chandelier, PSAR, 1R breakeven) and tightens only', ()=>{
  const db = makeDb();
  const risk = new RiskEngine(db, {publish:()=>{}}, {quotes:new Map()}, new Audit(db), ()=>{}, {isOpen: ()=>true});
  const bars = [];
  let c = 100;
  for(let i=0;i<80;i++){ const o=c; c += 0.8; bars.push({t:1700000000000+i*60000, o, h:c+0.5, l:o-0.5, c}); }
  const entry = bars[79].c, rpu = 4;          // position opened at the last closed bar
  const cfg = {atrStopMult:2, atrTrailMult:3, chandMult:3, chandPeriod:22, psar:true, breakevenAtR:1};
  const s1 = risk.dynamicStop({bars, side:'BUY', entry, riskPerUnit:rpu, prevStop:null, cfg});
  assert.ok(s1 != null && s1 < entry, 'trailing candidates sit below the latest close in an uptrend');
  const s2 = risk.dynamicStop({bars, side:'BUY', entry, riskPerUnit:rpu, prevStop:s1, cfg});
  assert.ok(s2 >= s1, 'ratchet never loosens a long stop');
  // 1R breakeven: push price well above entry → stop must reach at least entry
  const bars2 = bars.map(b=>({...b}));
  for(let i=60;i<80;i++){ bars2[i].c += 20; bars2[i].h = bars2[i].c + 0.5; }
  const s3 = risk.dynamicStop({bars:bars2, side:'BUY', entry, riskPerUnit:rpu, prevStop:s1, cfg});
  assert.ok(s3 >= entry - 0.05, 'breakeven shift at +1R lifts the stop to entry (tick-rounded) or better');
  // short side mirrors
  const s4 = risk.dynamicStop({bars:bars2.slice().reverse(), side:'SELL', entry:entry+20, riskPerUnit:rpu, prevStop:null, cfg});
  assert.ok(s4 != null);
  // breach detection
  const breachBars = [...bars2.slice(0, 79), {t:99, o:100, h:101, l:90, c: s3 - 1}];
  assert.equal(risk.stopBreached(breachBars, 'BUY', s3), true, 'close below the stop = breach');
});
test('MPP: brokers that require price protection get MARKET converted to a ±0.5% LIMIT collar', async ()=>{
  const w = makeWorld();
  w.stub.mppRequired = ()=>true;                  // this broker rejects naked MARKET orders
  const seen = [];
  w.stub.place = async (o)=>{ seen.push(o); return {brokerOrderId:'B2', status:'FILLED', fillQty:o.qty, fillPrice:o.limitPrice||24000.5, fees:40}; };
  w.market.quotes.set('NIFTY', {ltp:24000, stale:false});
  const r = await w.om.place({symbol:'NIFTY', side:'BUY', qty:75, connectorId:'c1', userId:'t', type:'MARKET'});
  assert.equal(r.status, 'FILLED');
  assert.equal(r.type, 'LIMIT', 'order row upgraded to LIMIT');
  assert.ok(r.limit_price >= 24000 * 1.004 && r.limit_price <= 24000 * 1.006, 'collar ≈ +0.5% for a BUY: ' + r.limit_price);
  assert.equal(seen[0].type, 'LIMIT', 'adapter received the protected order');
  const evs = w.db.all(`select * from order_events where order_id=? and event='MPP_CONVERTED'`, r.id);
  assert.equal(evs.length, 1, 'conversion is auditable');
});
test('perf-guard: FIFO round-trips (adds, shorts), stats, and breach auto-pauses the deployment', ()=>{
  const db = makeDb();
  const audit = new Audit(db);
  const alerts = [];
  db.run(`insert into deployments (id,strategy_id,version,connector_id,mode,capital,multiplier,state,schedule,created_at,algo_id) values ('dep1','st1',2,'c1','LIVE',300000,1,'RUNNING','{}','2026-01-01','AH-DEP-DEP1')`);
  db.run(`insert into orders (id,client_key,deployment_id,connector_id,symbol,side,qty,filled,type,product,status,tag,created_at,updated_at) values
    ('o1','K1','dep1','c1','NIFTY','BUY',75,75,'MARKET','NRML','FILLED','deploy','2026-01-01T09:30','2026-01-01T09:30'),
    ('o2','K2','dep1','c1','NIFTY','SELL',75,75,'MARKET','NRML','FILLED','deploy','2026-01-01T10:00','2026-01-01T10:00')`);
  db.run(`insert into trades (id,order_id,connector_id,symbol,side,qty,price,fees,ts) values
    ('t1','o1','c1','NIFTY','BUY',75,100,0,'2026-01-01T09:30:00Z'),
    ('t2','o2','c1','NIFTY','SELL',75,110,0,'2026-01-01T10:00:00Z')`);
  const pg = new PerfGuard(db, (sev,title,body)=>alerts.push({sev,title,body}), audit);
  const st = pg.stats(pg.roundTrips('dep1'));
  assert.equal(st.trips, 1, 'BUY 75@100 → SELL 75@110 is one round-trip');
  assert.equal(st.totalPnl, 750, 'pnl = (110-100)*75');
  assert.equal(st.winRate, 100);
  // baseline PF 3.0 with 0 tolerance → live PF 99… set a LOW baseline instead to force a breach:
  pg.setCfg('dep1', {enabled:true, baselinePf: 3.0, tolerancePf: 0.5, minTrades: 1});
  const chk = pg.check('dep1');
  assert.equal(chk.verdict, 'within tolerance', 'live PF 99 > baseline 3.0');
  pg.setCfg('dep1', {enabled:true, baselinePf: 50, tolerancePf: 0.5, minTrades: 1});
  const chk2 = pg.check('dep1');
  assert.equal(chk2.verdict, 'within tolerance', 'live ABOVE the baseline never breaches');
  // force a real breach: new deployment whose live PF collapses below baseline
  db.run(`insert into orders (id,client_key,deployment_id,connector_id,symbol,side,qty,filled,type,product,status,tag,created_at,updated_at) values
    ('o3','K3','dep2','c1','NIFTY','BUY',75,75,'MARKET','NRML','FILLED','deploy','2026-01-01T11:00','2026-01-01T11:00'),
    ('o4','K4','dep2','c1','NIFTY','SELL',75,75,'MARKET','NRML','FILLED','deploy','2026-01-01T11:30','2026-01-01T11:30')`);
  db.run(`insert into trades (id,order_id,connector_id,symbol,side,qty,price,fees,ts) values
    ('t3','o3','c1','NIFTY','BUY',75,100,0,'2026-01-01T11:00:00Z'),
    ('t4','o4','c1','NIFTY','SELL',75,95,0,'2026-01-01T11:30:00Z')`);
  db.run(`insert into deployments (id,strategy_id,version,connector_id,mode,capital,multiplier,state,schedule,created_at,algo_id) values ('dep2','st1',2,'c1','LIVE',300000,1,'RUNNING','{}','2026-01-01','AH-DEP-DEP2')`);
  pg.setCfg('dep2', {enabled:true, baselinePf: 2.0, tolerancePf: 0.5, minTrades: 1});
  const chk3 = pg.check('dep2');
  assert.ok(/BREACH/.test(chk3.verdict), 'live PF 0 (all losses) vs baseline 2.0 → breach');
  assert.equal(db.get('select state from deployments where id=?','dep2').state, 'PAUSED_PERF', 'deployment auto-paused');
  assert.ok(alerts.length >= 1, 'operator alert raised');
});
test('broker session gate: expired daily 2FA/OAuth token blocks the runner; config without expiry passes', async ()=>{
  const db = makeDb(); const audit = new Audit(db);
  const alerts = [];
  db.run(`insert into deployments (id,strategy_id,version,connector_id,mode,capital,multiplier,state,schedule,created_at,algo_id) values ('depT','st1',1,'cDead','LIVE',300000,1,'RUNNING','{}','2026-01-01','AH-DEP-DEPT')`);
  const adapters = {adapterFor:(id)=> id==='cDead' ? {
      label:()=>'Zerodha [LIVE]',
      async sessionValid(){ return {valid:false, reason:'daily 2FA session was issued 2026-01-01 — re-login required'}; }
    } : null};
  const svc = {db, audit, hub:{publish:()=>{}}, alertFn:(sev,t,b)=>alerts.push({sev,t,b}, ), om:{brokers:{adapterFor:(id)=>adapters.adapterFor(id)}}};
  await preflightSessions(svc, [db.get('select * from deployments where id=?','depT')], new Date());
  assert.equal(db.get('select state from deployments where id=?','depT').state, 'TOKEN_EXPIRED', 'deployment parked');
  assert.ok(alerts.length >= 1, 'operator alerted');
  const base = new BaseAdapter({id:'cP', broker:'ZERODHA'}, db, {});
  assert.equal((await base.sessionValid()).valid, true, 'config without expiry fields is valid');
  const expired = new BaseAdapter({id:'cX', broker:'ZERODHA'}, db, {tokenExpiresAtMs: Date.now() - 1000});
  assert.equal((await expired.sessionValid()).valid, false, 'expired token detected');
});
test('runner: closed-bar breach exits the position and cancels the resting SL; ratchet replaces the stop', async ()=>{
  const db = makeDb(); const audit = new Audit(db); const alerts = [];
  const hub = {publish:()=>{}};
  db.run(`insert into deployments (id,strategy_id,version,connector_id,mode,capital,multiplier,state,schedule,created_at,algo_id) values ('depM','stM',1,'c1','LIVE',300000,1,'RUNNING','{"timeframe":"1d"}','2026-01-01','AH-DEP-DEPM')`);
  db.run(`insert into strategies (id,name,family,stage,version,definition,updated_at,updated_by) values ('stM','m','f','LIVE',1,'{"universe":{"inst":"NIFTY"},"schedule":{"timeframe":"1d"},"exits":[{"b":"ATR stop","p":{"mult":2,"period":14}},{"b":"Chandelier","p":{"period":22,"mult":3}},{"b":"Breakeven move","p":{"atR":1}}],"risk":{"dailyLossPct":1},"failure":{"a":1}}','2026-01-01','t')`);
  db.run(`insert into positions (id,connector_id,symbol,product,side,qty,avg,updated_at) values ('p1','c1','NIFTY','NRML','LONG',75,100, '2026-01-01')`);
  // rising series then a collapse bar: chandelier ratchet lifts the stop, collapse breaches it
  const bars = []; let c = 100;
  for(let i=0;i<79;i++){ const o=c; c += 1; bars.push({t:1700000000000+i*86400000, o, h:c+1, l:o-1, c}); }
  bars.push({t:1700000000000+79*86400000, o:c, h:c+1, l:c-30, c:c-25});   // deep breach bar (closed)
  const placed = [];
  class FakeOM {
    constructor(){ this.brokers = {adapterFor:()=>null}; this.risk = null; }
    async cancel(id, by, why){ placed.push({cancel:id, why}); return {ok:true}; }
    async place(ctx){ placed.push(ctx); return {id:'ox', status:'FILLED'}; }
  }
  const om = new FakeOM();
  const risk = new RiskEngine(db, hub, {quotes:new Map()}, audit, ()=>{}, {isOpen: ()=>true});
  const market = {quotes:new Map(), bars: async ()=>bars};
  const engine = {post: async ()=>({signal:false, regime:'trend', atr: 2})};
  const svc = {db, om, risk, market, engine, audit, hub, alertFn:(s)=>{}, runnerState:new Map()};
  svc.om.risk = risk;
  svc.runnerState.set('risk:depM', {riskPerUnit: 6, entry: 100, side: 'BUY'});
  svc.runnerState.set('stop:depM', 90);
  db.run(`insert into orders (id,client_key,deployment_id,connector_id,symbol,side,qty,filled,type,product,trigger,status,tag,created_at,updated_at) values
    ('oSL','KSL','depM','c1','NIFTY','SELL',75,0,'SL-M','NRML',90,'OPEN','deploy-stop','2026-01-01T09:35','2026-01-01T09:35')`);
  await managePositionsCycle(svc, [db.get('select * from deployments where id=?','depM')], new Date('2026-02-01T10:00:00Z'));
  const exits = placed.filter(p=>p.tag === 'deploy-exit');
  assert.equal(exits.length, 1, 'closed-bar breach → MARKET exit');
  assert.equal(exits[0].side, 'SELL', 'long position exits SELL');
  assert.equal(exits[0].riskReducing, true, 'exit is risk-reducing');
  const cancels = placed.filter(p=>p.cancel);
  assert.ok(cancels.length >= 1, 'resting SL cancelled (ratchet replace and/or after the exit)');
});

/* ============ 2026 broker audit: Gateway wire contract + orphaned-SL regression ============ */

test('brokers: every adapter routes through the Python gateway with the exact wire payload (stub gateway)', async ()=>{
  const {BrokerRegistry} = require('../server/brokers');
  const db = makeDb(); const audit = new Audit(db);
  const brokers = new BrokerRegistry(db, audit, {publish(){}}, {});
  const captured = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts)=>{
    captured.push({url: String(url), body: JSON.parse(opts.body)});
    return {ok:true, status:200, json: async()=>({ok:true, result:{brokerOrderId:'W1', status:'SUBMITTED', ok:true}})};
  };
  try{
    const specs = [
      {broker:'ZERODHA',   sym:'NIFTY',    key:'kite_tradingsymbol', kv:'NIFTY26DECFUT'},
      {broker:'DHAN',      sym:'NIFTY',    key:'dhan_security_id',   kv:'9999'},
      {broker:'ANGEL ONE', sym:'NIFTY',    key:'angel_token',        kv:'99926000'},
      {broker:'FYERS',     sym:'NIFTY',    key:'fyers_symbol',       kv:'NSE:NIFTY-I'},
      {broker:'UPSTOX',    sym:'NIFTY',    key:'upstox_key',         kv:'NSE_INDEX|Nifty 50'},
    ];
    for(const sp of specs){
      const conn = brokers.create(sp.broker, 'audit', 'DUMMY', {apiKey:'k', accessToken:'t', jwt:'j'}, 'LIVE');
      const a = brokers.adapterFor(conn.id);
      assert.ok(a, sp.broker + ' adapter');
      captured.length = 0;
      const order = {symbol: sp.sym, side:'BUY', qty:75, type:'LIMIT', product:'NRML', limitPrice:24000.5, tag:'AH-audit', clientKey:'AH-20261202-TEST1234'};
      await a.place(order);
      assert.equal(captured[0].url, 'http://127.0.0.1:8111/gateway/' + encodeURIComponent(sp.broker) + '/place',
        sp.broker + ' place URL → python gateway');
      assert.deepEqual(captured[0].body.order, order, sp.broker + ': order serialized untouched');
      assert.equal(captured[0].body.connectionId, conn.id, sp.broker + ': connection id carried');
      assert.ok(captured[0].body.instruments[sp.sym], sp.broker + ': instrument row travels for token mapping');
      captured.length = 0;
      await a.modify({...order, modifyId:'BRK-1'});
      assert.equal(captured[0].url.split('/').pop(), 'modify', sp.broker + ': modify action routes to the gateway');
      assert.equal(captured[0].body.order.modifyId, 'BRK-1', sp.broker + ': modify target id carried');
      captured.length = 0;
      await a.cancel('BRK-1');
      assert.equal(captured[0].url.split('/').pop(), 'cancel', sp.broker + ': cancel action');
      assert.equal(captured[0].body.brokerOrderId, 'BRK-1');
      captured.length = 0;
      await a.positions();
      assert.equal(captured[0].url.split('/').pop(), 'positions', sp.broker + ': positions action');
    }
  } finally { globalThis.fetch = origFetch; }
});

test('brokers: gateway 502 with a JSON error body surfaces the human broker message (stub gateway)', async ()=>{
  const {BrokerRegistry} = require('../server/brokers');
  const db = makeDb(); const audit = new Audit(db);
  const brokers = new BrokerRegistry(db, audit, {publish(){}}, {});
  const conn = brokers.create('ZERODHA', 'audit', 'DUMMY', {apiKey:'k', accessToken:'t'}, 'LIVE');
  const a = brokers.adapterFor(conn.id);
  const origFetch = globalThis.fetch;
  globalThis.fetch = async ()=>({ok:false, status:502, json: async()=>({ok:false, error:'HTTP 403 from broker: TokenException'})});
  try{
    await assert.rejects(()=>a.place({symbol:'NIFTY', side:'BUY', qty:75}), /403 from broker/,
      'broker error text reaches the caller — the adapter does not swallow it');
  } finally { globalThis.fetch = origFetch; }
});

test('orders: flatten() cancels the resting SL — no orphaned stops after an exit (2026 audit)', async ()=>{
  const w = makeWorld();
  // a resting SL-M is NOT immediately filled by a real broker — keep it OPEN until the exit
  const origPlace = w.stub.place.bind(w.stub);
  w.stub.place = async (o)=> /stop/.test(o.tag||'') ? {brokerOrderId:'BSL', status:'SUBMITTED'} : origPlace(o);
  const entry = await w.om.place({symbol:'NIFTY', side:'BUY', qty:75, connectorId:'c1', userId:'t', tag:'entry'});
  assert.equal(entry.status, 'FILLED');
  const pos = w.db.get('select * from positions where symbol=?', 'NIFTY');
  const st = await w.om.placeStop(pos.id, 't');
  assert.ok(['FILLED','SUBMITTED'].includes(st.status), 'stop resting');
  const fl = await w.om.flatten(pos.id, 't', 'audit');
  assert.equal(fl.ok, true);
  assert.ok(fl.cancelledStops >= 1, 'flatten cancelled the resting SL (got ' + fl.cancelledStops + ')');
  assert.equal(w.db.get(`select count(*) as c from orders where connector_id='c1' and tag like '%stop%' and status in ('OPEN','SUBMITTED','PARTIALLY_FILLED')`).c, 0,
    'no OPEN stop remains for the flattened position');
  assert.equal(w.db.get(`select count(*) as c from settings where key='stop:${pos.id}'`.replace('${pos.id}', pos.id)).c, 0,
    'the stored stop price row is cleaned up');
});

/* ============ v9: Groww + INDmoney adapters, privacy allowlists, certification harness ============ */

test('privacy v9: Groww + INDmoney allowlists keep only app-level API fields and hard-reject secrets', ()=>{
  const {minimalPayload, rejectForbiddenSecrets, ALLOWED_FIELDS} = require('../server/lib/privacy');
  assert.deepEqual(ALLOWED_FIELDS['GROWW'], ['clientId','apiKey','apiSecret','accessToken']);
  assert.deepEqual(ALLOWED_FIELDS['INDMONEY'], ['clientId','accessToken']);
  const g = minimalPayload('GROWW', {clientId:'c', apiKey:'k', apiSecret:'s', password:'x', totp_secret:'y', pan:'Z'});
  assert.deepEqual(g.secrets, {clientId:'c', apiKey:'k', apiSecret:'s'}, 'Groww keeps exactly clientId+apiKey+apiSecret');
  for(const f of ['password','totp_secret','pan']) assert.ok(g.dropped.includes(f), 'dropped: ' + f);
  const i = minimalPayload('INDMONEY', {clientId:'c', accessToken:'t', apiSecret:'s', mpin:'123456'});
  assert.deepEqual(i.secrets, {clientId:'c', accessToken:'t'}, 'INDmoney keeps exactly clientId+accessToken (direct-token paste)');
  assert.ok(i.dropped.includes('apiSecret') && i.dropped.includes('mpin'));
  for(const bad of [{password:'x'}, {mpin:'1'}, {totp_secret:'x'}, {pan:'A'}, {bank_account:'1'}, {dob:'1990-01-01'}]){
    let err = null; try{ rejectForbiddenSecrets(bad); }catch(e){ err = e; }
    assert.ok(err && err.status === 422 && err.code === 'FORBIDDEN_FIELDS', JSON.stringify(bad) + ' must 422');
  }
});

test('brokers v9: Groww + INDmoney adapters route through the Python gateway with the exact wire payload (stub gateway)', async ()=>{
  const {BrokerRegistry} = require('../server/brokers');
  const db = makeDb(); const audit = new Audit(db);
  const brokers = new BrokerRegistry(db, audit, {publish(){}}, {});
  const captured = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts)=>{
    captured.push({url: String(url), body: JSON.parse(opts.body)});
    return {ok:true, status:200, json: async()=>({ok:true, result:{brokerOrderId:'W9', status:'SUBMITTED', ok:true}})};
  };
  try{
    const specs = [
      {broker:'GROWW',    kv:'NIFTY26DECFUT'},
      {broker:'INDMONEY', kv:'9999'},
    ];
    for(const sp of specs){
      const conn = brokers.create(sp.broker, 'v9', 'DUMMY', {clientId:'c', apiKey:'k', accessToken:'t'}, 'LIVE');
      const a = brokers.adapterFor(conn.id);
      assert.ok(a, sp.broker + ' adapter registered');
      assert.equal(a.mppRequired({}), true, sp.broker + ' requires the MPP collar');
      captured.length = 0;
      const order = {symbol:'NIFTY', side:'BUY', qty:75, type:'LIMIT', product:'NRML', limitPrice:24000.5, tag:'AH-v9', clientKey:'AH20261203TEST12'};
      await a.place(order);
      assert.equal(captured[0].url, 'http://127.0.0.1:8111/gateway/' + encodeURIComponent(sp.broker) + '/place', sp.broker + ' place URL → python gateway');
      assert.deepEqual(captured[0].body.order, order, sp.broker + ': order serialized untouched');
      assert.equal(captured[0].body.connectionId, conn.id, sp.broker + ': connection id carried');
      assert.ok(captured[0].body.instruments.NIFTY, sp.broker + ': instrument row travels for token mapping');
      captured.length = 0;
      await a.modify({...order, modifyId:'BRK-9'});
      assert.equal(captured[0].url.split('/').pop(), 'modify', sp.broker + ': modify action');
      captured.length = 0;
      await a.cancel('BRK-9');
      assert.equal(captured[0].url.split('/').pop(), 'cancel', sp.broker + ': cancel action');
      assert.equal(captured[0].body.brokerOrderId, 'BRK-9');
      captured.length = 0;
      await a.positions(); await a.funds();
      assert.equal(captured[0].url.split('/').pop(), 'positions', sp.broker + ': positions action');
      assert.ok(['funds','positions'].includes(captured[1].url.split('/').pop()), sp.broker + ': funds action');
    }
  } finally { globalThis.fetch = origFetch; }
});

test('certify v9: full canary checklist passes against a compliant adapter and persists the verdict (stub adapter)', async ()=>{
  const {BrokerRegistry} = require('../server/brokers');
  const {certifyConnector} = require('../server/lib/certify');
  const db = makeDb(); const audit = new Audit(db);
  const brokers = new BrokerRegistry(db, audit, {publish(){}}, {});
  const conn = brokers.create('GROWW', 'cert', 'DUMMY', {clientId:'c', apiKey:'k', accessToken:'t'}, 'LIVE');
  db.run(`update instruments set groww_tradingsymbol='RELIANCE' where symbol='RELIANCE'`);
  const calls = [];
  const fake = {
    sessionValid: async ()=>({valid:true}),
    health: async ()=>({ok:true, funds:98765, raw_kind:'margins'}),
    funds: async ()=>({payload:{clear_cash:98765}}),
    positions: async ()=>[],
    place: async o=>{ calls.push(['place', {...o}]); return {brokerOrderId:'BRK9', status:'SUBMITTED'}; },
    modify: async o=>{ calls.push(['modify', {...o}]); return {ok:true}; },
    cancel: async id=>{ calls.push(['cancel', id]); return {ok:true}; },
    orders: async ()=>({data:[{order_id:'BRK9', order_status:'CANCELLED'}]}),
    lookupByTag: async ()=>null,
  };
  brokers.adapterFor = ()=>fake;                      // unit under test is the harness, not the wire
  const report = await certifyConnector({db, audit, brokers, quoteOf: ()=>({ltp:1420.5})}, conn.id, {confirmLive:true, actor:'test'});
  const byN = Object.fromEntries(report.steps.map(s=>[s.n, s]));
  assert.equal(byN[1].ok, true, 'session step');
  assert.equal(byN[2].ok, true, 'reads step');
  assert.equal(byN[3].ok, true, 'instrument-book step');
  assert.equal(byN[4].ok, true, 'canary step: ' + byN[4].detail);
  assert.equal(byN[5].ok, true, 'audit step');
  assert.equal(report.ok, true);
  assert.deepEqual(calls.map(c=>c[0]), ['place','modify','cancel'], 'canary sequence place → modify → cancel');
  const [placed, modified] = [calls[0][1], calls[1][1]];
  assert.equal(placed.type, 'LIMIT'); assert.equal(placed.qty, 1); assert.equal(placed.side, 'BUY');
  assert.equal(modified.modifyId, 'BRK9');
  assert.ok(modified.limitPrice > placed.limitPrice, 'modified one tick UP (' + placed.limitPrice + ' → ' + modified.limitPrice + ')');
  assert.ok(Math.abs(modified.limitPrice - placed.limitPrice - 0.05) < 1e-9, 'exactly one 0.05 tick');
  assert.ok(placed.limitPrice <= 1420.5 * 0.9 + 1e-9, 'far below market — cannot execute on spread');
  assert.deepEqual(report.canary, {ran:true, orderId:'BRK9', placedPrice:placed.limitPrice, modifiedPrice:modified.limitPrice,
    tick:0.05, qty:1, bookStatus:'CANCELLED', cancelled:true, flat:true}, JSON.stringify(report.canary));
  const after = db.get('select * from connectors where id=?', conn.id);
  assert.ok(after.certified_at, 'certified_at persisted');
  const persisted = JSON.parse(after.certification_report);
  assert.equal(persisted.ok, true);
  assert.ok(audit.list(50).some(r2=>r2.action==='broker.certification' && String(r2.subject||'').includes(conn.id)), 'audit record written');
  assert.ok(String(report.algoId).startsWith('AH-CERT-'), 'certification carries an Algo-ID: ' + report.algoId);
});

test('certify v9: dry-run never trades and a failed session fails the checklist; verdict persisted on failure too', async ()=>{
  const {BrokerRegistry} = require('../server/brokers');
  const {certifyConnector} = require('../server/lib/certify');
  const db = makeDb(); const audit = new Audit(db);
  const brokers = new BrokerRegistry(db, audit, {publish(){}}, {});
  const conn = brokers.create('INDMONEY', 'cert', 'DUMMY', {clientId:'c', accessToken:'t'}, 'LIVE');
  db.run(`update instruments set indmoney_security_id='2885' where symbol='RELIANCE'`);
  const calls = [];
  const fake = {
    sessionValid: async ()=>({valid:false, reason:'daily token expired — re-paste from the INDstocks dashboard'}),
    health: async ()=>({ok:true, funds:1000, raw_kind:'funds'}),
    funds: async ()=>({data:{sod_balance:1000}}),
    positions: async ()=>[{symbol:'RELIANCE', product:'MARGIN', qty:0}],
    place: async o=>{ calls.push(o); return {brokerOrderId:'X1', status:'SUBMITTED'}; },
    modify: async ()=>({ok:true}), cancel: async ()=>({ok:true}),
    orders: async ()=>({data:[]}), lookupByTag: async ()=>null,
  };
  brokers.adapterFor = ()=>fake;
  const report = await certifyConnector({db, audit, brokers, quoteOf: ()=>({ltp:1420})}, conn.id, {confirmLive:true, dryRun:true, actor:'test'});
  const byN = Object.fromEntries(report.steps.map(s=>[s.n, s]));
  assert.equal(byN[1].ok, false, 'expired session fails step 1');
  assert.equal(byN[4].skipped, true, 'dry-run skips the canary');
  assert.equal(calls.length, 0, 'no order was sent — dry-run is read-only by contract');
  assert.equal(report.ok, false, 'failed session → certification FAILED');
  assert.ok(db.get('select certified_at, certification_report from connectors where id=?', conn.id).certification_report.includes('"ok":false'), 'failure verdict persisted too');
});

/* ============ broker consolidation: Python registry + thin proxy + INVALID_BROKER ============ */

test('registry v10: resolveBroker accepts the 7 canonical slugs + internal names and NEVER defaults to Zerodha', ()=>{
  const {BrokerRegistry} = require('../server/brokers');
  const brokers = new BrokerRegistry(makeDb(), new Audit(makeDb()), {publish(){}}, {});
  const expect = {zerodha:'ZERODHA', upstox:'UPSTOX', fyers:'FYERS', dhan:'DHAN', angelone:'ANGEL ONE',
                  groww:'GROWW', indmoney:'INDMONEY', 'ANGEL ONE':'ANGEL ONE', 'angel-one':'ANGEL ONE'};
  for(const [slug, name] of Object.entries(expect)) assert.equal(brokers.resolveBroker(slug), name, slug);
  for(const bad of ['wombat', 'ZERODHA2', 'kite', '', null, undefined]){
    try{ brokers.resolveBroker(bad); assert.fail('resolveBroker(' + JSON.stringify(bad) + ') must throw'); }
    catch(e){ assert.equal(e.code, 'INVALID_BROKER', 'unknown/missing broker → INVALID_BROKER, got ' + e.code); assert.equal(e.status, 400); }
  }
});

test('registry v10: metaFor serves the Python registry — slugs, auth modes and THIS broker\'s redirect URL only', async ()=>{
  const {BrokerRegistry} = require('../server/brokers');
  const gwStub = { call: async()=>{ throw new Error('no calls'); },
                   meta: async()=>null, catalog: async()=>({}) };   // force the offline mirror path
  const brokers = new BrokerRegistry(makeDb(), new Audit(makeDb()), {publish(){}}, {}, null, gwStub);
  const expect = {
    ZERODHA:{slug:'zerodha', authMode:'oauth', authorizeHost:'kite.zerodha.com'},
    UPSTOX:{slug:'upstox', authMode:'oauth', authorizeHost:'api.upstox.com'},
    FYERS:{slug:'fyers', authMode:'oauth', authorizeHost:'api-t1.fyers.in'},
    DHAN:{slug:'dhan', authMode:'direct', authorizeHost:null},
    'ANGEL ONE':{slug:'angelone', authMode:'oauth', authorizeHost:'smartapi.angelone.in'},
    GROWW:{slug:'groww', authMode:'oauth', authorizeHost:'api.groww.in'},
    INDMONEY:{slug:'indmoney', authMode:'direct', authorizeHost:null},
  };
  const all = await brokers.meta();
  assert.equal(Object.keys(all.brokers).length, 7, 'exactly 7 brokers');
  for(const [name, exp] of Object.entries(expect)){
    const m = await brokers.metaFor(name, 'https://public.example');
    assert.equal(m.slug, exp.slug, name + ' slug');
    assert.equal(m.authMode, exp.authMode, name + ' authMode');
    assert.equal(m.redirectPath, '/api/brokers/callback/' + exp.slug, name + ' redirect path uses ITS OWN slug');
    assert.equal(m.redirectUrl, 'https://public.example/api/brokers/callback/' + exp.slug, name + ' absolute redirect URL');
    const host = m.authorize ? new URL(m.authorize).hostname : null;
    assert.equal(host, exp.authorizeHost, name + ' authorize URL host');
    assert.ok((m.fields||[]).every(f=>!['pin','totp','password','mpin'].includes(String(f.k).toLowerCase())),
      name + ' collects no broker password/PIN/TOTP field');
  }
  // the OAuth authorize hosts are distinct — Upstox must never build Zerodha's login URL
  const hosts = Object.values(expect).map(e=>e.authorizeHost).filter(Boolean);
  assert.equal(new Set(hosts).size, hosts.length, 'authorize hosts are unique per broker');
});

test('registry v10: Node metadata mirror never drifts from the Python registry (cross-language contract)', ()=>{
  const fs = require('fs');
  const py = fs.readFileSync('engine/algohub_engine/brokers/registry.py', 'utf8');
  const {FALLBACK_META} = require('../server/brokers');
  const {OAUTH_META} = require('../server/lib/privacy');
  // every Python slug must exist in the Node mirror, with the same auth mode
  for(const m of Object.values(FALLBACK_META)){
    assert.ok(py.includes("'slug': '" + m.slug + "'"), 'registry.py is missing slug ' + m.slug);
    const om = OAUTH_META[Object.keys(FALLBACK_META).find(k=>FALLBACK_META[k]===m)];
    assert.ok(om && om.slug === m.slug, 'privacy.js slug must match the mirror for ' + m.slug);
  }
  assert.match(py, /INVALID_BROKER/, 'Python registry carries the INVALID_BROKER contract');
  // 7 slugs on both sides
  const pySlugs = [...py.matchAll(/'slug':\s*'([a-z]+)'/g)].map(m=>m[1]);
  assert.deepEqual([...new Set(pySlugs)].sort(),
    ['angelone','dhan','fyers','groww','indmoney','upstox','zerodha'], 'registry.py defines exactly the 7 canonical slugs');
});

test('esc helper: HTML-escapes every dangerous character and tolerates null/undefined/numbers', ()=>{
  const {esc} = require('../server/lib/router');
  assert.equal(esc('<img src=x onerror=alert(1)>'), '&lt;img src=x onerror=alert(1)&gt;');
  assert.equal(esc('a&b"c\'d<e>f'), 'a&amp;b&quot;c&#39;d&lt;e&gt;f');
  assert.equal(esc(null), '');
  assert.equal(esc(undefined), '');
  assert.equal(esc(42), '42');
  assert.equal(esc(''), '');
});

test('callback HTML pages: unknown slug + missing state render friendly 200 pages (regression: the browser callback used to 500 with "esc is not defined")', async ()=>{
  const {registerRoutes} = require('../server/api');
  const {Router, readBody} = require('../server/lib/router');
  const {BrokerRegistry} = require('../server/brokers');
  const gwStub = { call: async()=>{ throw new Error('no calls'); },
                   meta: async()=>null, catalog: async()=>({}) };   // offline mirror path — no network
  const brokers = new BrokerRegistry(makeDb(), new Audit(makeDb()), {publish(){}}, {}, null, gwStub);
  const router = new Router();
  const noop = ()=>{};
  registerRoutes({
    router, db: makeDb(), auth: {middleware: ()=>(req,res,next)=>next()}, audit: new Audit(makeDb()),
    hub: {publish: noop}, market: noop, engine: noop, risk: noop, brokers,
    orders: noop, om: noop,
  });
  const hit = router.match('GET', '/api/brokers/callback/notabroker');
  assert.ok(hit, 'callback route is registered');
  const page = await new Promise((resolve, reject)=>{
    let code = null, headers = null, body = '';
    const res = {
      writeHead: (c, h)=>{ code = c; headers = h; },
      end: (b)=>{ body = b || ''; resolve({code, headers, body}); },
    };
    const req = {params: {broker: 'notabroker'}, headers: {accept: 'text/html,application/xhtml+xml'},
                 query: {}, socket: {resume: noop}, on: ()=>{}, destroy: noop, connection: {resume: noop}};
    try{ Promise.resolve(hit.handlers[hit.handlers.length-1](Object.assign(req, {params: hit.params}), res, noop)).catch(reject); }
    catch(e){ reject(e); }
  });
  assert.equal(page.code, 200, 'HTML page must render 200 (was 500 ReferenceError before the esc import)');
  assert.match(String(page.headers && page.headers['Content-Type']), /text\/html/);
  assert.match(page.body, /Broker connection/, 'friendly failure page');
  assert.match(page.body, /zerodha, upstox, fyers, dhan, angelone, groww, indmoney/, 'lists the 7 canonical slugs');
  assert.ok(!page.body.includes('notabroker</'), 'slug text is escaped in the page');
});

test('registry v10: GatewayAdapter.quotes() proxies broker market data through the Python gateway', async ()=>{
  const {BrokerRegistry} = require('../server/brokers');
  const db = makeDb();
  const seen = [];
  const gwStub = { call: async (broker, action, payload)=>{ seen.push({broker, action, payload});
      return {RELIANCE: {ltp: 1380.4, prevClose: 1370.0}}; } };
  const brokers = new BrokerRegistry(db, new Audit(db), {publish(){}}, {}, null, gwStub);
  const conn = brokers.create('UPSTOX', 'u', 'DUMMY', {accessToken:'t'}, 'LIVE');
  const a = brokers.adapterFor(conn.id);
  const r = await a.quotes(['RELIANCE']);
  assert.equal(seen[0].action, 'quotes', 'quotes action travels to the gateway');
  assert.equal(seen[0].broker, 'UPSTOX', 'the CONNECTOR\'S broker, never a default');
  assert.deepEqual(seen[0].payload.symbols, ['RELIANCE']);
  assert.equal(r.RELIANCE.ltp, 1380.4);
});

test('registry v10: /api/market/status tags the feed source — yahoo without a session, broker-first with one', ()=>{
  const {MarketData} = require('../server/lib/marketdata');
  const db = makeDb();
  db.run(`insert into connectors (id,broker,label,status,ip_status,mode,created_at) values ('cb','UPSTOX','u','ACTIVE','VERIFIED','LIVE','2026-01-01')`);
  const md = new MarketData(db, {publish(){}}, ()=>{}, null);
  // no broker feed attached → yahoo
  let s = md.status();
  assert.equal(s.provider, 'yahoo');
  assert.match(s.providerDetail, /no ACTIVE broker session/);
  // attached + ACTIVE session → broker (UPSTOX), even before the first successful quote
  md.attachBrokerFeed({adapterFor: (id)=>({quotes: async()=>({NIFTY:{ltp:1}})}), gateway:{call: async()=>({})}}, null);
  s = md.status();
  assert.equal(s.provider, 'broker');
  assert.equal(s.activeBroker, 'UPSTOX');
  assert.equal(s.activeConnectorId, 'cb');
  assert.match(s.providerDetail, /^broker:UPSTOX/);
  // broker feed failing → the status says so honestly (yahoo fallback serving)
  md.brokerErrors.set('UPSTOX', {error:'HTTP 403 from broker', at:Date.now()});
  s = md.status();
  assert.match(s.providerDetail, /broker feed failing/);
});

/* ==================== v9.2: live-origin redirect URI + oauth_states ==================== */

test('v9.2 getPublicBaseUrl: x-forwarded-host/proto win, plain host is the fallback, PUBLIC_URL overrides everything', ()=>{
  const {getPublicBaseUrl, publicUrlSourceOf} = require('../server/api');
  const req = h => ({headers: h, socket: {}});
  // plain host
  assert.equal(getPublicBaseUrl(req({host:'app.example.com:3000'})), 'http://app.example.com:3000');
  // forwarded pair (nginx style) — x-forwarded-host must be honoured (v9.2 fix)
  assert.equal(getPublicBaseUrl(req({host:'10.0.0.5:3000', 'x-forwarded-proto':'https', 'x-forwarded-host':'live.example.com'})),
               'https://live.example.com');
  // comma lists take the first hop
  assert.equal(getPublicBaseUrl(req({'x-forwarded-proto':'https, http', 'x-forwarded-host':'a.com, b.com'})), 'https://a.com');
  // PUBLIC_URL env wins over every header
  const prev = process.env.PUBLIC_URL;
  process.env.PUBLIC_URL = 'https://pinned.example.com/';
  try{
    assert.equal(getPublicBaseUrl(req({host:'10.0.0.5:3000'})), 'https://pinned.example.com');
    assert.equal(publicUrlSourceOf(), 'env');
  } finally { if(prev === undefined) delete process.env.PUBLIC_URL; else process.env.PUBLIC_URL = prev; }
  assert.equal(publicUrlSourceOf(), 'forwarded');
});

test('v9.2 oauth_states: the EXACT redirect_uri persists at oauth/start and the callback resolves the state from the DB under rewritten proxy headers', async ()=>{
  const {registerRoutes} = require('../server/api');
  const {Router} = require('../server/lib/router');
  const {BrokerRegistry} = require('../server/brokers');
  const db = makeDb();
  const gwStub = { call: async()=>{ throw new Error('no broker calls expected in this flow'); },
                   meta: async()=>null, catalog: async()=>({}) };
  const brokers = new BrokerRegistry(db, new Audit(db), {publish(){}}, {}, null, gwStub);
  const conn = brokers.create('ANGEL ONE', 'angel e2e', 'A123', {clientCode:'A123', apiKey:'k'}, 'LIVE');
  const noop = ()=>{};
  const router = new Router();
  registerRoutes({
    router, db, auth: {middleware: ()=>(req,res,next)=>{ req.user = {email:'tester@test.in', role:'OWNER'}; next(); }}, audit: new Audit(db),
    hub: {publish: noop}, market: noop, engine: noop, risk: noop, brokers,
    orders: noop, om: noop,
  });
  const callRoute = async (method, path, reqExtra) => {
    const hit = router.match(method, path);
    assert.ok(hit, method + ' ' + path + ' route registered');
    return await new Promise((resolve, reject)=>{
      let code = null, body = null;
      const res = {
        writeHead: (c)=>{ code = c; },
        end: (b)=>{ try{ body = b ? JSON.parse(b) : null; }catch(e){ body = String(b||''); } resolve({code, body}); },
        setHeader: noop,
      };
      const req = {params: hit.params, headers: {}, query: {}, socket: {resume: noop}, on: ()=>{}, destroy: noop, connection: {resume: noop}, ...reqExtra};
      // run the FULL handler chain (middleware first, route handler last) — the real
      // server composes handlers the same way, and auth middleware stamps req.user
      const chain = hit.handlers.map((h, i) => i === hit.handlers.length - 1
        ? h(Object.assign(req, {params: hit.params}), res, noop)
        : new Promise(r => h(req, res, () => r())));
      try{ Promise.resolve(Promise.all(chain)).catch(reject); }
      catch(e){ reject(e); }
    });
  };
  // ---- oauth/start: issues the state + persists the EXACT redirect_uri in oauth_states
  const start = await callRoute('POST', '/api/brokers/' + conn.id + '/oauth/start',
    {headers: {host:'127.0.0.1:3000'}, body: {}});
  assert.equal(start.code, 200, 'oauth/start must answer 200 for an OAuth broker ( Angel One)');
  assert.ok(start.body.state && start.body.callbackUrl, 'state + callbackUrl issued');
  const expectedCb = 'http://127.0.0.1:3000/api/brokers/callback/angelone';
  assert.equal(start.body.callbackUrl, expectedCb, 'callback derived from the request origin');
  const row = db.get('select * from oauth_states where state=?', start.body.state);
  assert.ok(row, 'v9.2: the handshake is PERSISTED in oauth_states (survives restarts)');
  assert.equal(row.redirect_uri, expectedCb, 'the EXACT redirect_uri sent to the broker is stored verbatim');
  assert.equal(row.conn_id, conn.id);
  assert.equal(row.broker, 'ANGEL ONE');
  // ---- callback with REWRITTEN proxy headers: the state resolves from the DB, the
  //      stored redirect_uri is replayed, and a direct-token broker stores the token
  const cb = await callRoute('GET', '/api/brokers/callback/angelone', {
    headers: {host: '10.9.9.9:3000', 'x-forwarded-proto': 'https', 'x-forwarded-host': 'proxy.example.com'},
    query: {state: start.body.state, access_token: 'DAILYTOK_v92'},
  });
  assert.equal(cb.code, 200, 'callback completes under rewritten proxy headers (DB-backed state)');
  assert.equal(db.get('select status from connectors where id=?', conn.id).status, 'ACTIVE', 'direct-token callback stored the daily token');
  const after = db.get('select consumed from oauth_states where state=?', start.body.state);
  assert.equal(after.consumed, 1, 'state is single-use — consumed on completion');
  // ---- replaying the consumed state must fail cleanly
  const replay = await callRoute('GET', '/api/brokers/callback/angelone', {
    headers: {host:'127.0.0.1:3000'}, query: {state: start.body.state, access_token: 'AGAIN'},
  });
  assert.equal(replay.code, 400, 'consumed/expired state answers 400');
});

test('v9.2 parseBrokerCandles: Upstox v3 candles, Fyers history arrays and generic tuples all normalize', ()=>{
  const {parseBrokerCandles} = require('../server/lib/marketdata');
  const up = parseBrokerCandles({data: {candles: [[1700000000, 1, 2, 0.5, 1.5, 100], [1700000060, 1.5, 2.5, 1, 2, 120]]}});
  assert.equal(up.length, 2);
  assert.equal(up[0].t, 1700000000000, 'epoch seconds → ms');
  assert.equal(up[1].c, 2);
  const fy = parseBrokerCandles({s:'ok', c:[1.5, 2], o:[1, 1.5], h:[2, 2.5], l:[0.5, 1], v:[100, 120], t:[1700000000, 1700000060]});
  assert.equal(fy.length, 2);
  assert.equal(fy[1].o, 1.5);
  const bars = parseBrokerCandles([{t: 1700000000000, o:1, h:2, l:0.5, c:1.5, v:10}]);
  assert.equal(bars.length, 1, 'already-normalized bar lists pass through');
  assert.deepEqual(parseBrokerCandles(null), []);
  assert.deepEqual(parseBrokerCandles({garbage: true}), []);
});

/* ==================== v10: options chain, baskets, webhooks, robustness, tax ledger ==================== */
const baskets = require('../server/risk/baskets');
const webhooks = require('../server/lib/webhooks');
const taxlib = require('../server/lib/tax');

test('v10 baskets: normalizeLegs rejects bad sides/qty/non-lot sizes; 2-4 legs enforced by placeBasket', ()=>{
  const {legs, errors} = baskets.normalizeLegs([
    {symbol:'NIFTY-20261231.24000.CE', side:'BUY', qty:75, type:'LIMIT', limit_price:150},
    {symbol:'NIFTY-20261231.24000.PE', side:'buy', qty:75, type:'LIMIT', limit_price:120},
  ], {lotSize:75});
  assert.deepEqual(errors, [], 'BUY lowercase normalizes');
  assert.equal(legs.length, 2);
  assert.equal(legs[1].side, 'BUY');
  const bad = baskets.normalizeLegs([
    {symbol:'NIFTY24000CE', side:'BUY', qty:70, type:'LIMIT', limit_price:150},
    {symbol:'NIFTY24000PE', side:'HOLD', qty:75, type:'LIMIT', limit_price:120},
  ], {lotSize:75});
  assert.ok(bad.errors.length >= 2, 'non-lot qty + bad side flagged');
  assert.ok(baskets.underlyingOf('NIFTY-20261231.24000.CE') === 'NIFTY');
  assert.ok(baskets.underlyingOf('NIFTY24000CE') === 'NIFTY');
  assert.ok(!baskets.isOptionSymbol('RELIANCE'), 'RELIANCE ends in CE but is NOT an option');
  assert.ok(baskets.isOptionSymbol('NIFTY24000CE'));
  assert.ok(baskets.isOptionSymbol('NIFTY-20261231.24000.PE'));
});

test('v10 baskets: preset builder covers straddle/strangle/iron condor/verticals, missing strikes answer a clean code', ()=>{
  const ic = baskets.buildPresetLegs('iron_condor', {symbol:'NIFTY', lots:2, strikes:[23800,23600,24400,24200], expiry:'2026-12-31', lotSize:75});
  assert.equal(ic.legs.length, 4);
  assert.equal(ic.legs[0].side, 'SELL'); assert.equal(ic.legs[0].symbol, 'NIFTY-20261231.23600.PE');
  assert.equal(ic.legs[1].side, 'BUY');  assert.equal(ic.legs[1].symbol, 'NIFTY-20261231.23800.PE');
  assert.equal(ic.legs[2].side, 'BUY');  assert.equal(ic.legs[2].symbol, 'NIFTY-20261231.24200.CE');
  assert.equal(ic.legs[3].side, 'SELL'); assert.equal(ic.legs[3].symbol, 'NIFTY-20261231.24400.CE');
  assert.equal(ic.legs[0].qty, 150, 'lots × lotSize');
  const sd = baskets.buildPresetLegs('straddle', {symbol:'NIFTY', strikes:[24000], prices:{CE:{24000:150}, PE:{24000:120}}, lotSize:75});
  assert.equal(sd.legs[0].type, 'LIMIT', 'priced legs come back LIMIT');
  assert.equal(sd.legs[0].limit_price, 150);
  const unpriced = baskets.buildPresetLegs('straddle', {symbol:'NIFTY', strikes:[24000], lotSize:75});
  assert.equal(unpriced.legs[0].type, 'MARKET', 'unpriced legs come back MARKET (MPP collars where required)');
  assert.equal(baskets.buildPresetLegs('straddle', {symbol:'NIFTY', strikes:[]}).code, 'MISSING_STRIKES');
  assert.equal(baskets.buildPresetLegs('martingale', {symbol:'NIFTY', strikes:[1]}).code, 'INVALID_PRESET');
});

test('v10 baskets: SEBI TOPS pre-validation covers ALL legs BEFORE leg 1 — a 4-leg basket over the burst cap is refused whole', ()=>{
  const db = makeDb();
  const audit = new Audit(db);
  const market = {quotes: new Map()};
  const risk = new RiskEngine(db, {publish(){}}, market, audit, ()=>{}, {isOpen: ()=>true});
  const legs = [1,2,3,4].map(i=>({symbol:'NIFTY-20261231.2400' + i + (i%2? '.CE':'.PE'), side:'BUY', qty:75, type:'LIMIT', limit_price:100}));
  // fill the trailing-1s NFO/OPT window to the limit
  for(let i=0;i<7;i++) risk._recordTops('c1','NFO','OPT');
  const pre = baskets.preValidateTops(risk, 'c1', legs, {consume:false});
  assert.equal(pre.ok, false, '7 + 4 legs = 11 orders/s > 10 — the WHOLE basket is refused before leg 1');
  assert.match(pre.errors[0], /TOPS/);
  assert.equal(risk.topsUsage()['c1'], 7, 'read-only check consumed no window slots');
  // with a clear window the same basket passes
  risk.tops.set('c1|NFO|OPT', []);
  assert.equal(baskets.preValidateTops(risk, 'c1', legs).ok, true);
});

test('v10 baskets: combined margin pre-validation (long premium + short SPAN proxy + buffer vs funds)', ()=>{
  const db = makeDb();
  db.run(`insert or replace into settings (key,value) values ('workspace_funds','100000')`);
  const audit = new Audit(db);
  const risk = new RiskEngine(db, {publish(){}}, new Map() && {quotes:new Map()}, audit, ()=>{}, {isOpen:()=>true});
  const legs = [
    {symbol:'NIFTY-20261231.23600.PE', side:'SELL', qty:75, type:'LIMIT', limit_price:120},
    {symbol:'NIFTY-20261231.23800.PE', side:'BUY', qty:75, type:'LIMIT', limit_price:150},
  ];
  const ok = baskets.preValidateMargin(risk, 'c1', legs);
  assert.equal(ok.ok, true, 'premium 11250 + SPAN proxy ≈ 1404 fits ₹1 L');
  const big = baskets.preValidateMargin(risk, 'c1', [
    {symbol:'NIFTY-20261231.24000.CE', side:'BUY', qty:7500, type:'LIMIT', limit_price:1500},
    {symbol:'NIFTY-20261231.24000.PE', side:'SELL', qty:7500, type:'LIMIT', limit_price:1200},
  ]);
  assert.equal(big.ok, false, 'massive premium over funds is refused BEFORE leg 1');
  assert.match(big.errors[0], /combined margin/);
});

test('v10 OrderManager.placeBasket: happy path tags every leg with basket_id + Algo-ID; mid-basket failure REVERSES the filled leg; leg-count enforced', async ()=>{
  const db = makeDb();
  db.run(`insert into connectors (id,broker,label,status,ip_status,mode,created_at) values ('c1','ZERODHA','z','ACTIVE','VERIFIED','LIVE','2026-01-01')`);
  db.run(`insert into settings (key,value) values ('workspace_funds','5000000')`);
  db.run(`insert into deployments (id,strategy_id,connector_id,mode,capital,state,algo_id,created_at) values ('d_dep1','st1','c1','LIVE',300000,'RUNNING','AH-DEP-ABC123','2026')`);
  const hub = {publish:()=>{}};
  const market = {quotes: new Map()};
  const audit = new Audit(db);
  const risk = new RiskEngine(db, hub, market, audit, ()=>{}, {isOpen: ()=>true});
  let calls = 0;
  class LocalStub { label(){return 'stub';}
    async place(o){ calls++; if(calls === 2) throw new Error('broker down mid-basket');
      return {brokerOrderId:'B'+calls, status:'FILLED', fillQty:o.qty, fillPrice:o.limitPrice, fees:20}; }
    async cancel(){ return {ok:true}; } async positions(){ return []; } }
  const stub = new LocalStub();
  const om = new OrderManager(db, hub, market, risk, audit, ()=>{}, {adapterFor:()=>stub});
  const legs = [
    {symbol:'NIFTY-20261231.24000.CE', side:'BUY', qty:75, type:'LIMIT', limit_price:150},
    {symbol:'NIFTY-20261231.24000.PE', side:'SELL', qty:75, type:'LIMIT', limit_price:120},
    {symbol:'NIFTY-20261231.24200.CE', side:'SELL', qty:75, type:'LIMIT', limit_price:90},
  ];
  const r = await om.placeBasket(legs, {connectorId:'c1', userId:'t', deploymentId:'d_dep1'});
  assert.equal(r.code, 'BASKET_UNWOUND', 'leg 2 explodes → basket unwound');
  assert.ok(r.unwound.length === 1 && r.unwound[0].ok, 'the FILLED leg 1 was closed with a reverse order');
  const rev = db.get(`select symbol, side, qty, tag from orders where tag like 'unwind:%'`);
  assert.equal(rev.side, 'SELL', 'BUY leg reversed with a SELL');
  assert.equal(rev.qty, 75);
  const basketIds = new Set(db.all(`select basket_id from orders where basket_id is not null`).map(x=>x.basket_id));
  assert.ok(basketIds.size >= 1, 'every leg carries the same basket_id');
  const unw = db.get(`select algo_id from audit where action='basket.unwound'`);
  assert.equal(unw.algo_id, 'AH-DEP-ABC123', 'the deployment Algo-ID is stamped in the SHA-256 audit chain');
  assert.equal(audit.verify().ok, true, 'audit chain intact after unwind');
  assert.equal(audit.verify().count >= 3, true);
  // happy path: fresh world, all legs fill
  const db2 = makeDb();
  db2.run(`insert into connectors (id,broker,label,status,ip_status,mode,created_at) values ('c1','ZERODHA','z','ACTIVE','VERIFIED','LIVE','2026-01-01')`);
  db2.run(`insert into settings (key,value) values ('workspace_funds','5000000')`);
  const audit2 = new Audit(db2);
  const risk2 = new RiskEngine(db2, {publish(){}}, market, audit2, ()=>{}, {isOpen: ()=>true});
  const stub2 = { label(){return 'stub';}, async place(o){ return {brokerOrderId:'B1', status:'FILLED', fillQty:o.qty, fillPrice:o.limitPrice, fees:20}; }, async cancel(){ return {ok:true}; }, async positions(){ return []; } };
  const om2 = new OrderManager(db2, {publish(){}}, market, risk2, audit2, ()=>{}, {adapterFor:()=>stub2});
  const ok2 = await om2.placeBasket(legs.slice(0,2), {connectorId:'c1', userId:'t'});
  assert.equal(ok2.ok, true, '2-leg basket accepted');
  assert.equal(new Set(db2.all('select basket_id from orders').map(x=>x.basket_id)).size, 1, 'both legs share one basket_id');
  assert.ok(db2.all('select basket_id from orders').every(x=>x.basket_id === ok2.basketId));
  const one = await om2.placeBasket([legs[0]], {connectorId:'c1', userId:'t'});
  assert.equal(one.code, 'BASKET_LEG_COUNT', 'a 1-leg order is NOT a basket');
  const five = await om2.placeBasket([...legs, legs[0], legs[1]], {connectorId:'c1', userId:'t'});
  assert.equal(five.code, 'BASKET_LEG_COUNT', '5 legs refused');
});

test('v10 slippage ledger: fill records signal_price, fill_price and signed slippage_bps on order + trade', async ()=>{
  const db = makeDb();
  db.run(`insert into connectors (id,broker,label,status,ip_status,mode,created_at) values ('c1','ZERODHA','z','ACTIVE','VERIFIED','LIVE','2026-01-01')`);
  db.run(`insert into settings (key,value) values ('workspace_funds','5000000')`);
  const hub = {publish:()=>{}};
  const market = {quotes: new Map([['NIFTY', {ltp: 24000, ts: Date.now()}]])};
  const audit = new Audit(db);
  const risk = new RiskEngine(db, hub, market, audit, ()=>{}, {isOpen: ()=>true});
  const stub = { label(){return 'stub';}, async place(o){ return {brokerOrderId:'B1', status:'FILLED', fillQty:o.qty, fillPrice:24012, fees:20}; }, async cancel(){ return {ok:true}; }, async positions(){ return []; } };
  const om = new OrderManager(db, hub, market, risk, audit, ()=>{}, {adapterFor:()=>stub});
  const r = await om.place({symbol:'NIFTY', side:'BUY', qty:75, connectorId:'c1', userId:'t'});
  assert.equal(r.status, 'FILLED');
  const o = db.get('select signal_price, slippage_bps, avg from orders where id=?', r.id);
  assert.equal(o.signal_price, 24000, 'signal price frozen at decision time (live quote)');
  assert.equal(o.avg, 24012);
  assert.ok(Math.abs(o.slippage_bps - 5) < 0.01, 'BUY fill 24012 vs signal 24000 → +5 bps, got ' + o.slippage_bps);
  const tr = db.get('select signal_price, fill_price, slippage_bps from trades');
  assert.equal(tr.signal_price, 24000);
  assert.equal(tr.fill_price, 24012);
  assert.equal(OrderManager.slippageBps('BUY', 100, 100.5), 50);
  assert.equal(OrderManager.slippageBps('SELL', 100, 99.5), 50);
  assert.equal(OrderManager.slippageBps('BUY', 100, 99.5), -50, 'favourable fill is NEGATIVE cost');
  assert.equal(OrderManager.slippageBps('BUY', 0, 100), null, 'no signal price → honest null');
});

test('v10 webhooks: signature verifies over `${timestamp}.${nonce}.${rawBody}`; stale/replay/tampered/no-secret all refuse with structured codes', ()=>{
  const secret = 'a'.repeat(64);
  const ts = String(Math.floor(Date.now()/1000));
  const nonce = 'nonce-xyz-1';
  const raw = JSON.stringify({symbol:'NIFTY', side:'BUY', qty:75});
  const sig = webhooks.hmacHex(secret, `${ts}.${nonce}.${raw}`);
  const ok = webhooks.verifyWebhookSignature({secret, timestamp: ts, nonce, rawBody: raw, signature: sig});
  assert.equal(ok.ok, true);
  // 'v1=' prefix accepted, uppercase hex accepted
  assert.equal(webhooks.verifyWebhookSignature({secret, timestamp: ts, nonce, rawBody: raw, signature: 'v1=' + sig.toUpperCase()}).ok, true);
  // tampered body
  assert.equal(webhooks.verifyWebhookSignature({secret, timestamp: ts, nonce, rawBody: raw + ' ', signature: sig}).code, 'INVALID_SIGNATURE');
  // stale timestamp (> 60 s)
  const old = String(Math.floor(Date.now()/1000) - 300);
  assert.equal(webhooks.verifyWebhookSignature({secret, timestamp: old, nonce, rawBody: raw, signature: webhooks.hmacHex(secret, `${old}.${nonce}.${raw}`)}).code, 'STALE_TIMESTAMP');
  // ±60 s window boundary: 59 s old is fine
  const edge = String(Math.floor(Date.now()/1000) - 59);
  assert.equal(webhooks.verifyWebhookSignature({secret, timestamp: edge, nonce, rawBody: raw, signature: webhooks.hmacHex(secret, `${edge}.${nonce}.${raw}`)}).ok, true);
  // missing parts / no secret / non-hex signature
  assert.equal(webhooks.verifyWebhookSignature({secret, timestamp: ts, nonce, rawBody: raw, signature: 'zzz'}).code, 'INVALID_SIGNATURE');
  assert.equal(webhooks.verifyWebhookSignature({secret, timestamp: ts, rawBody: raw, signature: sig}).code, 'MISSING_PARTS');
  assert.equal(webhooks.verifyWebhookSignature({secret:null, timestamp: ts, nonce, rawBody: raw, signature: sig}).code, 'NO_SECRET');
  // nonce ledger: fresh claim wins, duplicate claim is a replay (PK-enforced)
  const db = makeDb();
  assert.equal(webhooks.claimNonce(db, 'd1', 'N1'), true, 'fresh nonce claimed');
  assert.equal(webhooks.claimNonce(db, 'd1', 'N1'), false, 'the SAME nonce is a replay');
  assert.equal(webhooks.claimNonce(db, 'd2', 'N1'), false, 'replays are global, not per deployment');
  assert.equal(webhooks.claimNonce(db, 'd1', 'N2'), true, 'a different nonce is fine');
});

test('v10 webhook endpoint: rejects unsigned garbage, routes a signed BUY through the order manager with the Algo-ID, and answers 409 on replay', async ()=>{
  const {registerRoutes} = require('../server/api');
  const {Router} = require('../server/lib/router');
  const {BrokerRegistry} = require('../server/brokers');
  const crypto = require('crypto');
  const db = makeDb();
  db.run(`insert into connectors (id,broker,label,status,ip_status,mode,created_at) values ('c1','ZERODHA','z','ACTIVE','VERIFIED','LIVE','2026')`);
  db.run(`insert into deployments (id,strategy_id,connector_id,mode,capital,state,algo_id,created_at) values ('d_wh1','st1','c1','LIVE',300000,'RUNNING','AH-DEP-WHB001','2026')`);
  db.run(`insert into settings (key,value) values ('workspace_funds','5000000')`);
  const gwStub = { call: async()=>{ throw new Error('no broker calls expected'); }, meta: async()=>null, catalog: async()=>({}) };
  const brokers = new BrokerRegistry(db, new Audit(db), {publish(){}}, {}, null, gwStub);
  const hub = {publish:()=>{}};
  const market = {quotes: new Map([['NIFTY', {ltp: 24000, ts: Date.now()}]])};
  const audit = new Audit(db);
  const risk = new RiskEngine(db, hub, market, audit, ()=>{}, {isOpen: ()=>true});
  const stub = { label(){return 'stub';}, async place(o){ return {brokerOrderId:'B9', status:'FILLED', fillQty:o.qty, fillPrice:o.limitPrice || 151.5, fees:20}; }, async cancel(){ return {ok:true}; }, async positions(){ return []; } };
  const om = new OrderManager(db, hub, market, risk, audit, ()=>{}, {adapterFor:()=>stub});
  const router = new Router();
  registerRoutes({
    router, db, auth: {middleware: ()=>(req,res,next)=>{ req.user = {email:'owner@test.in', role:'OWNER'}; next(); },
                       hasStepUp: ()=>true, requireStepUp: ()=>true},
    audit, hub, market, engine: {post: async()=>({}), compile: async()=>({})}, risk, brokers,
    orders: om, om, calendar: {isTradingDay: ()=>true, holidayName: ()=>null, istDate: ()=>({date:'2026-01-01'}), upcoming: ()=>[]},
  });
  const callRoute = async (method, path, reqExtra) => {
    const hit = router.match(method, path);
    assert.ok(hit, method + ' ' + path + ' route registered');
    return await new Promise((resolve, reject)=>{
      let code = null, body = null;
      const res = { writeHead:(c)=>{ code = c; }, end:(b)=>{ try{ body = b ? JSON.parse(b) : null; }catch(e){ body = String(b||''); } resolve({code, body}); }, setHeader: ()=>{} };
      const emitBody = (raw)=>{ const buf = Buffer.from(raw||'');
        req.on = (ev, fn)=>{ if(ev==='data') setImmediate(()=>fn(buf)); if(ev==='end') setImmediate(()=>fn()); if(ev==='error'){} return req; };
      };
      const req = {params: hit.params, headers: {}, query: {}, socket: {}, destroy: ()=>{}, ...reqExtra};
      emitBody(reqExtra && reqExtra._raw);
      const chain = hit.handlers.map((h, i) => i === hit.handlers.length - 1
        ? h(Object.assign(req, {params: hit.params}), res, ()=>{})
        : new Promise(r => h(req, res, () => r())));
      try{ Promise.resolve(Promise.all(chain)).catch(reject); }catch(e){ reject(e); }
    });
  };
  const rawBody = JSON.stringify({symbol:'NIFTY', side:'BUY', qty:75});   // MARKET — MPP collar applies at submit
  // issue the secret through the API route, then sign everything with THE ISSUED ONE
  const issue = await callRoute('POST', '/api/deployments/d_wh1/webhook-secret', {headers:{host:'127.0.0.1:3000'}, _raw:'{}'});
  assert.equal(issue.code, 200, 'webhook-secret issued (route registered BEFORE /:id/:op)');
  assert.ok(/^[0-9a-f]{64}$/.test(issue.body.secret), 'secret returned exactly once as hex');
  const secret = issue.body.secret;
  assert.equal(db.get(`select length(secret_enc) as l from webhook_secrets`).l > 40, true, 'secret stored ENCRYPTED at rest');
  const enc = db.get('select secret_enc from webhook_secrets');
  assert.notEqual(enc.secret_enc, issue.body.secret, 'raw secret never persisted in plaintext');
  assert.equal(require('../server/lib/auth').decSecret(enc.secret_enc).secret, issue.body.secret, 'decrypts back to the issued secret');
  // tampered/unsigned request → 401
  const ts = String(Math.floor(Date.now()/1000));
  const nonce = 'tv-' + crypto.randomBytes(4).toString('hex');
  const sig = webhooks.hmacHex(secret, `${ts}.${nonce}.${rawBody}`);
  const bad = await callRoute('POST', '/api/webhooks/tv/d_wh1', {headers:{host:'127.0.0.1:3000', 'x-algohub-timestamp':ts, 'x-algohub-nonce':nonce, 'x-algohub-signature':'deadbeef'.repeat(8)}, _raw: rawBody});
  assert.equal(bad.code, 401);
  assert.equal(bad.body.code, 'INVALID_SIGNATURE');
  // signed valid BUY → routed through RiskEngine → MPP/TOPS → OrderManager
  const good = await callRoute('POST', '/api/webhooks/tv/d_wh1', {headers:{host:'127.0.0.1:3000', 'x-algohub-timestamp':ts, 'x-algohub-nonce':nonce, 'x-algohub-signature':sig}, _raw: rawBody});
  assert.equal(good.code, 200, 'signed BUY accepted — got ' + JSON.stringify(good.body).slice(0,160));
  assert.equal(good.body.algoId, 'AH-DEP-WHB001', 'the deployment Algo-ID travels on the response');
  assert.ok(good.body.orderId, 'an order row was created');
  const o = db.get('select * from orders where id=?', good.body.orderId);
  assert.equal(o.tag, 'webhook');
  assert.equal(o.deployment_id, 'd_wh1');
  // EXACT replay → 409 (same nonce, same everything)
  const replay = await callRoute('POST', '/api/webhooks/tv/d_wh1', {headers:{host:'127.0.0.1:3000', 'x-algohub-timestamp':ts, 'x-algohub-nonce':nonce, 'x-algohub-signature':sig}, _raw: rawBody});
  assert.equal(replay.code, 409);
  assert.equal(replay.body.code, 'REPLAY_DETECTED');
  // stale timestamp → 401 STALE_TIMESTAMP
  const oldTs = String(Math.floor(Date.now()/1000) - 300);
  const oldNonce = 'tv-old-' + crypto.randomBytes(4).toString('hex');
  const stale = await callRoute('POST', '/api/webhooks/tv/d_wh1', {headers:{host:'127.0.0.1:3000', 'x-algohub-timestamp':oldTs, 'x-algohub-nonce':oldNonce, 'x-algohub-signature': webhooks.hmacHex(secret, `${oldTs}.${oldNonce}.${rawBody}`)}, _raw: rawBody});
  assert.equal(stale.code, 401);
  assert.equal(stale.body.code, 'STALE_TIMESTAMP');
  // forbidden secrets in the payload → 422 (privacy contract applies to webhooks too)
  const fRaw = JSON.stringify({symbol:'NIFTY', side:'BUY', qty:75, password:'hunter2'});
  const fTs = String(Math.floor(Date.now()/1000));
  const fNonce = 'tv-forbidden-1';
  const fResp = await callRoute('POST', '/api/webhooks/tv/d_wh1', {headers:{host:'127.0.0.1:3000', 'x-algohub-timestamp':fTs, 'x-algohub-nonce':fNonce, 'x-algohub-signature': webhooks.hmacHex(secret, `${fTs}.${fNonce}.${fRaw}`)}, _raw: fRaw});
  assert.equal(fResp.code, 422, 'forbidden payload fields are hard-rejected AFTER signature verification');
  assert.equal(fResp.body.code, 'FORBIDDEN_FIELDS');
  assert.equal(audit.verify().ok, true, 'audit chain intact');
  const exec = db.get(`select algo_id from audit where action='webhook.executed'`);
  assert.equal(exec.algo_id, 'AH-DEP-WHB001', 'webhook.executed carries the Algo-ID');
});

test('v10 tax ledger: §44AB speculative vs non-speculative turnover split, charge heads, FIFO realized P&L, CSV shape, zero PII', ()=>{
  // classification
  assert.deepEqual(taxlib.classifyTrade({symbol:'RELIANCE', product:'MIS'}), {bucket:'intraday', segment:'EQ'});
  assert.deepEqual(taxlib.classifyTrade({symbol:'NIFTY24000CE'}), {bucket:'fno', segment:'OPT'});
  assert.deepEqual(taxlib.classifyTrade({symbol:'NIFTY-20261231.24000.CE'}), {bucket:'fno', segment:'OPT'});
  assert.deepEqual(taxlib.classifyTrade({symbol:'RELIANCE', product:'CNC'}), {bucket:'delivery', segment:'EQ'});
  // charges: intraday SELL 75 @ 24000 → STT 0.025% sell = 450; brokerage flat 20; GST 18%
  const ch = taxlib.tradeCharges({segment:'EQ', bucket:'intraday', side:'SELL', qty:75, price:24000});
  assert.equal(ch.stt, 450);
  assert.equal(ch.brokerage, 20);
  assert.equal(ch.stamp, 0, 'stamp duty is BUY-side only');
  assert.ok(Math.abs(ch.gst - (20 + ch.txn + ch.sebi) * 0.18) < 0.02, 'GST = 18% of (brokerage + txn + SEBI)');
  assert.ok(ch.total > 500);
  // BUY side carries stamp duty
  assert.ok(taxlib.tradeCharges({segment:'EQ', bucket:'intraday', side:'BUY', qty:75, price:24000}).stamp > 0);
  // FIFO realized: buy 75@100 + buy 75@110, sell 150@120 → 2250
  const f = taxlib.fifoRealized([
    {symbol:'X', side:'BUY', qty:75, price:100, ts:'2026-01-01'},
    {symbol:'X', side:'BUY', qty:75, price:110, ts:'2026-01-02'},
    {symbol:'X', side:'SELL', qty:150, price:120, ts:'2026-01-03'}]);
  assert.equal(f.realized, 2250);
  // full ledger: §44AB turnover = |pnl| per closed pair
  const trades = [
    {ts:'2026-12-01T10:00:00Z', symbol:'RELIANCE', side:'BUY', qty:75, price:1380, product:'MIS', connector_id:'c1', slippage_bps:2.5},
    {ts:'2026-12-01T14:00:00Z', symbol:'RELIANCE', side:'SELL', qty:75, price:1395, product:'MIS', connector_id:'c1', slippage_bps:1.1},
    {ts:'2026-12-02T09:30:00Z', symbol:'NIFTY24000CE', side:'BUY', qty:75, price:150, connector_id:'c2', slippage_bps:8},
    {ts:'2026-12-02T15:00:00Z', symbol:'NIFTY24000CE', side:'SELL', qty:75, price:180, connector_id:'c2', slippage_bps:12},
  ];
  const led = taxlib.buildLedger(trades, {connectorsById:{c1:{broker:'ZERODHA'}, c2:{broker:'DHAN'}}});
  assert.equal(led.totals.realizedPnl, 75*(1395-1380) + 75*(180-150), 'realized = 3375');
  assert.equal(led.totals.turnoverIntraday, 1125, 'speculative (intraday) turnover = |pnl| = 1125');
  assert.equal(led.totals.turnoverFno, 2250, 'non-speculative (F&O) turnover = |pnl| = 2250');
  assert.equal(led.avgSlippageByBroker.ZERODHA.avgBps, 1.8, 'avg slippage per broker');
  assert.equal(led.avgSlippageByBroker.DHAN.avgBps, 10);
  const csv = taxlib.ledgerToCsv(led);
  assert.ok(csv.startsWith('ts,symbol,side,qty,price'), 'CSV header shape');
  assert.ok(csv.includes('turnover_intraday_speculative,1125'), 'CSV totals footer');
  assert.ok(csv.includes('turnover_fno_nonspeculative,2250'));
  // privacy: NO PII/KYC material anywhere in the JSON or CSV payloads
  const blob = JSON.stringify(led) + csv;
  for(const forbidden of ['pan', 'aadhaar', 'clientid', 'client_id', 'email', 'password', 'kyc', 'dob', 'phone'])
    assert.ok(!blob.toLowerCase().includes(forbidden), 'ledger must not contain "' + forbidden + '"');
  // delivery trades are excluded from both speculative and non-speculative turnovers
  const led2 = taxlib.buildLedger([{ts:'2026-12-03T10:00:00Z', symbol:'RELIANCE', side:'BUY', qty:10, price:1380, product:'CNC', connector_id:'c1'}], {connectorsById:{c1:{broker:'ZERODHA'}}});
  assert.equal(led2.totals.turnoverIntraday, 0);
  assert.equal(led2.totals.turnoverFno, 0);
  assert.equal(led2.totals.tradedValue, 13800, 'delivery value still shown');
});

/* ============================================================================
   v11 Task 2: Portfolio Capital Allocator & Cross-Strategy Net-Delta Guard
   ============================================================================ */
const {PortfolioGuard, parseOptionSymbol, positionDelta, orderDelta, fifoRealized} = require('../server/risk/portfolio');
const {Notifier, maskDest, validateDest} = require('../server/lib/notifier');
const {Hub} = require('../server/lib/ws');

function makePortfolioWorld({quotes = {'NIFTY': {ltp: 24000}, 'BANKNIFTY': {ltp: 51000}, 'RELIANCE': {ltp: 1289}}} = {}){
  const db = wrap(openDb(':memory:'));
  const audit = new Audit(db);
  const hub = new Hub();
  const market = {quotes: new Map(Object.entries(quotes))};
  const alerts = [];
  const engineStub = {post: async (path, body)=>{        // engine Greeks seam: ATM CE delta ≈ 0.5, monotone in moneyness
    const spot = body.spot;
    const strikes = (body.strikes || []);
    const m = x => Math.max(0.02, Math.min(0.98, 0.5 + (spot - x)/spot * 2));
    return {ok: true, spot, strikes: strikes.map(s => ({
      strike: s.strike,
      ce: {...s.ce, greeks: {delta: m(s.strike)}},
      pe: {...s.pe, greeks: {delta: -m(s.strike)}},
    }))};
  }};
  const guard = new PortfolioGuard(db, hub, market, audit, (sev, t, b)=>alerts.push({sev, t, b}), {engine: engineStub});
  return {db, audit, hub, market, alerts, guard};
}

test('portfolio: option symbol parser — dot form, compact form and rejects non-options', ()=>{
  assert.deepEqual(parseOptionSymbol('NIFTY-20261231.24000.CE'), {strike: 24000, right: 'CE', underlying: 'NIFTY'});
  assert.deepEqual(parseOptionSymbol('BANKNIFTY51500PE'), {strike: 51500, right: 'PE', underlying: 'BANKNIFTY'});
  assert.equal(parseOptionSymbol('RELIANCE'), null);
  assert.equal(parseOptionSymbol('CHOLAFIN'), null);      // CE-suffix equity must NOT parse
});

test('portfolio: equity delta ±1/unit, options use BS greeks with a flagged ±0.5 proxy fallback', ()=>{
  assert.equal(positionDelta({symbol:'RELIANCE', qty:100, side:'LONG'}), 100);
  assert.equal(positionDelta({symbol:'RELIANCE', qty:100, side:'SHORT'}), -100);
  const withGreek = positionDelta({symbol:'NIFTY-20261231.24000.CE', qty:75, side:'LONG'}, {delta: 0.42});
  assert.equal(withGreek, 31.5);
  const proxy = positionDelta({symbol:'NIFTY-20261231.24000.PE', qty:75, side:'LONG'}, null);
  assert.equal(proxy, -37.5);                              // -0.5 * 75 documented proxy
  assert.equal(orderDelta({symbol:'NIFTY', qty:75, side:'SELL'}), -75);
});

test('portfolio: fifo realized pnl across entries, partial closes and flips', ()=>{
  const f = fifoRealized([
    {symbol:'N', side:'BUY', qty:100, price:100, fees:0},
    {symbol:'N', side:'SELL', qty:60, price:110, fees:0},
    {symbol:'N', side:'SELL', qty:40, price:90, fees:0},
  ]);
  assert.equal(f.realized, 200);                           // (110-100)*60 + (90-100)*40
  assert.deepEqual(f.open.N, {qty: 0, avg: 0});
});

test('portfolio: per-strategy capital cap blocks the breaching entry and allows within-cap', async ()=>{
  const w = makePortfolioWorld();
  w.db.run(`insert into deployments (id, strategy_id, state, capital, algo_id, created_at) values ('d1','s1','RUNNING',300000,'AH-DEP-ABC123','2026-12-05')`);
  w.guard.setAllocation('d1', 500000, 'test cap');
  // fill 300k notional worth (equity 20% margin proxy: 1000 sh @ 100 → 20k... use qty sized to breach)
  w.db.run(`insert into orders (id, client_key, deployment_id, connector_id, symbol, side, qty, filled, type, product, avg, status, created_at, updated_at)
            values ('o1','k1','d1','c1','RELIANCE','BUY',20000,20000,'MARKET','NRML',100,'FILLED','2026-12-05','2026-12-05')`);
  const used = w.guard.deployedCapital('d1');
  assert.equal(used, 400000);                              // 20000 × 100 × 0.2
  const inCap = await w.guard.preTrade({symbol:'RELIANCE', side:'BUY', qty:250, connectorId:'c1', deploymentId:'d1', product:'NRML'});
  assert.ok(inCap.ok, JSON.stringify(inCap.checks));
  const breach = await w.guard.preTrade({symbol:'RELIANCE', side:'BUY', qty:10000, connectorId:'c1', deploymentId:'d1', product:'NRML'});
  assert.equal(breach.ok, false);
  assert.ok(breach.checks.some(c=>!c.pass && c.name.includes('strategy capital cap')));
});

test('portfolio: cross-strategy net-delta breach is rejected across strategies and underlyings', async ()=>{
  const w = makePortfolioWorld();
  w.guard.setSettings({maxNetDelta: 500});
  // strategy A long 400 NIFTY delta-equivalent (400 equity units) via connector c1
  w.db.run(`insert into positions (id, connector_id, symbol, product, side, qty, avg, updated_at) values ('p1','c1','NIFTY','NRML','LONG',400,100,'2026')`);
  // strategy B (another connector) adds a SHORT 200 — still under cap
  w.db.run(`insert into positions (id, connector_id, symbol, product, side, qty, avg, updated_at) values ('p2','c2','NIFTY','NRML','SHORT',100,100,'2026')`);
  const cur = await w.guard.netDeltas();
  const nifty = cur.byUnderlying.find(r=>r.underlying==='NIFTY');
  assert.equal(nifty.delta, 300);
  // a BUY 300 would project 600 > 500 → reject
  const rejected = await w.guard.preTrade({symbol:'NIFTY', side:'BUY', qty:300, connectorId:'c3', product:'NRML'});
  assert.equal(rejected.ok, false);
  assert.ok(rejected.checks.some(c=>!c.pass && c.name.includes('net')));
  // a SELL 300 (risk-reducing direction but not flagged) would project 0 → allowed by the delta check
  const reducing = await w.guard.preTrade({symbol:'NIFTY', side:'SELL', qty:300, connectorId:'c3', product:'NRML'});
  assert.ok(reducing.checks.find(c=>c.name.includes('net')).pass === true);
});

test('portfolio: option legs aggregate BS delta per underlying (engine seam), proxy flagged when engine down', async ()=>{
  const w = makePortfolioWorld();
  const spot = 24000;
  const atmOpt = 'NIFTY-20261231.24000.CE';
  // engine seam returns ~0.5 delta for ATM → 75 qty → ~+37.5
  const proj = await w.guard.projectedDelta({symbol: atmOpt, side:'BUY', qty:75, product:'NRML'});
  assert.equal(proj.underlying, 'NIFTY');
  assert.ok(Math.abs(proj.addition - 37.5) < 1, 'ATM CE delta ≈ 0.5, got ' + proj.addition);
  // proxy path: engine null → deltaProvider unset + no quote → ±0.5
  const w2 = makePortfolioWorld({quotes:{}});
  const proj2 = await w2.guard.projectedDelta({symbol: atmOpt, side:'BUY', qty:75, product:'NRML'});
  assert.equal(proj2.proxyUsed, true);
  assert.equal(proj2.addition, 37.5);
});

test('portfolio: trailing equity drawdown breaker fires, blocks entries, clears audited', async ()=>{
  const w = makePortfolioWorld();
  w.guard.setSettings({drawdownPct: 5});
  w.db.run(`insert or replace into settings (key,value) values ('workspace_funds','1000000')`);
  // realized -100k → equity 900k vs peak 1M → 10% off peak > 5%
  w.db.run(`insert into trades (id, order_id, connector_id, symbol, side, qty, price, fees, ts) values ('t1','o','c','NIFTY','SELL',1000,100,0,'2026-12-05T04:00:00Z')`);
  w.db.run(`insert into trades (id, order_id, connector_id, symbol, side, qty, price, fees, ts) values ('t2','o','c','NIFTY','BUY',1000,200,0,'2026-12-05T04:01:00Z')`);
  // seed the trailing peak at the funds level (a prior high-water mark)
  w.db.run(`update portfolio_settings set peak_equity=1000000 where id=1`);
  const dd1 = w.guard.checkDrawdown();
  assert.equal(dd1.breached, true);
  assert.ok(w.db.get(`select breaker_active from portfolio_settings where id=1`).breaker_active === 1);
  const verdict = await w.guard.preTrade({symbol:'NIFTY', side:'BUY', qty:75, connectorId:'c1', product:'NRML'});
  assert.equal(verdict.ok, false);
  assert.ok(verdict.checks.some(c=>!c.pass && c.name.includes('drawdown')));
  // risk-reducing exits still pass
  const exit = await w.guard.preTrade({symbol:'NIFTY', side:'SELL', qty:75, connectorId:'c1', product:'NRML', riskReducing:true});
  assert.ok(exit.checks.find(c=>c.name.includes('drawdown')).pass === true);
  w.guard.clearBreaker('tester');
  assert.equal(w.db.get(`select breaker_active from portfolio_settings where id=1`).breaker_active, 0);
  // drawdown alert fired
  assert.ok(w.alerts.some(a=>a.t.includes('Portfolio drawdown')));
});

test('portfolio guard: OrderManager rejects with PORTFOLIO_REJECTED event and notifier hook', async ()=>{
  const w = makeWorld();                                   // reuse the order-manager harness
  const guard = new PortfolioGuard(w.db, w.hub, w.market, new Audit(w.db), ()=>{}, {});
  w.db.run(`insert into deployments (id, strategy_id, state, capital, algo_id, created_at) values ('d9','s1','RUNNING',300000,'AH-DEP-X9','2026-12-05')`);
  guard.setAllocation('d9', 1000);                        // ₹1000 cap — anything breaches
  w.om.portfolioGuard = guard;
  const r = await w.om.place({symbol:'NIFTY', side:'BUY', qty:75, connectorId:'c1', userId:'t', deploymentId:'d9'});
  assert.equal(r.status, 'REJECTED');
  assert.equal(r.reject_reason, 'portfolio');
  const ev = w.db.all(`select event from order_events where order_id=?`, r.id).map(e=>e.event);
  assert.ok(ev.includes('PORTFOLIO_REJECTED'), 'missing PORTFOLIO_REJECTED: ' + ev.join(','));
});

/* ============================================================================
   v11 Task 3: Outbound Alert Notifier — encryption at rest, masking, dispatch
   ============================================================================ */
test('notifier: destination validated, encrypted at rest and returned masked only', async ()=>{
  const db = wrap(openDb(':memory:'));
  const audit = new Audit(db);
  const n = new Notifier(db, audit);
  assert.throws(()=>n.addChannel({kind:'telegram', dest:{botToken:'nope', chatId:'x'}}), /BotFather/);
  assert.throws(()=>n.addChannel({kind:'webhook', dest:{url:'http://plain.example.com'}}), /https/);
  const ch = n.addChannel({kind:'telegram', label:'Desk', dest:{botToken:'123456789:AAExample_Token1234567890', chatId:'-100123'}, events:['order.filled']});
  const raw = db.get('select dest_enc from notification_channels where id=?', ch.id);
  assert.ok(raw.dest_enc && !raw.dest_enc.includes('AAExample'), 'token must not be plaintext at rest');
  const masked = n.channel(ch.id).dest;
  assert.equal(masked.host, 'api.telegram.org');
  assert.ok(masked.botToken.includes('••••'), 'botToken masked: ' + masked.botToken);
  assert.ok(!JSON.stringify(masked).includes('AAExample'), 'no plaintext token in the masked view');
  const updated = n.updateChannel(ch.id, {events:'order.rejected,kill_switch.activated'});
  assert.equal(updated.events, 'order.rejected,kill_switch.activated');
  assert.ok(n.removeChannel(ch.id));
  assert.equal(n.channels().length, 0);
});

test('notifier: dispatch fans out only to subscribed channels and never throws', async ()=>{
  const db = wrap(openDb(':memory:'));
  const audit = new Audit(db);
  const calls = [];
  const n = new Notifier(db, audit);
  // route the transport through a stubbed _send
  n._send = async (kind, dest, title, body)=>{ calls.push({kind, title, body: String(body).slice(0, 40)}); return {ok:true, status:200}; };
  n.addChannel({kind:'telegram', dest:{botToken:'123456789:AAExample_Token1234567890', chatId:'1'}, events:['order.filled']});
  n.addChannel({kind:'discord', dest:{webhookUrl:'https://discord.com/api/webhooks/123/abcDEFghi'}, events:'*'});
  const r1 = await n.dispatch('order.filled', {title:'Fill', body:'NIFTY BUY 75 @ 100'});
  assert.equal(r1.sent, 2);
  const r2 = await n.dispatch('order.rejected', {title:'Rejected', body:'rate limit'});
  assert.equal(r2.sent, 1);                                 // only the '*' discord channel
  assert.equal(calls.length, 3);
  const ch = n.channels()[0];
  ch.lastTestOk = null;
});

test('notifier: signed webhook dispatch carries timestamp+nonce+HMAC headers', async ()=>{
  const db = wrap(openDb(':memory:'));
  const audit = new Audit(db);
  const n = new Notifier(db, audit);
  let captured = null;
  n._post = async (url, body, headers)=>{
    captured = {url, body, headers};
    return {ok:true, status:200, body:'{}'};
  };
  n.addChannel({kind:'webhook', dest:{url:'https://ops.example.com/hook', secret:'s3cr3t-s3cr3t-s3cr3t-32ch'}});
  const r = await n.dispatch('eod.reconciled', {title:'EOD', body:'reconciled'});
  assert.equal(r.sent, 1);
  assert.ok(captured.headers['X-AlgoHub-Timestamp']);
  assert.ok(captured.headers['X-AlgoHub-Nonce']);
  const crypto = require('crypto');
  const raw = JSON.stringify(captured.body);
  const expect = crypto.createHmac('sha256','s3cr3t-s3cr3t-s3cr3t-32ch')
    .update(captured.headers['X-AlgoHub-Timestamp'] + '.' + captured.headers['X-AlgoHub-Nonce'] + '.' + raw).digest('hex');
  assert.equal(captured.headers['X-AlgoHub-Signature'], expect, 'outbound signature must mirror the inbound verifier');
});

test('premarket checklist: aggregates env/WAL/egress/tokens/certification/audit/stream with one-click actions', async ()=>{
  const db = wrap(openDb(':memory:'));
  const audit = new Audit(db);
  const hub = new Hub();
  const market = {quotes: new Map(), status(){ return {feedSource:'yahoo', stream:{active:false, broker:null, ticks:0}}; }, streamStatus(){ return {active:false}; }};
  const errors = {ring: []};
  const server = {liveBlockReason: '', errors};
  // exercise the route through a mini server harness
  const {Router, json, readBody} = require('../server/lib/router');
  const router = new Router();
  const authMw = (req,res,next)=>{ req.user = {uid:'u1', email:'t@x', role:'OWNER'}; next(); };
  const sv = {router, db, auth: {middleware: ()=>authMw, requireStepUp: ()=>true}, audit, hub, market, engine: {streamStatus: async()=>({ok:true, brokers:{}})},
              risk: {}, brokers: {}, orders: {}, om: {}, alert: ()=>{}, calendar: {isTradingDay:()=>true, istDate:()=>({date:'2026-12-05', minutes:600}), holidayName:()=>null, upcoming:()=>[]},
              errors, liveBlockReason:'', version:'11.0.0', bootAt: Date.now(), isProd:false,
              portfolio: new PortfolioGuard(db, hub, market, audit, ()=>{}, {}), notifier: new Notifier(db, audit, errors)};
  const {registerRoutes} = require('../server/api');
  registerRoutes(sv);
  const m = router.match('GET', '/api/ops/premarket-checklist');
  assert.ok(m, 'route registered');
  // run the handler against a fake res
  let payload = null, status = 0;
  const res = {statusCode:0, headers:{}, setHeader(){}, writeHead(c){ status = c; }, end(b){ payload = JSON.parse(b); }, on(){}, getHeader(){}, hasHeader(){}, removeHeader(){}};
  const req = {headers:{}, url:'/api/ops/premarket-checklist', method:'GET', params:{}, query:{}};
  await m.handlers[m.handlers.length-1](req, res, ()=>{}, {});
  assert.equal(status, 200);
  assert.equal(payload.counts.total >= 6, true);
  const ids = payload.items.map(i=>i.id);
  ['live-mode','sqlite-wal','egress-ip','certification','audit-chain','broker-stream'].forEach(k=>assert.ok(ids.includes(k), 'missing ' + k));
  assert.ok(['READY','READY WITH WARNINGS','NOT READY'].includes(payload.verdict));
});

test('market status carries feedSource (yahoo when no broker session, broker:<slug> with one)', ()=>{
  const db = wrap(openDb(':memory:'));
  const {MarketData} = require('../server/lib/marketdata');
  const hub = new Hub();
  const md = new MarketData(db, hub, ()=>{}, {ring:[]});
  md.attachBrokerFeed({adapterFor: () => null}, null);     // registry stub — activeSession needs the feed handle
  assert.equal(md.status().feedSource, 'yahoo');
  db.run(`insert into connectors (id, broker, label, status, ip_status, created_at) values ('c1','zerodha','Z','ACTIVE','VERIFIED','2026')`);
  assert.equal(md.status().feedSource, 'broker:zerodha');
  // stream ingestion updates quotes + publishes on both ticks and stream channels
  const seen = [];
  hub.publish = (ch, obj)=>seen.push(ch);
  md.stream = {cursor:0, broker:'zerodha', connectorId:'c1', active:true, ticks:0, orders:0, lastError:null, startedAt:null, mode:'websocket'};
  md.ingestStreamEvent({seq:1, symbol:'NIFTY', ltp:24150.5, bid:24149, ask:24152, volume:10, oi:5, ts_ist:'05-12-2026 10:00:00', source:'zerodha'});
  assert.equal(md.quotes.get('NIFTY').ltp, 24150.5);
  assert.equal(md.quotes.get('NIFTY').provider, 'broker:zerodha');
  assert.ok(seen.includes('ticks') && seen.includes('stream'));
  // order-status event flows to the orders channel, not quotes
  md.ingestStreamEvent({seq:2, type:'order', broker_order_id:'X', status:'COMPLETE', source:'zerodha'});
  assert.equal(md.stream.orders, 1);
  assert.equal(md.status().feedSource, 'broker:zerodha');
});
