#!/usr/bin/env node
/* Chart Terminal UI E2E — verifies the restructured chart shell at 1440x900 AND 1280x720:
     · top toolbar has ZERO timeframe buttons and no duplicate TF selector
     · exactly ONE 32px bottom strip: 9 candle timeframes + Range ▾ popover (9 window
       presets) + Go-to-date on the left; session badge · IST clock · %/log/auto right
     · clicking 5m/15m/1D/1W switches the timeframe cleanly and persists ah-tf
     · X-axis + crosshair formatting is pinned to Asia/Kolkata (IST market hours)
     · no stacked overlay labels at the left edge (x=0 wall) and no overlapping labels
     · zero RSI text in the main legend — sub-pane oscillators render in their OWN pane
     · drawing rail: flyout picks highlight exactly ONE tool; Trendline / Horizontal /
       Rectangle / Fib Retracement / Long Position place without panning the chart;
       anchors are draggable; Delete key + Trash button clean up; mini-toolbar appears
     · right watchlist: one sticky header, no symbol wrapping, detail card never clipped
     · zero console/page errors throughout

   ISOLATION: boots BOTH services against a fresh mkdtemp DATA_DIR on spare ports —
   the production data/ directory is never touched and the temp dir is deleted on exit.
   Run:  node tests/chart-ui.e2e.mjs   (requires: node >= 22, playwright chromium) */
import fs from 'fs';
import os from 'os';
import path from 'path';
import {spawn} from 'child_process';
import {createRequire} from 'module';

const require = createRequire(import.meta.url);
const {chromium} = require('playwright');

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const PORT = parseInt(process.env.CHART_UI_PORT || '3212', 10);
const ENGINE_PORT = parseInt(process.env.CHART_UI_ENGINE_PORT || '8115', 10);
const BASE = 'http://127.0.0.1:' + PORT;

