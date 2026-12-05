#!/usr/bin/env node
/* run-ui-audit.mjs — standalone runner for the headless UI click-audit.
   Provisions a fresh USER + ADMIN pair, then runs scripts/ui-audit.mjs.
   Usage: node scripts/run-ui-audit.mjs   (BASE env overrides the target)

   ISOLATION CONTRACT (enterprise): both provisioned accounts (and their sessions)
   are deleted from the database in a `finally` cleanup block — running the audit
   leaves ZERO rows behind in data/. The audit trail itself is append-only and is
   intentionally never rewritten by a test. */
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';
const require = createRequire(import.meta.url);
const { openDb, wrap } = require('../server/lib/db');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.BASE || 'http://localhost:3000';
const DB_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const stamp = Date.now();
const pw = 'secret12345';
const user = { email: `uia_${stamp}@test.in`, password: pw };
const admin = { email: `uia_adm_${stamp}@test.in`, password: pw };

const signup = async (body) => {
  const r = await fetch(BASE + '/api/auth/signup', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body) });
  if(r.status !== 200) throw new Error('signup failed: ' + (await r.text()).slice(0, 120));
};
await signup({ email: user.email, name:'UI Audit', password: pw });
await signup({ email: admin.email, name:'UI Audit Ops', password: pw });
const adb = wrap(openDb(DB_DIR));
adb.run(`update users set role='ADMIN' where email=?`, admin.email);   // local, audited provisioning op
try{ adb.raw.close(); }catch(e){}

/* seed one valid strategy for the Research-lab leg — on an isolated (fresh) database
   the provisioned user has no strategies and the backtest leg would 400 */
const login = await (await fetch(BASE + '/api/auth/login', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({email: user.email, password: pw}) })).json();
const goodDef = {universe:{inst:'NIFTY'}, schedule:{days:['MON','TUE','WED','THU','FRI'], windows:[['09:30','14:45']], squareOff:'15:05', timeframe:'1d'},
  conditions:[{b:'EMA cross', p:{fast:9, slow:21}}, {b:'N of M', p:{of:1, m:1}}],
  exits:[{b:'ATR stop', p:{mult:2, period:14}}, {b:'Target', p:{r:2}}, {b:'Time exit', p:{bars:10}}],
  sizing:{mode:'Fixed risk', p:{riskPct:0.5}}, risk:{dailyLossPct:1}, failure:{stale:'x', disconnect:'x', token:'x', partial:'x', reject:'x'}};
const seedStrat = await (await fetch(BASE + '/api/strategies', { method:'POST', headers:{'Content-Type':'application/json', Authorization:'Bearer ' + login.token}, body: JSON.stringify({name:'UI Audit EMA Pack', family:'Trend', definition: goodDef}) })).json();
if(!seedStrat.id) throw new Error('seed strategy failed: ' + JSON.stringify(seedStrat).slice(0, 140));
console.log('[seed] strategy ' + seedStrat.id + ' created for the research leg');

/* seed one IP-verified connector for the deployment-modal + Brokers-readiness legs —
   on an isolated (fresh) database no connector exists and those modals are gated on it */
const seedConn = await (await fetch(BASE + '/api/brokers', { method:'POST', headers:{'Content-Type':'application/json', Authorization:'Bearer ' + login.token}, body: JSON.stringify({broker:'ZERODHA', label:'UI Audit probe', clientId:'UIA-E2E', secrets:{apiKey:'uia-key', apiSecret:'uia-secret'}}) })).json();
let seedConnId = null;
if(seedConn.connector && seedConn.connector.id){
  seedConnId = seedConn.connector.id;
  await fetch(BASE + '/api/brokers/' + seedConnId + '/ip-verified', { method:'POST', headers:{'Content-Type':'application/json', Authorization:'Bearer ' + login.token}, body:'{}' });
  console.log('[seed] connector ' + seedConnId + ' created (IP verified) for the deployment legs');
}

function cleanup(){
  let db = null;
  try{
    db = wrap(openDb(DB_DIR));
    if(seedStrat.id){
      db.run('delete from strategy_versions where strategy_id=?', seedStrat.id);
      db.run('delete from strategies where id=?', seedStrat.id);
    }
    if(seedConnId){
      db.run('delete from orders where connector_id=?', seedConnId);
      db.run('delete from connectors where id=?', seedConnId);
    }
    for(const email of [user.email, admin.email]){
      const u = db.get('select id from users where email=?', email);
      if(u){ db.run('delete from sessions where user_id=?', u.id); db.run('delete from users where id=?', u.id); }
    }
    console.log('[cleanup] UI-audit accounts + seed strategy + seed connector removed — data/ left clean');
  }catch(e){
    console.error('[cleanup] FAILED:', String(e.message||e));
  }finally{
    try{ if(db) db.raw.close(); }catch(e){}
  }
}

const { uiAudit } = await import('./ui-audit.mjs');
console.log('== AlgoHub UI audit (user ' + user.email + ' / admin ' + admin.email + ') ==');
try{
  const r = await uiAudit({ BASE, user, admin });
  console.log(`\n== UI audit: ${r.passed} passed, ${r.failed} failed ==`);
  if(r.findings.length) console.log('findings:\n  - ' + r.findings.join('\n  - '));
  process.exitCode = r.failed ? 1 : 0;
}catch(e){
  console.error('UI audit crashed:', String(e.message || e).slice(0, 400));
  process.exitCode = 1;
}finally{
  cleanup();
}
