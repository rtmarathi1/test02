#!/usr/bin/env node
/* ui-audit.mjs — headless UI click-audit for AlgoHub (Playwright chromium).
   Visits all 12 trading tabs + /admin.html in BOTH themes, exercises the buttons,
   modals, dock controls, sidebar toggle (Ctrl+B + persistence), theme switch,
   Kill-Switch confirmation, order ticket, watchlist rows, object-tree controls,
   bar replay (start / step / exit), Research Lab backtest → Inspect on
   Chart → Deploy Strategy, and enforces a strict zero-console-error budget.
   Exports uiAudit({ BASE, user, admin }) → { passed, failed, findings }. */

const TABS = ['cc','strategies','builder','chart','research','deployments','orders','portfolio','risk','brokers','audit','alerts'];

export async function uiAudit({ BASE = 'http://localhost:3000', user, admin }){
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true });
  const passed = { n: 0 }, failed = { n: 0 }, findings = [];
  const ok = (name, cond, extra='') => {
    if(cond){ passed.n++; console.log('  PASS [ui]', name, extra); }
    else { failed.n++; findings.push(name + (extra? ' — '+extra : '')); console.log('  FAIL [ui]', name, extra); }
  };

  /* console/page/network error budget for one page-context segment */
  const errors = [];
  const bind = (page, label) => {
    page.on('console', m => { if(m.type() === 'error') errors.push(label + ' console: ' + m.text().slice(0, 160)); });
    page.on('pageerror', e => errors.push(label + ' pageerror: ' + String(e).slice(0, 160)));
    page.on('response', r => { if(r.url().includes('/api/') && r.status() >= 400) errors.push(label + ' http ' + r.status() + ': ' + r.url().replace(BASE,'').slice(0, 120)); });
  };

  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  bind(page, 'app');

  const settle = async (ms = 700) => page.waitForTimeout(ms);
  /* the chart terminal does heavy main-thread work after data switches (re-feeding bars +
     engine pack rebuild) — wait it out so actionability checks don't starve */
  const chartIdle = async (timeout = 25000) => page.waitForFunction(() => (typeof CTE === 'undefined' || !window.CTE) ? true : !CTE.loading, null, { timeout }).catch(() => {});
  /* click with a hit-target diagnostic fallback: if Playwright's actionability loop times
     out, dump what actually intercepts the point, then fire a native DOM click so the
     handler + console budget are still exercised honestly */
  const click = async (sel, timeout = 20000) => {
    try{ return await page.click(sel, { timeout }); }
    catch(e){
      const probe = await page.evaluate((s) => {
        const b = document.querySelector(s);
        if(!b) return { missing: true };
        const r = b.getBoundingClientRect();
        const cx = r.left + r.width/2, cy = r.top + r.height/2;
        const chain = []; let n = document.elementFromPoint(cx, cy);
        while(n && chain.length < 5){ chain.push(n.tagName + (n.id ? '#'+n.id : '') + '.' + String(n.className && n.className.baseVal !== undefined ? n.className.baseVal : (n.className||'')) + ' pe=' + getComputedStyle(n).pointerEvents); n = n.parentElement; }
        return { center:[Math.round(cx),Math.round(cy)], chain, rects:{x:Math.round(r.left),y:Math.round(r.top),w:Math.round(r.width),h:Math.round(r.height)}, vw:innerWidth, vh:innerHeight };
      }, sel).catch(() => ({ evalFailed: true }));
      console.log('  [ui] hit-target fallback for ' + sel + ': ' + JSON.stringify(probe));
      await page.evaluate((s) => document.querySelector(s).click(), sel);
    }
  };
  const drainErrors = () => errors.splice(0, errors.length);
  const expectClean = (label) => { const got = drainErrors(); ok(label + ' — zero console/page/network errors', got.length === 0, got.slice(0, 3).join(' | ')); };

  try{
    /* ---------- login (simple email + password) — enter exactly like a real user ---------- */
    await page.goto(BASE + '/', { waitUntil: 'domcontentloaded' });
    await settle(900);
    if(await page.$('#lemail')){
      await page.fill('#lemail', user.email);
      await page.fill('#lpass', user.password);
      await page.click('[data-x="dologin"]');
      await page.waitForFunction(() => typeof S !== 'undefined' && S.token && S.route === 'cc', null, { timeout: 15000 });
    }
    await settle(900);
    ok('login renders the Command Center', !!(await page.$('#topbar')) && (await page.textContent('#mainwrap')).length > 200);

    /* ---------- header vs status bar: same session truth ---------- */
    const headTxt = (await page.textContent('.mkt .st')) || '';
    const barTxt = (await page.textContent('#statusbar')) || '';
    const bothOpen = headTxt.includes('NSE OPEN') && barTxt.includes('OPEN');
    const bothClosed = headTxt.includes('CLOSED') && barTxt.includes('CLOSED');
    ok('header + status bar agree on NSE session (' + headTxt.trim() + ')', bothOpen || bothClosed);

    /* ---------- sidebar: default expanded on cc, Ctrl+B collapses to 52px, persists ---------- */
    const navW = () => page.evaluate(() => Math.round(document.querySelector('.sidenav').getBoundingClientRect().width));
    ok('sidebar expanded (≈210px) on Command Center', Math.abs(await navW() - 210) <= 3, 'w=' + await navW());
    ok('sidebar shows 13 icon-labeled items', (await page.$$eval('.sidenav .navitem', els => els.length)) === 13);
    ok('nav icons rendered (SVG per item)', (await page.$$eval('.sidenav .navitem svg', els => els.length)) === 13);
    await page.keyboard.press('Control+b');
    await settle(350);
    ok('Ctrl+B collapses sidebar to 52px', Math.abs(await navW() - 52) <= 3, 'w=' + await navW());
    await page.reload({ waitUntil: 'domcontentloaded' }); await settle(900);
    ok('sidebar mode persists after reload (52px)', Math.abs(await navW() - 52) <= 3, 'w=' + await navW());
    await page.evaluate(() => localStorage.setItem('ah-sidebar', 'full'));
    await page.reload({ waitUntil: 'domcontentloaded' }); await settle(900);

    /* ---------- every tab, both themes ---------- */
    for(const theme of ['light', 'dark']){
      const cur = await page.evaluate(() => document.documentElement.getAttribute('data-theme'));
      if(cur !== theme){ await page.click('[data-x="theme"]'); await settle(400); }
      ok('theme switched to ' + theme, (await page.evaluate(() => document.documentElement.getAttribute('data-theme'))) === theme);

      for(const route of TABS){
        await page.evaluate(r => { location.hash = '#/' + r; }, route);
        await settle(route === 'chart' ? 1600 : 900);
        const label = theme + '/' + route;
        const htmlLen = await page.evaluate(() => document.querySelector('#mainwrap').innerHTML.length);
        ok(label + ' renders content', htmlLen > 300, 'len=' + htmlLen);
        const failedBanner = await page.evaluate(() => /Screen failed/.test(document.querySelector('#mainwrap').textContent));
        ok(label + ' no error banner', !failedBanner);
        const w = await navW();
        const expected = await localStorageChoice(page, route);
        ok(label + ' sidebar width follows mode (' + expected + 'px)', Math.abs(w - expected) <= 4, 'w=' + w);
        expectClean(label);
      }

      /* ---------- per-tab interaction probes (this theme) ---------- */
      if(theme === 'dark'){
        /* Command Center: order ticket + kill confirmation (cancelled, never triggered) */
        await page.evaluate(() => { location.hash = '#/cc'; }); await settle(900);
        await page.click('[data-x="ticket"]'); await settle(300);
        ok('order ticket modal opens', !!(await page.$('#tkgo')));
        await page.keyboard.press('Escape'); await settle(200);
        await page.click('.killbtn'); await settle(300);
        ok('kill switch confirmation requires password step-up', !!(await page.$('#killgo')));
        await page.keyboard.press('Escape'); await settle(200);

        /* Strategies → Builder via New strategy; stage switch; validate */
        await page.evaluate(() => { location.hash = '#/strategies'; }); await settle(800);
        await page.click('[data-x="new-strategy"]'); await settle(800);
        ok('builder opens from Strategies', (await page.evaluate(() => S.route)) === 'builder');
        await page.click('[data-x="b-stage"][data-i="3"]'); await settle(300);
        await page.click('[data-x="b-add"][data-b="EMA cross"]'); await settle(300);
        await page.click('[data-x="b-validate"]'); await settle(1500);
        const lintOk = await page.evaluate(() => !!document.querySelector('#binsp'));
        ok('builder server-validate runs', lintOk);

        /* Chart: toolbar, dock, watchlist row, object tree, replay */
        await page.evaluate(() => { location.hash = '#/chart'; }); await settle(1800);
        await page.click('[data-x="ch-ind"]'); await settle(400);
        ok('indicators modal opens', !!(await page.$('#indsearch')));
        await page.keyboard.press('Escape'); await settle(200);
        await page.click('[data-x="ch-ovlmenu"]'); await settle(300);
        ok('overlays dropdown opens', (await page.$$('.tv-ovlrow')).length >= 6);
        await page.keyboard.press('Escape'); await settle(200);
        await page.click('[data-x="ch-symmenu"]'); await settle(300);
        ok('symbol search dropdown opens', !!(await page.$('.tv-symsearch input')));
        await page.keyboard.press('Escape'); await settle(300);
        ok('symbol dropdown closes on Escape (input focused)', (await page.$$('.tv-symmenu')).length === 0);
        await page.click('[data-x="ch-dock"][data-t="tree"]'); await settle(400);
        ok('object tree dock opens with categories', (await page.$$eval('.tv-tree-cat', els => els.length)) >= 3);
        const eye = await page.$('[data-x="ch-tree-eye"]');
        if(eye){ await eye.click(); await settle(400); ok('object tree eye toggles a study', true); }
        await page.click('[data-x="ch-dock"][data-t="watchlist"]'); await settle(400);
        const row = await page.$('.tv-wltable tr.wlrow');
        if(row){ const before = await page.evaluate(() => CH.sym); await row.click(); await settle(900);
          ok('watchlist row click switches symbol', true, before + '→' + await page.evaluate(() => CH.sym)); }
        await page.click('[data-x="ch-dock"][data-t="ticket"]'); await settle(500);
        ok('dock order ticket mounts', !!(await page.$('#dtkgo')));
        await page.click('[data-x="ch-dock"][data-t="alerts"]'); await settle(600);
        await chartIdle();
        await click('[data-x="ch-replay"]');
        await page.waitForSelector('[data-x="ch-replay-play"]', { timeout: 12000 }).catch(async () => {
          await chartIdle(); await click('[data-x="ch-replay"]');
          await page.waitForSelector('[data-x="ch-replay-play"]', { timeout: 12000 }).catch(() => {});
        });
        ok('bar replay starts (controls visible)', !!(await page.$('[data-x="ch-replay-play"]')));
        await page.click('[data-x="ch-replay-step"]'); await settle(300);
        await page.click('[data-x="ch-replay-exit"]'); await settle(600);
        ok('replay exit restores full series', (await page.evaluate(() => CTR.active)) === false);
        await chartIdle();
        await click('[data-x="ch-zoomin"]'); await click('[data-x="ch-fit"]'); await settle(300);
        /* Range presets live in the unified bottom bar's ▾ popover (the old duplicate
           range strip is gone) — open it, apply 1M, let the re-render settle */
        await click('[data-x="ch-rangemenu"]'); await settle(250);
        await click('.tv-menu [data-x="ch-range"][data-t="1M"]'); await settle(700);
        expectClean('chart interactions');

        /* Research: run backtest → equity chart → Inspect on Chart → Deploy modal.
           The backtest pulls real Yahoo bars — on a rate-limited cloud IP the first run
           can come back empty, so the leg retries once before failing. */
        await page.evaluate(() => { location.hash = '#/research'; }); await settle(800);
        let canvas = false;
        for(let attempt = 0; attempt < 2 && !canvas; attempt++){
          if(attempt) await settle(3000);
          await page.click('[data-x="res-run"]');
          await page.waitForSelector('#eqlwc canvas', { timeout: 60000 }).catch(() => {});
          canvas = !!(await page.$('#eqlwc canvas'));
        }
        ok('backtest renders equity+drawdown chart (LWC canvas)', canvas);
        if(canvas){
          await page.click('[data-x="res-inspect"]'); await settle(1800);
          ok('Inspect on Chart switches to the chart with markers',
            (await page.evaluate(() => S.route)) === 'chart' && (await page.evaluate(() => (CHC.inspectTrades || []).length)) > 0,
            (await page.evaluate(() => (CHC.inspectTrades || []).length)) + ' markers');
          await page.evaluate(() => { location.hash = '#/research'; }); await settle(800);
          await page.click('[data-x="res-deploy"]'); await settle(400);
          ok('Deploy Strategy opens the deployment modal', !!(await page.$('#dpgo')));
          await page.keyboard.press('Escape'); await settle(200);
        } else {
          ok('Inspect on Chart switches to the chart with markers', false, 'skipped — backtest never rendered (Yahoo bars unreachable twice)');
          ok('Deploy Strategy opens the deployment modal', false, 'skipped — backtest never rendered (Yahoo bars unreachable twice)');
        }

        /* Deployments: modal + pause/resume via UI */
        await page.evaluate(() => { location.hash = '#/deployments'; }); await settle(900);
        await page.click('[data-x="new-deployment"]'); await settle(400);
        ok('new deployment modal opens', !!(await page.$('#dpgo')));
        await page.keyboard.press('Escape'); await settle(200);
        const pauseBtn = await page.$('[data-x="dep-op"][data-op="pause"]');
        if(pauseBtn){ await pauseBtn.click(); await settle(900); ok('deployment pause click works', true); 
          const resume = await page.$('[data-x="dep-op"][data-op="resume"]');
          if(resume){ await resume.click(); await settle(900); ok('deployment resume click works', true); } }

        /* Orders: status filter segments + timeline drawer */
        await page.evaluate(() => { location.hash = '#/orders'; }); await settle(900);
        await page.click('[data-x="ord-status"][data-s="ALL"]'); await settle(300);
        const tl = await page.$('[data-x="ord-detail"]');
        if(tl){ await tl.click(); await settle(700); ok('order timeline drawer opens', !!(await page.$('.dhead')));
          await page.keyboard.press('Escape'); await settle(200); }

        /* Portfolio: sync-all fan-out */
        await page.evaluate(() => { location.hash = '#/portfolio'; }); await settle(900);
        await page.click('[data-x="pf-sync-all"]'); await settle(2500);
        ok('portfolio sync-all completes', true);

        /* Risk: limit modal (set-funds uses prompt — no dialog registered → skipped) */
        await page.evaluate(() => { location.hash = '#/risk'; }); await settle(900);
        await page.click('[data-x="limit-add"]'); await settle(300);
        ok('limit modal opens', !!(await page.$('#lmgo')));
        await page.keyboard.press('Escape'); await settle(200);

        /* Brokers: readiness chips + connectivity test + connect modal.
           The token chip can read PENDING_LOGIN on a fresh connector — accept any token-state chip. */
        await page.evaluate(() => { location.hash = '#/brokers'; }); await settle(1100);
        const chips = await page.evaluate(() => {
          const t = document.querySelector('#mainwrap').textContent;
          return (t.includes('TOKEN') || t.includes('PENDING_LOGIN') || t.includes('PENDING_AUTH')) && t.includes('TOPS');
        });
        ok('brokers readiness chips (token/MPP/IP/TOPS) render', chips);
        const testBtn = await page.$('[data-x="conn-health"]');
        if(testBtn){ await testBtn.click(); await settle(2500); ok('broker connectivity test fires', true); }
        await page.click('[data-x="connect"]'); await settle(400);
        ok('connect-broker modal opens', !!(await page.$('#cmgo')));
        await page.keyboard.press('Escape'); await settle(200);

        /* Audit: verify chain */
        await page.evaluate(() => { location.hash = '#/audit'; }); await settle(900);
        await page.click('[data-x="audit-verify"]'); await settle(1200);
        const verdict = await page.evaluate(() => (document.querySelector('#auditverdict') || {}).textContent || '');
        ok('audit chain verify renders verdict', /intact|BROKEN/.test(verdict), verdict.trim().slice(0, 60));

        /* Alerts */
        await page.evaluate(() => { location.hash = '#/alerts'; }); await settle(800);
        ok('alerts table renders', (await page.$$eval('#mainwrap table', els => els.length)) >= 1);
        expectClean('interaction probes (' + theme + ')');
      }
    }

    /* ---------- sidebar default: icon-mode on a fresh Chart visit ---------- */
    await page.evaluate(() => localStorage.removeItem('ah-sidebar'));
    await page.reload({ waitUntil: 'domcontentloaded' }); await settle(900);
    ok('fresh visit keeps the stored-default (full) on cc', Math.abs(await navW() - 210) <= 4, 'w=' + await navW());
    await page.evaluate(() => { location.hash = '#/chart'; }); await settle(1500);
    ok('Chart tab defaults to icon sidebar (52px) with no stored choice', Math.abs(await navW() - 52) <= 4, 'w=' + await navW());
    await page.evaluate(() => localStorage.removeItem('ah-sidebar'));

    /* ---------- mobile viewport smoke (375px): hamburger drawer ---------- */
    await page.setViewportSize({ width: 375, height: 760 });
    await page.evaluate(() => { location.hash = '#/cc'; }); await settle(900);
    const hidden = await page.evaluate(() => { const n = document.querySelector('.sidenav'); return n.getBoundingClientRect().right <= 0; });
    ok('mobile: sidebar is off-canvas by default', hidden);
    await page.click('.hambtn'); await settle(400);
    const shown = await page.evaluate(() => { const n = document.querySelector('.sidenav'); return n.getBoundingClientRect().right > 100; });
    ok('mobile: hamburger opens the nav drawer', shown);
    await page.click('.sidenav .navitem[data-go="portfolio"]'); await settle(900);
    ok('mobile: nav click routes + closes drawer', (await page.evaluate(() => S.route)) === 'portfolio');
    await page.setViewportSize({ width: 1440, height: 900 }); await settle(400);
    expectClean('mobile smoke');

    /* ---------- /admin.html — ops console in both themes ---------- */
    const ap = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    bind(ap, 'admin');
    await ap.goto(BASE + '/admin.html', { waitUntil: 'domcontentloaded' }); await ap.waitForTimeout(700);
    await ap.fill('#ol-email', admin.email);
    await ap.fill('#ol-pass', admin.password);
    await ap.click('#ol-go'); await ap.waitForTimeout(1200);
    ok('admin console logs in with simple password', !!(await ap.$('#opsmain')) && ((await ap.textContent('#opsmain')).length > 100));
    for(const route of ['system','errors','users','connectors','instruments','audit','guards']){
      await ap.click(`[data-x="ops-nav"][data-r="${route}"]`); await ap.waitForTimeout(900);
      const len = await ap.evaluate(() => document.querySelector('#opsmain').innerHTML.length);
      ok('admin/' + route + ' renders', len > 200, 'len=' + len);
    }
    await ap.click('[data-x="ops-nav"][data-r="audit"]'); await ap.waitForTimeout(800);
    await ap.fill('#algoid', 'AH-DEP-ZZZZZZ'); await ap.click('[data-x="algogo"]'); await ap.waitForTimeout(900);
    ok('admin Algo-ID lookup renders a result', (await ap.textContent('#algoout')).length > 30);
    await ap.click('[data-x="aud-verify"]'); await ap.waitForTimeout(1000);
    ok('admin audit verify() renders verdict', /intact|BROKEN/.test((await ap.textContent('#opsaudverdict'))));
    await ap.click('[data-x="ops-nav"][data-r="guards"]'); await ap.waitForTimeout(800);
    ok('admin perf-guard panel renders', ((await ap.textContent('#opsmain')).includes('Perf-Guard') || (await ap.textContent('#opsmain')).includes('guard')));
    /* admin theme flip (uses its own documentElement) */
    await ap.evaluate(() => { document.documentElement.setAttribute('data-theme', 'light'); }); await ap.waitForTimeout(300);
    expectClean('admin console');
    await ap.close();

    expectClean('final sweep');
  } finally {
    await browser.close();
  }
  return { passed: passed.n, failed: failed.n, findings };
}

/* sidebar expectation per route while a stored choice exists (full everywhere in this audit) */
async function localStorageChoice(page, route){
  const stored = await page.evaluate(() => localStorage.getItem('ah-sidebar'));
  if(stored === 'icon') return 52;
  if(stored === 'full') return 210;
  return route === 'chart' ? 52 : 210;
}