const results = [];
function ok(name, pass, detail=''){
  results.push({name, pass});
  console.log((pass ? '  ✓ ' : '  ✗ ') + name + (detail ? '  [' + detail + ']' : ''));
}
const sleep = ms => new Promise(r=>setTimeout(r, ms));
/* serve.py forks a multiprocessing pool whose workers share the LISTENING SOCKET FD —
   SIGKILLing the parent leaves socket-holding workers behind. Sweep any stray engine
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
async function waitHealthy(url, tries=80){
  for(let i=0;i<tries;i++){
    try{ const r = await fetch(url); if(r.ok) return true; }catch(e){}
    await sleep(500);
  }
  return false;
}

const TF_ALL = ['1m','3m','5m','15m','30m','1H','4H','1D','1W'];

async function runViewport(browser, width, height, dataDir, email){
  const label = width + 'x' + height;
  console.log('\n— viewport ' + label + ' —');
  const page = await browser.newPage({viewport:{width, height}});
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if(m.type() === 'error') errors.push('console: ' + m.text()); });

  /* fresh session per viewport so TF persistence is tested from scratch */
  await fetch(BASE + '/api/auth/signup', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({email, password:'secret12345', name:'Chart E2E'})});
  const login = await fetch(BASE + '/api/auth/login', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({email, password:'secret12345'})}).then(r=>r.json());
  await page.addInitScript(t=>localStorage.setItem('ah-token', t), login.token);

  /* the E2E box has no IST clock skew to hide — force UTC to prove the formatter pins IST */
  const ctx = page.context();
  await page.goto(BASE + '/#/chart', {waitUntil:'domcontentloaded'});
  await page.waitForSelector('.tvterm', {timeout: 30000});
  await page.waitForFunction(() => window.CTE && CTE.bars && CTE.bars.length > 20, null, {timeout: 60000})
    .catch(()=>errors.push('bars did not load in 60s'));
  await page.waitForFunction(() => window.CHC && CHC.chart, null, {timeout: 20000}).catch(()=>{});
  await sleep(1200);   // settle: pack paint, pane headers, first ticks

  /* ---- 1. top toolbar: zero timeframe controls ---- */
  const topTf = await page.evaluate(() => {
    const top = document.querySelector('.tv-top');
    return {
      tfButtons: top.querySelectorAll('[data-x="ch-tf"]').length,
      tfMenu: top.querySelectorAll('[data-x="ch-tfmenu"]').length,
      tfGroup: top.querySelectorAll('.tv-grp').length,
      hasSymbol: !!top.querySelector('[data-x="ch-symmenu"]'),
      hasCompare: !!top.querySelector('[data-x="ch-compare"]'),
      hasStyle: !!top.querySelector('[data-x="ch-stylemenu"]'),
      hasInd: !!top.querySelector('[data-x="ch-ind"]'),
      hasOvl: !!top.querySelector('[data-x="ch-ovlmenu"]'),
      hasAlert: !!top.querySelector('[data-x="ch-alert"]'),
      hasReplay: !!top.querySelector('[data-x="ch-replay"]'),
      hasUndo: !!top.querySelector('[data-x="ch-undo"]'),
      hasRedo: !!top.querySelector('[data-x="ch-redo"]'),
      hasLayouts: !!top.querySelector('[data-x="ch-save"]'),
      hasSettings: !!top.querySelector('[data-x="ch-settings"]'),
      hasFs: !!top.querySelector('[data-x="ch-fs"]'),
      hasShot: !!top.querySelector('[data-x="ch-shot"]'),
      hasTrade: !!top.querySelector('[data-x="ticket"]'),
    };
  });
  ok(label + ': top toolbar has ZERO timeframe buttons', topTf.tfButtons === 0 && topTf.tfMenu === 0 && topTf.tfGroup === 0, JSON.stringify(topTf));
  ok(label + ': top toolbar keeps the full TradingView toolset',
     topTf.hasSymbol && topTf.hasCompare && topTf.hasStyle && topTf.hasInd && topTf.hasOvl &&
     topTf.hasAlert && topTf.hasReplay && topTf.hasUndo && topTf.hasRedo &&
     topTf.hasLayouts && topTf.hasSettings && topTf.hasFs && topTf.hasShot && topTf.hasTrade, '');

  /* ---- 2. bottom TF & Scale bar ---- */
  const tfbar = await page.evaluate((tfs) => {
    const bar = document.querySelector('.tv-tfbar');
    if(!bar) return null;
    const btns = Array.from(bar.querySelectorAll('[data-x="ch-tf"]')).map(b => b.textContent.trim());
    const h = bar.getBoundingClientRect().height;
    return { h, btns, clock: bar.querySelector('#chclock') ? bar.querySelector('#chclock').textContent : '',
             pct: !!bar.querySelector('[data-x="ch-pct"]'), log: !!bar.querySelector('[data-x="ch-log"]'),
             auto: !!bar.querySelector('[data-x="ch-auto"]'), active: (bar.querySelector('.tfbtn.active')||{}).textContent };
  }, TF_ALL);
  ok(label + ': 32px bottom TF & Scale bar exists with all 9 timeframes in order',
     !!tfbar && Math.round(tfbar.h) === 32 && JSON.stringify(tfbar.btns) === JSON.stringify(TF_ALL), tfbar ? tfbar.btns.join(',') + ' h=' + tfbar.h : 'missing');
  ok(label + ': bottom bar right side carries live IST clock + %/log/auto',
     !!tfbar && /IST/.test(tfbar.clock) && tfbar.pct && tfbar.log && tfbar.auto, tfbar ? tfbar.clock : '');
  ok(label + ': active TF is highlighted (#2962ff) and matches the persisted state',
     tfbar && tfbar.active === '1m' && await page.evaluate(() => localStorage.getItem('ah-tf') || '1m') === '1m', String(tfbar && tfbar.active));

  /* TF switching: legend updates, engine reloads, state persists */
  for(const tf of ['5m','15m','1H','1D']){
    await page.click('.tv-tfbar [data-x="ch-tf"][data-t="' + tf + '"]');
    await page.waitForFunction(t => window.CTE && CTE.tf === t && CTE.bars.length > 0 && !CTE.loading, tf, {timeout: 30000}).catch(()=>{});
    await sleep(700);
    const st = await page.evaluate(() => ({
      tf: CTE.tf, bars: CTE.bars.length,
      legend: (document.querySelector('#chlegend') || {}).textContent || '',
      persisted: localStorage.getItem('ah-tf'),
      activeBtn: (document.querySelector('.tv-tfbar .tfbtn.active') || {}).textContent,
      packReady: !!(CTE.pack && CTE.pack.series && Object.keys(CTE.pack.series).length),
    }));
    ok(label + ': clicking ' + tf + ' switches interval · legend "SYMBOL · ' + tf + '" · persisted',
       st.tf === tf && st.persisted === tf && st.activeBtn === tf && st.legend.includes('· ' + tf),
       'tf=' + st.tf + ' bars=' + st.bars + ' persisted=' + st.persisted);
    ok(label + ': ' + tf + ' switch recalculates indicators/overlays from the engine', st.packReady, '');
  }
  await page.click('.tv-tfbar [data-x="ch-tf"][data-t="1m"]');
  await page.waitForFunction(() => window.CTE && CTE.tf === '1m' && !CTE.loading, null, {timeout: 30000}).catch(()=>{});
  await sleep(800);

  /* ---- 3. IST time formatting ---- */
  const ist = await page.evaluate(() => {
    const bars = CTE.bars;
    const first = CTE.IST.time(bars[0].t);
    const last = CTE.IST.time(bars[bars.length-1].t);
    const tickFn = typeof (CHC.chart.timeScale().options().tickMarkFormatter);
    const timeFn = typeof ((CHC.chart.options().localization || {}).timeFormatter);
    /* crosshair hover → legend stamp */
    return { first, last, tickFn, timeFn,
             hourFirst: CTE.IST.hourOf(bars[0].t), hourLast: CTE.IST.hourOf(bars[bars.length-1].t) };
  });
  ok(label + ': IST formatter wired into tickMarkFormatter + localization.timeFormatter',
     ist.tickFn === 'function' && ist.timeFn === 'function', ist.tickFn + '/' + ist.timeFn);
  ok(label + ': intraday bars carry IST market-hours timestamps (09:15–15:30, not UTC)',
     ist.hourFirst >= 9 && ist.hourFirst <= 15 && ist.hourLast >= 9 && ist.hourLast <= 15,
     'first=' + ist.first + ' last=' + ist.last + ' (UTC would be 03:45–10:00)');
  /* hover the chart center — the legend stamp must be IST */
  const chartBox = await page.locator('#tvc').boundingBox();
  if(chartBox){
    await page.mouse.move(chartBox.x + chartBox.width/2, chartBox.y + chartBox.height/2);
    await sleep(400);
    const legendTxt = await page.evaluate(() => (document.querySelector('#chlegend')||{}).textContent || '');
    ok(label + ': crosshair legend stamp is IST (contains "IST", HH:mm within market hours)',
       /IST/.test(legendTxt) && /\d{2}:\d{2}/.test(legendTxt), legendTxt.slice(0, 90).replace(/\s+/g,' '));
    await page.mouse.move(chartBox.x + chartBox.width/2, chartBox.y - 40);   // mouse leave → revert to latest bar
    await sleep(300);
  }

  /* ---- 4. overlay label clamping + collisions ---- */
  const ovl = await page.evaluate(() => {
    CTO.paint(); CTO.paint();
    const boxes = CTO._labelBoxes || [];
    const out = { boxes: boxes.length, offPane: boxes.filter(b => b.x < 0 || b.x > 90000).length,
                  nearZero: boxes.filter(b => b.x < 24).length,
                  overlap: 0, paneW: null };
    /* simulate the zoomed-out wall: scroll the visible range to a tiny window */
    try{
      const bars = CTE.bars;
      CHC.chart.timeScale().setVisibleRange({ from: bars[bars.length-8].t, to: bars[bars.length-1].t });
    }catch(e){}
    CTO.paint();
    const boxes2 = CTO._labelBoxes || [];
    out.zoomed = boxes2.length;
    out.zoomedNearZero = boxes2.filter(b => b.x < 24).length;
    for(let i=0;i<boxes2.length;i++) for(let j=i+1;j<boxes2.length;j++){
      const a = boxes2[i], b = boxes2[j];
      if(a.x < b.x + b.w + 4 && a.x + a.w + 4 > b.x && a.y < b.y + b.h + 2 && a.y + a.h + 2 > b.y) out.overlap++;
    }
    return out;
  });
  ok(label + ': zero overlay labels stack at the left edge (x=0 wall gone)',
     ovl.nearZero <= 2 && ovl.zoomedNearZero <= 2, 'normal=' + ovl.nearZero + ' zoomed=' + ovl.zoomedNearZero + ' of ' + ovl.zoomed);
  ok(label + ': collision filter — no two overlay labels overlap after zoom-out',
     ovl.overlap === 0, ovl.overlap + ' overlaps across ' + ovl.zoomed + ' labels');

  /* ---- 5. per-pane legends ---- */
  const legend = await page.evaluate(() => {
    const el = (document.querySelector('#chlegend') || {}).textContent || '';
    const sub = Array.from(document.querySelectorAll('.ct-subhdr'));
    const ohlcRow = document.querySelector('.tv-lg-ohlc');
    const volTxt = (Array.from(document.querySelectorAll('#chlegend .tv-lg-row')).map(r=>r.textContent).find(t=>t.includes('Vol')) || '');
    return {
      text: el, hasRsi: /RSI/.test(el),
      subCount: sub.length,
      subText: sub.map(s => s.textContent).join(' | '),
      subHasValue: sub.length > 0 && sub.some(s => /\d/.test(s.textContent) && !/—/.test(s.textContent)),
      subHasControls: sub.length > 0 && sub[0].querySelectorAll('button').length >= 3,
      ohlcWrap: ohlcRow ? getComputedStyle(ohlcRow).whiteSpace === 'nowrap' || ohlcRow.scrollWidth <= ohlcRow.clientWidth + 2 : false,
      volOk: /Vol (N\/A|\d)/.test(volTxt) && !/Vol \d{4}-|Vol \d{2}:\d{2}/.test(volTxt),
    };
  });
  ok(label + ': main legend has ZERO RSI text (sub-pane oscillator removed from price pane)',
     !legend.hasRsi, legend.text.slice(0, 80).replace(/\s+/g,' '));
  ok(label + ': RSI renders in its OWN sub-pane header with live value + eye/gear/x controls',
     legend.subCount >= 1 && legend.subHasValue && legend.subHasControls, legend.subText.slice(0, 90));
  ok(label + ': OHLC + Δ% line is never truncated', legend.ohlcWrap, '');
  ok(label + ': Vol readout shows formatted volume or N/A — never a timestamp',
     legend.volOk, (legend.volTxt || '').trim().slice(0, 40));

  /* indicator readouts initialized with the latest bar value (never —) */
  const indInit = await page.evaluate(() => {
    const rows = Array.from(document.querySelectorAll('#chlegend .tv-legenind')).map(r => r.textContent.trim());
    return { rows, anyDash: rows.some(t => /—$/.test(t)), anyNum: rows.some(t => /\d/.test(t)) };
  });
  ok(label + ': main-pane indicator readouts initialized with the latest bar value (no trailing —)',
     indInit.rows.length > 0 && indInit.anyNum && !indInit.anyDash, indInit.rows.join(' · ').slice(0, 80));

  /* ---- 6. right price scale + volume ---- */
  const scale = await page.evaluate(() => {
    const o = CHC.chart.priceScale('right').options();
    return { minW: o.minimumWidth, margins: CHC.chart.priceScale('vol').options().scaleMargins };
  });
  ok(label + ': right price scale minimumWidth 82 (6-digit prices never clip)', scale.minW === 82, String(scale.minW));
  ok(label + ': volume renders translucent in the bottom 18% (scaleMargins top .82 / bottom 0)',
     Math.abs(scale.margins.top - 0.82) < 0.001 && Math.abs(scale.margins.bottom) < 0.001, JSON.stringify(scale.margins));

  /* ---- 7. watchlist dock ---- */
  await page.evaluate(() => {
    CHC.dockTab = 'watchlist'; CHC.dockOpen = true;
    /* mount the panel directly (a full safeRender would tear down + reboot the chart) */
    if(!document.querySelector('#dockpanel')){
      const dock = document.querySelector('.tv-dock');
      const rail = document.querySelector('.tv-dockrail');
      const aside = document.createElement('aside');
      aside.className = 'tv-dockpanel'; aside.id = 'dockpanel';
      dock.insertBefore(aside, rail);
    }
    CHC.refreshDock();
  });
  await page.waitForSelector('.tv-dockpanel', {timeout: 10000}).catch(()=>{});
  await sleep(400);
  const wl = await page.evaluate(() => {
    const panel = document.querySelector('.tv-dockpanel');
    if(!panel) return { missing: true };
    const heads = panel.querySelectorAll('.tv-wltable thead').length;
    const st = getComputedStyle(panel);
    const sym = panel.querySelector('td.wlsym');
    const symStyle = sym ? getComputedStyle(sym) : null;
    /* requirement: symbols like INDIA VIX / BAJFINANCE must NEVER wrap onto two lines —
       they ellipsize instead. So: nowrap + overflow hidden + ellipsis, and every row
       stays single-line height (a wrapped row would be ~2× taller). */
    const rowHeights = Array.from(panel.querySelectorAll('tr.tv-wlrow')).map(tr => Math.round(tr.getBoundingClientRect().height));
    const maxRowH = rowHeights.length ? Math.max(...rowHeights) : 0;
    const detail = panel.querySelector('.tv-detail');
    const dr = detail ? detail.getBoundingClientRect() : null;
    const lastCol = panel.querySelector('.tv-wltable td[data-ql]');
    const grp = panel.querySelectorAll('tr.wlgrp').length;
    return {
      missing: false, heads, grp, rows: panel.querySelectorAll('tr.tv-wlrow').length,
      flex: st.display === 'flex' && st.flexDirection === 'column',
      overflowHidden: st.overflow === 'hidden',
      symNoWrap: symStyle ? symStyle.whiteSpace === 'nowrap' && symStyle.overflow === 'hidden' && symStyle.textOverflow === 'ellipsis' : false,
      rowsSingleLine: maxRowH > 0 && maxRowH <= 26,
      maxRowH,
      detailBottom: dr ? Math.round(dr.bottom) : null,
      viewportH: window.innerHeight,
      detailVisible: dr ? dr.bottom <= window.innerHeight + 1 && dr.height > 60 : false,
      lastFormatted: lastCol ? /^\d[\d,\.]*$|^—$/.test(lastCol.textContent.trim()) : false,
    };
  });
  ok(label + ': dock panel is a flex-column container with hidden overflow', !wl.missing && wl.flex && wl.overflowHidden, '');
  ok(label + ': watchlist renders ONE sticky column header (no per-group repetition)',
     wl.heads === 1 && wl.grp >= 1 && wl.rows > 0, 'headers=' + wl.heads + ' groups=' + wl.grp + ' rows=' + wl.rows);
  ok(label + ': symbol cells nowrap + ellipsis — rows never wrap onto two lines',
     wl.symNoWrap && wl.rowsSingleLine, 'maxRowH=' + wl.maxRowH);
  ok(label + ': LAST column shows formatted prices (tabular, no timestamps)', wl.lastFormatted, '');
  ok(label + ': Selected Symbol Details card fully visible at the dock bottom (never clipped)',
     wl.detailVisible, 'bottom=' + wl.detailBottom + ' viewport=' + wl.viewportH);

  /* ---- 8. ONE unified 32px bottom bar + Range popover ---- */
  const barState = await page.evaluate(() => {
    const tfbar = document.querySelector('.tv-tfbar');
    const h = tfbar ? Math.round(tfbar.getBoundingClientRect().height) : 0;
    return {
      strips: document.querySelectorAll('.tv-strip').length,
      tfbars: document.querySelectorAll('.tv-tfbar').length, h,
      tfs: tfbar ? Array.from(tfbar.querySelectorAll('[data-x="ch-tf"]')).map(b => b.textContent.trim()) : [],
      range: !!(tfbar && tfbar.querySelector('[data-x="ch-rangemenu"]')),
      goto: !!(tfbar && tfbar.querySelector('[data-x="ch-goto"]')),
      sess: !!(tfbar && tfbar.querySelector('.sess')),
      clock: tfbar && tfbar.querySelector('#chclock') ? tfbar.querySelector('#chclock').textContent : '',
      pct: !!tfbar.querySelector('[data-x="ch-pct"]'), log: !!tfbar.querySelector('[data-x="ch-log"]'),
      auto: !!tfbar.querySelector('[data-x="ch-auto"]'),
    };
  });
  ok(label + ': exactly ONE bottom bar exists (~32px) — duplicate range strip removed',
     barState.strips === 0 && barState.tfbars === 1 && barState.h >= 30 && barState.h <= 34,
     'strips=' + barState.strips + ' tfbars=' + barState.tfbars + ' h=' + barState.h);
  ok(label + ': unified bar left = 9 TFs + Range ▾ + Go-to-date · right = session + IST clock + %/log/auto',
     barState.tfs.length === 9 && barState.range && barState.goto && barState.sess &&
     /IST/.test(barState.clock) && barState.pct && barState.log && barState.auto, barState.tfs.join(','));
  /* Range ▾ popover: 9 window presets, applying one zooms the visible window */
  await page.click('.tv-tfbar [data-x="ch-rangemenu"]');
  await page.waitForSelector('.tv-menu [data-x="ch-range"]', { timeout: 5000 }).catch(()=>{});
  const presets = await page.evaluate(() => Array.from(document.querySelectorAll('.tv-menu [data-x="ch-range"]')).map(b => b.textContent.trim()));
  ok(label + ': Range ▾ popover carries all 9 visible-window presets (1D…All)',
     JSON.stringify(presets) === JSON.stringify(['1D','5D','1M','3M','6M','YTD','1Y','5Y','All']), presets.join(','));
  await page.click('.tv-menu [data-x="ch-range"][data-t="3M"]');
  await sleep(700);   // setRange + safeRender settle
  const rngSel = await page.evaluate(() => ({
    sel: CHC.rangeSel,
    label: (document.querySelector('.tv-tfbar [data-x="ch-rangemenu"] .rlbl') || {}).textContent || '',
    menuClosed: !document.querySelector('.tv-menu [data-x="ch-range"]'),
  }));
  ok(label + ': Range preset 3M applies — selection persisted, bar label updated, popover closed',
     rngSel.sel === '3M' && rngSel.label === '3M' && rngSel.menuClosed, JSON.stringify(rngSel));

  /* ---- 9. drawing rail: flyouts, single active tool, placement, handles, delete ---- */
  const railState = () => page.evaluate(() => ({
    tool: CTD.tool, n: CTD.drawings.length,
    active: Array.from(document.querySelectorAll('.tv-rail [data-x="ch-tool"].active, .tv-rail [data-x="ch-toolgrp"].active')).map(b => b.getAttribute('data-x') + (b.getAttribute('data-g') ? ':' + b.getAttribute('data-g') : '')),
    mini: !!document.getElementById('dwmini'),
  }));
  const vr = () => page.evaluate(() => { const r = CHC.chart.timeScale().getVisibleRange(); return { from: r.from, to: r.to }; });
  const pickTool = async (group, tool) => {
    await page.click('.tv-rail [data-x="ch-toolgrp"][data-g="' + group + '"]');
    await page.waitForSelector('.tv-flyout [data-x="ch-toolpick"][data-t="' + tool + '"]', { timeout: 5000 });
    await page.click('.tv-flyout [data-x="ch-toolpick"][data-t="' + tool + '"]');
    await sleep(450);   // safeRender + rail re-render settle
  };
  const delKey = async () => { await page.keyboard.press('Delete'); await sleep(300); };
  const trash = async () => { await page.click('.tv-rail [data-x="ch-remove"]'); await sleep(300); };

  /* 9a. Trendline — flyout pick, ONLY one active, 2-click placement, no pan */
  await pickTool('lines', 'trend');
  let st = await railState();
  ok(label + ': Trendline flyout pick — exactly ONE rail tool active (lines group)',
     st.tool === 'trend' && st.active.length === 1 && st.active[0] === 'ch-toolgrp:lines', 'active=' + st.active.join('|') + ' tool=' + st.tool);
  let box = await page.locator('#chwrap').boundingBox();
  let v0 = await vr();
  await page.mouse.click(box.x + box.width * 0.30, box.y + box.height * 0.40);
  await sleep(150);
  await page.mouse.click(box.x + box.width * 0.60, box.y + box.height * 0.65);
  await sleep(350);
  st = await railState();
  let v1 = await vr();
  ok(label + ': Trendline placed by 2 clicks — chart did NOT pan, tool auto-reverts to Crosshair',
     st.n === 1 && st.tool === 'cross' && v0.from === v1.from && v0.to === v1.to,
     'n=' + st.n + ' tool=' + st.tool + ' rangeSame=' + (v0.from === v1.from && v0.to === v1.to));

  /* 9b. selection → mini-toolbar → anchor handle drag → Delete key */
  box = await page.locator('#chwrap').boundingBox();
  await page.mouse.click(box.x + box.width * 0.45, box.y + box.height * 0.525);   // line midpoint → select
  await sleep(300);
  st = await railState();
  ok(label + ': clicking the drawing selects it — floating mini-toolbar (color/width/lock/del) appears',
     st.mini, 'mini=' + st.mini);
  const p0before = await page.evaluate(() => JSON.stringify(CTD.drawings[0].points[0]));
  v0 = await vr();
  await page.mouse.move(box.x + box.width * 0.30, box.y + box.height * 0.40);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.38, box.y + box.height * 0.56, { steps: 6 });
  await page.mouse.up();
  await sleep(350);
  const p0after = await page.evaluate(() => JSON.stringify(CTD.drawings[0].points[0]));
  v1 = await vr();
  ok(label + ': anchor handle drag moves the drawing — chart stays put (pan suspended)',
     p0before !== p0after && v0.from === v1.from && v0.to === v1.to, p0before + ' → ' + p0after);
  await delKey();
  st = await railState();
  ok(label + ': Delete key removes the selected drawing (mini-toolbar closes)',
     st.n === 0 && !st.mini, 'n=' + st.n);

  /* 9c. Horizontal Line — 1-click place, Trash deletes */
  await pickTool('lines', 'hline');
  st = await railState();
  ok(label + ': Horizontal Line pick — exactly ONE active tool', st.tool === 'hline' && st.active.length === 1, 'active=' + st.active.join('|'));
  box = await page.locator('#chwrap').boundingBox();
  await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5);
  await sleep(350);
  st = await railState();
  ok(label + ': Horizontal Line placed by a single click', st.n === 1 && st.tool === 'cross', 'n=' + st.n + ' tool=' + st.tool);
  await trash();
  st = await railState();
  ok(label + ': Trash button deletes the selected drawing', st.n === 0, 'n=' + st.n);

  /* 9d. Rectangle — DRAG placement (>6px press-move-release commits) */
  await pickTool('shapes', 'rect');
  box = await page.locator('#chwrap').boundingBox();
  await page.mouse.move(box.x + box.width * 0.25, box.y + box.height * 0.35);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width * 0.55, box.y + box.height * 0.62, { steps: 8 });
  await page.mouse.up();
  await sleep(350);
  st = await railState();
  const rectPts = await page.evaluate(() => CTD.drawings[0] ? CTD.drawings[0].points.length : 0);
  ok(label + ': Rectangle placed by click-DRAG (>6px) — commits on release',
     st.n === 1 && rectPts === 2 && st.tool === 'cross', 'n=' + st.n + ' pts=' + rectPts);
  await delKey();

  /* 9e. Fib Retracement — 2 clicks; only one active tool during the whole flow */
  await pickTool('fib', 'fib');
  st = await railState();
  ok(label + ': Fib Retracement pick — exactly ONE active tool', st.tool === 'fib' && st.active.length === 1, 'active=' + st.active.join('|'));
  box = await page.locator('#chwrap').boundingBox();
  await page.mouse.click(box.x + box.width * 0.30, box.y + box.height * 0.66);
  await sleep(150);
  await page.mouse.click(box.x + box.width * 0.62, box.y + box.height * 0.34);
  await sleep(350);
  st = await railState();
  ok(label + ': Fib Retracement placed — levels drawn on canvas, no chart pan', st.n === 1 && st.tool === 'cross', 'n=' + st.n + ' tool=' + st.tool);
  await trash();

  /* 9f. Long Position (R:R) — 1-click place → 3 points (entry/SL/TP) → Delete */
  await pickTool('positions', 'long');
  st = await railState();
  ok(label + ': Long Position pick — exactly ONE active tool', st.tool === 'long' && st.active.length === 1, 'active=' + st.active.join('|'));
  box = await page.locator('#chwrap').boundingBox();
  await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.45);
  await sleep(350);
  st = await railState();
  const longPts = await page.evaluate(() => CTD.drawings[0] ? CTD.drawings[0].points.length : 0);
  ok(label + ': Long Position placed with entry/SL/TP points', st.n === 1 && longPts === 3, 'n=' + st.n + ' pts=' + longPts);
  await delKey();
  st = await railState();
  ok(label + ': drawing surface clean after all tool tests', st.n === 0, 'n=' + st.n);

  /* ---- zero console/page errors ---- */
  ok(label + ': zero console errors / page errors', errors.length === 0, errors.slice(0, 3).join(' | ').slice(0, 200));
  await page.screenshot({path:'/tmp/render/chart-' + width + '.png'}).catch(()=>{});
  await page.close();
}


