'use strict';
/* AlgoHub Chart Terminal — TradingView-minimalist, powered by Lightweight Charts v5 (vendored).
   Orchestrates the modules under web/chart/:
     CTE  engine.js   — bars, timeframe aggregation, HA/hollow transforms, engine pack, live ticks
     CTP  panes.js    — indicator catalog → main-pane / stacked sub-pane series (engine data)
     CTO  overlays.js — Volume Profile, FVG/iFVG, BOS/CHoCH, sweeps, VWAP bands, P&L layer
     CTD  drawings.js — drawing toolset with hit-testing, undo, persistence
     CTR  replay.js   — bar replay (start bar / play / step / speed / exit)
     CTT  toolbar.js  — dropdowns, fx modal, layouts, context menu, shortcuts
     ICONS            — monochrome 1.5px SVG set (window.CHART_ICONS, loaded as an ES module)
   Flat edge-to-edge shell: 38px top bar · 44px drawing rail · transparent in-chart header ·
   42px dock rail + 280px panel · 30px range strip. Public API: chartScreen(), chartAfter(),
   drawChart(), CH. */

const CH = { sym:'NIFTY', tf:(function(){ try{ const v = localStorage.getItem('ah-tf'); return v && TF_LIST.includes(v) ? v : '1m'; }catch(e){ return '1m'; } })(), type:'candles', lastTick:null };   // legacy shape — app.js writes CH.lastTick on ticks

const TF_LIST = ['1m','3m','5m','15m','30m','1H','4H','1D','1W'];
const STYLE_LIST = ['candles','hollow','heikin','bars','line','area'];

/* theme-reactive chart palette — TV tokens in CSS are the source of truth */
const TVC = {
  bg:'#131722', grid:'#2a2e39', border:'#2a2e39', text:'#d1d4dc', muted:'#787b86',
  up:'#089981', dn:'#f23645', acc:'#2962ff', panel:'#1b1f2b', hover:'#2a2e39',
  refresh(){
    const dark = (document.documentElement.getAttribute('data-theme') || 'dark') === 'dark';
    Object.assign(this, dark
      ? { bg:'#131722', grid:'#1e222d', border:'#2a2e39', text:'#d1d4dc', muted:'#787b86',
          up:'#089981', dn:'#f23645', acc:'#2962ff', panel:'#1b1f2b', hover:'#2a2e39' }
      : { bg:'#ffffff', grid:'#eceff4', border:'#e0e3eb', text:'#131722', muted:'#787b86',
          up:'#089981', dn:'#f23645', acc:'#2962ff', panel:'#f8f9fd', hover:'#f0f3fa' });
    return this;
  },
};
TVC.refresh();

/* icon helper — every glyph in the terminal comes from the SVG set */
const IC = (name, size) => (window.CHART_ICONS && CHART_ICONS[name]) ? CHART_ICONS[name](size || 16) : '';

