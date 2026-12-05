#!/usr/bin/env node
/* purge-paper — remove the PAPER connector and every row linked to it.
   Run with the server STOPPED. Backs up the DB to backups/ first, then purges:
   deployments, signals, trades, orders, positions tied to the paper connector,
   and the connector row itself. Audit rows are intentionally KEPT — the audit
   trail is hash-chained and is a historical record, not mock data. */
const fs = require('fs');
const path = require('path');
const {DatabaseSync} = require('node:sqlite');

const DATA = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const DB = path.join(DATA, 'algohub.db');
const BACKUPS = path.join(__dirname, '..', 'backups');
fs.mkdirSync(BACKUPS, {recursive: true});
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const backup = path.join(BACKUPS, `algohub-pre-paper-purge-${stamp}.db`);
fs.copyFileSync(DB, backup);
console.log('backup:', backup, `(${fs.statSync(backup).size} bytes)`);

const db = new DatabaseSync(DB);
const papers = db.prepare(`select id, label from connectors where broker='PAPER'`).all();
if(!papers.length){ console.log('no PAPER connectors left — running mode migration only'); }
for(const p of papers){
  const deps = db.prepare(`select id from deployments where connector_id=?`).all(p.id).map(r=>r.id);
  const count = (t, where, arg) => db.prepare(`select count(*) c from ${t} where ${where}=?`).get(arg).c;
  console.log(`paper connector ${p.id} "${p.label}": deployments=${deps.length} orders=${count('orders','connector_id',p.id)} positions=${count('positions','connector_id',p.id)}`);
  for(const d of deps){
    for(const t of ['signals','trades']){
      const cols = db.prepare(`pragma table_info(${t})`).all().map(c=>c.name);
      if(cols.includes('deployment_id')) db.prepare(`delete from ${t} where deployment_id=?`).run(d);
      else if(cols.includes('connector_id')) db.prepare(`delete from ${t} where connector_id=?`).run(p.id);
    }
  }
  db.prepare(`delete from orders where connector_id=?`).run(p.id);
  db.prepare(`delete from positions where connector_id=?`).run(p.id);
  db.prepare(`delete from deployments where connector_id=?`).run(p.id);
  db.prepare(`delete from connectors where id=?`).run(p.id);
}
/* safety net: deployments still pointing at a now-unknown connector are reported
   so nothing is silently orphaned */
const orphans = db.prepare(`select d.id, d.strategy_id, d.state from deployments d left join connectors c on c.id=d.connector_id where c.id is null`).all();
console.log('orphaned deployments (no connector):', JSON.stringify(orphans));

/* mode migration: with the paper connector gone there is no PAPER trading anywhere,
   so real connectors still carrying the legacy mode='PAPER' default (set at creation
   by the old UI) would be permanently stuck — no flip route exists. Flip them to
   LIVE through the server's own Audit class so the hash chain stays intact. */
const {wrap} = require('../server/lib/db');
const {Audit} = require('../server/lib/audit');
const w = wrap(db);
const audit = new Audit(w);
const stale = db.prepare(`select id, broker from connectors where mode='PAPER'`).all();
for(const c of stale){
  w.run(`update connectors set mode='LIVE' where id=?`, c.id);
  audit.record('system', 'connector.mode.migrated', c.id + ' (' + c.broker + ')', 'PAPER', 'LIVE — paper connector removed, trading-enablement now gated by certification + step-up only');
}
console.log('connectors migrated PAPER→LIVE:', stale.length);

/* verify the audit chain still verifies end-to-end */
console.log('audit chain verify:', JSON.stringify(audit.verify()));
console.log('connectors after migration:', JSON.stringify(db.prepare(`select broker, mode, count(*) c from connectors group by broker, mode`).all()));
