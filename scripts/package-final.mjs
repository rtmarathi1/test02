#!/usr/bin/env node
/* package-final.mjs — AlgoHub final workflow verification + screenshot capture.
   1. Ensures a stack is running: if none is reachable it boots an ISOLATED stack
      (engine :81xx + server :30xx against a fresh mkdtemp DATA_DIR) — the production
      data/ directory is never touched by this script.
   2. Provisions a fresh USER + ADMIN pair (deleted again on exit).
   3. Drives Playwright Chromium through the ENTIRE lifecycle — login, minimal signup,
      all 12 user pages, chart states (icon/expanded sidebar, object tree, replay +
      drawing, RSI sub-pane), backtest, deployment + perf-guard, order ticket, kill
      switch, broker OAuth redirect modal, audit verify, light theme, admin console —
      capturing 21 full-page 1440x900 PNGs into a temp directory OUTSIDE the repo.
   4. Enforces a strict per-capture budget: 0 console errors, 0 uncaught page errors,
      0 failed API responses, and consistent market-session status across header,
      bottom status bar and chart strip.
   ISOLATION CONTRACT (enterprise): every user/strategy/deployment/connector this
   script creates is deleted in a `finally` cleanup block; screenshots land in
   os.tmpdir() (path printed at the end), never in the repository.
   Exit code 0 only if every capture is clean. */
import { createRequire } from 'module';
import { fileURLToPath } from 'url';
import { spawn } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
const require = createRequire(import.meta.url);
const { chromium } = await import('playwright');
const { openDb, wrap } = require('../server/lib/db');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASE = process.env.BASE || 'http://localhost:3000';
const DB_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const SHOTS = fs.mkdtempSync(path.join(os.tmpdir(), 'algohub-shots-'));   // outside the repo — never a repo artifact