const CHC = {   // the terminal controller
  chart: null, mainSeries: null, volSeries: null, markerApi: null,
  style: 'candles', logScale: false, pctScale: false,
  booted: false, trades: [], positions: [], treeOpen: false,
  dockTab: 'watchlist', dockOpen: (typeof window !== 'undefined' && window.innerWidth >= 1600),
  compares: [], deployments: [], indCollapsed: false,

  /* ---------- screen HTML ---------- */
  screen(){
    const tfBtns = TF_LIST.map(t => '<button class="tfbtn' + (CH.tf === t ? ' active' : '') + '" data-x="ch-tf" data-t="' + t + '" data-tip="' + (CTE.isIntraday(t) ? 'Intraday' : 'Higher frame') + ' — ' + t + '">' + t + '</button>').join('');
    const styleKey = { candles:'candles', hollow:'hollow', heikin:'heikin', bars:'bars', line:'line', area:'area' }[this.style] || 'candles';
    const toolBtn = (id, x, extra) => {
      const t = CTD.tools().find(v => v.id === id); if(!t) return '';
      return '<button class="tv-tool' + (CTD.tool === t.id ? ' active' : '') + '" data-x="' + (x || 'ch-tool') + '"' + (extra||'') +
        ' data-tip="' + esc(t.name) + (t.hint ? ' — ' + esc(t.hint) : '') + '">' + IC(t.icon, 18) + '</button>';
    };
    const grpBtn = (g) => {
      const last = CTT.lastToolIn(g.id);
      const def = CTD.tools().find(v => v.id === last);
      return '<button class="tv-tool' + (CTD.tool === last ? ' active' : '') + '" data-x="ch-toolgrp" data-g="' + g.id +
        '" data-tip="' + esc(g.name) + ' — ' + esc(def ? def.name : '') + '">' + IC(def ? def.icon : g.icon, 18) + '<span class="corner"></span></button>';
    };
    const dockTabs = [
      ['watchlist','watchlist','Watchlist'],
      ['tree','objectTree','Object tree'],
      ['ticket','orderTicket','Order ticket'],
      ['alerts','alert','Alerts & positions'],
    ];
    const unreadAlerts = CHC._unread || 0;
    return '<div class="tvterm">' +
      '<div class="tv-top">' +
        '<button class="tv-tbtn tv-symbtn" data-x="ch-symmenu" data-tip="Symbol Search"><b>' + esc(CH.sym) + '</b><span class="dim xs">' + esc(CHC.symbolMeta() || '') + '</span>' + IC('chevron', 12) + '</button>' +
        '<button class="tv-tbtn" data-x="ch-compare" data-tip="Compare symbol">' + IC('plusCircle') + '</button>' +
        '<span class="tv-div"></span>' +
        '<button class="tv-tbtn" data-x="ch-stylemenu" data-tip="Chart style" data-style="' + styleKey + '">' + IC(styleKey, 16) + ' <span class="caret">' + IC('chevron', 11) + '</span></button>' +
        '<button class="tv-tbtn" data-x="ch-ind" data-tip="Indicators, presets — engine-computed">' + IC('indicators') + ' Indicators <span class="caret">' + IC('chevron', 11) + '</span></button>' +
        '<button class="tv-tbtn" data-x="ch-ovlmenu" data-tip="Overlays">' + IC('overlays') + ' Overlays <span class="caret">' + IC('chevron', 11) + '</span></button>' +
        '<button class="tv-tbtn" data-x="ch-alert" data-tip="Alerts">' + IC('alert') + '</button>' +
        '<button class="tv-tbtn' + (CTR.active ? ' active' : '') + '" data-x="ch-replay" data-tip="Bar replay — Space">' + IC('replay') + (CTR.active ? ' Exit' : '') + '</button>' +
        '<button class="tv-tbtn" data-x="ch-undo" data-tip="Undo — Ctrl+Z">' + IC('undo') + '</button>' +
        '<button class="tv-tbtn" data-x="ch-redo" data-tip="Redo — Ctrl+Y">' + IC('redo') + '</button>' +
        '<span class="tv-spacer"></span>' +
        '<button class="tv-tbtn" data-x="ch-save" data-tip="Layouts — save / load — Ctrl+S">' + IC('layout') + ' Layouts <span class="caret">' + IC('chevron', 11) + '</span></button>' +
        '<button class="tv-tbtn" data-x="ch-settings" data-tip="Chart settings">' + IC('settings') + '</button>' +
        '<button class="tv-tbtn" data-x="ch-fs" data-tip="Fullscreen">' + IC('fullscreen') + '</button>' +
        '<button class="tv-tbtn" data-x="ch-shot" data-tip="Snapshot PNG">' + IC('camera') + '</button>' +
        '<span class="tv-div"></span>' +
        '<button class="tv-tbtn trade" data-x="ticket" data-tip="Order ticket">' + IC('bolt', 14) + ' Trade</button>' +
      '</div>' +
      '<div class="tv-body">' +
        '<div class="tv-rail">' + toolBtn('cross') +
          '<div class="tv-railsep"></div>' +
          grpBtn(CTT.TOOL_GROUPS[0]) + grpBtn(CTT.TOOL_GROUPS[1]) + grpBtn(CTT.TOOL_GROUPS[2]) + grpBtn(CTT.TOOL_GROUPS[3]) +
          '<button class="tv-tool" data-x="ch-zoomin" data-tip="Zoom in">' + IC('zoomIn', 18) + '</button>' +
          '<button class="tv-tool" data-x="ch-fit" data-tip="Auto-fit">' + IC('fullscreen', 18) + '</button>' +
          '<div class="tv-railsep"></div>' +
          '<button class="tv-tool' + (CTD.magnet !== 'off' ? ' active' : '') + '" data-x="ch-magnet" data-tip="Magnet mode: ' + CTD.magnet + ' (click cycles off/weak/strong)">' + IC('magnet', 18) + '</button>' +
          '<button class="tv-tool' + (CTD.stayMode ? ' active' : '') + '" data-x="ch-stay" data-tip="Stay in drawing mode">' + IC('stayDraw', 18) + '</button>' +
          '<button class="tv-tool' + (CTD.locked ? ' active' : '') + '" data-x="ch-lock" data-tip="Lock all drawings">' + IC('lock', 18) + '</button>' +
          '<button class="tv-tool' + (CTD.hidden ? ' active' : '') + '" data-x="ch-hide" data-tip="Hide / show drawings">' + (CTD.hidden ? IC('eyeOff', 18) : IC('eye', 18)) + '</button>' +
          '<button class="tv-tool' + (CTD.selected ? ' active' : '') + '" data-x="ch-remove" data-tip="' + (CTD.selected ? 'Delete selected drawing' : 'Clear all drawings') + '">' + IC('trash', 18) + '</button>' +
        '</div>' +
        '<div class="tv-chartwrap" id="chwrap">' +
          '<div id="tvc"></div>' +
          '<canvas id="ovlcv" class="tv-ovl"></canvas>' +
          '<canvas id="dwcv" class="tv-ovl"></canvas>' +
          '<div class="tv-legend" id="chlegend"></div>' +
          (CTR.active ? '<div class="tv-replaybar" id="replaybar"></div>' : '') +
        '</div>' +
        '<div class="tv-dock">' +
          (this.dockOpen ? '<aside class="tv-dockpanel" id="dockpanel">' + this.dockHtml() + '</aside>' : '') +
          '<nav class="tv-dockrail">' +
            dockTabs.map(([id, icon, tip]) => '<button class="dtab' + (this.dockTab === id && this.dockOpen ? ' active' : '') + '" data-x="ch-dock" data-t="' + id + '" data-tip="' + tip + '">' + IC(icon, 18) + (id === 'alerts' && unreadAlerts ? '<span class="badge">' + unreadAlerts + '</span>' : '') + '</button>').join('') +
          '</nav>' +
        '</div>' +
      '</div>' +
      /* ONE 32px bottom strip: candle timeframes + Range presets + go-to-date LEFT ·
         NSE session badge · live IST clock · % / log / auto RIGHT. The old duplicate
         range strip (tv-strip) is gone — ranges live in the compact popover. */
      '<div class="tv-tfbar">' +
        '<div class="tv-tfgroup">' + tfBtns + '</div>' +
        '<button class="rbtn range' + (this.rangeSel ? ' has-sel' : '') + '" data-x="ch-rangemenu" data-tip="Range presets — visible-window zoom"><span class="rlbl">' + (this.rangeSel || 'Range') + '</span>' + IC('chevron', 11) + '</button>' +
        '<button class="rbtn" data-x="ch-goto" data-tip="Go to date">' + IC('gotoDate', 15) + '</button>' +
        '<span class="tv-spacer"></span>' +
        '<span class="sess' + ((S.health || {}).marketOpen ? '' : ' closed') + '"><span class="d" style="background:' + ((S.health || {}).marketOpen ? 'var(--tv-up)' : 'var(--tv-muted)') + '"></span>' + ((S.health || {}).marketOpen ? 'NSE OPEN' : 'NSE CLOSED') + '</span>' +
        '<span class="tv-div"></span>' +
        '<span class="clk" id="chclock">' + istNow() + ' IST</span>' +
        '<span class="tv-div"></span>' +
        '<button class="rbtn' + (this.pctScale ? ' active' : '') + '" data-x="ch-pct" data-tip="Percent scale">%</button>' +
        '<button class="rbtn' + (this.logScale ? ' active' : '') + '" data-x="ch-log" data-tip="Log scale">log</button>' +
        '<button class="rbtn' + (!this.pctScale && !this.logScale ? ' active' : '') + '" data-x="ch-auto" data-tip="Auto scale — auto-fit">auto</button>' +
      '</div>' +
    '</div>';
  },

  /* ---------- right dock panel content (watchlist / tree / ticket / alerts) ---------- */
  dockHtml(){
    if(this.dockTab === 'tree') return '<div class="tv-dockscroll"><h4>Object tree</h4>' + this.objectTreeHtml() + '</div>';
    if(this.dockTab === 'ticket') return '<div class="tv-dockscroll"><h4>Order ticket — risk-checked</h4><div class="tv-ticket" id="dockticket"></div></div>';
    if(this.dockTab === 'alerts') return '<div class="tv-dockscroll">' + this.alertsHtml() + '</div>';
    return this.watchlistDockHtml();
  },

  watchlistDockHtml(){
    const q = S.quotes[CH.sym] || {};
    const inst = S.instruments.find(i => i.symbol === CH.sym);
    const groupOf = (i) => (i.kind === 'index' || i.kind === 'volatility') ? 'INDICES' : i.kind === 'equity' ? 'STOCKS' : 'FUTURES';
    const groups = ['INDICES','STOCKS','FUTURES'];
    const row = (i) => {
      const qq = S.quotes[i.symbol] || {};
      // q.chg is the % change from the server feed — derive the absolute delta for the Chg column
      const abs = (qq.ltp != null && qq.chg != null) ? qq.ltp - qq.ltp / (1 + qq.chg / 100) : null;
      const cls = (qq.chg >= 0 ? 'up' : 'dn');
      return '<tr class="tv-wlrow' + (CH.sym === i.symbol ? ' active' : '') + '" data-x="ch-sym" data-s="' + esc(i.symbol) + '">' +
        '<td class="wlsym" title="' + esc(i.symbol) + '">' + esc(i.symbol) + '</td>' +
        '<td data-ql="' + esc(i.symbol) + '">' + (qq.ltp != null ? fmtPx(qq.ltp) : '—') + '</td>' +
        '<td class="' + cls + '" data-qc="' + esc(i.symbol) + '">' + (abs != null ? (abs >= 0 ? '+' : '') + fmtPx(abs) : '—') + '</td>' +
        '<td class="' + cls + '" data-qp="' + esc(i.symbol) + '">' + (qq.chg != null ? fmtP(qq.chg) : '—') + '</td></tr>';
    };
    /* ONE sticky column header for the whole list — group names render as in-table
       separator rows instead of repeating the header above every group */
    const body = groups.map(g => {
      const rows = S.instruments.filter(i => groupOf(i) === g).map(row).join('');
      return rows ? '<tr class="wlgrp"><td colspan="4">' + g + '</td></tr>' + rows : '';
    }).join('');
    const table = '<table class="tv-wltable"><thead><tr><th>Symbol</th><th>Last</th><th>Chg</th><th>Chg%</th></tr></thead><tbody>' + body + '</tbody></table>';
    // selected symbol details card — pinned at the bottom of the dock, outside the scroll
    const bars = CTE.bars, last = bars[bars.length - 1];
    const maxV = bars.length ? Math.max(...bars.slice(-60).map(b => b.v || 0)) : 0;
    const vPct = last && maxV ? Math.round(100 * (last.v || 0) / maxV) : 0;
    const chgCls = q.chg >= 0 ? 'up' : 'dn';
    const absChg = (q.ltp != null && q.chg != null) ? q.ltp - q.ltp / (1 + q.chg / 100) : null;
    const barsPrev = bars.length > 1 ? bars[bars.length - 2].c : null;
    const deps = this.deployments.filter(d => d.symbol === CH.sym);
    const strat = deps.length ? deps.map(d => '<div class="krow"><span>' + esc(d.name || d.strategy_id || 'strategy') + '</span><b style="color:' + (d.state === 'RUNNING' ? 'var(--tv-up)' : 'var(--tv-muted)') + '">' + esc(d.state || '') + '</b></div>').join('')
      : '<div class="krow"><span>Strategies</span><b>none deployed</b></div>';
    return '<div class="tv-dockscroll">' + table + '</div>' +
      '<div class="tv-detail">' +
        '<div class="flex" style="align-items:baseline; gap:8px"><span class="big">' + (q.ltp != null ? fmtPx(q.ltp) : (last ? fmtPx(last.c) : '—')) + '</span>' +
        '<span class="chg ' + chgCls + '">' + (absChg != null ? (absChg >= 0 ? '+' : '') + fmtPx(absChg) + ' (' + fmtP(q.chg) + ')' : (barsPrev && last ? fmtP((last.c - barsPrev) / barsPrev * 100) : '')) + '</span></div>' +
        '<div class="flex" style="gap:6px; margin-top:2px"><span class="tv-lg-session ' + ((S.health || {}).marketOpen ? 'open' : 'closed') + '">' + ((S.health || {}).marketOpen ? 'NSE OPEN' : 'NSE CLOSED') + '</span>' +
        '<span class="xs" style="color:var(--tv-muted)">' + esc(inst ? (inst.kind || '') + ' · lot ' + inst.lot : '') + '</span></div>' +
        '<div class="vbar" title="Volume vs 60-bar max"><i style="width:' + vPct + '%"></i></div>' +
        '<div class="krow" style="margin-top:6px"><span>Volume (bar)</span><b>' + (last ? (last.v > 0 ? fmtN(last.v) : 'N/A') : '—') + '</b></div>' + strat +
      '</div>';
  },

  alertsHtml(){
    const alerts = CHC._alerts || [];
    const positions = (CHC._portfolio || []).filter(p => p.qty);
    const openStops = CHC._openStops || [];
    return '<h4>Open positions</h4>' + (positions.length ? positions.map(p =>
      '<div class="krow" style="font-size:12px"><span><b>' + esc(p.symbol) + '</b> ' + esc(p.product || '') + '</span><b class="' + (p.qty > 0 ? 'up' : 'dn') + '">' + (p.qty > 0 ? '+' : '') + p.qty + ' @ ' + fmtPx(p.avg || 0) + '</b></div>').join('')
      : '<div class="xs" style="color:var(--tv-muted); padding:2px 4px">flat — no open positions</div>') +
      '<h4>Resting SL-M</h4>' + (openStops.length ? openStops.map(o =>
        '<div class="krow"><span>' + esc(o.symbol) + '</span><b>' + (o.side === 'BUY' ? '▲' : '▼') + ' ' + fmtPx(o.trigger) + '</b></div>').join('')
        : '<div class="xs" style="color:var(--tv-muted); padding:2px 4px">no resting stop orders</div>') +
      '<h4>Recent alerts</h4><div class="tv-alertlist">' + (alerts.length ? alerts.slice(0, 12).map(a =>
        '<div class="alrow"><span class="sev ' + esc(a.severity) + '">' + esc(a.severity) + '</span><div style="flex:1"><b>' + esc(a.title) + '</b><div class="xs" style="color:var(--tv-muted)">' + esc((a.body || '').slice(0, 90)) + '</div></div></div>').join('')
        : '<div class="xs" style="color:var(--tv-muted); padding:2px 4px">no alerts yet</div>') + '</div>' +
      '<button class="btn sm" style="margin-top:10px; width:100%" data-x="ch-alerts-all">Open Alerts page</button>';
  },

  /* ---------- object tree (in-dock): categorized, eye/gear/trash inline ---------- */
  /* floating mini-toolbar for the selected drawing (color / width / lock / delete) */
  syncDwMini(){ if(window.CTD && CTD.syncMiniToolbar) CTD.syncMiniToolbar(); },

  objectTreeHtml(){
    const row = (label, color, eyeOn, eyeX, eyeT, gearT, delX, delT) =>
      '<div class="tv-tree-row"><span class="tv-tree-dot" style="background:' + color + '"></span><span class="tv-tree-label">' + esc(label) + '</span>' +
      '<span class="tv-ovlbtns">' +
      (eyeX ? '<button class="tv-lgbtn' + (eyeOn ? ' on' : '') + '" data-x="' + eyeX + '" data-t="' + eyeT + '" data-tip="' + (eyeOn ? 'Hide' : 'Show') + '">' + (eyeOn ? IC('eye', 14) : IC('eyeOff', 14)) + '</button>' : '') +
      (gearT ? '<button class="tv-lgbtn" data-x="ch-tree-gear" data-t="' + gearT + '" data-tip="Settings">' + IC('settings', 14) + '</button>' : '') +
      (delX ? '<button class="tv-lgbtn" data-x="' + delX + '" data-t="' + delT + '" data-tip="Delete">' + IC('trash', 14) + '</button>' : '') +
      '</span></div>';
    const cat = (title, rows) => '<div class="tv-tree-cat"><div class="tv-indgrp-h">' + esc(title) + '</div>' + (rows || '<div class="xs" style="color:var(--tv-muted); padding:2px 6px">—</div>') + '</div>';
    const ovl = CTO.catalog().flatMap(g => g.items.filter(i => i.toggle))
      .map(i => row(i.label, '#6e7a94', CTO.toggles[i.toggle], 'ch-ovl-eye', i.toggle, i.key, null, '')).join('');
    const mainInds = CTP.active.filter(a => CTP.isMainPane(a.kind)).map(a => row(a.name, a.color, !a.hidden, 'ch-tree-eye', a.key, a.key, 'ch-tree-del', a.key)).join('');
    const subInds = CTP.active.filter(a => !CTP.isMainPane(a.kind)).map(a => row(a.name, a.color, !a.hidden, 'ch-tree-eye', a.key, a.key, 'ch-tree-del', a.key)).join('');
    const draws = CTD.drawings.map(d => {
      const t = CTD.tools().find(v => v.id === d.tool);
      return row((t ? t.name : d.tool) + (d.style.label ? ' · ' + d.style.label : ''), d.style.color || '#2962ff', !d.hidden2, 'ch-tree-eyedw', d.id, d.id, 'ch-tree-deldw', d.id);
    }).join('');
    return cat('Structure & Liquidity', ovl) + cat('Overlay Indicators', mainInds) + cat('Sub-Pane Indicators', subInds) + cat('User Drawings — ' + esc(CH.sym), draws);
  },

  symbolMeta(){ const i = S.instruments.find(x => x.symbol === CH.sym); return i ? (i.kind || '') + ' · lot ' + i.lot : ''; },

  /* ---------- boot ---------- */
  async boot(){
    if(!window.LightweightCharts){ toast('err','Chart library missing', 'vendor/lightweight-charts.standalone.production.js failed to load and the CDN is unreachable'); return; }
    if(this.booted){ return; }
    this.booted = true;
    this._algoLoaded = false;
    const L = LightweightCharts;
    const el = $('#tvc');
    this.chart = L.createChart(el, {
      layout: { background: { type: 'solid', color: TVC.bg }, textColor: TVC.text, fontSize: 11, attributionLogo: false, panes: { separatorColor: TVC.border, separatorHoverColor: 'rgba(41,98,255,.28)', enableResizeHandles: true } },
      grid: { vertLines: { color: TVC.grid }, horzLines: { color: TVC.grid } },
      crosshair: { mode: L.CrosshairMode.Normal, vertLine: { color: '#758696', labelBackgroundColor: '#363a45' }, horzLine: { color: '#758696', labelBackgroundColor: '#363a45' } },
      /* 6-digit NSE prices (64,206.50) never clip: 82px minimum + hairline scale */
      rightPriceScale: { borderColor: TVC.border, scaleMargins: { top: .08, bottom: .22 }, minimumWidth: 82, entireTextOnly: true },
      leftPriceScale: { visible: false, borderColor: TVC.border },
      timeScale: { borderColor: TVC.border, timeVisible: true, secondsVisible: false, rightOffset: 6, barSpacing: 7,
        /* X-axis tick marks ALWAYS in Asia/Kolkata — intraday shows 09:15–15:30 IST
           regardless of the browser's own timezone (UTC machines used to show 04:00). */
        tickMarkFormatter: (t, type) => { try{ return CTE.IST.tick(t, type); }catch(e){ return CTE.IST.date(t); } } },
      /* crosshair time-axis label — same IST pinning */
      localization: {
        locale: 'en-IN',
        timeFormatter: t => { try{ return CTE.isIntraday() ? CTE.IST.time(t) : CTE.IST.full.format(new Date(t * 1000)); }catch(e){ return CTE.IST.time(t); } },
        priceFormatter: p => fmtPx(p, p >= 10000 ? 2 : 2),
      },
      autoSize: true,
    });
    this.buildMainSeries();
    // volume as an overlay-scale histogram in the bottom 18% of the main pane (TV style)
    this.volSeries = this.chart.addSeries(L.HistogramSeries, { priceScaleId: 'vol', priceFormat: { type: 'volume' }, priceLineVisible: false, lastValueVisible: false });
    this.chart.priceScale('vol').applyOptions({ scaleMargins: { top: .82, bottom: 0 } });
    CTP.bind(this.chart, this.mainSeries);
    if(!CTP.active.length){ CTP.add('ema', { p:21 }); CTP.add('ema', { p:9 }, '#38bdf8'); CTP.add('rsi', { p:14 }); }   // sensible defaults
    CTO.bind(this.chart, this.mainSeries, $('#chwrap'), $('#ovlcv'));
    CTD.bind(this.chart, this.mainSeries, $('#chwrap'), $('#dwcv'));
    CTR.onStep = () => this.replayStep();
    CTR.onExit = () => this.replayExit();
    this.bindCrosshair();
    this.bindDataEvents();
    this.bindChartClick();
    await this.loadData();
    CTP.active.forEach(a => CTP.rebuild(a));   // re-attach studies to the fresh series
    CTP.syncPaneHeaders();                     // sub-pane oscillator headers (RSI etc. live in their OWN pane)
    this.setData(CTE.bars);                    // always paint — loadBars may early-return on cache
    this.updateLegend(null);
    CTO.paint(); CTD.paint();
    this.loadAlgoOverlay();
  },

  buildMainSeries(){
    const L = LightweightCharts;
    if(this.mainSeries){ try{ this.chart.removeSeries(this.mainSeries); }catch(e){} }
    const common = { priceLineColor: '#758696', priceLineWidth: 1 };
    let s;
    if(this.style === 'candles') s = this.chart.addSeries(L.CandlestickSeries, { ...common, upColor: TVC.up, downColor: TVC.dn, borderUpColor: TVC.up, borderDownColor: TVC.dn, wickUpColor: TVC.up, wickDownColor: TVC.dn }, 0);
    else if(this.style === 'hollow'){
      s = this.chart.addSeries(L.CandlestickSeries, { ...common, upColor: 'rgba(0,0,0,0)', downColor: TVC.dn, borderUpColor: TVC.up, borderDownColor: TVC.dn, wickUpColor: TVC.up, wickDownColor: TVC.dn }, 0);
      this._hollowUp = true;
    }
    else if(this.style === 'heikin') s = this.chart.addSeries(L.CandlestickSeries, { ...common, upColor: TVC.up, downColor: TVC.dn, borderUpColor: TVC.up, borderDownColor: TVC.dn, wickUpColor: TVC.up, wickDownColor: TVC.dn }, 0);
    else if(this.style === 'bars') s = this.chart.addSeries(L.BarSeries, { ...common, upColor: TVC.up, downColor: TVC.dn }, 0);
    else if(this.style === 'area') s = this.chart.addSeries(L.AreaSeries, { ...common, lineColor: TVC.acc, topColor: 'rgba(41,98,255,.28)', bottomColor: 'rgba(41,98,255,.02)', lineWidth: 2 }, 0);
    else s = this.chart.addSeries(L.LineSeries, { ...common, color: TVC.acc, lineWidth: 2 }, 0);
    this.mainSeries = s;
    this.markerApi = LightweightCharts.createSeriesMarkers(s, []);
    if(CTO) { CTO.mainSeries = s; CTO.markerApi = this.markerApi; }
    if(CTP) CTP.mainSeries = s;
    if(CTD) CTD.mainSeries = s;
  },

  volColor(c, o){ return c >= o ? 'rgba(8,153,129,.35)' : 'rgba(242,54,69,.35)'; },

  setData(bars){
    const barsToUse = this.style === 'heikin' ? CTE.styleData('heikin') : bars;
    this._lastSetTime = barsToUse.length ? barsToUse[barsToUse.length - 1].t : null;   // guards live updates against older-time races
    if(this.style === 'candles' || this.style === 'heikin'){
      this.mainSeries.setData(barsToUse.map(b => ({ time: b.t, open: b.o, high: b.h, low: b.l, close: b.c })));
    } else if(this.style === 'hollow'){
      this.mainSeries.applyOptions({ upColor: 'rgba(0,0,0,0)', downColor: 'rgba(0,0,0,0)', borderUpColor: TVC.up, borderDownColor: TVC.dn, wickUpColor: TVC.up, wickDownColor: TVC.dn });
      this.mainSeries.setData(barsToUse.map(b => ({ time: b.t, open: b.o, high: b.h, low: b.l, close: b.c })));
    }
    else if(this.style === 'bars') this.mainSeries.setData(barsToUse.map(b => ({ time: b.t, open: b.o, high: b.h, low: b.l, close: b.c })));
    else this.mainSeries.setData(barsToUse.map(b => ({ time: b.t, value: b.c })));
    this.volSeries.setData(barsToUse.map(b => ({ time: b.t, value: b.v || 0, color: this.volColor(b.c, b.o) })));
    this.refreshCompares();
  },

  async loadData(){
    await CTE.loadBars(CH.sym, CH.tf);
  },

  async refreshPack(){
    await CTE.loadPack();
  },

  /* ---------- compare: overlay another symbol as a line on the left scale ---------- */
  async addCompare(sym){
    if(this.compares.some(c => c.sym === sym)){ toast('info','Already comparing', sym); return; }
    const info = CTE.tfInfo();
    try{
      const r = await api('GET', '/market/bars/' + encodeURIComponent(sym) + '?range=' + info.range + '&interval=' + info.interval);
      const bars = (r.body.bars || []).map(b => ({ t: Math.floor((b.t != null ? b.t : b.ts) / 1000), c: b.c }))
        .filter(b => isFinite(b.t) && isFinite(b.c));
      if(!bars.length){ toast('err','No data', sym + ' · ' + CH.tf); return; }
      const L = LightweightCharts;
      this.chart.applyOptions({ leftPriceScale: { visible: true, borderColor: TVC.border } });
      const series = this.chart.addSeries(L.LineSeries, { color: '#8f6bff', lineWidth: 2, priceScaleId: 'left', priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false });
      series.setData(bars.map(b => ({ time: b.t, value: b.c })));
      this.compares.push({ sym, series, bars });
      toast('ok','Compare added', sym + ' vs ' + CH.sym + ' (left scale)');
    }catch(e){ toast('err','Compare failed', e.message || String(e)); }
  },
  clearCompares(){
    for(const c of this.compares){ try{ this.chart.removeSeries(c.series); }catch(e){} }
    this.compares = [];
    try{ this.chart.applyOptions({ leftPriceScale: { visible: false } }); }catch(e){}
  },
  refreshCompares(){
    for(const c of this.compares){ try{ c.series.setData(c.bars.map(b => ({ time: b.t, value: b.c }))); }catch(e){} }
  },

  /* ---------- realtime: ticks → series.update() without losing zoom or drawings ---------- */
  bindDataEvents(){
    if(this._dataBound) return;         // one listener per chart instance (reset on teardown)
    this._dataBound = true;
    CTE.on(evt => {
      if(evt.type === 'bars'){
        this.setData(CTE.bars);
        if(!CTR.active) this.chart.timeScale().scrollToRealTime();
        this.updateLegend(null);
        CTO.paint(); CTD.paint();
        this.refreshDock();
      }
      if(evt.type === 'pack'){
        CTP.active.forEach(a => CTP.rebuild(a));
        CTO.paint(); CTD.paint();
        this.updateLegend(null);
        this.refreshTree();
        if(window.CTP) CTP.syncPaneHeaders();
        if(!this._algoLoaded){ this._algoLoaded = true; this.loadAlgoOverlay(); }
      }
      if(evt.type === 'tick' && !CTR.active){
        const last = CTE.bars[CTE.bars.length - 1];
        if(last && (this._lastSetTime == null || last.t >= this._lastSetTime)){
          if(this.style === 'line' || this.style === 'area') this.mainSeries.update({ time: last.t, value: last.c });
          else this.mainSeries.update({ time: last.t, open: last.o, high: last.h, low: last.l, close: last.c });
          this.volSeries.update({ time: last.t, value: last.v || 0, color: this.volColor(last.c, last.o) });
        }
        this.updateLegend(null);
        CTO.paint(); CTD.paint();
      }
    });
  },

  /* app.js pushes ticks into CH.lastTick — pump them into the engine at 2 Hz.
     v9.2: while Bar Replay is active the pump is paused entirely — a live tick would
     mutate the LAST bar under the replay cursor and corrupt the scrubbed view. */
  startTickPump(){
    if(this._pump) return;
    this._pump = setInterval(() => {
      if(S.route !== 'chart') return;
      if(!(window.CTR && CTR.active) && CH.lastTick && CH.lastTick.ltp) CTE.applyTick(CH.lastTick.ltp);
      this.updateDockQuotes();
      const c = $('#chclock'); if(c) c.textContent = istNow() + ' IST';
    }, 500);
  },

  updateDockQuotes(){
    Object.entries(S.quotes).forEach(([k, q]) => {
      const l = document.querySelector('[data-ql="' + CSS.escape(k) + '"]');
      if(l) l.textContent = q.ltp != null ? fmtPx(q.ltp) : '—';
      const abs = (q.ltp != null && q.chg != null) ? q.ltp - q.ltp / (1 + q.chg / 100) : null;
      const c = document.querySelector('[data-qc="' + CSS.escape(k) + '"]');
      if(c){ c.textContent = abs != null ? (abs >= 0 ? '+' : '') + fmtPx(abs) : '—'; c.className = q.chg >= 0 ? 'up' : 'dn'; }
      const p = document.querySelector('[data-qp="' + CSS.escape(k) + '"]');
      if(p){ p.textContent = q.chg != null ? fmtP(q.chg) : '—'; p.className = q.chg >= 0 ? 'up' : 'dn'; }
    });
    // details card price refresh
    const big = document.querySelector('.tv-detail .big');
    const q = S.quotes[CH.sym];
    if(big && q && q.ltp != null) big.textContent = fmtPx(q.ltp);
  },

  /* dock re-render without touching the chart (ticket tab re-mounts its form) */
  refreshDock(){
    const el = $('#dockpanel');
    if(!el) return;
    el.innerHTML = this.dockHtml();
    if(this.dockTab === 'ticket') this.mountDockTicket();
  },

  async refreshDockData(){
    try{
      const [a, pf, ords] = await Promise.all([api('GET','/alerts',undefined,{toast:false}), api('GET','/portfolio',undefined,{toast:false}), api('GET','/orders',undefined,{toast:false})]);
      CHC._alerts = (((a.body||{}).alerts) || []).slice(0, 20);
      CHC._portfolio = (pf.body||{}).positions || [];
      CHC._openStops = (((ords.body||{}).orders) || []).filter(o => ['OPEN','SUBMITTED'].includes(o.status) && o.trigger);
      CHC._unread = CHC._alerts.filter(x => !x.read).length;
      const dr = await api('GET','/deployments',undefined,{toast:false});
      CHC.deployments = (dr.body||{}).deployments || [];
      this.refreshDock();
    }catch(e){ /* best-effort */ }
  },

  /* ---------- crosshair legend ---------- */
  bindCrosshair(){
    this.chart.subscribeCrosshairMove(param => this.updateLegend(param));
  },

  /* ---------- replay clicks: Alt+Click any historical bar starts replay there;
     while replay is active a plain click scrubs to the clicked bar ---------- */
  bindChartClick(){
    this.chart.subscribeClick(param => {
      if(!param || param.time == null) return;
      const i = CTE.bars.findIndex(b => b.t === param.time);
      if(i < 0) return;
      if(this._altClick){
        this._altClick = false;
        CTR.start(i);
        safeRender();
        this.replayStep();
        toast('ok','Replay started', 'from bar ' + (i + 1) + ' / ' + CTE.bars.length + ' — Space plays, ← scrubs, Exit ends');
      } else if(CTR.active){
        CTR.pause();
        CTR.idx = i;
        this.replayStep();
      }
    });
  },

  updateLegend(param){
    const el = $('#chlegend'); if(!el) return;
    const bars = CTE.bars; if(!bars.length){ el.innerHTML = '<span class="dim">loading bars…</span>'; return; }
    let i = bars.length - 1;
    if(param && param.time){
      const t = param.time;
      const found = bars.findIndex(b => b.t === t);
      if(found >= 0) i = found;
    }
    const b = bars[i];
    const prev = bars[i-1];
    const chg = prev ? (b.c - prev.c)/prev.c*100 : null;
    const col = b.c >= b.o ? TVC.up : TVC.dn;
    const dt = new Date(b.t * 1000);
    const stamp = CTE.IST.dm_hm.format(dt);
    const session = (S.health || {}).marketOpen ? ['open','NSE OPEN'] : ['closed','NSE CLOSED'];
    const inst = S.instruments.find(x => x.symbol === CH.sym);
    const name = inst ? (inst.name || inst.kind || '') : '';
    const spread = inst && inst.tick ? inst.tick : 0.05;
    const oneclick = localStorage.getItem('ah-oneclick') === '1';
    const indRows = CTP.valuesAt(i).filter(v => CTP.isMainPane(v.inst.kind))   // sub-pane oscillators render in their OWN pane header, never here
      .map(v =>
      '<span class="tv-legenind" data-key="' + esc(v.inst.key) + '" style="color:' + v.inst.color + '">' + esc(v.text) +
      '<span class="lgctl">' +
      '<button class="chev" data-lg="eye" data-tip="' + (v.inst.hidden ? 'Show' : 'Hide') + '">' + (v.inst.hidden ? IC('eyeOff', 13) : IC('eye', 13)) + '</button>' +
      '<button class="chev" data-lg="gear" data-tip="Settings">' + IC('settings', 13) + '</button>' +
      '<button class="chev" data-lg="x" data-tip="Remove">' + IC('close', 13) + '</button></span></span>').join('');
    el.innerHTML =
      '<div class="tv-lg-row">' +
        '<span class="tv-lg-badge"><b>' + esc(CH.sym) + '</b><span class="tv-lg-meta">' + esc(name) + ' · ' + esc(CH.tf) + '</span>' +
        '<span class="tv-lg-session ' + session[0] + '">' + session[1] + '</span></span>' +
        '<span class="tv-lg-ohlc" style="color:' + col + '"><span class="k">O</span> ' + fmtPx(b.o) + ' <span class="k">H</span> ' + fmtPx(b.h) + ' <span class="k">L</span> ' + fmtPx(b.l) + ' <span class="k">C</span> ' + fmtPx(b.c) +
        ' <span class="k">Δ</span> ' + (chg != null ? (chg >= 0 ? '+' : '') + chg.toFixed(2) + '%' : '—') + '</span>' +
        (CTR.active ? '<span style="color:var(--warn)">⏵ replay ' + CTR.idx + '/' + bars.length + '</span>' : '') +
      '</div>' +
      '<div class="tv-lg-row"><span class="tv-quick">' +
        '<button class="qbtn qsell" data-x="ch-quick" data-t="SELL">SELL</button>' +
        '<span class="spread" title="spread">' + spread + '</span>' +
        '<button class="qbtn qbuy" data-x="ch-quick" data-t="BUY">BUY</button>' +
        '<label class="oneclick" data-tip="1-click trading: skip the ticket, MARKET order immediately"><input type="checkbox" data-x="ch-oneclick" ' + (oneclick ? 'checked' : '') + '> 1-click</label>' +
      '</span></div>' +
      '<div class="tv-lg-row"><span class="dim" style="color:var(--tv-muted)">Vol ' + (b.v > 0 ? fmtN(b.v) : 'N/A') + '</span>' +
        '<span style="color:var(--tv-muted); font-size:10px">' + stamp + ' IST</span>' +
        (indRows ? '<button class="chev" data-x="ch-collapse" data-tip="' + (this.indCollapsed ? 'Expand' : 'Collapse') + ' readouts" style="border:none; background:transparent; color:var(--tv-muted); cursor:pointer; display:inline-flex">' + (this.indCollapsed ? IC('chevron', 13) : IC('chevronUp', 13)) + '</button>' : '') +
      '</div>' +
      (indRows && !this.indCollapsed ? '<div class="tv-lg-row"><span class="tv-lg-inds">' + indRows + '</span></div>' : '');
    el.querySelectorAll('.tv-legenind').forEach(row => {
      const key = row.getAttribute('data-key');
      const inst2 = CTP.active.find(a => a.key === key);
      if(!inst2) return;
      row.querySelectorAll('.chev').forEach(btn => btn.onclick = (ev) => {
        ev.stopPropagation();
        const act = btn.getAttribute('data-lg');
        if(act === 'eye'){ inst2.hidden = !inst2.hidden; CTP.active.forEach(a => { if(a === inst2) Object.keys(a.series).forEach(k => { try{ a.series[k].applyOptions({ visible: !a.hidden }); }catch(e){} }); }); }
        if(act === 'gear'){ CTT.indicatorSettings(inst2); }
        if(act === 'x'){ CTP.remove(inst2); CHC.refreshPack(); }
        this.updateLegend(param);
        this.refreshTree();
      });
    });
    const colBtn = el.querySelector('[data-x="ch-collapse"]');
    if(colBtn) colBtn.onclick = () => { this.indCollapsed = !this.indCollapsed; this.updateLegend(param); };
    if(window.CTP) CTP.updatePaneHeaders(i);   // sub-pane oscillator headers follow the crosshair (hover) / latest bar (leave)
  },

  /* ---------- live algo visualization: deployments, orders, positions ---------- */
  async loadAlgoOverlay(){
    if(this.inspectTrades){ this.setTradeMarkers(); return; }   // Inspect markers stay authoritative until symbol change
    try{
      const r = await api('GET','/deployments',undefined,{toast:false});
      const deps = ((r.body||{}).deployments || []);
      this.deployments = deps;
      const trades = [];
      for(const d of deps.slice(0, 3)){
        const or = await api('GET','/orders?deployment=' + d.id,undefined,{toast:false}).catch(()=>null);
        for(const o of (((or||{}).body||{}).orders || []).filter(o => ['FILLED','PARTIALLY_FILLED'].includes(o.status))){
          const px = o.avg || o.limit_price || 0;
          if(!px) continue;
          const bt = (o.updated_at || o.created_at || '');
          const tt = Date.parse(bt) / 1000;
          if(!isFinite(tt)) continue;
          trades.push({ t: tt, side: o.side, price: px, kind: /exit|stop|sq/i.test(o.tag || '') ? 'exit' : 'entry', regime: (o.tag||'').includes('stop') ? 'SL' : '', pnl: o.realized_pnl });
        }
      }
      trades.sort((a,b) => a.t - b.t);
      this.trades = trades;
      const pf = await api('GET','/portfolio',undefined,{toast:false}).catch(()=>({body:{positions:[]}}));
      const pos = (((pf||{}).body||{}).positions || []).filter(p => p.symbol === CH.sym && p.qty);
      this.positions = pos.map(p => ({ side: (p.qty > 0 ? 'LONG' : 'SHORT'), avg: p.avg, qty: Math.abs(p.qty), mult: 1 }));
      // resting SL-M / TP from open orders
      const openOrders = [];
      for(const d of deps.slice(0, 3)){
        const or2 = await api('GET','/orders?deployment=' + d.id,undefined,{toast:false}).catch(()=>null);
        for(const o of (((or2||{}).body||{}).orders || []).filter(o => ['OPEN','SUBMITTED'].includes(o.status))){
          if(o.trigger) openOrders.push(o.trigger);
        }
      }
      CTO.setTrades(this.trades, this.positions, { sl: openOrders[0], tp: openOrders[1] });
      this.setTradeMarkers();
    }catch(e){ /* overlay is best-effort */ }
  },

  /* de-clustered trade markers: entry arrows stay unlabeled, exits get a × tag.
     inspectTrades (Research Lab → Inspect on Chart) take precedence over live algo trades. */
  setTradeMarkers(){
    if(!this.markerApi) return;
    const src = CTR.active ? CTO.tradeMeta : this.inspectTrades && this.inspectTrades.length ? this.inspectTrades
      : CTO.tradeMeta.length ? CTO.tradeMeta
      : this.trades.slice(-250).map(tr => ({ t: tr.t, side: tr.side, kind: tr.kind }));
    const seen = [];
    const marks = src.slice(-250).map(tr => {
      // skip markers whose label would collide with the previous one on the same side
      const pos = tr.side === 'BUY' ? 'belowBar' : 'aboveBar';
      const last = seen[seen.length - 1];
      let text = tr.kind === 'exit' ? '×' : '';
      if(last && last.pos === pos && Math.abs(tr.t - last.t) < 120 && last.text) text = '';
      seen.push({ t: tr.t, pos, text: text || last && last.text });
      return { time: Math.floor(tr.t), position: pos, color: tr.side === 'BUY' ? TVC.up : TVC.dn, shape: tr.side === 'BUY' ? 'arrowUp' : 'arrowDown', text };
    });
    try{ this.markerApi.setMarkers(marks); }catch(e){}
  },

  /* ---------- actions ---------- */
  async setSymbol(sym, tf, style){
    if(sym && CH.sym && sym !== CH.sym) this.inspectTrades = null;   // manual symbol change clears Inspect markers
    CH.sym = sym || CH.sym;
    if(tf) CH.tf = tf;
    if(style) this.style = style;
    this.clearCompares();
    CTD.load();                       // per-symbol drawings
    this._algoLoaded = false;
    safeRender();
  },
  async setTf(tf){ if(!TF_LIST.includes(tf)) return; CH.tf = tf; try{ localStorage.setItem('ah-tf', tf); }catch(e){}
    this.clearCompares(); safeRender(); },
  setStyle(st){ this.style = st; this.buildMainSeries(); this.setData(CTE.bars); this.loadAlgoOverlay(); this.updateLegend(null); CTO.paint(); CTD.paint(); },
  setTool(id){ CTD.setTool(id); this.applyToolMode(); safeRender(); },
  /* the crosshair is a FIRST-CLASS pointer: it pans, selects and drags like the cursor.
     Any drawing tool (or an active drawing drag — CTD._suspendPan) disables panning. */
  applyToolMode(){
    const pan = CTD.tool === 'cursor' || CTD.tool === 'cross';
    try{
      this.chart.applyOptions({ handleScroll: { pressedMouseMove: pan, horzTouchDrag: pan, vertTouchDrag: true, mouseWheel: true },
        handleScale: { axisPressedMouseMove: pan, mouseWheel: true, pinch: true } });
    }catch(e){}
  },
  autoFit(){ try{ this.chart.timeScale().fitContent(); }catch(e){} },
  zoomIn(){ try{ const ts = this.chart.timeScale(); ts.applyOptions({ barSpacing: Math.min(200, ts.options().barSpacing * 1.3) }); }catch(e){} },
  zoomOut(){ try{ const ts = this.chart.timeScale(); ts.applyOptions({ barSpacing: Math.max(0.5, ts.options().barSpacing / 1.3) }); }catch(e){} },
  toggleLog(){ this.logScale = !this.logScale; if(this.logScale) this.pctScale = false;
    this.applyScaleMode(); safeRender(); },
  togglePct(){ this.pctScale = !this.pctScale; if(this.pctScale) this.logScale = false;
    this.applyScaleMode(); safeRender(); },
  autoScale(){ this.logScale = false; this.pctScale = false; this.applyScaleMode(); safeRender(); },
  applyScaleMode(){
    try{
      this.chart.priceScale('right').applyOptions({ mode: this.logScale ? LightweightCharts.PriceScaleMode.Logarithmic : this.pctScale ? LightweightCharts.PriceScaleMode.Percentage : LightweightCharts.PriceScaleMode.Normal });
    }catch(e){}
  },

  /* quick range buttons: fit the visible window to the requested span */
  setRange(r){
    this.rangeSel = r;
    const bars = CTE.bars; if(!bars.length) return;
    const lastT = bars[bars.length - 1].t;
    const SEC = { '1D':86400, '5D':86400*5, '1M':86400*30, '3M':86400*91, '6M':86400*182, '1Y':86400*365, '5Y':86400*365*5 }[r];
    let fromT = r === 'All' ? bars[0].t : lastT - SEC;
    if(r === 'YTD'){ const ny = new Date(); fromT = Math.floor(new Date(ny.getFullYear(), 0, 1).getTime() / 1000); }
    const first = bars[0].t;
    fromT = Math.max(fromT, first);
    try{ this.chart.timeScale().setVisibleRange({ from: fromT, to: lastT }); }catch(e){}
  },

  goToDate(iso){
    const bars = CTE.bars; if(!bars.length) return;
    const target = Math.floor(new Date(iso + 'T09:15:00+05:30').getTime() / 1000);
    if(!isFinite(target)) { toast('err','Invalid date',''); return; }
    let best = null;
    for(const b of bars){ if(b.t <= target) best = b.t; else break; }
    if(best == null) best = bars[0].t;
    const idx = bars.findIndex(b => b.t === best);
    const to = bars[Math.min(bars.length - 1, idx + 40)].t;
    try{ this.chart.timeScale().setVisibleRange({ from: best, to }); }catch(e){}
    toast('ok','Jumped to', new Intl.DateTimeFormat('en-GB',{timeZone:'Asia/Kolkata',day:'2-digit',month:'short',year:'numeric'}).format(new Date(best * 1000)));
  },

  screenshot(){
    const cv = this.chart.takeScreenshot();
    const a = document.createElement('a');
    a.download = 'algohub-' + CH.sym + '-' + CH.tf + '-' + Date.now() + '.png';
    a.href = cv.toDataURL('image/png');
    a.click();
    toast('ok','Snapshot saved', 'PNG downloaded');
  },
  fullscreen(){
    const el = document.querySelector('.tvterm');
    if(document.fullscreenElement) document.exitFullscreen();
    else if(el && el.requestFullscreen) el.requestFullscreen().catch(()=>{});
  },
  replayStep(){
    const slice = CTE.bars.slice(0, CTR.idx + 1);
    this.setData(slice);
    CTP.active.forEach(a => CTP.rebuild(a));
    const sigMeta = CTR.signals.filter(s => s.i <= CTR.idx).map(s => ({ t: s.t, side: s.kind === 'entry' ? (s.side === 'long' ? 'BUY' : 'SELL') : 'EXIT', price: s.c, kind: s.kind === 'entry' ? 'entry' : 'exit' }));
    CTO.tradeMeta = sigMeta;
    this.setTradeMarkers();
    this.updateLegend(null);
    CTO.paint(); CTD.paint();
    const rb = $('#replaybar');
    if(rb){
      rb.innerHTML =
        '<span class="xs dim mono">replay ' + CTR.idx + '/' + CTE.bars.length + '</span>' +
        '<input type="range" class="slider" style="flex:1; min-width:90px" min="20" max="' + Math.max(21, CTE.bars.length-1) + '" value="' + CTR.idx + '" data-x="ch-replay-slider" title="Scrub — or click any bar">' +
        '<button class="btn xs" data-x="ch-replay-play" data-tip="Play / Pause — Space">' + (CTR.playing ? 'Pause' : 'Play') + '</button>' +
        '<button class="btn xs" data-x="ch-replay-back" data-tip="Step backward — ←">◀</button>' +
        '<button class="btn xs" data-x="ch-replay-step" data-tip="Step forward — →">Step ▶</button>' +
        '<select class="sel xs" data-x="ch-replay-speed" style="width:auto" data-tip="Playback speed" title="Playback speed">' + (CTR.SPEEDS || [1,2,5,10]).map(s => '<option ' + (CTR.speed === s ? 'selected' : '') + ' value="' + s + '">' + s + 'x</option>').join('') + '</select>' +
        '<span class="tv-div"></span>' +
        '<button class="btn xs dng" data-x="ch-replay-exit" data-tip="Exit replay">Exit</button>';
    }
  },
  replayExit(){
    this.setData(CTE.bars);
    CTP.active.forEach(a => CTP.rebuild(a));
    CTO.tradeMeta = [];
    this.setTradeMarkers();
    safeRender();
  },

  /* re-theme every LWC surface + canvases after the global theme flip */
  retheme(){
    TVC.refresh();
    if(!this.chart) return;
    this.chart.applyOptions({
      layout: { background: { type: 'solid', color: TVC.bg }, textColor: TVC.text, panes: { separatorColor: TVC.border } },
      grid: { vertLines: { color: TVC.grid }, horzLines: { color: TVC.grid } },
      rightPriceScale: { borderColor: TVC.border, minimumWidth: 82 }, leftPriceScale: { borderColor: TVC.border },
      timeScale: { borderColor: TVC.border },
    });
    const up = { upColor: TVC.up, downColor: TVC.dn, borderUpColor: TVC.up, borderDownColor: TVC.dn, wickUpColor: TVC.up, wickDownColor: TVC.dn };
    try{
      if(this.style === 'candles' || this.style === 'heikin') this.mainSeries.applyOptions(up);
      else if(this.style === 'bars') this.mainSeries.applyOptions({ upColor: TVC.up, downColor: TVC.dn });
      else if(this.style === 'area') this.mainSeries.applyOptions({ lineColor: TVC.acc });
      else this.mainSeries.applyOptions({ borderUpColor: TVC.up, borderDownColor: TVC.dn, wickUpColor: TVC.up, wickDownColor: TVC.dn });
    }catch(e){}
    this.setTradeMarkers();
    CTO.paint(); CTD.paint();
  },

  repaint(){ CTO.paint(); CTD.paint(); this.updateLegend(null); },

  refreshTree(){
    if(this.dockTab === 'tree') this.refreshDock();
  },
};

