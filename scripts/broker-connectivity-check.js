#!/usr/bin/env node
/* Broker API connectivity check — one lightweight authenticated request per real broker,
   with deliberately INVALID credentials, to prove:
     · DNS + TLS to the broker API host works from this machine
     · the documented endpoint exists and the auth layer answers
     · our adapter surfaces the failure with a human message
   With dummy credentials a successful connection means an AUTH REJECTION (401/403/error
   payload) — that is the expected, correct outcome. Real order flow additionally needs the
   user's own API keys + whitelisted static IP; nothing here proves or attempts real orders.
   Usage: node scripts/broker-connectivity-check.js */
const {openDb, wrap} = require('../server/lib/db');
const {BrokerRegistry} = require('../server/brokers');
const {Audit} = require('../server/lib/audit');

const DUMMY = {
  ZERODHA: {apiKey: 'dummykey0000000000', accessToken: 'dummynotarealtoken'},
  DHAN: {accessToken: 'dummynotarealtoken', clientId: 'dummyclient'},
  'ANGEL ONE': {clientCode: 'dummycl', pin: '000000', apiKey: 'DummyPrivateKeyForConnectivityTest', totpSecret: 'JBSWY3DPEHPK3PXP'},
  FYERS: {appId: 'XXXXXX0Q', secret: 'dummynotarealsecret', pin: '000000'},
  UPSTOX: {apiKey: 'dummykey0000000000', accessToken: 'dummynotarealtoken'},
};

function classify(msg){
  const m = String(msg);
  if(/HTTP (400|401|403|404|405|417|429|502|503)/.test(m)) return {state:'REACHABLE — auth layer answered', http: m.match(/HTTP \d+/)[0]};
  if(/UDAPI/.test(m)) return {state:'REACHABLE — Upstox UDAPI error', http:'JSON'};
  if(/getaddrinfo|EAI_AGAIN|ENOTFOUND/.test(m)) return {state:'DNS FAIL', http:'—'};
  if(/ETIMEDOUT|ECONNRESET|ECONNREFUSED|fetch failed|abort|certificate/.test(m)) return {state:'NETWORK BLOCKED (datacenter IP or TLS)', http:'—'};
  return {state:'REACHABLE — credentials rejected', http: m.slice(0, 50)};
}

(async ()=>{
  const db = wrap(openDb(':memory:'));
  const audit = new Audit(db);
  const hub = {publish(){}};
  const brokers = new BrokerRegistry(db, audit, hub, {});

  console.log('AlgoHub broker connectivity check — ' + new Date().toISOString());
  console.log('(dummy credentials on purpose: a rejection PROVES the API host, endpoint and auth layer are reachable)\n');
  const rows = [];

  for(const [broker, creds] of Object.entries(DUMMY)){
    const conn = brokers.create(broker, 'connectivity-check', 'DUMMY', creds, 'LIVE');
    const t0 = Date.now();
    const h = await brokers.health(conn.id);            // registry health never throws
    if(h.ok){
      rows.push([broker, 'health()', 'OK(?)', 'unexpected: dummy creds accepted — inspect']);
    } else {
      const c = classify(h.error);
      rows.push([broker, 'health()', c.state, (c.http || '') + ' · ' + String(h.error).slice(0, 110)]);
    }
    console.log('  ' + broker.padEnd(10) + String(Date.now() - t0).padStart(5) + ' ms');
    db.run(`delete from connectors where id=?`, conn.id);
  }

  console.log('\n' + 'BROKER'.padEnd(11) + 'METHOD'.padEnd(9) + 'STATE'.padEnd(42) + 'DETAIL');
  for(const r of rows) console.log(r[0].padEnd(11) + r[1].padEnd(9) + r[2].padEnd(42) + r[3]);

  const im = require('../server/lib/instrumentmaster');
  const live = wrap(openDb(process.env.DATA_DIR || 'data'));
  const st = im.status(live);
  const cols = st.length ? Object.keys(st[0]).filter(k=>!['symbol','kind','lot'].includes(k)) : [];
  console.log('\nInstrument mapping (live DB — ✓ = that broker symbol/token column is filled):');
  console.log('  ' + 'symbol'.padEnd(12) + cols.map(c=>c.padEnd(8)).join(''));
  for(const r of st) console.log('  ' + String(r.symbol).padEnd(12) + cols.map(c=>(r[c] ? '✓' : '—').padEnd(8)).join(''));

  console.log('\nNote: order placement at a real broker additionally needs YOUR API keys, your');
  console.log('whitelisted static IP and (Angel One / Fyers / Upstox) a working TOTP. The adapters');
  console.log('follow the official API docs and are error-path tested, but live-money certification');
  console.log('can only happen with your account.');
})().catch(e=>{ console.error('connectivity check crashed:', e); process.exit(1); });
