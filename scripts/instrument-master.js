#!/usr/bin/env node
/* Instrument-master CLI — fills the per-broker symbol/token columns of the instruments table.
   Usage: node scripts/instrument-master.js [UPSTOX|DHAN]
   Safe to run daily (cron/systemd timer); the server's 06:15 IST job does the same thing. */
const path = require('path');
const {openDb, wrap} = require('../server/lib/db');
const im = require('../server/lib/instrumentmaster');

(async ()=>{
  const broker = (process.argv[2] || 'UPSTOX').toUpperCase();
  const dataDir = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
  const db = wrap(openDb(dataDir));
  const t0 = Date.now();
  const r = await im.runJob(db, broker);
  console.log(broker + ' master refreshed in ' + (Date.now() - t0) + ' ms');
  console.log('source: ' + r.source);
  console.log('matched (' + r.matched.length + '): ' + r.matched.join(', '));
  console.log('missing (' + r.missing.length + '): ' + (r.missing.join(', ') || '—'));
  console.log('lot-size updates: ' + r.lotUpdates);
})().catch(e=>{ console.error('instrument master job failed:', String(e.message || e)); process.exit(1); });