/* ---------- screen entry points (public API used by app.js) ---------- */
function chartScreen(){ return CHC.screen(); }

async function chartAfter(){
  // dock data (alerts/positions/stops/deployments) — best-effort, cheap
  CHC.refreshDockData();
  // serialize: concurrent renders (hash change + manual) must not race the rebuild
  CHC._bootChain = (CHC._bootChain || Promise.resolve()).then(async () => {
    // the app shell may re-render the screen (hash change, theme toggle…) — if the chart
    // element was wiped, rebuild the terminal instead of holding a detached chart
    if(CHC.booted && !document.querySelector('#tvc').childElementCount){
      try{ CHC.chart.remove(); }catch(e){}
      CHC.booted = false; CHC.chart = null; CHC.mainSeries = null;
      CTE.listeners = [];               // stale listeners would paint the removed chart instance
      CHC._dataBound = false;
    }
    if(!CHC.booted){ TVC.refresh(); await CHC.boot(); }
    else if(CTE.bars.length) { CHC.setData(CTE.bars); CHC.repaint(); }
    else await CHC.loadData();   // first data pull after boot
    CHC.startTickPump();
    CHC.applyToolMode();
    if(CHC.dockTab === 'ticket') CHC.mountDockTicket();
  }).catch(err => toast('err','Chart boot failed', err.message || String(err)));
  await CHC._bootChain;
}