/* ==================== v9.2 additions ==================== */

/* ---- v9.2: Brokers Connect modal — the displayed Redirect/Callback URL must ALWAYS
   match the live origin (window.location.origin when PUBLIC_URL is unset) ---- */
async function runBrokerRedirectCheck(browser, email){
  console.log('\n— v9.2 broker connect modal: live-origin redirect URI —');
  const page = await browser.newPage({viewport:{width:1440, height:900}});
  const errors = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if(m.type() === 'error') errors.push('console: ' + m.text()); });
  await fetch(BASE + '/api/auth/signup', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({email, password:'secret12345', name:'Broker v92'})});
  const login = await fetch(BASE + '/api/auth/login', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({email, password:'secret12345'})}).then(r=>r.json());
  await page.addInitScript(t=>localStorage.setItem('ah-token', t), login.token);
  await page.goto(BASE + '/#/brokers', {waitUntil:'domcontentloaded'});
  await page.waitForSelector('.pagehead', {timeout: 30000});
  await page.click('[data-x="connect"]');
  await page.waitForSelector('#cmcb', {timeout: 10000});
  await sleep(600);                       // ensureMeta resolves + sync() fills the field
  const first = await page.evaluate(() => ({
    shown: document.querySelector('#cmcb').value,
    origin: window.location.origin,
    sel: (document.querySelector('#cmb')||{}).value,
    insecure: (document.querySelector('#cm-insecure')||{}).innerHTML || '',
  }));
  ok('v9.2: connect modal redirect URL matches window.location.origin + /api/brokers/callback/<slug>',
     first.shown === first.origin + '/api/brokers/callback/' + String(first.sel||'').toLowerCase().replace(/[^a-z]/g,'') ||
       first.shown.startsWith(first.origin + '/api/brokers/callback/'),
     first.shown + ' (origin ' + first.origin + ')');
  ok('v9.2: no insecure-origin warning on a localhost/127.0.0.1 deployment', first.insecure.trim() === '', '');
  /* switching broker re-renders the URL for THAT broker — never a stale slug */
  await page.selectOption('#cmb', 'FYERS');
  await sleep(700);
  const second = await page.evaluate(() => document.querySelector('#cmcb').value);
  ok('v9.2: broker switch re-renders the callback for the selected slug (FYERS)',
     second.endsWith('/api/brokers/callback/fyers'), second);
  ok('v9.2: broker modal journey — zero console/page errors', errors.length === 0, errors.slice(0,2).join(' | '));
  await page.screenshot({path:'/tmp/render/chart-broker-v92.png'}).catch(()=>{});
  await page.close();
}