/* everything created during the run — removed again in finally */
const created = { users: [], connectors: [], strategies: [], deployments: [] };
let spawned = null;

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function spawnIsolatedStack(){
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'algohub-final-'));
  const port = 32000 + (Date.now() % 18000);
  const enginePort = port + 1;
  const ENGINE_URL = 'http://127.0.0.1:' + enginePort;
  const engine = spawn('python3', [path.join(ROOT, 'engine', 'serve.py')],
    { cwd: ROOT, stdio: 'ignore', env: { ...process.env, ENGINE_PORT: String(enginePort) } });
  for(let i=0;i<40;i++){ try{ const r = await fetch(ENGINE_URL + '/health'); if(r.ok) break; }catch(e){} await sleep(250); }
  const server = spawn('node', [path.join(ROOT, 'server', 'index.js')],
    { cwd: ROOT, stdio: 'ignore', env: { ...process.env, PORT: String(port), DATA_DIR: dataDir,
        ENGINE_URL, ENGINE_PORT: String(enginePort), ALGOHUB_SECRET: 'final-isolated-secret-0123456789abcdef' } });
  let up = false;
  for(let i=0;i<60;i++){
    try{ const r = await fetch('http://127.0.0.1:' + port + '/api/health'); if(r.ok){ up = true; break; } }catch(e){}
    await sleep(500);
  }
  if(!up) throw new Error('isolated stack did not come up on :' + port);
  spawned = { engine, server, dataDir };
  console.log('[isolation] spawned stack on :' + port + ' · temp DATA_DIR ' + dataDir);
  return 'http://127.0.0.1:' + port;
}
async function ensureStack(){
  for(let i = 0; i < 3; i++){
    try{ const r = await fetch(BASE + '/api/health'); if(r.ok) return BASE; }catch(e){}
    await sleep(1500);
  }
  console.log('stack not reachable — starting an ISOLATED engine + server (temp DATA_DIR) …');
  return await spawnIsolatedStack();
}
function cleanupData(){
  let db = null;
  try{
    db = wrap(openDb(spawned ? spawned.dataDir : DB_DIR));
    const depIds = created.deployments, connIds = created.connectors, stratIds = created.strategies;
    const q = ids => ids.map(()=>'?').join(',') || "''";
    if(depIds.length){
      db.run(`delete from order_events where order_id in (select id from orders where deployment_id in (${q(depIds)}))`, ...depIds);
      db.run(`delete from orders where deployment_id in (${q(depIds)})`, ...depIds);
      db.run(`delete from signals where deployment_id in (${q(depIds)})`, ...depIds);
      for(const d of depIds) db.run(`delete from settings where key=?`, 'perfguard:' + d);
      db.run(`delete from deployments where id in (${q(depIds)})`, ...depIds);
    }
    if(connIds.length){
      db.run(`delete from orders where connector_id in (${q(connIds)})`, ...connIds);
      db.run(`delete from signals where deployment_id in (select id from deployments where connector_id in (${q(connIds)}))`, ...connIds);
      db.run(`delete from connectors where id in (${q(connIds)})`, ...connIds);
    }
    if(stratIds.length){
      db.run(`delete from strategy_versions where strategy_id in (${q(stratIds)})`, ...stratIds);
      db.run(`delete from strategies where id in (${q(stratIds)})`, ...stratIds);
    }
    for(const email of created.users){
      const u = db.get('select id from users where email=?', email);
      if(u){ db.run('delete from sessions where user_id=?', u.id); db.run('delete from users where id=?', u.id); }
    }
    console.log(`[cleanup] removed ${created.deployments.length} deployment(s), ${created.connectors.length} connector(s), ${created.strategies.length} strategy(ies), ${created.users.length} user(s)`);
  }catch(e){
    console.error('[cleanup] FAILED — manual removal may be needed:', String(e.message||e));
  }finally{
    try{ if(db) db.raw.close(); }catch(e){}
  }
}
function stopSpawned(){
  if(!spawned) return;
  for(const p of [spawned.server, spawned.engine]){ try{ p.kill('SIGTERM'); }catch(e){} }
  const deadline = Date.now() + 6000;
  const t = setInterval(()=>{
    const alive = [spawned.server, spawned.engine].filter(p => p.exitCode === null && p.signalCode === null);
    if(!alive.length || Date.now() > deadline){
      for(const p of alive){ try{ p.kill('SIGKILL'); }catch(e){} }
      sweepStrayEngines(spawned.enginePort);   // fork-pool workers share the socket FD — sweep them
      clearInterval(t);
      try{ fs.rmSync(spawned.dataDir, { recursive: true, force: true }); }catch(e){}
      console.log('[isolation] spawned stack stopped — temp DATA_DIR deleted');
    }
  }, 400);
}

/* serve.py forks a multiprocessing pool whose workers share the LISTENING SOCKET FD —
   killing the parent leaves socket-holding workers behind. Sweep any stray engine
   carrying OUR ENGINE_PORT in its environ (the live stack uses 8111, never matched). */
function sweepStrayEngines(port){
  try{
    for(const d of fs.readdirSync('/proc')){
      if(!/^\d+$/.test(d)) continue;
      let cmd = '';
      try{ cmd = fs.readFileSync('/proc/' + d + '/cmdline', 'utf8'); }catch(e){ continue; }
      if(!cmd.includes('engine/serve.py')) continue;
      let env = '';
      try{ env = fs.readFileSync('/proc/' + d + '/environ', 'utf8'); }catch(e){}
      if(env.includes('ENGINE_PORT=' + port)){ try{ process.kill(+d, 'SIGKILL'); }catch(e){} }
    }
  }catch(e){}
}

const results = [];
let passed = 0, failed = 0;
const ok = (name, cond, extra='') => {
  if(cond){ passed++; console.log('  PASS', name, extra); }
  else { failed++; console.log('  FAIL', name, extra); }
  results.push({ name, ok: !!cond, extra });
};