/* dock order ticket — same risk-checked POST /orders path as the modal */
CHC.mountDockTicket = function(){
  const el = $('#dockticket'); if(!el) return;
  const inst = S.instruments.find(i=>i.symbol===CH.sym) || S.instruments[0] || {symbol:'NIFTY', lot:1};
  el.innerHTML =
    '<div class="frow"><div style="flex:1"><label class="lbl2">Symbol</label><select class="sel" id="dtksym">' +
      S.instruments.filter(i=>i.kind!=='volatility').map(i=>'<option'+(i.symbol===inst.symbol?' selected':'')+'>'+esc(i.symbol)+'</option>').join('') + '</select></div></div>' +
    '<div style="margin-top:8px"><label class="lbl2">Connector</label><select class="sel" id="dtkconn">' +
      S.brokers.filter(b=>b.status==='ACTIVE').map(b=>'<option value="'+b.id+'">'+esc(b.broker)+' ('+esc(b.mode)+')</option>').join('') + '</select></div>' +
    '<div class="sidebtns"><button class="buy sel" id="dtkside" data-side="BUY">BUY</button><button class="sell" id="dtkside2" data-side="SELL">SELL</button></div>' +
    '<div class="frow" style="gap:6px"><div style="flex:1"><label class="lbl2">Qty (lots)</label><input class="inp mono" id="dtkqty" value="'+inst.lot+'"></div>' +
    '<div style="flex:1"><label class="lbl2">Type</label><select class="sel" id="dtktype"><option>MARKET</option><option>LIMIT</option></select></div>' +
    '<div style="flex:1"><label class="lbl2">Product</label><select class="sel" id="dtkprod"><option>MIS</option><option>NRML</option><option>CNC</option></select></div></div>' +
    '<div style="margin-top:8px"><label class="lbl2">Limit price (LIMIT only)</label><input class="inp mono" id="dtkpx" placeholder="auto: last price"></div>' +
    '<div id="dtkrisk" class="xs" style="color:var(--tv-muted); margin-top:8px"></div>' +
    '<button class="btn pri" id="dtkgo" style="width:100%; margin-top:10px">Place order</button><div id="dtkout" class="mt8"></div>';
  let side = 'BUY';
  const setSide = (sbtn) => { side = sbtn.getAttribute('data-side');
    el.querySelector('#dtkside').classList.toggle('sel', side === 'BUY');
    el.querySelector('#dtkside2').classList.toggle('sel', side === 'SELL'); };
  el.querySelector('#dtkside').onclick = () => setSide(el.querySelector('#dtkside'));
  el.querySelector('#dtkside2').onclick = () => setSide(el.querySelector('#dtkside2'));
  const risk = () => {
    const i2 = S.instruments.find(v=>v.symbol===el.querySelector('#dtksym').value) || inst;
    const qty = (+el.querySelector('#dtkqty').value || 0) * (i2.lot || 1);
    const q = S.quotes[i2.symbol] || {};
    const px = parseFloat(el.querySelector('#dtkpx').value) || q.ltp || (CTE.bars.length ? CTE.bars[CTE.bars.length-1].c : 0);
    const funds = 1000000;
    el.querySelector('#dtkrisk').innerHTML = 'Notional ₹' + fmtN(qty * px) + (px ? ' · ' + (qty * px / funds * 100).toFixed(2) + '% of capital' : '') + (i2.lot ? ' · ' + (+el.querySelector('#dtkqty').value || 0) + ' × lot ' + i2.lot : '');
  };
  el.querySelector('#dtksym').onchange = risk;
  el.querySelector('#dtkqty').oninput = risk;
  el.querySelector('#dtkpx').oninput = risk;
  risk();
  el.querySelector('#dtkgo').onclick = async () => {
    const i2 = S.instruments.find(v=>v.symbol===el.querySelector('#dtksym').value) || inst;
    const lots = +el.querySelector('#dtkqty').value || 0;
    const type = el.querySelector('#dtktype').value;
    const px = parseFloat(el.querySelector('#dtkpx').value) || 0;
    const submit = async (cap) => {
      const r = await api('POST','/orders',{symbol:i2.symbol, side, qty:lots * (i2.lot || 1), type, product:el.querySelector('#dtkprod').value,
        limitPrice: type === 'LIMIT' ? px : undefined, connectorId:el.querySelector('#dtkconn').value, stepUpCap:cap});
      const o = r.body && r.body.order;
      if(!o){ el.querySelector('#dtkout').innerHTML = banner('red','Order failed', esc((r.body && r.body.error)||'')); return; }
      const checks = (o.checks||[]).map(c=>'<div class="rc '+(c.pass?'pass':'fail')+'"><span class="st">'+(c.pass?'✓':'✕')+'</span>'+esc(c.name)+' <span class="dim">· '+esc(c.detail||'')+'</span></div>').join('');
      el.querySelector('#dtkout').innerHTML = '<div class="xs mt8"><b>Status: '+esc(o.status)+'</b>'+(o.avg?' · fill '+fmtPx(o.avg):'')+(o.reject_reason?' · reject: '+esc(o.reject_reason):'')+'</div><div class="riskchecks mt8">'+checks+'</div>';
      toast(o.status==='FILLED'?'ok':o.status==='REJECTED'?'err':'info','Order '+o.status, o.symbol+' '+o.side+' '+o.qty);
      CHC.refreshDockData();
    };
    if(!el.querySelector('#dtkconn').value){
      el.querySelector('#dtkout').innerHTML = banner('red','No connector selected','complete the daily broker authorization on the Brokers tab first.');
      return;
    }
    /* every connector trades LIVE (real brokers only) — the API requires password
       step-up before any order; the confirm runs inline so the ticket keeps its values */
    el.querySelector('#dtkout').innerHTML = '<div class="field mt8"><label class="lbl2">Confirm password — LIVE order</label>'+
      '<input class="inp" id="dtk-pass" type="password" autocomplete="off" placeholder="your AlgoHub password" style="margin-top:6px"></div>'+
      '<div class="flex mt8" style="gap:8px"><button class="btn pri sm" id="dtk-go2">Confirm & place</button><button class="btn sm" id="dtk-cancel2">Cancel</button></div>';
    const go = async () => {
      const r = await api('POST','/auth/stepup',{password:(el.querySelector('#dtk-pass')||{value:''}).value}).catch(e=>({body:{error:e.message}}));
      if(!(r.body && r.body.cap)){ el.querySelector('#dtkout').innerHTML = banner('red','Not confirmed', esc((r.body && r.body.error)||'password check failed')); return; }
      submit(r.body.cap);
    };
    const kp = el.querySelector('#dtk-pass'); if(kp){ kp.onkeydown = e=>{ if(e.key==='Enter') go(); }; kp.focus(); }
    el.querySelector('#dtk-go2').onclick = go;
    el.querySelector('#dtk-cancel2').onclick = () => { el.querySelector('#dtkout').innerHTML=''; };
  };
};