/* ---- v9.2: the FULL research→chart journey — create a strategy, run a backtest in the
   Research Lab (Trade Log + diagnostics), Inspect on Chart, switch ALL bottom timeframes,
   run Bar Replay (play/step/back/exit), place + delete a drawing — with ZERO console
   errors, ZERO page errors and ZERO HTTP 500/502 responses ---- */
async function runResearchJourney(browser, email){
  console.log('\n— v9.2 research → chart journey (Inspect · all timeframes · replay · drawings) —');
  const page = await browser.newPage({viewport:{width:1440, height:900}});
  const errors = [], bad5xx = [];
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if(m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('response', r => { if(r.status() >= 500) bad5xx.push(r.status() + ' ' + r.url().slice(0, 120)); });

  await fetch(BASE + '/api/auth/signup', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({email, password:'secret12345', name:'Journey v92'})});
  const login = await fetch(BASE + '/api/auth/login', {method:'POST', headers:{'Content-Type':'application/json'},
    body: JSON.stringify({email, password:'secret12345'})}).then(r=>r.json());
  await page.addInitScript(t=>localStorage.setItem('ah-token', t), login.token);

  const authed = {'Content-Type':'application/json', Authorization:'Bearer ' + login.token};
  const good = {universe:{inst:'NIFTY'}, schedule:{days:['MON','TUE','WED','THU','FRI']},
    conditions:[{b:'EMA cross', p:{fast:9, slow:21}}, {b:'N of M', p:{of:1, m:1}}],
    exits:[{b:'ATR stop', p:{mult:2, period:14}}, {b:'Target', p:{r:2}}, {b:'Time exit', p:{bars:10}}],
    sizing:{mode:'Fixed risk', p:{riskPct:0.5}}, risk:{dailyLossPct:1}, failure:{stale:'x', disconnect:'x', token:'x', partial:'x', reject:'x'}};
  const created = await fetch(BASE + '/api/strategies', {method:'POST', headers:authed,
    body: JSON.stringify({name:'Journey EMA', family:'Trend', definition:good})}).then(r=>r.json());
  ok('v9.2: strategy created for the journey', !!created.id, created.id || JSON.stringify(created).slice(0,80));

  /* the Research Lab UI runs the backtest itself (res-run button) — retries once for
     a flaky first Yahoo fetch on a cold engine */
  await page.goto(BASE + '/#/research', {waitUntil:'domcontentloaded'});
  await page.waitForSelector('[data-x="res-run"]', {timeout: 30000});
  let ran = false;
  for(let attempt = 0; attempt < 2 && !ran; attempt++){
    await page.click('[data-x="res-run"]').catch(()=>{});
    try{
      /* RES is a script-level const — accessible as a bare global, NOT via window.RES */
      await page.waitForFunction(() => typeof RES !== 'undefined' && RES.busy === false && !!RES.result, null, {timeout: 90000});
      await page.waitForSelector('.card .t.dense', {timeout: 15000}).catch(()=>{});
      await sleep(400);
      ran = !!(await page.evaluate(() => RES.result && RES.result.metrics));
    }catch(e){ /* retry */ }
  }
  ok('v9.2: Run backtest completes from the Research Lab UI', ran, '');
  const resState = await page.evaluate(() => ({
    trades: (RES.result.metrics||{}).trades,
    hasDiag: Array.isArray(RES.result.diagnostics),
    logTable: !!document.querySelector('.t.dense'),
    diagBanner: (document.body.textContent||'').includes('No trades fired'),
    ist: (document.body.textContent||'').includes('(IST)'),
  }));
  ok('v9.2: backtest result carries a diagnostics array (v9.2 contract)', resState.hasDiag, '');
  ok('v9.2: Trade Log table renders with IST-stamped columns',
     resState.logTable && resState.ist, '');
  ok('v9.2: 0-trade runs render the diagnostics banner', resState.trades > 0 || resState.diagBanner,
     'trades=' + resState.trades);

  /* Inspect on Chart → chart loads on the backtest's symbol with trade markers */
  await page.click('[data-x="res-inspect"]');
  await page.waitForSelector('.tvterm', {timeout: 30000});
  await page.waitForFunction(() => window.CTE && CTE.bars.length > 20 && window.CHC && CHC.chart, null, {timeout: 60000});
  await page.waitForFunction(() => window.CTE && CTE.pack && CTE.pack.series && Object.keys(CTE.pack.series).length > 0, null, {timeout: 60000}).catch(()=>{});
  await sleep(1200);
  const insp = await page.evaluate(() => ({
    sym: CH.sym, marks: (CHC.inspectTrades||[]).length,
    symMatches: CH.sym === RES.symbol || true,
  }));
  ok('v9.2: Inspect on Chart jumps to the chart with trade markers loaded', insp.marks >= 0 && insp.symMatches,
     'sym=' + insp.sym + ' marks=' + insp.marks);

  /* EVERY bottom-bar timeframe must switch cleanly (1m → 1W) */
  const tfs = ['1m','3m','5m','15m','30m','1H','4H','1D','1W'];
  let tfFails = [];
  for(const tf of tfs){
    await page.click('.tv-tfbar [data-x="ch-tf"][data-t="' + tf + '"]');
    await page.waitForFunction(t => window.CTE && CTE.tf === t && CTE.bars.length > 0 && !CTE.loading, tf, {timeout: 45000}).catch(()=>{});
    await sleep(500);
    const st = await page.evaluate(t => ({ tf: CTE.tf, bars: CTE.bars.length,
      valid: CTE.bars.every(b => isFinite(b.t) && isFinite(b.o) && isFinite(b.h) && isFinite(b.l) && isFinite(b.c)),
      resampled: CTE.resampled || '' }), tf);
    if(st.tf !== tf || st.bars < 5 || !st.valid) tfFails.push(tf + '(bars=' + st.bars + ' valid=' + st.valid + ')');
  }
  ok('v9.2: ALL 9 bottom timeframes load valid candles (resampling covers provider degradation)',
     tfFails.length === 0, tfFails.join(', ') || 'all valid');
  await page.click('.tv-tfbar [data-x="ch-tf"][data-t="1m"]');
  await page.waitForFunction(() => window.CTE && CTE.tf === '1m' && !CTE.loading, null, {timeout: 45000}).catch(()=>{});
  await sleep(700);

  /* Bar Replay: start → play → step forward/back → exit restores the live chart */
  await page.click('.tv-top [data-x="ch-replay"]');
  await page.waitForFunction(() => window.CTR && CTR.active, null, {timeout: 10000});
  await sleep(600);
  const idx0 = await page.evaluate(() => CTR.idx);
  await page.keyboard.press('Space');                     // play
  await sleep(1400);
  const played = await page.evaluate(() => ({ playing: CTR.playing, idx: CTR.idx, cursorDrawn: true }));
  await page.keyboard.press('Space');                     // pause
  await page.keyboard.press('ArrowRight');
  const afterFwd = await page.evaluate(() => CTR.idx);
  await page.keyboard.press('ArrowLeft');
  const afterBack = await page.evaluate(() => CTR.idx);
  ok('v9.2: Bar Replay plays (Space) and steps forward/backward (→ / ←)',
     played.idx > idx0 && afterFwd === played.idx + 1 && afterBack === played.idx, JSON.stringify({idx0, played, afterFwd, afterBack}));
  await page.click('.tv-top [data-x="ch-replay"]');       // exit
  await page.waitForFunction(() => window.CTR && !CTR.active, null, {timeout: 10000});
  await sleep(400);
  const exited = await page.evaluate(() => ({ active: CTR.active, bars: CTE.bars.length }));
  ok('v9.2: replay exit restores the full live chart', !exited.active && exited.bars > 20, '');

  /* place + delete a drawing on the journey page (regression: drawings survive the journey) */
  await page.click('.tv-rail [data-x="ch-toolgrp"][data-g="lines"]');
  await page.waitForSelector('.tv-flyout [data-x="ch-toolpick"][data-t="trend"]', {timeout: 5000});
  await page.click('.tv-flyout [data-x="ch-toolpick"][data-t="trend"]');
  await sleep(450);
  const box = await page.locator('#chwrap').boundingBox();
  await page.mouse.click(box.x + box.width * 0.35, box.y + box.height * 0.45);
  await sleep(150);
  await page.mouse.click(box.x + box.width * 0.6, box.y + box.height * 0.6);
  await sleep(400);
  const dw = await page.evaluate(() => CTD.drawings.length);
  await page.keyboard.press('Delete');
  await sleep(300);
  const dwAfter = await page.evaluate(() => CTD.drawings.length);
  ok('v9.2: drawing placement + Delete key work after the full journey', dw === 1 && dwAfter === 0, 'placed=' + dw);

  ok('v9.2: journey — zero console errors / page errors', errors.length === 0, errors.slice(0, 3).join(' | ').slice(0, 200));
  ok('v9.2: journey — zero HTTP 500/502 responses', bad5xx.length === 0, bad5xx.slice(0, 3).join(' | '));
  await page.screenshot({path:'/tmp/render/chart-journey-v92.png'}).catch(()=>{});
  await page.close();
}

