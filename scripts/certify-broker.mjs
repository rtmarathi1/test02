#!/usr/bin/env node
/* Live Broker Certification CLI (v9).
   Runs the SAME five-step harness as the Brokers-tab modal and the REST route
   (server/lib/certify.js) directly against the local data directory — no server restarts.

   Usage:
     node scripts/certify-broker.mjs --connector c_abc123def0 [--dry-run] [--live] [--ltp 1420.5]
     node scripts/certify-broker.mjs --list                       # show connectors + cert status

   Steps: 1 session (daily 2FA/OAuth token) · 2 health+funds margin reads · 3 positions +
   instrument-master token for RELIANCE · 4 LIVE canary (1-lot far-from-market LIMIT →
   modify 1 tick → cancel → broker book CANCELLED + flat; --live consent, NEVER in
   --dry-run) · 5 SHA-256 audit chain + Algo-ID.

   The canary needs a reference price for the benchmark (RELIANCE):
     --ltp <price>   use this price explicitly, or
     (auto)          live quote from the running server (ALGOHUB_URL, default
                     http://127.0.0.1:3000) when ALGOHUB_CLI_EMAIL + ALGOHUB_CLI_PASSWORD
                     are set; otherwise the canary step is skipped with a clear reason.
   Exit code: 0 when every required step passed, 1 otherwise. */
'use strict';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import path from 'path';
const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const arg = (name, def)=>{ const i = process.argv.indexOf(name); return i > 0 && process.argv[i+1] ? process.argv[i+1] : def; };
const flag = name => process.argv.includes(name);
const DATA_DIR = arg('--data', process.env.DATA_DIR || path.join(__dirname, '..', 'data'));
const BASE = (process.env.ALGOHUB_URL || 'http://127.0.0.1:3000').replace(/\/+$/, '');
const connArg = arg('--connector', null);
const dryRun = flag('--dry-run'), live = flag('--live');
const ltpArg = Number(arg('--ltp', NaN));

if(!connArg && !flag('--list')){
  console.error('usage: node scripts/certify-broker.mjs --connector <id> [--dry-run] [--live] [--ltp PRICE]  (or --list)');
  process.exit(1);
}

/* in-process service stack (same wiring as server/index.js, minus HTTP/WS) */
const {wrap, openDb} = require('../server/lib/db');
const {Audit} = require('../server/lib/audit');
const {BrokerRegistry} = require('../server/brokers');
const {Gateway} = require('../server/lib/gateway');

const db = wrap(openDb(DATA_DIR));
const audit = new Audit(db);
const hub = {publish: ()=>{}, count: ()=>0};
const market = {quotes: new Map(), status: ()=>({})};
const gateway = new Gateway(process.env.ENGINE_URL || 'http://127.0.0.1:8111');
const brokers = new BrokerRegistry(db, audit, hub, market, null, gateway);

function listConnectors(){
  const rows = db.all(`select id, broker, mode, status, certified_at from connectors order by created_at`);
  console.log('connectors in ' + DATA_DIR + ':');
  for(const c of rows){
    const report = (()=>{ try{ return c.certified_at ? JSON.parse(db.get('select certification_report r from connectors where id=?', c.id).r || '{}') : null; }catch(e){ return null; } })();
    console.log('  ' + c.id + '  ' + c.broker.padEnd(10) + ' ' + c.mode.padEnd(6) + ' ' + (c.status || '').padEnd(18)
      + (report ? (report.ok && !report.dryRun ? 'CERTIFIED ' + String(report.at).slice(0, 19) : (report.dryRun ? 'dry-run-ok' : 'CERT-FAILED') + ' ' + String(c.certified_at).slice(0, 19)) : 'UNVERIFIED'));
  }
  return 0;
}

async function canaryPriceOf(){
  if(Number.isFinite(ltpArg) && ltpArg > 0) return {ltp: ltpArg, source: '--ltp flag'};
  if(process.env.ALGOHUB_CLI_EMAIL && process.env.ALGOHUB_CLI_PASSWORD){
    try{
      const login = await fetch(BASE + '/api/auth/login', {method:'POST', headers:{'Content-Type':'application/json'},
        body: JSON.stringify({email: process.env.ALGOHUB_CLI_EMAIL, password: process.env.ALGOHUB_CLI_PASSWORD})}).then(r=>r.json());
      if(login && login.token){
        const q = await fetch(BASE + '/api/market/quotes', {headers:{Authorization: 'Bearer ' + login.token}}).then(r=>r.json());
        const ltp = q && q.quotes && q.quotes.RELIANCE && Number(q.quotes.RELIANCE.ltp);
        if(ltp > 0) return {ltp, source: 'live feed @ ' + BASE};
      }
    }catch(e){ /* fall through */ }
  }
  return null;
}

async function main(){
  if(flag('--list')) return listConnectors();
  const conn = db.get('select * from connectors where id=?', connArg);
  if(!conn){ console.error('no such connector: ' + connArg + '  (use --list)'); return 1; }
  const quoteOf = sym => { const p = canaryPriceSync; return p ? {ltp: p} : null; };
  /* the price probe is async — resolve it BEFORE the harness so quoteOf stays sync */
  canaryPriceSync = null;
  const price = await canaryPriceOf();
  if(price){ canaryPriceSync = price.ltp; console.log('canary reference price: RELIANCE ' + price.ltp + ' (' + price.source + ')'); }

  console.log('certifying ' + conn.id + ' — ' + conn.broker + ' [' + conn.mode + ']  dry-run=' + dryRun + '  canary=' + (live ? 'REQUESTED' : 'no'));
  const report = await require('../server/lib/certify').certifyConnector(
    {db, audit, brokers, quoteOf}, conn.id, {dryRun, confirmLive: live, actor: 'cli:certify-broker'});

  for(const s of report.steps){
    const mark = s.skipped ? '⏭ SKIP' : (s.ok ? '✓ PASS' : '✗ FAIL');
    console.log('  [' + mark + '] step ' + s.n + ' — ' + s.name);
    console.log('         ' + s.detail);
  }
  console.log('\nverdict: ' + (report.ok ? (report.dryRun ? 'DRY-RUN PASS (read-only)' : 'CERTIFIED') : 'FAILED') + '  ·  Algo-ID ' + report.algoId
    + '  ·  report persisted on the connector' + (report.canary && report.canary.orderId ? '  ·  canary order ' + report.canary.orderId : ''));
  return report.ok ? 0 : 1;
}

let canaryPriceSync = null;
main().then(code=>process.exit(code)).catch(e=>{ console.error('certification error: ' + (e.message || e)); process.exit(1); });