/* compat shim — anything that used to redraw the canvas now repaints the terminal */
function drawChart(){ if(CHC.chart) CHC.retheme(); }

/* ---------- chart interactions routing (namespaced ch-*) ---------- */
document.addEventListener('click', async e=>{
  const el = e.target.closest('[data-x]'); if(!el) return;
  const x = el.getAttribute('data-x');
  try{
    if(x==='ch-sym'){ CHC.setSymbol(el.getAttribute('data-s')); }
    else if(x==='ch-tf'){ CHC.setTf(el.getAttribute('data-t')); }
    else if(x==='ch-symmenu'){ CTT.symbolDropdown(el); }
    else if(x==='ch-ind'){ CTT.indicatorsModal(); }
    else if(x==='ch-indtab'){ CTT.indicatorsModal(el.getAttribute('data-t')); }
    else if(x==='ch-stylemenu'){ CTT.styleDropdown(el); }
    else if(x==='ch-stylepick'){ CHC.setStyle(el.getAttribute('data-t')); safeRender(); CTT._closeMenus(); }
    else if(x==='ch-ovlmenu'){ CTT.overlaysDropdown(el); }
    else if(x==='ch-ovl-eye'){ const k = el.getAttribute('data-t'); CTO.toggles[k] = !CTO.toggles[k]; safeRender(); CHC.refreshPack(); CTT._closeMenus(); }
    else if(x==='ch-ovl-gear'){ CTT.overlaySettings(el.getAttribute('data-t')); CTT._closeMenus(); }
    else if(x==='ch-ovl'){ const k = el.getAttribute('data-t'); CTO.toggles[k] = !CTO.toggles[k]; safeRender(); CHC.refreshPack(); }
    else if(x==='ch-toolgrp'){ CTT.toolFlyout(el, el.getAttribute('data-g')); }
    else if(x==='ch-rangemenu'){ CTT.rangePopover(el); }
    else if(x==='ch-toolpick'){ CTT.setToolIn(el.getAttribute('data-g'), el.getAttribute('data-t')); CTT._closeMenus(); }
    else if(x==='ch-dock'){
      const t = el.getAttribute('data-t');
      if(CHC.dockTab === t && CHC.dockOpen) CHC.dockOpen = false;
      else { CHC.dockTab = t; CHC.dockOpen = true; }
      if(CHC.dockTab === 'alerts') CHC.refreshDockData();
      await safeRender();
      if(CHC.dockTab === 'ticket' && CHC.dockOpen){
        if($('#dockpanel')) CHC.mountDockTicket();
        else setTimeout(() => { if(CHC.dockTab === 'ticket' && CHC.dockOpen && $('#dockpanel')) CHC.mountDockTicket(); }, 600);
      }
    }
    else if(x==='ch-tree-eye'){ const inst = CTP.active.find(a => a.key === el.getAttribute('data-t'));
      if(inst){ inst.hidden = !inst.hidden; Object.keys(inst.series).forEach(k => { try{ inst.series[k].applyOptions({ visible: !inst.hidden }); }catch(e){} }); CTP.syncPaneHeaders(); CHC.updateLegend(null); CHC.refreshTree(); } }
    else if(x==='ch-tree-eyedw'){ const dw = CTD.drawings.find(d => d.id === el.getAttribute('data-t'));
      if(dw){ dw.hidden2 = !dw.hidden2; CTD.save(); CTD.paint(); CHC.refreshTree(); } }
    else if(x==='ch-tree-gear'){
      const t = el.getAttribute('data-t');
      const inst = CTP.active.find(a => a.key === t);
      if(inst){ CTT.indicatorSettings(inst); return; }
      const dw = CTD.drawings.find(d => d.id === t);
      if(dw){ CTT.drawingSettings(dw); return; }
      CTT.overlaySettings(t);
    }
    else if(x==='ch-tree-del'){ const inst = CTP.active.find(a => a.key === el.getAttribute('data-t'));
      if(inst){ CTP.remove(inst); CHC.refreshPack(); CTP.syncPaneHeaders(); CHC.refreshTree(); } }
    else if(x==='ch-tree-deldw'){ const dw = CTD.drawings.find(d => d.id === el.getAttribute('data-t'));
      if(dw){ CTD.selected = dw; CTD.deleteSelected(); CHC.refreshTree(); } }
    else if(x==='ch-compare'){ CTT.compareModal(); }
    else if(x==='ch-alert'){ CTT.alertsPopover(el); }
    else if(x==='ch-alerts-all'){ location.hash = '#/alerts'; S.route = 'alerts'; safeRender(); }
    else if(x==='ch-save'){ CTT.saveDropdown(el); }
    else if(x==='ch-settings'){ CTT.settingsModal(); }
    else if(x==='ch-zoomin'){ CHC.zoomIn(); }
    else if(x==='ch-zoomout'){ CHC.zoomOut(); }
    else if(x==='ch-range'){ CHC.setRange(el.getAttribute('data-t')); safeRender(); }
    else if(x==='ch-goto'){ CTT.gotoDateModal(); }
    else if(x==='ch-quick'){
      const side = el.getAttribute('data-t');
      const conn = S.brokers.find(b=>b.status==='ACTIVE');
      if(!conn){
        toast('err','No ACTIVE connector','quick trade routes through a connector with a live broker session — complete the daily authorization on the Brokers tab first.');
      } else if(localStorage.getItem('ah-oneclick') === '1'){
        const i2 = S.instruments.find(v=>v.symbol===CH.sym) || {lot:1};
        /* all connectors are LIVE → password step-up before the order (inline-free:
           the confirm overlay returns control once the cap is issued) */
        stepUpThen(async cap=>{
          const r = await api('POST','/orders',{symbol:CH.sym, side, qty:i2.lot || 1, type:'MARKET', product:'MIS', connectorId:conn.id, stepUpCap:cap});
          const o = r.body && r.body.order;
          toast(o && o.status==='FILLED' ? 'ok' : o && o.status==='REJECTED' ? 'err' : 'info', 'Quick ' + side, o ? o.status + (o.avg ? ' @ ' + fmtPx(o.avg) : '') : ((r.body && r.body.error) || 'failed'));
          CHC.refreshDockData();
        }, 'place a 1-lot LIVE quick ' + side + ' on ' + CH.sym + ' via ' + conn.broker);
      } else if(window.ticketModal) ticketModal(side);
    }
    else if(x==='ch-oneclick'){ /* checkbox handled in change listener */ }
    else if(x==='ch-collapse'){ CHC.indCollapsed = !CHC.indCollapsed; }
    else if(x==='ch-auto'){ CHC.autoScale(); }
    else if(x==='ch-remove'){
      if(CTD.selected){ CTD.deleteSelected(); toast('ok','Drawing deleted','Undo with Ctrl+Z'); }
      else { CTD.clearAll(); toast('ok','All drawings removed','Undo with Ctrl+Z'); }
    }
    else if(x==='ch-tool'){ CHC.setTool(el.getAttribute('data-t')); }
    else if(x==='ch-magnet'){ const next = CTD.magnet==='off'?'weak':CTD.magnet==='weak'?'strong':'off'; CTD.setMagnet(next); toast('ok','Magnet ' + next,''); safeRender(); }
    else if(x==='ch-stay'){ CTD.stayMode = !CTD.stayMode; safeRender(); }
    else if(x==='ch-lock'){ const l = CTD.toggleLock(); toast('ok','Drawings ' + (l?'locked':'unlocked'),''); safeRender(); }
    else if(x==='ch-hide'){ const h = CTD.toggleHide(); toast('ok','Drawings ' + (h?'hidden':'shown'),''); safeRender(); }
    else if(x==='ch-undo'){ CTD.undo(); }
    else if(x==='ch-redo'){ CTD.redo(); }
    else if(x==='ch-del'){ CTD.deleteSelected(); }
    else if(x==='ch-export'){
      const blob = new Blob([CTD.exportJSON()], { type:'application/json' });
      const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'algohub-drawings-' + CH.sym + '.json'; a.click();
    }
    else if(x==='ch-import'){
      const inp = document.createElement('input'); inp.type = 'file'; inp.accept = '.json';
      inp.onchange = () => { const f = inp.files[0]; if(!f) return; const rd = new FileReader(); rd.onload = () => CTD.importJSON(rd.result); rd.readAsText(f); };
      inp.click();
    }
    else if(x==='ch-fit'){ CHC.autoFit(); }
    else if(x==='ch-log'){ CHC.toggleLog(); }
    else if(x==='ch-pct'){ CHC.togglePct(); }
    else if(x==='ch-shot'){ CHC.screenshot(); }
    else if(x==='ch-fs'){ CHC.fullscreen(); }
    else if(x==='ch-layouts'){ CTT.layoutsModal(); }
    else if(x==='ch-replay'){
      if(CTR.active) CTR.exit();
      else { CTR.start(Math.floor(CTE.bars.length * 0.6)); safeRender(); CHC.replayStep(); toast('ok','Replay started','Alt+Click any bar to restart from there · Space plays · strategy signals render as trade markers'); }
    }
    else if(x==='ch-replay-play'){ CTR.toggle(); CHC.replayStep(); }
    else if(x==='ch-replay-back'){ CTR.stepBack(); }
    else if(x==='ch-replay-step'){ CTR.step(); }
    else if(x==='ch-replay-exit'){ CTR.exit(); }
    else if(x==='ticket'){ ticketModal(); }
  }catch(err){ toast('err','Chart action failed', err.message); }
});
document.addEventListener('change', e=>{
  const el = e.target; const x = el.getAttribute && el.getAttribute('data-x');
  if(x==='ch-replay-slider'){ CTR.pause(); CTR.idx = +el.value; CHC.replayStep(); }
  if(x==='ch-replay-speed'){ CTR.setSpeed(+el.value); }
  if(x==='ch-oneclick'){ localStorage.setItem('ah-oneclick', el.checked ? '1' : '0');
    toast('ok','1-click trading ' + (el.checked ? 'ON' : 'OFF'), el.checked ? 'Legend SELL/BUY fire MARKET orders immediately' : 'Legend SELL/BUY open the ticket'); }
});
document.addEventListener('keydown', e=>{
  if(CTT.shortcuts(e)) { if(['Escape','Delete','Backspace'].includes(e.key)) safeRender(); }
});
/* drawing rail: RIGHT-CLICK a grouped tool opens its flyout directly */
document.addEventListener('contextmenu', e=>{
  const el = e.target.closest && e.target.closest('[data-x="ch-toolgrp"]');
  if(el && S.route === 'chart'){ e.preventDefault(); CTT.toolFlyout(el, el.getAttribute('data-g')); }
});
/* …and a LONG-PRESS (touch) does the same — armed on pointerdown, disarmed on release */
let _railLpT = null;
document.addEventListener('pointerdown', e=>{
  const el = e.target.closest && e.target.closest('[data-x="ch-toolgrp"]');
  if(!el || e.pointerType === 'mouse' || S.route !== 'chart') return;
  _railLpT = setTimeout(() => { _railLpT = null; CTT.toolFlyout(el, el.getAttribute('data-g')); }, 450);
}, true);
document.addEventListener('pointerup', () => { if(_railLpT){ clearTimeout(_railLpT); _railLpT = null; } }, true);
document.addEventListener('pointercancel', () => { if(_railLpT){ clearTimeout(_railLpT); _railLpT = null; } }, true);
/* Alt+Click on a bar starts replay from that bar — flag is armed on mousedown so LWC's
   click subscription (same gesture, earlier in the dispatch path) can consume it */
document.addEventListener('mousedown', e=>{ if(e.altKey && S.route==='chart' && e.target && e.target.closest && e.target.closest('#tvc')) CHC._altClick = true; }, true);

window.chartScreen = chartScreen;
window.chartAfter = chartAfter;
window.drawChart = drawChart;
window.CHC = CHC;
window.CH = CH;   // v11: ES-module views read the chart session via window
window.CHDRAW = CTD;
if(window.CTD && CTD.on) CTD.on(()=>{ CHC.refreshTree(); CHC.syncDwMini(); });   // drawings save → tree + floating mini-toolbar update
