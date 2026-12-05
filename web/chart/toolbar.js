'use strict';
/* CTT — top toolbar menus + modals + flyouts: symbol search, chart-type icon dropdown, the
   tabbed fx Indicators modal (with favorites + one-click presets), categorized Overlays
   dropdown with gear settings, drawing-tool flyouts with per-group memory, replay controls,
   utilities (auto-fit, log/%, screenshot, fullscreen), named layouts, context menu and
   keyboard shortcuts. Chart DATA always comes from the engine pack — computed in Python.
   Timeframes live in the BOTTOM TF bar (chart.js) — the top toolbar never shows them. */
(function(){
const STYLE_NAMES = { candles:'Candles', hollow:'Hollow', heikin:'Heikin Ashi', bars:'OHLC Bars', line:'Line', area:'Area' };
const IC = (name, size) => (window.CHART_ICONS && CHART_ICONS[name]) ? CHART_ICONS[name](size || 15) : '';
const IND_PRESETS = [
  { name:'Trend + ATR', studies:[{kind:'ema', params:{p:21}}, {kind:'ema', params:{p:9}, color:'#38bdf8'}, {kind:'atr', params:{p:14}}] },
  { name:'SMC Structure', studies:[{kind:'ema', params:{p:21}}], overlays:{bos:true, fvg:true, sweeps:true, vp:true} },
  { name:'Mean Reversion', studies:[{kind:'rsi', params:{p:14}}, {kind:'bollinger', params:{p:20, k:2}}, {kind:'cmf', params:{p:20}}] },
  { name:'Momentum Pack', studies:[{kind:'macd', params:{fast:12, slow:26, signal:9}}, {kind:'rsi', params:{p:14}}, {kind:'stochastic', params:{kN:14, kSmooth:3, dSmooth:3}}] },
  { name:'Regime Check', studies:[{kind:'adx', params:{p:14}}, {kind:'choppiness', params:{p:14}}, {kind:'ema', params:{p:21}}] },
  { name:'Value Investor', studies:[{kind:'vwap', params:{}}], overlays:{vwap:true, vp:true} },
];
/* drawing tool flyout groups (TradingView-style): each rail button opens a flyout and
   remembers the last tool used in that group. Rail order = Crosshair · Lines · Fib ·
   Shapes & Notes · Position & Measure · Zoom/Auto-Fit · utilities (magnet, stay,
   lock, hide, trash). Ray/Extended-line stay available as tools but live outside the
   compact flyout set. */
const TOOL_GROUPS = [
  { id:'lines', name:'Lines & Channels', icon:'trendline', tools:['trend','hline','vline','channel'] },
  { id:'fib', name:'Fibonacci', icon:'fib', tools:['fib','fibext'] },
  { id:'shapes', name:'Shapes & Notes', icon:'rect', tools:['rect','brush','text'] },
  { id:'positions', name:'Position & Measure', icon:'longPos', tools:['long','short','ruler'] },
];
const MAIN_PANE = new Set(['ema','sma','wma','hma','tema','bollinger','keltner','donchian','supertrend','vwap','psar','atr_trail','chandelier']);

const CTT = {
  toast: (t, a, b) => window.toast && toast(t, a, b),

  /* ---------- chart type icon dropdown ---------- */
  styleDropdown(anchor){
    this._closeMenus();
    const m = document.createElement('div');
    m.className = 'tv-menu';
    const r = anchor.getBoundingClientRect();
    m.style.left = Math.min(r.left, window.innerWidth - 220) + 'px'; m.style.top = (r.bottom + 4) + 'px';
    m.innerHTML = Object.keys(STYLE_NAMES).map(st =>
      '<div class="tv-menuitem' + (CHC.style === st ? ' sel' : '') + '" data-x="ch-stylepick" data-t="' + st + '"><span class="tv-styleicon">' + IC(st, 16) + '</span>' + STYLE_NAMES[st] + '</div>').join('');
    document.body.appendChild(m);
    this._currentMenu = m;
    m.querySelectorAll('[data-x="ch-stylepick"]').forEach(el => el.onclick = () => { this._closeMenus(); CHC.setStyle(el.getAttribute('data-t')); safeRender(); });
    setTimeout(() => document.addEventListener('mousedown', this._closer = (ev) => { if(!m.contains(ev.target)) this._closeMenus(); }, { once:true }), 30);
  },

  /* ---------- categorized Overlays dropdown with inline eye + gear ---------- */
  overlaysDropdown(anchor){
    this._closeMenus();
    const m = document.createElement('div');
    m.className = 'tv-menu tv-ovlmenu';
    const r = anchor.getBoundingClientRect();
    m.style.left = Math.min(r.left, window.innerWidth - 300) + 'px'; m.style.top = (r.bottom + 4) + 'px';
    m.innerHTML = CTO.catalog().map(g =>
      '<div class="tv-indgrp-h">' + g.group + '</div>' +
      g.items.map(i => '<div class="tv-ovlrow"><span class="tv-ovllabel">' + esc(i.label) + '</span><span class="tv-ovlbtns">' +
        (i.toggle ? '<button class="tv-lgbtn' + (CTO.toggles[i.toggle] ? ' on' : '') + '" data-x="ch-ovl-eye" data-t="' + i.toggle + '" title="Show / hide">' + (CTO.toggles[i.toggle] ? '👁' : '🚫') + '</button>' : '') +
        '<button class="tv-lgbtn" data-x="ch-ovl-gear" data-t="' + i.key + '" title="Settings">⚙</button></span></div>').join('')).join('');
    document.body.appendChild(m);
    this._currentMenu = m;
    m.querySelectorAll('[data-x="ch-ovl-eye"]').forEach(el => el.onclick = (ev) => {
      ev.stopPropagation();
      const k = el.getAttribute('data-t');
      CTO.toggles[k] = !CTO.toggles[k];
      CHC.refreshPack(); safeRender();
      this._closeMenus(); this.overlaysDropdown(anchor);
    });
    m.querySelectorAll('[data-x="ch-ovl-gear"]').forEach(el => el.onclick = (ev) => {
      ev.stopPropagation(); this._closeMenus();
      this.overlaySettings(el.getAttribute('data-t'));
    });
    setTimeout(() => document.addEventListener('mousedown', this._closer = (ev) => { if(!m.contains(ev.target)) this._closeMenus(); }, { once:true }), 30);
  },

  /* overlay live settings popover (params / opacity / flags) */
  overlaySettings(key){
    if(key === 'vp'){
      openModal('<div class="mhead">' + ic.zap + '<h2>Volume Profile — settings</h2></div><div class="mbody">' +
        '<div class="field"><label class="lbl2">Histogram opacity: <b id="vpo-v">' + CTO.vpOpacity + '</b></label>' +
        '<input type="range" class="slider" id="vpo" min="0.05" max="0.9" step="0.05" value="' + CTO.vpOpacity + '"></div>' +
        '<div class="field"><label class="lbl2">POC / VAH / VAL</label><div class="xs dim">computed by the Python engine over the last 240 bars</div></div></div>' +
        '<div class="mfoot"><button class="btn" data-x="close-ovl">Close</button><button class="btn pri" id="vpo-save">Apply</button></div>');
      $('#vpo').oninput = () => { $('#vpo-v').textContent = $('#vpo').value; };
      $('#vpo-save').onclick = () => { CTO.vpOpacity = +$('#vpo').value; closeModal(); CTO.paint(); };
    } else if(key === 'fvg'){
      openModal('<div class="mhead">' + ic.zap + '<h2>FVG / iFVG — settings</h2></div><div class="mbody">' +
        '<div class="field"><label class="lbl2">Show mitigated (inverse) FVG</label>' +
        '<input type="checkbox" id="fvgm" ' + (CTO.fvgShowMitigated ? 'checked' : '') + ' style="transform:scale(1.4)"></div>' +
        '<div class="xs dim mt8">Mitigated gaps re-render as purple iFVG zones with a dashed border.</div></div>' +
        '<div class="mfoot"><button class="btn" data-x="close-ovl">Close</button><button class="btn pri" id="fvg-save">Apply</button></div>');
      $('#fvg-save').onclick = () => { CTO.fvgShowMitigated = $('#fvgm').checked; closeModal(); CTO.paint(); };
    } else if(key === 'vwap'){
      const inst = CTP.active.find(a => a.kind === 'vwap');
      if(inst) this.indicatorSettings(inst);
      else { CTO.toggles.vwap = true; CHC.refreshPack(); safeRender(); this.toast('ok','VWAP + SD bands','±1σ / ±2σ bands draw on the price pane'); }
    } else if(key === 'trail'){
      const trail = CTP.active.filter(a => ['atr_trail','chandelier','psar'].includes(a.kind));
      if(trail.length) this.indicatorSettings(trail[0]);
      else { CTP.add('atr_trail', {mult:3, p:14}); CHC.refreshPack(); safeRender(); this.toast('ok','ATR Trail added','Chandelier + PSAR live in fx → Trailing Stops'); }
    } else if(key === 'sweeps'){
      this.toast('ok','Liquidity Sweeps','stop-run wicks through 4-bar swing highs/lows — computed by the engine');
    } else if(key === 'pos'){
      this.toast('ok','Trades & P&L','markers + connectors come from live deployment fills');
    } else if(key === 'bos'){
      this.toast('ok','BOS / CHoCH','fractal structure breaks — labels + break lines, engine-computed');
    }
  },

  /* ---------- drawing tool flyouts with per-group memory ---------- */
  toolGroup(id){ return TOOL_GROUPS.find(g => g.id === id); },
  lastToolIn(group){ try{ return localStorage.getItem('ah-tool:' + group) || this.toolGroup(group).tools[0]; }catch(e){ return this.toolGroup(group).tools[0]; } },
  setToolIn(group, tool){
    localStorage.setItem('ah-tool:' + group, tool);
    CHC.setTool(tool);
  },
  toolFlyout(anchor, group){
    this._closeMenus();
    const g = this.toolGroup(group); if(!g) return;
    const m = document.createElement('div');
    m.className = 'tv-menu tv-flyout';
    const r = anchor.getBoundingClientRect();
    m.style.left = (r.right + 6) + 'px'; m.style.top = Math.max(4, Math.min(r.top, window.innerHeight - 320)) + 'px';
    m.innerHTML = '<div class="tv-indgrp-h">' + esc(g.name) + '</div>' +
      g.tools.map(t => {
        const def = CTD.tools().find(x => x.id === t);
        return '<div class="tv-menuitem' + (CTD.tool === t ? ' sel' : '') + '" data-x="ch-toolpick" data-t="' + t + '" data-g="' + group + '">' +
          '<span class="tv-styleicon">' + IC(def.icon, 16) + '</span>' + esc(def.name) + '<span class="xs dim">' + esc(def.hint) + '</span></div>';
      }).join('');
    document.body.appendChild(m);
    this._currentMenu = m;
    m.querySelectorAll('[data-x="ch-toolpick"]').forEach(el => el.onclick = () => {
      this._closeMenus();
      this.setToolIn(el.getAttribute('data-g'), el.getAttribute('data-t'));
    });
    setTimeout(() => document.addEventListener('mousedown', this._closer = (ev) => { if(!m.contains(ev.target)) this._closeMenus(); }, { once:true }), 30);
  },

  /* ---------- Range presets popover — visible-window zoom (1D…All) ---------- */
  rangePopover(anchor){
    this._closeMenus();
    const m = document.createElement('div');
    m.className = 'tv-menu tv-flyout';
    const r = anchor.getBoundingClientRect();
    m.style.left = r.left + 'px'; m.style.top = (r.top - 8 - 9*30) + 'px';   // opens upward, anchored to the bottom bar
    if(parseInt(m.style.top, 10) < 4) m.style.top = '4px';
    m.style.left = Math.max(4, Math.min(r.left, window.innerWidth - 160)) + 'px';
    m.innerHTML = '<div class="tv-indgrp-h">Visible range</div>' +
      ['1D','5D','1M','3M','6M','YTD','1Y','5Y','All'].map(t =>
        '<div class="tv-menuitem' + (CHC.rangeSel === t ? ' sel' : '') + '" data-x="ch-range" data-t="' + t + '">' + t + '</div>').join('');
    document.body.appendChild(m);
    this._currentMenu = m;
    m.querySelectorAll('[data-x="ch-range"]').forEach(el => el.onclick = () => this._closeMenus());   // the ch- delegate applies the range + re-renders
    setTimeout(() => document.addEventListener('mousedown', this._closer = (ev) => { if(!m.contains(ev.target)) this._closeMenus(); }, { once:true }), 30);
  },

  /* ---------- symbol search dropdown (instruments from the server master) ---------- */
  symbolDropdown(anchor){
    this._closeMenus();
    const dd = document.createElement('div');
    dd.className = 'tv-menu tv-symmenu';
    dd.innerHTML = '<div class="tv-symsearch"><input class="inp" placeholder="Search symbol…"></div><div class="tv-symlist"></div>';
    document.body.appendChild(dd);
    const r = anchor.getBoundingClientRect();
    dd.style.left = r.left + 'px'; dd.style.top = (r.bottom + 4) + 'px';
    const list = dd.querySelector('.tv-symlist');
    const render = (f) => {
      const fl = (f||'').toLowerCase();
      list.innerHTML = S.instruments.filter(i => !fl || i.symbol.toLowerCase().includes(fl))
        .map(i => '<div class="tv-symrow' + (i.symbol === CTE.sym ? ' sel' : '') + '" data-s="' + esc(i.symbol) + '"><b>' + esc(i.symbol) + '</b><span class="dim xs">' + esc(i.name || i.kind || '') + '</span></div>').join('')
        || '<div class="xs dim" style="padding:8px">no match</div>';
      list.querySelectorAll('.tv-symrow').forEach(el => el.onclick = () => {
        this._closeMenus();
        if(window.CHC) CHC.setSymbol(el.getAttribute('data-s'));
      });
    };
    render('');
    const inp = dd.querySelector('input');
    inp.addEventListener('input', e => render(e.target.value));
    // Escape must close the dropdown even while the search input holds focus
    inp.addEventListener('keydown', e => { if(e.key === 'Escape'){ e.stopPropagation(); this._closeMenus(); } });
    inp.addEventListener('keydown', e => { if(e.key === 'Enter'){ const first = list.querySelector('.tv-symrow'); if(first) first.click(); } });
    setTimeout(()=>{ inp.focus(); }, 30);
    this._currentMenu = dd;
    // outside click dismisses (armed after the open tick so the opening click cannot self-close)
    setTimeout(() => document.addEventListener('mousedown', this._closer = (ev) => { if(!dd.contains(ev.target)) this._closeMenus(); }, { once:true }), 30);
  },

  /* ---------- tabbed fx Indicators modal + favorites + presets ---------- */
  favs(){ try{ return JSON.parse(localStorage.getItem('ah-ind-favs') || '[]'); }catch(e){ return []; } },
  toggleFav(kind){
    const f = this.favs();
    const i = f.indexOf(kind);
    if(i >= 0) f.splice(i, 1); else f.push(kind);
    localStorage.setItem('ah-ind-favs', JSON.stringify(f));
  },
  applyPreset(p){
    CTP.clearAll();
    for(const st of (p.studies || [])) CTP.add(st.kind, st.params, st.color);
    if(p.overlays){ Object.assign(CTO.toggles, p.overlays); }
    CHC.refreshPack(); safeRender();
    this.toast('ok', 'Preset applied — ' + p.name, (p.studies||[]).length + ' studies' + (p.overlays ? ' + overlays' : ''));
  },
  indicatorsModal(tab){
    const tabs = ['Favorites','Trend','Momentum','Volatility','Volume','Regime','SMC/Structure'];
    const groups = CTP.catalog();
    const favs = this.favs();
    const overlayStudies = [
      { kind:'@vp', name:'Volume Profile (POC/VAH/VAL)', group:'Volume & Value' },
      { kind:'@fvg', name:'FVG / iFVG zones', group:'Structure & Liquidity' },
      { kind:'@bos', name:'BOS / CHoCH structure', group:'Structure & Liquidity' },
      { kind:'@sweeps', name:'Liquidity Sweeps', group:'Structure & Liquidity' },
      { kind:'@vwap', name:'Session VWAP + SD bands', group:'Volume & Value' },
    ];
    const rowHtml = (kind, name, meta) => {
      const isOverlay = kind.startsWith('@');
      const active = isOverlay ? CTO.toggles[kind.slice(1)] : !!CTP.find(kind);
      return '<div class="tv-indrow" data-kind="' + kind + '">' +
        '<span class="tv-indsym">' + (isOverlay ? IC('overlays', 14) : IC('indicators', 14)) + '</span><span>' + esc(name) + '</span>' +
        '<span class="xs dim">' + (active ? '<b style="color:var(--tv-accent)">active</b>' : esc(meta || '')) + '</span>' +
        '<button class="tv-lgbtn tv-favstar' + (favs.includes(kind) ? ' on' : '') + '" data-fav="' + kind + '" title="Favorite">' + IC(favs.includes(kind) ? 'star' : 'starO', 14) + '</button></div>';
    };
    const bodyFor = (t) => {
      if(t === 'Favorites'){
        const rows = [];
        for(const k of favs){
          const ov = overlayStudies.find(s => s.kind === k);
          if(ov){ rows.push(rowHtml(ov.kind, ov.name, ov.group)); continue; }
          for(const g of groups){ const it = g.items.find(i => i.kind === k); if(it){ rows.push(rowHtml(it.kind, it.name, g.group)); break; } }
        }
        return rows.length ? rows.join('') : '<div class="xs dim" style="padding:8px">No favorites yet — tap ☆ on any study.</div>';
      }
      if(t === 'SMC/Structure') return overlayStudies.map(o => rowHtml(o.kind, o.name, o.group)).join('');
      const g = groups.find(x => x.group === t);
      return g ? g.items.map(i => rowHtml(i.kind, i.name, MAIN_PANE.has(i.kind) ? 'main pane' : 'sub pane')).join('') : '';
    };
    openModal('<div class="mhead">' + ic.zap + '<h2>Indicators & studies — engine-computed (Python parity)</h2></div>' +
      '<div class="mbody"><div class="frow" style="gap:10px">' +
      '<input class="inp tv-indsearch" id="indsearch" placeholder="Search studies… (EMA, RSI, Volume Profile…)" style="flex:1">' +
      '<select class="sel" id="indpreset" style="width:auto"><option value="">Presets…</option>' +
      IND_PRESETS.map(p => '<option value="' + esc(p.name) + '">' + esc(p.name) + '</option>').join('') + '</select></div>' +
      '<div class="tv-tabs">' + tabs.map(t => '<button class="tv-tab' + (t === (tab || 'Favorites') ? ' active' : '') + '" data-x="ch-indtab" data-t="' + esc(t) + '">' + esc(t) + '</button>').join('') + '</div>' +
      '<div id="indlist" class="tv-indlist">' + bodyFor(tab || 'Favorites') + '</div>' +
      '<div class="xs dim mt8">Values come from <code>/api/chart/indicators</code> — the same <code>indicators.py</code> functions the backtester uses. Click a study to add/remove; ★ saves a favorite.</div></div>' +
      '<div class="mfoot"><button class="btn" data-x="close-ovl">Close</button><button class="btn dng" id="ind-clear">Remove all</button></div>');
    $('#indpreset').onchange = () => {
      const p = IND_PRESETS.find(x => x.name === $('#indpreset').value);
      if(p){ this.applyPreset(p); closeModal(); }
    };
    $('#indsearch').addEventListener('input', () => {
      const f = ($('#indsearch').value || '').toLowerCase();
      document.querySelectorAll('.tv-indrow').forEach(r => { r.style.display = r.textContent.toLowerCase().includes(f) ? '' : 'none'; });
    });
    document.querySelectorAll('.tv-favstar').forEach(el => el.onclick = (ev) => {
      ev.stopPropagation();
      const kind = el.getAttribute('data-fav');
      this.toggleFav(kind);
      closeModal();
      this.indicatorsModal(kind.startsWith('@') ? 'SMC/Structure' : ($$('.tv-tab.active')[0] ? $$('.tv-tab.active')[0].getAttribute('data-t') : 'Favorites'));
    });
    document.querySelectorAll('.tv-indrow').forEach(r => r.onclick = () => {
      const kind = r.getAttribute('data-kind');
      if(kind.startsWith('@')){
        const k = kind.slice(1);
        CTO.toggles[k] = !CTO.toggles[k];
        CHC.refreshPack(); safeRender();
      } else {
        const inst = CTP.find(kind);
        if(inst){ CTP.remove(inst); this.toast('ok','Study removed', inst.name); }
        else { CTP.add(kind); CHC.refreshPack(); }
      }
      closeModal();
    });
    $('#ind-clear').onclick = () => { CTP.clearAll(); CHC.refreshPack(); closeModal(); this.toast('ok','All studies removed',''); };
    document.querySelectorAll('.tv-tab').forEach(el => el.onclick = () => { closeModal(); this.indicatorsModal(el.getAttribute('data-t')); });
  },

  /* ---------- per-indicator settings (legend/tree gear): params + color + remove ---------- */
  indicatorSettings(inst){
    const paramKeys = Object.keys(inst.params || {});
    openModal('<div class="mhead">' + ic.zap + '<h2>' + esc(inst.name) + ' settings</h2></div><div class="mbody">' +
      '<div class="frow">' + paramKeys.map(k => '<div><label class="lbl2">' + esc(k) + '</label><input class="inp mono ind-param" data-k="' + esc(k) + '" value="' + esc(inst.params[k]) + '"></div>').join('') +
      '<div><label class="lbl2">Color</label><input type="color" class="ind-color" value="' + (inst.color || '#2962ff') + '" style="width:100%; height:34px; background:var(--bg1); border:1px solid var(--line2); border-radius:8px"></div></div>' +
      '<div class="xs dim mt8">Recomputed by the Python engine on save — chart values stay in parity with backtests.</div></div>' +
      '<div class="mfoot"><button class="btn dng" id="ind-del">Remove</button><button class="btn" data-x="close-ovl">Cancel</button><button class="btn pri" id="ind-save">Apply</button></div>');
    $('#ind-save').onclick = () => {
      document.querySelectorAll('.ind-param').forEach(el => { inst.params[el.getAttribute('data-k')] = isNaN(+el.value) ? el.value : +el.value; });
      inst.color = document.querySelector('.ind-color').value;
      CTP.rebuild(inst);
      CHC.refreshPack();
      closeModal();
      safeRender();
    };
    $('#ind-del').onclick = () => { CTP.remove(inst); CHC.refreshPack(); closeModal(); safeRender(); };
  },

  /* per-drawing style popover (settings gear) */
  drawingSettings(d){
    openModal('<div class="mhead">' + ic.zap + '<h2>' + esc((window.CTD && CTD.tools().find(t => t.id === d.tool) || {name:d.tool}).name) + ' — style</h2></div><div class="mbody">' +
      '<div class="frow">' +
      '<div><label class="lbl2">Color</label><input type="color" class="dw-color" value="' + (d.style.color || '#2962ff') + '" style="width:100%; height:34px"></div>' +
      '<div><label class="lbl2">Width</label><input class="inp mono dw-width" type="number" step="0.5" value="' + (d.style.width || 1.6) + '"></div>' +
      '<div><label class="lbl2">Fill opacity</label><input class="inp mono dw-op" type="number" step="0.05" min="0" max="1" value="' + (d.style.opacity != null ? d.style.opacity : .35) + '"></div>' +
      '<div><label class="lbl2">Label</label><input class="inp dw-label" value="' + esc(d.style.label || '') + '"></div></div>' +
      (d.tool === 'text' ? '<div class="field"><label class="lbl2">Text</label><input class="inp dw-text" value="' + esc(d.text || '') + '"></div>' : '') +
      '</div><div class="mfoot"><button class="btn dng" id="dw-del">Delete</button><button class="btn" data-x="close-ovl">Cancel</button><button class="btn pri" id="dw-save">Apply</button></div>');
    $('#dw-save').onclick = () => {
      d.style.color = document.querySelector('.dw-color').value;
      d.style.width = +document.querySelector('.dw-width').value || 1.6;
      d.style.opacity = +document.querySelector('.dw-op').value;
      d.style.label = document.querySelector('.dw-label').value;
      const tEl = document.querySelector('.dw-text');
      if(tEl) d.text = tEl.value;
      CTD.save(); CTD.paint(); closeModal();
    };
    $('#dw-del').onclick = () => { CTD.selected = d; CTD.deleteSelected(); closeModal(); safeRender(); };
  },

  /* ---------- chart right-click context menu ---------- */
  chartContextMenu(e, drawing){
    this._closeMenus();
    const m = document.createElement('div');
    m.className = 'tv-menu';
    m.style.left = Math.min(e.clientX, window.innerWidth - 220) + 'px'; m.style.top = e.clientY + 'px';
    m.innerHTML = (drawing ? '<div class="tv-menuitem" data-act="style">Style settings…</div><div class="tv-menuitem" data-act="del">Delete drawing</div><div class="tv-menusep"></div>' : '') +
      '<div class="tv-menuitem" data-act="ind">Add indicator…</div>' +
      '<div class="tv-menuitem" data-act="tree">Object tree</div>' +
      '<div class="tv-menuitem" data-act="magnet">Magnet: ' + CTD.magnet + '</div>' +
      '<div class="tv-menuitem" data-act="fit">Auto-fit</div>' +
      '<div class="tv-menuitem" data-act="shot">Screenshot (PNG)</div>' +
      '<div class="tv-menusep"></div>' +
      '<div class="tv-menuitem" data-act="undo">Undo (Ctrl+Z)</div><div class="tv-menuitem" data-act="clear">Clear all drawings</div>';
    document.body.appendChild(m);
    this._currentMenu = m;
    m.querySelectorAll('.tv-menuitem').forEach(el => el.onclick = () => {
      const act = el.getAttribute('data-act');
      this._closeMenus();
      if(act === 'style' && drawing) this.drawingSettings(drawing);
      if(act === 'del' && drawing){ CTD.selected = drawing; CTD.deleteSelected(); }
      if(act === 'ind') this.indicatorsModal('Trend');
      if(act === 'tree'){ CHC.treeOpen = true; safeRender(); }
      if(act === 'magnet'){ const next = CTD.magnet === 'off' ? 'weak' : CTD.magnet === 'weak' ? 'strong' : 'off'; CTD.setMagnet(next); this.toast('ok','Magnet ' + next, ''); safeRender(); }
      if(act === 'fit' && window.CHC) CHC.autoFit();
      if(act === 'shot' && window.CHC) CHC.screenshot();
      if(act === 'undo') CTD.undo();
      if(act === 'clear') CTD.clearAll();
    });
    setTimeout(() => document.addEventListener('mousedown', this._closer = (ev) => { if(!m.contains(ev.target)) this._closeMenus(); }, { once:true }), 30);
  },

  /* ---------- Compare: overlay a second symbol on the left scale ---------- */
  compareModal(){
    openModal('<div class="mhead">' + ic.zap + '<h2>Compare symbol</h2></div><div class="mbody">' +
      '<label class="lbl2">Overlay on ' + esc(CH.sym) + ' · ' + esc(CH.tf) + ' (left price scale)</label>' +
      '<select class="sel" id="cmpsym" style="width:100%">' + S.instruments.filter(i=>i.symbol!==CH.sym).map(i=>'<option>'+esc(i.symbol)+'</option>').join('') + '</select>' +
      '<div class="xs dim mt8">The compared series draws as a purple line; raw prices on the left scale. Switching symbol/timeframe clears comparisons.</div></div>' +
      '<div class="mfoot"><button class="btn" data-x="close-ovl">Cancel</button><button class="btn pri" id="cmpgo">Add compare</button></div>');
    $('#cmpgo').onclick = () => { const sym = $('#cmpsym').value; closeModal(); CHC.addCompare(sym); };
  },

  /* ---------- Alerts popover: recent server alerts + jump to the page ---------- */
  async alertsPopover(anchor){
    this._closeMenus();
    const m = document.createElement('div');
    m.className = 'tv-menu';
    const r = anchor.getBoundingClientRect();
    m.style.right = (window.innerWidth - r.right) + 'px'; m.style.left = 'auto'; m.style.top = (r.bottom + 6) + 'px';
    m.style.width = '320px'; m.style.maxHeight = '380px'; m.style.overflowY = 'auto';
    let rows = '<div class="xs dim" style="padding:6px 10px">loading…</div>';
    m.innerHTML = '<div class="tv-indgrp-h">Alerts</div>' + rows;
    document.body.appendChild(m);
    this._currentMenu = m;
    try{
      const res = await api('GET','/alerts');
      const list = (res.body.alerts || []).slice(0, 8);
      m.innerHTML = '<div class="tv-indgrp-h">Recent alerts</div>' + (list.length ? list.map(a =>
        '<div class="tv-goitem" style="display:block; padding:6px 10px"><b class="xs" style="color:var(--tv-accent)">' + esc(a.severity) + '</b> <span class="xs">' + esc(a.title) + '</span><div class="xs dim">' + esc((a.body||'').slice(0,80)) + '</div></div>').join('')
        : '<div class="xs dim" style="padding:6px 10px">no alerts yet</div>') +
        '<div class="tv-menusep"></div><div class="tv-menuitem" data-x="ch-alerts-all">Open Alerts page</div>';
      m.querySelectorAll('[data-x="ch-alerts-all"]').forEach(el => el.onclick = () => { this._closeMenus(); document.querySelector('[data-x="ch-alerts-all"]') && (location.hash='#/alerts', S.route='alerts', safeRender()); });
    }catch(e){ m.innerHTML = '<div class="xs dim" style="padding:8px">alerts unavailable</div>'; }
    setTimeout(() => document.addEventListener('mousedown', this._closer = (ev) => { if(!m.contains(ev.target)) this._closeMenus(); }, { once:true }), 30);
  },

  /* ---------- Save dropdown: layout / snapshot ---------- */
  saveDropdown(anchor){
    this._closeMenus();
    const m = document.createElement('div');
    m.className = 'tv-menu';
    const r = anchor.getBoundingClientRect();
    m.style.right = (window.innerWidth - r.right) + 'px'; m.style.left = 'auto'; m.style.top = (r.bottom + 6) + 'px';
    m.innerHTML =
      '<div class="tv-menuitem" data-act="save">Save layout…</div>' +
      '<div class="tv-menuitem" data-act="load">Load layout…</div>' +
      '<div class="tv-menusep"></div>' +
      '<div class="tv-menuitem" data-act="shot">Export image (PNG)</div>' +
      '<div class="tv-menuitem" data-act="export">Export drawings JSON</div>';
    document.body.appendChild(m);
    this._currentMenu = m;
    m.querySelectorAll('.tv-menuitem').forEach(el => el.onclick = () => {
      const act = el.getAttribute('data-act');
      this._closeMenus();
      if(act === 'save'){
        openModal('<div class="mhead">' + ic.zap + '<h2>Save chart layout</h2></div><div class="mbody"><input class="inp" id="svname" placeholder="Layout name (e.g. SMC scalping)"></div><div class="mfoot"><button class="btn" data-x="close-ovl">Cancel</button><button class="btn pri" id="svgo">Save</button></div>');
        $('#svgo').onclick = () => { const n = $('#svname').value.trim(); if(n){ this.saveLayout(n); closeModal(); } };
      }
      if(act === 'load') this.layoutsModal();
      if(act === 'shot') CHC.screenshot();
      if(act === 'export'){ const blob = new Blob([CTD.exportJSON()], { type:'application/json' });
        const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = 'algohub-drawings-' + CH.sym + '.json'; a.click(); }
    });
    setTimeout(() => document.addEventListener('mousedown', this._closer = (ev) => { if(!m.contains(ev.target)) this._closeMenus(); }, { once:true }), 30);
  },

  /* ---------- chart settings modal: theme, 1-click, declutter ---------- */
  settingsModal(){
    const oneclick = localStorage.getItem('ah-oneclick') === '1';
    openModal('<div class="mhead">' + ic.zap + '<h2>Chart settings</h2></div><div class="mbody">' +
      '<div class="kv"><span class="k">Theme</span><span class="v">' + (document.documentElement.getAttribute('data-theme') || 'dark') + '</span></div>' +
      '<div class="xs dim mt8">Theme follows the top-bar toggle in the app header.</div>' +
      '<div class="field mt14"><label class="lbl2">Trading</label>' +
      '<label class="flex" style="gap:8px; align-items:center; margin-top:4px"><input type="checkbox" id="setoc" ' + (oneclick?'checked':'') + '> 1-click trading from the chart legend (MARKET orders, no ticket)</label></div>' +
      '<div class="field mt14"><label class="lbl2">Markers</label>' +
      '<label class="flex" style="gap:8px; align-items:center; margin-top:4px"><input type="checkbox" id="setdeclut" ' + (CTO.compactMarkers?'checked':'') + '> De-clutter BOS/CHoCH labels and trade markers</label></div>' +
      '<div class="xs dim mt8">Values and studies are computed by the Python engine — settings here only affect presentation.</div></div>' +
      '<div class="mfoot"><button class="btn" data-x="close-ovl">Cancel</button><button class="btn pri" id="setgo">Apply</button></div>');
    $('#setgo').onclick = () => {
      localStorage.setItem('ah-oneclick', $('#setoc').checked ? '1' : '0');
      CTO.compactMarkers = $('#setdeclut').checked;
      closeModal(); CHC.repaint();
    };
  },

  /* ---------- Go-to-date ---------- */
  gotoDateModal(){
    const first = CTE.bars.length ? new Date(CTE.bars[0].t * 1000) : null;
    const min = first ? first.toISOString().slice(0,10) : '';
    openModal('<div class="mhead">' + ic.zap + '<h2>Go to date</h2></div><div class="mbody">' +
      '<label class="lbl2">Trading date (IST)</label><input type="date" class="inp" id="gd8" min="' + min + '" value="' + (min || '') + '">' +
      '<div class="xs dim mt8">Loaded history starts ' + esc(min || '—') + ' for ' + esc(CH.sym) + ' · ' + esc(CH.tf) + '.</div></div>' +
      '<div class="mfoot"><button class="btn" data-x="close-ovl">Cancel</button><button class="btn pri" id="gdgo">Go</button></div>');
    $('#gdgo').onclick = () => { const v = $('#gd8').value; if(v){ closeModal(); CHC.goToDate(v); } };
  },

  _closeMenus(){ if(this._currentMenu){ this._currentMenu.remove(); this._currentMenu = null; } },

  /* ---------- layouts (save/load named chart layouts, localStorage) ---------- */
  layouts(){ try{ return JSON.parse(localStorage.getItem('ah-chart-layouts') || '{}'); }catch(e){ return {}; } },
  saveLayout(name){
    const data = {
      symbol: CTE.sym, tf: CH.tf, style: window.CHC && CHC.style,
      indicators: CTP.active.map(a => ({ kind:a.kind, name:a.name, params:a.params, color:a.color, type:a.type, hidden:a.hidden })),
      toggles: CTO.toggles,
      savedAt: new Date().toISOString(),
    };
    const all = this.layouts();
    all[name] = data;
    localStorage.setItem('ah-chart-layouts', JSON.stringify(all));
    this.toast('ok','Layout saved', name);
  },
  loadLayout(name){
    const d = this.layouts()[name];
    if(!d) return this.toast('err','Not found', name);
    if(window.CHC) CHC.setSymbol(d.symbol, d.tf, d.style);
    CTP.clearAll();
    for(const a of (d.indicators || [])) CTP.add(a.kind, a.params, a.color);
    Object.assign(CTO.toggles, d.toggles || {});
    if(window.CHC) CHC.refreshPack();
    this.toast('ok','Layout loaded', name);
  },
  layoutsModal(){
    const all = this.layouts();
    openModal('<div class="mhead">' + ic.zap + '<h2>Chart layouts</h2></div><div class="mbody">' +
      (Object.keys(all).length ? Object.keys(all).map(n => '<div class="kv"><span class="k">' + esc(n) + ' <span class="xs dim">' + esc((all[n].savedAt||'').slice(0,16).replace('T',' ')) + '</span></span><span class="v"><button class="btn xs" data-layout="' + esc(n) + '">Load</button> <button class="btn xs dng" data-dellayout="' + esc(n) + '">✕</button></span></div>').join('') : '<div class="xs dim">No saved layouts yet.</div>') +
      '<div class="frow mt14"><div><label class="lbl2">Save current layout as</label><input class="inp" id="layoutname" placeholder="e.g. SMC scalping"></div><div style="flex:0"><button class="btn pri" id="layouts-save" style="margin-top:18px">Save</button></div></div>' +
      '<div class="xs dim mt8">Layouts persist in localStorage on this machine.</div></div>' +
      '<div class="mfoot"><button class="btn" data-x="close-ovl">Close</button></div>');
    document.querySelectorAll('[data-layout]').forEach(el => el.onclick = () => { this.loadLayout(el.getAttribute('data-layout')); closeModal(); safeRender(); });
    document.querySelectorAll('[data-dellayout]').forEach(el => el.onclick = () => { const all2 = this.layouts(); delete all2[el.getAttribute('data-dellayout')]; localStorage.setItem('ah-chart-layouts', JSON.stringify(all2)); closeModal(); this.layoutsModal(); });
    $('#layouts-save').onclick = () => { const n = $('#layoutname').value.trim(); if(n){ this.saveLayout(n); closeModal(); } };
  },

  /* ---------- keyboard shortcuts ----------
     Alt+T trend · Alt+H horizontal · Alt+V vertical · Alt+F fib retracement ·
     Shift+Drag quick ruler · Esc cancel drawing → crosshair · Del delete selection ·
     Ctrl+Z/Y undo/redo · Ctrl+S layouts · Space replay */
  shortcuts(e){
    if(S.route !== 'chart') return false;
    if(e.target && /INPUT|TEXTAREA|SELECT/.test(e.target.tagName)) return false;
    if(e.altKey && e.key === 't'){ if(window.CHC) CHC.setTool('trend'); return true; }
    if(e.altKey && e.key === 'h'){ if(window.CHC) CHC.setTool('hline'); return true; }
    if(e.altKey && e.key === 'v'){ if(window.CHC) CHC.setTool('vline'); return true; }
    if(e.altKey && e.key === 'f'){ if(window.CHC) CHC.setTool('fib'); return true; }
    if(e.key === 'Escape'){ this._closeMenus(); CTD.cancel(); return true; }
    if(e.key === 'Delete' || e.key === 'Backspace'){ if(CTD.selected){ CTD.deleteSelected(); return true; } }
    if((e.ctrlKey || e.metaKey) && e.key === 'z'){ e.preventDefault(); e.shiftKey ? CTD.redo() : CTD.undo(); return true; }
    if((e.ctrlKey || e.metaKey) && e.key === 'y'){ e.preventDefault(); CTD.redo(); return true; }
    if((e.ctrlKey || e.metaKey) && e.key === 's'){ e.preventDefault(); this.layoutsModal(); return true; }
    if(e.key === ' ' && CTR.active){ e.preventDefault(); CTR.toggle(); return true; }
    if(e.key === 'ArrowRight' && CTR.active){ e.preventDefault(); CTR.step(); return true; }
    if(e.key === 'ArrowLeft' && CTR.active){ e.preventDefault(); CTR.stepBack(); return true; }
    return false;
  },
};

CTT.STYLE_NAMES = STYLE_NAMES;
CTT.TOOL_GROUPS = TOOL_GROUPS;
window.CTT = CTT;
})();