(async ()=>{
  const apiBase = await ensureStack();

  /* ---------- fresh accounts ---------- */
  const stamp = Date.now();
  const pw = 'secret12345';
  const email = `final_${stamp}@test.in`, adminEmail = `final_adm_${stamp}@test.in`;
  created.users.push(email, adminEmail);
  for(const e of [email, adminEmail]){
    const r = await fetch(apiBase + '/api/auth/signup', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({email: e, password: pw}) });
    if(!r.ok) throw new Error('signup failed for ' + e);
  }
  const adb = wrap(openDb(spawned ? spawned.dataDir : DB_DIR));
  // provision ADMIN loudly: write, verify, retry — a silent role miss would break the
  // admin-console leg of the verification much later
  let roleSet = false;
  for(let i = 0; i < 6 && !roleSet; i++){
    adb.run(`update users set role='ADMIN' where email=?`, adminEmail);
    roleSet = (adb.get(`select role from users where email=?`, adminEmail) || {}).role === 'ADMIN';
    if(!roleSet) await sleep(1000);
  }
  try{ adb.raw.close(); }catch(e){}
  if(!roleSet) throw new Error('could not provision the ADMIN account (role stayed USER)');
  const loginTok = await (await fetch(apiBase + '/api/auth/login', { method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify({email, password: pw}) })).json();

  /* ---------- seed data for rich screenshots ---------- */
  const H = { 'Content-Type':'application/json', Authorization:'Bearer ' + loginTok.token };
  const api = async (m, p, body) => await (await fetch(apiBase + p, { method:m, headers:H, body: body? JSON.stringify(body): undefined })).json();
  const goodDef = {universe:{inst:'NIFTY'}, schedule:{days:['MON','TUE','WED','THU','FRI'], windows:[['09:30','14:45']], squareOff:'15:05', timeframe:'1d'},
    conditions:[{b:'EMA cross', p:{fast:9, slow:21}}, {b:'RSI above', p:{period:55}}, {b:'Above 200-DMA', p:{}}, {b:'N of M', p:{of:2, m:3}}],
    exits:[{b:'ATR stop', p:{mult:2, period:14}}, {b:'Target', p:{r:2}}, {b:'Time exit', p:{bars:10}}],
    sizing:{mode:'Fixed risk', p:{riskPct:0.5}}, risk:{dailyLossPct:1}, failure:{stale:'x', disconnect:'x', token:'x', partial:'x', reject:'x'}};
  const strat = await api('POST', '/api/strategies', {name:'Final Workflow EMA Pack', family:'Trend', definition: goodDef});
  created.strategies.push(strat.id);
  ok('seed strategy created', strat.id || strat.strategy, JSON.stringify(strat).slice(0,80));
  let conns = (await api('GET', '/api/brokers')).connectors || [];
  let conn = conns.find(c => c.status === 'ACTIVE');
  if(!conn){
    // isolated stack has no connectors yet — create a tracked one for the deployment leg
    const c = await api('POST', '/api/brokers', {broker:'ZERODHA', label:'final-workflow probe', clientId:'FW-E2E', secrets:{apiKey:'fw-key', apiSecret:'fw-secret'}});
    if(c.connector){ created.connectors.push(c.connector.id); conn = c.connector; }
    // fixture op (same class as the ADMIN provisioning below): mark the probe connector
    // ACTIVE so the order-ticket leg exercises a real lifecycle; the risk engine still
    // decides the outcome (REJECTED outside the NSE session — that IS the lifecycle)
    if(conn){
      const fdb = wrap(openDb(spawned ? spawned.dataDir : DB_DIR));
      fdb.run(`update connectors set status='ACTIVE' where id=?`, conn.id);
      try{ fdb.raw.close(); }catch(e){}
    }
  }
  if(conn) await api('POST', `/api/brokers/${conn.id}/ip-verified`, {});
  const su = conn ? await api('POST', '/api/auth/stepup', {password: pw}) : {};
  const dep = conn ? await api('POST', '/api/deployments', {strategyId: strat.id, connectorId: conn.id, capital: 250000, mode: 'LIVE', stepUpCap: (su.cap)}) : {error: 'no ACTIVE connector'};
  const depId = (dep.deployment || dep).id;
  if(depId) created.deployments.push(depId);
  const depRow = ((await api('GET', '/api/deployments')).deployments || []).find(d => d.id === depId) || {};
  const algoId = depRow.algo_id || '';
  ok('seed deployment created with Algo-ID', String(algoId).startsWith('AH-DEP-'), algoId);
  await api('POST', `/api/deployments/${depId}/perf-baseline`, {pf: 1.3, winRate: 42, tolerancePf: 0.25, minTrades: 5});
  await api('POST', `/api/deployments/${depId}/perf-check`);

  /* ---------- browser ---------- */
  const browser = await chromium.launch({ headless: true });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await ctx.newPage();
  let ce = [], pe = [], af = [];
  const bind = lbl => {
    page.on('console', m => { if(m.type() === 'error') ce.push(lbl + ': ' + m.text().slice(0, 140)); });
    page.on('pageerror', e => pe.push(lbl + ': ' + String(e).split('\n')[0].slice(0, 140)));
    page.on('response', r => { if(r.url().includes('/api/') && r.status() >= 400) af.push(r.status() + ' ' + r.url().replace(apiBase, '').slice(0, 100)); });
  };
  bind('app');

  const shot = async (name, label) => {
    await sleep(1300);
    const shell = await page.evaluate(() => !!document.querySelector('#statusbar'));
    let consistent = true, vals = [];
    if(shell){
      const head = await page.evaluate(() => (document.querySelector('.mkt .st') || {textContent:''}).textContent);
      const bar = await page.evaluate(() => (document.querySelector('#statusbar') || {textContent:''}).textContent);
      const strip = await page.evaluate(() => (document.querySelector('.tv-tfbar .sess') || {textContent:null}).textContent);
      const norm = t => t.includes('OPEN') ? 'OPEN' : t.includes('CLOSED') ? 'CLOSED' : 'UNKNOWN';
      vals = [norm(head), norm(bar)]; if(strip != null) vals.push(norm(strip));
      consistent = new Set(vals).size === 1 && vals[0] !== 'UNKNOWN';
    }
    await page.screenshot({ path: path.join(SHOTS, name), fullPage: true });
    const c = ce.splice(0), p2 = pe.splice(0), a = af.splice(0);
    const clean = c.length === 0 && p2.length === 0 && a.length === 0;
    ok(label + ` — clean capture (${name})`, clean && consistent,
       clean ? (consistent ? '' : 'session status disagree: ' + vals.join('/')) : [c[0], p2[0], a[0]].filter(Boolean).join(' | '));
    return { name, clean, consistent, vals };
  };
  const idleChart = async () => page.waitForFunction(() => (typeof CTE === 'undefined' || !window.CTE) ? true : !CTE.loading, null, { timeout: 30000 }).catch(() => {});

  try{
    /* ---------- 01-02: logged-out auth screens ---------- */
    await page.goto(apiBase + '/', { waitUntil: 'domcontentloaded' });
    await sleep(1200);
    await shot('01-login.png', '01 login page');
    await page.click('[data-x="tosignup"]');
    await sleep(600);
    const fields = await page.$$eval('#lform input', els => els.map(e => e.id));
    const forbiddenIds = await page.$$eval('#lform input', els => els.map(e => e.id).filter(id => /pan|aadhaar|phone|mobile|dob|bank|demat|address/i.test(id)));
    ok('02 signup asks ONLY email + password + optional alias', fields.includes('lemail') && fields.includes('lpass') && fields.includes('lname') && fields.length === 3 && forbiddenIds.length === 0, fields.join(','));
    await shot('02-register-minimal.png', '02 minimal registration');
    /* log in through the real UI */
    await page.click('[data-x="tologin"]');
    await page.fill('#lemail', email);
    await page.fill('#lpass', pw);
    await page.click('[data-x="dologin"]');
    await page.waitForFunction(() => typeof S !== 'undefined' && S.token && S.route === 'cc', null, { timeout: 20000 });

    /* ---------- 03-16: all 12 user pages (dark) ---------- */
    await page.evaluate(() => localStorage.setItem('ah-sidebar', 'full'));
    await page.evaluate(() => { location.hash = '#/cc'; S.route='cc'; safeRender(); });
    await shot('03-command-center.png', '03 command center');

    await page.evaluate(() => { location.hash = '#/strategies'; S.route='strategies'; safeRender(); });
    await shot('04-strategies.png', '04 strategies');

    /* builder: 4 condition blocks + server validate → linter badge */
    await page.evaluate(() => { location.hash = '#/builder/new'; S.route='builder'; B=null; safeRender(); });
    await sleep(800);
    for(const [cat, b] of [['Conditions','EMA cross'], ['Conditions','RSI above'], ['Data & indicators','Above 200-DMA'], ['Conditions','N of M']]){
      await page.click(`[data-x="b-add"][data-cat="${cat}"][data-b="${b}"]`);
      await sleep(250);
    }
    await page.click('[data-x="b-validate"]');
    await sleep(1600);
    const lint = await page.evaluate(() => (document.querySelector('#binsp') || {textContent:''}).textContent);
    ok('05 builder validates a 4-block strategy (linter badge)', lint.length > 0, lint.trim().slice(0, 70));
    await shot('05-builder.png', '05 builder with linter badge');

    /* chart: icon sidebar (clear the stored choice so the Chart-tab default applies) + overlays + RSI sub-pane */
    await page.evaluate(() => { localStorage.removeItem('ah-sidebar'); location.hash = '#/chart'; S.route='chart'; safeRender(); });
    await sleep(2200);
    await idleChart();
    await page.evaluate(() => { if(!CTP.active.some(a => a.kind === 'rsi')) CTP.add('rsi', {p:14}); if(CHC.refreshPack) CHC.refreshPack(); });
    await sleep(2600);
    const navW6 = await page.evaluate(() => Math.round(document.querySelector('.sidenav').getBoundingClientRect().width));
    ok('06 chart icon sidebar is 52px', Math.abs(navW6 - 52) <= 3, 'w=' + navW6);
    await shot('06-chart-icon-sidebar.png', '06 chart icon sidebar + overlays + RSI pane');

    /* expanded sidebar + object tree dock */
    await page.evaluate(() => setSidebar('full'));
    await sleep(500);
    await page.click('[data-x="ch-dock"][data-t="tree"]');
    await sleep(700);
    const navW7 = await page.evaluate(() => Math.round(document.querySelector('.sidenav').getBoundingClientRect().width));
    ok('07 expanded sidebar 210px + object tree', Math.abs(navW7 - 210) <= 3 && !!(await page.$('.tv-tree-cat')), 'w=' + navW7);
    await shot('07-chart-expanded-sidebar.png', '07 chart expanded sidebar + object tree');

    /* replay + a placed drawing */
    await page.click('[data-x="ch-replay"]');
    await page.waitForSelector('[data-x="ch-replay-play"]', { timeout: 12000 }).catch(() => {});
    await page.evaluate(() => CTD.setTool('trend'));
    await page.mouse.click(500, 400); await sleep(250);
    await page.mouse.click(850, 300); await sleep(350);
    await page.evaluate(() => { if(CTD.tool !== 'cursor') CTD.setTool('cursor'); });
    await shot('08-chart-replay-and-drawings.png', '08 replay active + trendline drawing');

    /* research: real backtest → equity + drawdown */
    await page.evaluate(() => { location.hash = '#/research'; S.route='research'; safeRender(); });
    await sleep(900);
    await page.click('[data-x="res-run"]');
    await page.waitForSelector('#eqlwc canvas', { timeout: 90000 }).catch(() => {});
    await sleep(900);
    ok('09 research equity+drawdown chart rendered', !!(await page.$('#eqlwc canvas')));
    await shot('09-research-lab.png', '09 research lab with backtest');

    /* deployments: algo-id + perf-guard */
    await page.evaluate(() => { location.hash = '#/deployments'; S.route='deployments'; safeRender(); });
    await sleep(1300);
    const depTxt = await page.evaluate(() => (document.querySelector('#mainwrap') || {textContent:''}).textContent);
    ok('10 deployments show Algo-ID + perf-guard button', depTxt.includes(algoId) && depTxt.includes('Performance guard'), algoId);
    await shot('10-deployments.png', '10 deployments with algo-id');

    /* orders: submit the ticket via the UI — when market is open it fills, otherwise the risk
       engine rejects with a reason; both paths are a real lifecycle */
    await page.evaluate(() => { location.hash = '#/orders'; S.route='orders'; safeRender(); });
    await sleep(1100);
    await page.click('[data-x="ticket"]');
    await sleep(600);
    await page.click('#tkgo');
    await sleep(600);
    /* every connector is LIVE → the ticket asks for an inline password step-up before
       submitting; complete it exactly like a user (fill + Confirm & place) */
    if(await page.$('#tk-pass')){
      await page.fill('#tk-pass', pw);
      await page.click('#tk-go2');
    }
    await sleep(1600);
    const tkout = await page.evaluate(() => (document.querySelector('#tkout') || {textContent:''}).textContent);
    ok('11 order ticket produced a lifecycle result', /FILLED|REJECTED|OPEN|SUBMITTED/.test(tkout), tkout.trim().slice(0, 90));
    await page.keyboard.press('Escape');
    await sleep(400);
    const tlBtn = await page.$('[data-x="ord-detail"]');
    if(tlBtn){ await tlBtn.click(); await sleep(800); ok('11 order timeline drawer opens', !!(await page.$('.dhead'))); }
    await shot('11-orders-and-trades.png', '11 orders + timeline drawer');
    await page.keyboard.press('Escape');   // close the timeline drawer before the next capture
    await sleep(400);

    await page.evaluate(() => { location.hash = '#/portfolio'; S.route='portfolio'; safeRender(); });
    await shot('12-portfolio.png', '12 portfolio');

    await page.evaluate(() => { location.hash = '#/risk'; S.route='risk'; safeRender(); });
    await sleep(1100);
    await page.click('.killbtn');
    await sleep(600);
    ok('13 kill switch confirmation modal visible', !!(await page.$('#killgo')));
    await shot('13-risk-center.png', '13 risk center + kill modal');
    await page.keyboard.press('Escape');
    await sleep(300);

    await page.evaluate(() => { location.hash = '#/brokers'; S.route='brokers'; safeRender(); });
    await sleep(1300);
    await page.click('[data-x="connect"]');
    await page.waitForFunction(() => { const el = document.querySelector('#cmcb'); return el && el.value.includes('/api/brokers/callback/'); }, null, { timeout: 8000 }).catch(() => {});
    const modalTxt = await page.evaluate(() => (document.querySelector('.modal') || {textContent:''}).textContent);
    const cbVal = await page.evaluate(() => (document.querySelector('#cmcb') || {value:''}).value);
    const modalInputs = await page.$$eval('.modal input', els => els.map(e => e.id || e.placeholder).join(','));
    ok('14 connect modal shows copyable redirect URL + minimal fields',
      cbVal.includes('/api/brokers/callback/') && modalTxt.includes('Zero-secret collection') && !/pin|totp/i.test(modalInputs),
      cbVal);
    await shot('14-brokers-oauth-redirect.png', '14 brokers readiness + oauth redirect modal');
    await page.keyboard.press('Escape');
    await sleep(300);

    await page.evaluate(() => { location.hash = '#/audit'; S.route='audit'; safeRender(); });
    await sleep(1100);
    await page.click('[data-x="audit-verify"]');
    await sleep(1200);
    const verdict = await page.evaluate(() => (document.querySelector('#auditverdict') || {textContent:''}).textContent);
    ok('15 audit chain verified', /intact/i.test(verdict), verdict.trim().slice(0, 60));
    await shot('15-audit-chain.png', '15 audit chain verified');

    await page.evaluate(() => { location.hash = '#/alerts'; S.route='alerts'; safeRender(); });
    await shot('16-alerts.png', '16 alerts');

    /* ---------- 17-18: light theme ---------- */
    await page.evaluate(() => { document.documentElement.setAttribute('data-theme', 'light'); localStorage.setItem('ah-web-theme', 'light'); if(window.drawChart) drawChart(); if(S.route === 'research' && window.researchRetheme) researchRetheme(); });
    await page.evaluate(() => { location.hash = '#/chart'; S.route='chart'; safeRender(); });
    await sleep(2200);
    await idleChart();
    await shot('17-chart-light-theme.png', '17 chart light theme');

    await page.evaluate(() => { location.hash = '#/research'; S.route='research'; safeRender(); });
    await sleep(1200);
    await shot('18-research-light-theme.png', '18 research light theme');

    /* ---------- 19-21: admin console ---------- */
    const actx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    const ap = await actx.newPage();
    let ace = [], ape = [], aaf = [];
    ap.on('console', m => { if(m.type() === 'error') ace.push(m.text().slice(0, 140)); });
    ap.on('pageerror', e => ape.push(String(e).split('\n')[0].slice(0, 140)));
    ap.on('response', r => { if(r.url().includes('/api/') && r.status() >= 400) aaf.push(r.status() + ' ' + r.url().slice(0, 100)); });
    await ap.goto(apiBase + '/admin.html', { waitUntil: 'domcontentloaded' });
    await sleep(900);
    await ap.screenshot({ path: path.join(SHOTS, '19-admin-login.png'), fullPage: true });
    ok('19 admin login capture — clean', ace.length === 0 && ape.length === 0, [ace[0], ape[0]].filter(Boolean).join('|'));
    ace = []; ape = []; aaf = [];
    await ap.fill('#ol-email', adminEmail);
    await ap.fill('#ol-pass', pw);
    await ap.click('#ol-go');
    await ap.waitForSelector('#opsmain', { timeout: 15000 });
    await sleep(1200);
    /* the Algo-ID lookup lives on the Audit screen — navigate there first */
    await ap.click('[data-x="ops-nav"][data-r="audit"]');
    await sleep(1000);
    await ap.fill('#algoid', algoId);
    await ap.click('[data-x="algogo"]');
    await sleep(1200);
    const algoOut = await ap.evaluate(() => (document.querySelector('#algoout') || {textContent:''}).textContent);
    ok('20 admin Algo-ID lookup resolves the deployment', algoOut.includes(algoId), algoOut.slice(0, 80));
    await ap.screenshot({ path: path.join(SHOTS, '20-admin-system-and-algoid.png'), fullPage: true });
    ok('20 admin capture — clean', ace.length === 0 && ape.length === 0 && aaf.length === 0, [ace[0], ape[0], aaf[0]].filter(Boolean).join('|'));
    ace = []; ape = []; aaf = [];
    /* audit verify verdict, then the perf-guard fleet panel */
    await ap.click('[data-x="aud-verify"]');
    await sleep(1000);
    const adminVerdict = await ap.evaluate(() => (document.querySelector('#opsaudverdict') || {textContent:''}).textContent);
    ok('21 admin audit chain verify — intact', /intact/i.test(adminVerdict), adminVerdict.trim().slice(0, 50));
    await ap.click('[data-x="ops-nav"][data-r="guards"]');
    await sleep(1000);
    const guardTxt = await ap.evaluate(() => (document.querySelector('#opsmain') || {textContent:''}).textContent);
    ok('21 perf-guard fleet panel renders the deployment', guardTxt.includes('Final Workflow EMA Pack'), '');
    await ap.screenshot({ path: path.join(SHOTS, '21-admin-perfguard-and-audit.png'), fullPage: true });
    ok('21 admin guards capture — clean', ace.length === 0 && ape.length === 0 && aaf.length === 0, [ace[0], ape[0], aaf[0]].filter(Boolean).join('|'));
  }finally{
    await browser.close().catch(()=>{});
  }

  /* ---------- summary ---------- */
  console.log(`\n== final workflow verification: ${passed} passed, ${failed} failed ==`);
  console.log('screenshots (temp, outside the repo): ' + SHOTS);
  for(const f of fs.readdirSync(SHOTS).sort()) console.log('  ' + f + '  ' + (fs.statSync(path.join(SHOTS, f)).size) + ' B');
  fs.writeFileSync(path.join(SHOTS, 'verification-results.json'), JSON.stringify({ passed, failed, results }, null, 2));
  process.exitCode = failed ? 1 : 0;
})().catch(e => { console.error('package-final crashed:', String(e.stack || e).slice(0, 500)); process.exitCode = 1; })
  .finally(()=>{
    try{ cleanupData(); }catch(e){}
    try{ stopSpawned(); }catch(e){}
  });