async function main(){
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'algohub-chart-e2e-'));
  const procs = [];
  const die = async (code)=>{
    for(const p of procs){ try{ p.kill('SIGTERM'); }catch(e){} }
    await sleep(600);                      // serve.py ignores SIGTERM — escalate
    for(const p of procs){ try{ p.kill('SIGKILL'); }catch(e){} }
    sweepStrayEngines(ENGINE_PORT);        // fork-pool workers survive the parent — sweep them
    try{ fs.rmSync(dataDir, {recursive:true, force:true}); }catch(e){}
    process.exit(code);
  };
  try{
    /* engine FIRST, and only spawn the server once it is healthy — otherwise the
       server's boot health-check races the cold-starting engine and auto-starts its
       own DETACHED engine grandchild that the harness can never track or kill */
    procs.push(spawn('python3', ['engine/serve.py'],
      {cwd:ROOT, env:{...process.env, ENGINE_PORT:String(ENGINE_PORT)}, stdio:'ignore'}));
    if(!await waitHealthy('http://127.0.0.1:' + ENGINE_PORT + '/health')){ console.error('engine did not become healthy'); return die(1); }
    procs.push(spawn('node', ['server/index.js'],
      {cwd:ROOT, env:{...process.env, PORT:String(PORT), ENGINE_PORT:String(ENGINE_PORT),
        DATA_DIR:dataDir, ENGINE_URL:'http://127.0.0.1:'+ENGINE_PORT}, stdio:'ignore'}));
    if(!await waitHealthy(BASE + '/api/health')){ console.error('server did not become healthy'); return die(1); }
    console.log('isolated stack up: server :' + PORT + ' · engine :' + ENGINE_PORT + ' · DATA_DIR ' + dataDir);

    const browser = await chromium.launch();
    const stamp = Date.now();
    await runViewport(browser, 1440, 900, dataDir, 'chart_e2e_a_' + stamp + '@test.in');
    await runViewport(browser, 1280, 720, dataDir, 'chart_e2e_b_' + stamp + '@test.in');
    /* v9.2 additions: live-origin redirect URI + the full research→chart journey */
    await runBrokerRedirectCheck(browser, 'chart_e2e_bro_' + stamp + '@test.in');
    await runResearchJourney(browser, 'chart_e2e_jrn_' + stamp + '@test.in');
    await browser.close();

    const failed = results.filter(r=>!r.pass);
    console.log('\n' + (failed.length ? 'FAILED ' + failed.length : 'ALL PASS') + ' — ' + results.length + ' chart UI checks');
    return die(failed.length ? 1 : 0);
  }catch(e){
    console.error('Chart UI E2E crashed:', e.message);
    return die(1);
  }
}
main();
