'use strict';
/* CTD — TradingView-style drawing layer on a dedicated canvas above the chart.
   Placement supports BOTH 2-click and click-drag (>6px) with a live crosshair
   preview; chart panning is suspended during any drawing gesture and restored on
   mouseup. Hover highlight, 6px draggable anchor handles, a floating mini-toolbar
   (color / width / lock / delete), Esc-cancel, magnet snapping, stay-in-drawing-mode,
   per-symbol localStorage persistence, JSON export/import and Object-Tree sync.
   All coordinates come from LWC's timeToCoordinate/priceToCoordinate. */
(function(){
/* icon = key into the monochrome SVG set (window.CHART_ICONS) — no glyph strings */
const TOOLS = [
  { id:'cross',   name:'Crosshair',   icon:'crosshair', clicks:0, hint:'Default pointer — pan / select' },
  { id:'cursor',  name:'Cursor',      icon:'cursor',  clicks:0, hint:'Pan / select' },
  { id:'trend',   name:'Trend Line',  icon:'trendline', clicks:2, hint:'Two clicks or drag — Alt+T' },
  { id:'ray',     name:'Ray',         icon:'ray',     clicks:2, hint:'Extends to the right' },
  { id:'extline', name:'Extended Line',icon:'extline', clicks:2, hint:'Extends both ways' },
  { id:'hline',   name:'Horizontal Line',  icon:'hline',   clicks:1, hint:'Click a price — Alt+H' },
  { id:'vline',   name:'Vertical Line',    icon:'vline',   clicks:1, hint:'Click a time — Alt+V' },
  { id:'channel', name:'Parallel Channel', icon:'channel', clicks:3, hint:'Trend line, then channel width' },
  { id:'fib',     name:'Fib Retracement', icon:'fib', clicks:2, hint:'Swing low to high — Alt+F', levels:[0,0.236,0.382,0.5,0.618,0.786,1] },
  { id:'fibext',  name:'Fib Extension', icon:'fib', clicks:2, hint:'Extensions 1.272 / 1.618 / 2.618', levels:[0,1,1.272,1.618,2.618] },
  { id:'rect',    name:'Rectangle / Zone', icon:'rect', clicks:2, hint:'Zone box with label' },
  { id:'brush',   name:'Brush',       icon:'brush',   clicks:0, hint:'Draw freehand' },
  { id:'long',    name:'Long Position (R:R)', icon:'longPos', clicks:1, hint:'Entry / SL / TP handles (R:R)' },
  { id:'short',   name:'Short Position (R:R)', icon:'shortPos', clicks:1, hint:'Entry / SL / TP handles (R:R)' },
  { id:'ruler',   name:'Measure Ruler',     icon:'measure', clicks:2, hint:'Shift+Drag — price delta, %, bars' },
  { id:'text',    name:'Text / Callout', icon:'text',    clicks:1, hint:'Click to place, type text' },
];

let seq = 1;
const IC = (n, s) => (window.CHART_ICONS && CHART_ICONS[n]) ? CHART_ICONS[n](s || 14) : '';
const SWATCHES = ['#2962ff','#089981','#f23645','#f5a524','#8f6bff','#d1d4dc'];

const CTD = {
  chart: null, mainSeries: null, cv: null, ctx: null, wrap: null,
  tool: 'cross', magnet: 'off', stayMode: false, locked: false, hidden: false,
  drawings: [], placing: null, hover: null, selected: null, dragging: null,
  undoStack: [], redoStack: [], listeners: [],
  _mouse: null, _dragPlace: null, _panSuspended: false,
  SYMBOL_KEY: () => 'ah-drawings:' + CTE.sym,

  tools(){ return TOOLS; },
  on(fn){ this.listeners.push(fn); },
  emit(){ this.listeners.forEach(fn => { try{ fn(); }catch(e){} }); },

  bind(chart, mainSeries, wrap, cv){
    this.chart = chart; this.mainSeries = mainSeries; this.wrap = wrap; this.cv = cv;
    this.ctx = cv.getContext('2d');
    this.selected = null; this.placing = null; this.hover = null; this.dragging = null;
    this._miniSig = ''; this._dropMini();
    this.load();
    this._bindEvents();
    if(window.ResizeObserver && wrap && !wrap._dwRO){ wrap._dwRO = true; new ResizeObserver(()=>this.paint()).observe(wrap); }
  },

  /* ---------- coordinate helpers (LWC-driven, clamped to real bars) ---------- */
  _coordOf(pt){
    // returns {x,y} for a stored point {t, price}
    let x = null, y = null;
    try{ x = this.chart.timeScale().timeToCoordinate(pt.t); }catch(e){}
    try{ y = this.mainSeries.priceToCoordinate(pt.price); }catch(e){}
    return (x != null && y != null) ? { x, y } : null;
  },
  _snapT(t){
    // snap a time to the nearest REAL bar — snapped bars always have a valid
    // coordinate, so drawings placed in the right margin never vanish
    const nb = (window.CTE && CTE.nearestBar) ? CTE.nearestBar(t) : null;
    return nb ? nb.t : t;
  },
  _snapPrice(price, t){
    if(this.magnet === 'off') return price;
    const b = (window.CTE && CTE.nearestBar) ? CTE.nearestBar(t) : null;
    if(!b) return price;
    const cands = [b.o, b.h, b.l, b.c];
    let best = price, bd = Infinity;
    for(const c of cands){ const d = Math.abs(c - price); if(d < bd){ bd = d; best = c; } }
    if(this.magnet === 'strong'){
      const tol = (b.h - b.l) * 0.25 || price * 0.002;
      return bd <= tol ? best : price;
    }
    return best;
  },
  _pointFromEvent(e){
    const r = this.cv.getBoundingClientRect();
    const px = e.clientX - r.left, py = e.clientY - r.top;
    let t = null;
    try{ t = this.chart.timeScale().coordinateToTime(px); }catch(err){}
    if(t == null || !isFinite(t)){
      // off-range: extrapolate the bar index from spacing, then CLAMP to real bars
      const bars = CTE.bars;
      if(bars.length){
        const c1 = this.chart.timeScale().timeToCoordinate(bars[0].t);
        const c2 = this.chart.timeScale().timeToCoordinate(bars[bars.length-1].t);
        if(c1 != null && c2 != null && c2 !== c1){
          const perBar = (c2 - c1) / (bars.length - 1);
          const idx = Math.max(0, Math.min(bars.length - 1, Math.round((px - c1) / perBar)));
          t = bars[idx].t;
        } else t = bars[bars.length - 1].t;
      } else t = Math.floor(Date.now() / 1000);
    }
    let price = null;
    try{ price = this.mainSeries.coordinateToPrice(py); }catch(err){}
    if(price == null || !isFinite(price)) price = this._lastPrice || 0;
    this._lastPrice = price;
    return { t: this._snapT(t), price: this._snapPrice(price, t), px, py };
  },

  /* ---------- pan suspension (drawing / dragging gestures never pan the chart) ---------- */
  _suspendPan(){
    if(!this.chart || this._panSuspended) return;
    this._panSuspended = true;
    try{ this.chart.applyOptions({ handleScroll: { pressedMouseMove: false }, handleScale: false }); }catch(e){}
  },
  _restorePan(){
    this._panSuspended = false;
    if(window.CHC && CHC.applyToolMode) CHC.applyToolMode();   // re-derive from the active tool
  },

  /* ---------- persistence ---------- */
  load(){
    try{ this.drawings = JSON.parse(localStorage.getItem(this.SYMBOL_KEY()) || '[]'); }catch(e){ this.drawings = []; }
    this.undoStack = []; this.redoStack = [];
  },
  save(){
    try{ localStorage.setItem(this.SYMBOL_KEY(), JSON.stringify(this.drawings)); }catch(e){}
    this.emit();
  },
  exportJSON(){ return JSON.stringify({ symbol: CTE.sym, drawings: this.drawings }, null, 2); },
  importJSON(text){
    try{
      const d = JSON.parse(text);
      if(Array.isArray(d.drawings)){ this._pushUndo(); this.drawings = d.drawings; this.save(); this.paint(); toast('ok','Drawings imported', d.drawings.length + ' objects'); }
    }catch(e){ toast('err','Import failed', e.message); }
  },

  _pushUndo(){ this.undoStack.push(JSON.stringify(this.drawings)); if(this.undoStack.length > 60) this.undoStack.shift(); this.redoStack = []; },
  undo(){ if(!this.undoStack.length) return; this.redoStack.push(JSON.stringify(this.drawings)); this.drawings = JSON.parse(this.undoStack.pop()); this.selected = null; this.save(); this.paint(); },
  redo(){ if(!this.redoStack.length) return; this.undoStack.push(JSON.stringify(this.drawings)); this.drawings = JSON.parse(this.redoStack.pop()); this.selected = null; this.save(); this.paint(); },

  /* ---------- tool / state actions ---------- */
  setTool(id){ this.tool = id; this.placing = null; this._dragPlace = null; this._restorePan(); this.paint(); this.emit(); },
  setMagnet(m){ this.magnet = m; },
  /* Esc — cancel any in-progress drawing, drop the selection, back to Crosshair */
  cancel(){
    this.placing = null; this._dragPlace = null; this.selected = null;
    this.setTool('cross');
    this.paint(); this.emit();
  },
  deleteSelected(){ if(!this.selected) return; this._pushUndo(); this.drawings = this.drawings.filter(d => d !== this.selected); this.selected = null; this.save(); this.paint(); },
  clearAll(){ if(!this.drawings.length) return; this._pushUndo(); this.drawings = []; this.selected = null; this.save(); this.paint(); },
  toggleLock(){ this.locked = !this.locked; return this.locked; },
  toggleHide(){ this.hidden = !this.hidden; this.paint(); return this.hidden; },

  /* ---------- geometry ---------- */
  _handles(d){
    const pts = d.points.map((p,i) => ({ ...p, i }));
    if(d.tool === 'long' || d.tool === 'short'){
      const [p0, sl, tp] = d.points;
      pts.push({ t: p0.t, price: sl.price, i: 'sl' }, { t: p0.t, price: tp.price, i: 'tp' });
    }
    return pts;
  },
  _handleXY(d, h, pts){
    /* on-screen position of a handle — long/short SL/TP knobs sit at the midline (+70px),
       matching the painter */
    const c = this._coordOf(h);
    if(!c) return null;
    if((d.tool === 'long' || d.tool === 'short') && (h.i === 'sl' || h.i === 'tp')) return { x: c.x + 70, y: c.y };
    return c;
  },
  _hit(e){
    const r = this.cv.getBoundingClientRect();
    const mx = e.clientX - r.left, my = e.clientY - r.top;
    // handles first (selectable even when the drawing is locked → still shows settings)
    for(let di = this.drawings.length - 1; di >= 0; di--){
      const d = this.drawings[di];
      if(d.hidden2) continue;
      for(const h of this._handles(d)){
        const c = this._handleXY(d, h);
        if(c && Math.hypot(c.x - mx, c.y - my) < 10) return { d, handle: h.i };
      }
    }
    // then bodies (distance to segments / boxes)
    for(let di = this.drawings.length - 1; di >= 0; di--){
      const d = this.drawings[di];
      if(d.hidden2) continue;
      const pts = d.points.map(p => this._coordOf(p));
      if(pts.some(p => !p)) continue;
      let hit = false;
      if(d.tool === 'hline') hit = Math.abs(pts[0].y - my) < 6;
      else if(d.tool === 'vline') hit = Math.abs(pts[0].x - mx) < 6;
      else if(d.tool === 'rect' || d.tool === 'long' || d.tool === 'short'){
        const x1 = Math.min(pts[0].x, pts[1] ? pts[1].x : pts[0].x + 140), x2 = Math.max(pts[0].x, pts[1] ? pts[1].x : pts[0].x + 140);
        const y1 = Math.min(pts[0].y, pts[1] ? pts[1].y : pts[0].y), y2 = Math.max(pts[0].y, pts[1] ? pts[1].y : pts[0].y);
        hit = mx >= x1 && mx <= x2 && my >= y1 && my <= y2;
      }
      else if(d.tool === 'text') hit = Math.hypot(pts[0].x - mx, pts[0].y - my) < 24;
      else {
        for(let k = 0; k < pts.length - 1; k++) if(this._distToSeg(mx,my,pts[k],pts[k+1]) < 7) hit = true;
        if(d.tool === 'fib' || d.tool === 'fibext'){
          const hi = Math.max(pts[0].y, pts[1].y), lo = Math.min(pts[0].y, pts[1].y);
          hit = hit || (my >= lo && my <= hi && mx >= Math.min(pts[0].x, pts[1].x) - 4 && mx <= Math.max(pts[0].x, pts[1].x) + 4);
        }
      }
      if(hit) return { d, handle: null };
    }
    return null;
  },
  _distToSeg(px,py,a,b){
    const dx = b.x-a.x, dy = b.y-a.y;
    const l2 = dx*dx + dy*dy || 1;
    let t = ((px-a.x)*dx + (py-a.y)*dy) / l2;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(a.x + t*dx - px, a.y + t*dy - py);
  },

  /* ---------- interaction (mousedown runs in CAPTURE phase so a drawing gesture
     suspends panning BEFORE Lightweight Charts starts its own drag) ---------- */
  _bindEvents(){
    // the overlay canvases are pointer-events:none — LWC's canvas owns the mouse;
    // drawing interactions bind to the wrap so both stacks stay in sync
    const cv = this.wrap;
    cv.addEventListener('mousedown', e => {
      if(e.button !== 0) return;
      /* Shift+Drag = instant Measure Ruler, whatever tool is active */
      if(e.shiftKey && (this.tool === 'cross' || this.tool === 'cursor') && !this.locked && CTE.bars.length){
        const pt = this._pointFromEvent(e);
        this.placing = { tool:'ruler', points:[{ t: pt.t, price: pt.price }] };
        this._dragPlace = { x: e.clientX, y: e.clientY, moved:false };
        this._suspendPan();
        return;
      }
      if(this.tool === 'cursor' || this.tool === 'cross'){
        const hit = this._hit(e);
        this.selected = hit ? hit.d : null;
        if(hit && !this.locked && !hit.d.locked){
          this.dragging = { hit, start: this._pointFromEvent(e), orig: JSON.parse(JSON.stringify(this.drawings.find(d=>d===hit.d))) };
          this._suspendPan();
        }
        this.paint(); this.emit();
        return;
      }
      if(this.locked) return;
      const def = TOOLS.find(t => t.id === this.tool);
      const pt = this._pointFromEvent(e);
      if(def.id === 'brush'){ this._brushing = { tool:'brush', points: [{ t: pt.t, price: pt.price }] }; this._suspendPan(); return; }
      if(def.clicks === 0) return;
      if(!this.placing){
        this.placing = { tool: this.tool, points: [{ t: pt.t, price: pt.price }] };
        if(def.clicks === 1){ this._commit(def); }               // one-shot tools commit instantly
        else { this._dragPlace = { x: e.clientX, y: e.clientY, moved:false }; this._suspendPan(); }
      } else {
        this.placing.points.push({ t: pt.t, price: pt.price });  // click N of a multi-click tool
        if(this.placing.points.length >= def.clicks) this._commit(def);
      }
      this.paint();
    }, true);                                                    // capture — beat LWC's pan start
    cv.addEventListener('mousemove', e => {
      if(!CTE.bars.length) return;
      this._mouse = this._pointFromEvent(e);                     // live preview tracks the crosshair
      if(this._dragPlace){
        const dx = e.clientX - this._dragPlace.x, dy = e.clientY - this._dragPlace.y;
        if(Math.hypot(dx, dy) > 6) this._dragPlace.moved = true;  // drag placement armed beyond 6px
      }
      if(this._brushing){
        const pt = this._mouse;
        const pts = this._brushing.points;
        const lastP = pts[pts.length - 1];
        if(!lastP || lastP.t !== pt.t || Math.abs(lastP.price - pt.price) > 1e-9) pts.push({ t: pt.t, price: pt.price });
        this.paint();
        return;
      }
      if(this.dragging && this.dragging.hit){
        const d = this.drawings.find(x => x === this.dragging.hit.d);
        if(d){
          const pt = this._pointFromEvent(e);
          if(this.dragging.hit.handle != null){
            const h = this.dragging.hit.handle;
            if(h === 'sl' || h === 'tp'){ d.points[h === 'sl' ? 1 : 2].price = pt.price; }
            else if(h === 0 || h === 1 || h === 2){ d.points[h] = { t: pt.t, price: pt.price }; }
          } else {
            // move whole drawing
            const orig = this.dragging.orig;
            const dt = pt.t - this.dragging.start.t, dp = pt.price - this.dragging.start.price;
            d.points = orig.points.map(p => ({ t: p.t + dt, price: p.price + dp }));
          }
          this.save(); this.paint();
        }
        return;
      }
      this.hover = this._hit(e);
      this.paint();
    });
    window.addEventListener('mouseup', e => {
      const wasDrag = this.dragging;
      this.dragging = null;
      this._restorePan();
      if(this._brushing){
        const pts = this._brushing.points;
        this._brushing = null;
        if(pts.length >= 2){ this._finish(TOOLS.find(t=>t.id==='brush'), pts); if(!this.stayMode) this.setTool('cross'); }
        this.paint();
      }
      if(this.placing && this._dragPlace && this._dragPlace.moved){
        // drag placement — release commits Anchor B
        const def = TOOLS.find(t => t.id === this.placing.tool);
        if(def && def.clicks === 2 && this.placing.points.length === 1){
          const pt = this._pointFromEvent(e);
          this.placing.points.push({ t: pt.t, price: pt.price });
          this._commit(def);
        }
      } else if(this.placing && this._dragPlace && !this._dragPlace.moved && this.placing.tool === 'ruler'){
        this.placing = null;            // Shift+click without a drag — no measure
      }
      this._dragPlace = null;
      if(wasDrag) this.paint();
    });
    cv.addEventListener('dblclick', e => {
      const hit = this._hit(e);
      if(hit){ this.selected = hit.d; this.emit(); if(window.CTT) CTT.drawingSettings(hit.d); }
    });
    // right-click opens the chart context menu (drawing-aware)
    cv.addEventListener('contextmenu', e => {
      if(this.locked) return;
      e.preventDefault();
      const hit = this._hit(e);
      this.selected = hit ? hit.d : null;
      this.emit();
      if(window.CTT) CTT.chartContextMenu(e, hit ? hit.d : null);
    });
  },

  /* commit a completed placement (click-path or drag-path) */
  _commit(def){
    const pts = this.placing.points;
    this.placing = null;
    this._dragPlace = null;
    this._finish(def, pts);
    if(!this.stayMode) this.tool = 'cross';                       // auto-revert to Crosshair
    this._restorePan();
    this.paint(); this.emit();
    if(window.CHC) CHC.applyToolMode();
    this._syncRailActive();                                       // rail highlight follows the revert (no full re-render)
  },

  /* keep exactly ONE active tool button in the rail — called outside the render
     cycle so placement commits stay cheap and never reboot the chart */
  _syncRailActive(){
    try{
      document.querySelectorAll('.tv-rail [data-x="ch-tool"], .tv-rail [data-x="ch-toolgrp"]').forEach(b => b.classList.remove('active'));
      let g = null;
      for(const grp of (window.CTT && CTT.TOOL_GROUPS || [])) if(grp.tools.includes(this.tool)){ g = grp; break; }
      const btn = g ? document.querySelector('.tv-rail [data-x="ch-toolgrp"][data-g="' + g.id + '"]')
                    : document.querySelector('.tv-rail [data-x="ch-tool"]');
      if(btn) btn.classList.add('active');
    }catch(e){}
  },

  _finish(def, points){
    this._pushUndo();
    let d;
    if(def.id === 'long' || def.id === 'short'){
      const entry = points[0].price;
      const span = Math.max(Math.abs(entry) * 0.004, 1);
      const sl = def.id === 'long' ? entry - span*2 : entry + span*2;
      const tp = def.id === 'long' ? entry + span*3 : entry - span*3;
      d = { id:'dw'+(seq++), tool:def.id, points:[ points[0], {t:points[0].t, price:sl}, {t:points[0].t, price:tp} ],
        style:{ color: def.id === 'long' ? '#1fc98e' : '#f0525f', fill:'rgba(41,98,255,.10)', opacity:.35, label:'' } };
    } else {
      d = { id:'dw'+(seq++), tool:def.id, points: points.map(p=>({...p})), style:{ color:'#2962ff', width:1.6, fill:'rgba(41,98,255,.10)', opacity:.5, label:'' }, text:'' };
    }
    this.drawings.push(d);
    this.selected = d;
    this.save();
    if(def.id === 'text' && window.CTT) CTT.drawingSettings(d);   // type the note right away
    return d;
  },

  rr(d){
    if(d.tool !== 'long' && d.tool !== 'short') return null;
    const [e, sl, tp] = d.points;
    const risk = Math.abs(e.price - sl.price), reward = Math.abs(tp.price - e.price);
    return { rr: risk ? (reward / risk) : 0, risk, reward,
      riskPct: e.price ? (risk / e.price * 100) : 0, rewardPct: e.price ? (reward / e.price * 100) : 0,
      ticks: { risk: risk / 0.05, reward: reward / 0.05 } };
  },

  /* ---------- floating mini-toolbar (selection: color · width · lock · delete) ---------- */
  _dropMini(){ const el = document.getElementById('dwmini'); if(el) el.remove(); this._miniSig = ''; },
  syncMiniToolbar(){
    if(!this.wrap) return;
    const d = this.selected;
    if(!d || !this.drawings.includes(d)){ this._dropMini(); return; }
    const sig = d.id + ':' + (d.style.color||'') + ':' + (d.style.width||1.6) + ':' + (d.locked ? 1 : 0);
    let el = document.getElementById('dwmini');
    if(sig === this._miniSig && el) return;
    this._miniSig = sig;
    if(!el){
      el = document.createElement('div');
      el.id = 'dwmini'; el.className = 'dw-mini';
      this.wrap.appendChild(el);
    }
    const ic = IC('lock', 13), icDel = IC('trash', 13);
    el.innerHTML =
      '<span class="dwm-t">' + esc((TOOLS.find(t => t.id === d.tool) || {name:d.tool}).name) + '</span>' +
      '<span class="dwm-sep"></span>' +
      SWATCHES.map(c => '<button class="dwm-sw' + ((d.style.color||'') === c ? ' sel' : '') + '" data-c="' + c + '" style="background:' + c + '" title="' + c + '"></button>').join('') +
      '<span class="dwm-sep"></span>' +
      [1,2,3].map(w => '<button class="dwm-w' + (Math.round(d.style.width||1.6) === w ? ' sel' : '') + '" data-w="' + w + '" title="' + w + 'px stroke"><i style="height:' + w + 'px"></i></button>').join('') +
      '<span class="dwm-sep"></span>' +
      '<button class="dwm-b' + (d.locked ? ' sel' : '') + '" data-a="lock" title="Lock / unlock">' + ic + '</button>' +
      '<button class="dwm-b" data-a="del" title="Delete — Del">' + icDel + '</button>';
    el.querySelectorAll('[data-c]').forEach(b => b.onclick = () => { d.style.color = b.getAttribute('data-c'); this.save(); this.paint(); });
    el.querySelectorAll('[data-w]').forEach(b => b.onclick = () => { d.style.width = +b.getAttribute('data-w'); this.save(); this.paint(); });
    el.querySelector('[data-a="lock"]').onclick = () => { d.locked = !d.locked; this.save(); this.paint(); };
    el.querySelector('[data-a="del"]').onclick = () => { this.deleteSelected(); };
  },

  /* ---------- painter ---------- */
  paint(){
    const cv = this.cv, ctx = this.ctx;
    if(!cv || !ctx || !this.chart) return;
    const W = this.wrap.clientWidth, H = this.wrap.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    if(cv.width !== Math.round(W*dpr) || cv.height !== Math.round(H*dpr)){
      cv.width = Math.round(W*dpr); cv.height = Math.round(H*dpr);
      cv.style.width = W+'px'; cv.style.height = H+'px';
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    if(this.hidden) { this._paintPlacing(ctx); this._cursorFor(); return; }
    const C = getComputedStyle(document.documentElement);
    for(const d of this.drawings){
      if(d.hidden2) continue;
      this._paintOne(ctx, d, d === this.selected, C, this.hover && this.hover.d === d);
    }
    this._paintPlacing(ctx);
    this._cursorFor();
  },
  _cursorFor(){
    // the overlay canvas is pointer-events:none — the cursor must land on the wrap
    if(!this.wrap) return;
    if(this.dragging){ this.wrap.style.cursor = 'move'; return; }
    if(this.hover && (this.tool === 'cursor' || this.tool === 'cross')){
      this.wrap.style.cursor = this.hover.handle != null ? 'pointer' : 'move'; return;
    }
    if(this.tool !== 'cursor' && this.tool !== 'cross'){ this.wrap.style.cursor = 'crosshair'; return; }
    this.wrap.style.cursor = 'default';
  },
  _paintPlacing(ctx){
    if(!this.placing) return;
    const def = TOOLS.find(t => t.id === this.placing.tool);
    const pts = this.placing.points.map(p => this._coordOf(p)).filter(Boolean);
    // live preview: the committed points + a dashed leg tracking the mouse crosshair
    const m = this._mouse ? this._coordOf({ t: this._mouse.t, price: this._mouse.price }) : null;
    ctx.strokeStyle = 'rgba(41,98,255,.8)'; ctx.setLineDash([4,3]); ctx.lineWidth = 1.4;
    if(pts.length){
      ctx.beginPath(); pts.forEach((p,i)=> i ? ctx.lineTo(p.x,p.y) : ctx.moveTo(p.x,p.y));
      if(m && pts.length < def.clicks) ctx.lineTo(m.x, m.y);
      ctx.stroke();
      // preview anchor dot at the crosshair
      if(m && pts.length < def.clicks){
        ctx.setLineDash([]);
        ctx.beginPath(); ctx.arc(m.x, m.y, 3, 0, Math.PI*2);
        ctx.fillStyle = 'rgba(41,98,255,.9)'; ctx.fill();
        ctx.setLineDash([4,3]);
      }
    }
    ctx.setLineDash([]);
  },
  _paintOne(ctx, d, selected, C, hovered){
    const pts = d.points.map(p => this._coordOf(p));
    if(pts.some(p => !p)) return;
    const st = d.style || {};
    const col = st.color || '#2962ff';
    ctx.strokeStyle = col; ctx.fillStyle = col;
    ctx.lineWidth = (st.width || 1.6) + (hovered && !selected ? 1.1 : 0);
    ctx.save();
    if(hovered || selected){ ctx.shadowColor = col; ctx.shadowBlur = 6; }   // highlight glow
    // 6px circular anchor handles (draggable)
    const drawHandle = (p) => { ctx.save(); ctx.fillStyle = (window.TVC && TVC.bg) || '#131722'; ctx.strokeStyle = col; ctx.lineWidth = 1.8;
      ctx.beginPath(); ctx.arc(p.x, p.y, 6, 0, Math.PI*2); ctx.fill(); ctx.stroke(); ctx.restore(); };
    const seg = (a, b, extR, extL) => {
      let x1 = a.x, y1 = a.y, x2 = b.x, y2 = b.y;
      if(extR || extL){
        const dx = b.x - a.x, dy = b.y - a.y;
        const W = this.wrap.clientWidth;
        const k = dx ? (W * 2) / dx : 10000;
        if(extR){ x2 = a.x + dx * k; y2 = a.y + dy * k; }
        if(extL){ x1 = b.x - dx * k; y1 = b.y - dy * k; }
      }
      ctx.beginPath(); ctx.moveTo(x1,y1); ctx.lineTo(x2,y2); ctx.stroke();
    };
    if(d.tool === 'trend') seg(pts[0], pts[1]);
    else if(d.tool === 'ray') seg(pts[0], pts[1], true);
    else if(d.tool === 'extline') seg(pts[0], pts[1], true, true);
    else if(d.tool === 'hline'){
      ctx.beginPath(); ctx.moveTo(0, pts[0].y); ctx.lineTo(this.wrap.clientWidth, pts[0].y); ctx.stroke();
      ctx.font = '10px ' + C.getPropertyValue('--mono');
      const label = d.style.label || fmtPx(d.points[0].price);
      ctx.fillStyle = col;
      ctx.fillRect(this.wrap.clientWidth - 74, pts[0].y - 9, 70, 16);
      ctx.fillStyle = '#fff'; ctx.fillText(String(label).slice(0,12), this.wrap.clientWidth - 70, pts[0].y + 3);
    }
    else if(d.tool === 'vline'){
      ctx.beginPath(); ctx.moveTo(pts[0].x, 0); ctx.lineTo(pts[0].x, this.wrap.clientHeight); ctx.stroke();
    }
    else if(d.tool === 'channel'){
      seg(pts[0], pts[1]);
      // parallel line offset by the third point
      const off = pts[2].y - pts[1].y;
      ctx.globalAlpha = .85;
      ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y + off); ctx.lineTo(pts[1].x, pts[1].y + off); ctx.stroke();
      ctx.globalAlpha = st.opacity != null ? st.opacity : .5;
      ctx.beginPath(); ctx.moveTo(pts[0].x, pts[0].y); ctx.lineTo(pts[1].x, pts[1].y);
      ctx.lineTo(pts[1].x, pts[1].y + off); ctx.lineTo(pts[0].x, pts[0].y + off); ctx.closePath();
      ctx.fillStyle = st.fill || 'rgba(41,98,255,.10)'; ctx.fill(); ctx.globalAlpha = 1;
    }
    else if(d.tool === 'fib' || d.tool === 'fibext'){
      const lvls = (TOOLS.find(t=>t.id===d.tool).levels);
      const p0 = d.points[0], p1 = d.points[1];
      const x1 = Math.min(pts[0].x, pts[1].x), x2 = Math.max(pts[0].x, pts[1].x);
      ctx.font = '10px ' + C.getPropertyValue('--mono');
      for(const lv of lvls){
        const price = p1.price + (p0.price - p1.price) * lv;
        const y = this.mainSeries.priceToCoordinate(price);
        if(y == null) continue;
        ctx.globalAlpha = .8;
        seg({x:x1, y}, {x:x2, y});
        ctx.fillStyle = col;
        ctx.fillText(lv.toFixed(3) + '  ' + fmtPx(price, 1), x1 + 4, y - 3);
        ctx.globalAlpha = 1;
      }
      ctx.globalAlpha = .12; ctx.fillStyle = col;
      ctx.fillRect(x1, Math.min(pts[0].y, pts[1].y), x2-x1, Math.abs(pts[1].y - pts[0].y));
      ctx.globalAlpha = 1;
    }
    else if(d.tool === 'rect'){
      const x1 = Math.min(pts[0].x, pts[1].x), x2 = Math.max(pts[0].x, pts[1].x);
      const y1 = Math.min(pts[0].y, pts[1].y), y2 = Math.max(pts[0].y, pts[1].y);
      ctx.globalAlpha = st.opacity != null ? st.opacity : .35;
      ctx.fillStyle = st.fill || 'rgba(41,98,255,.10)';
      ctx.fillRect(x1, y1, x2-x1, y2-y1);
      ctx.globalAlpha = 1;
      ctx.strokeRect(x1, y1, x2-x1, y2-y1);
      if(st.label){ ctx.fillStyle = col; ctx.font = 'bold 10px sans-serif'; ctx.fillText(st.label, x1+4, y1+13); }
    }
    else if(d.tool === 'long' || d.tool === 'short'){
      const isLong = d.tool === 'long';
      const [e, sl, tp] = pts;
      // green TP zone above entry (long) / red risk zone below
      ctx.globalAlpha = .25;
      ctx.fillStyle = '#1fc98e';
      ctx.fillRect(e.x, Math.min(e.y, tp.y), 140, Math.abs(tp.y - e.y));
      ctx.fillStyle = '#f0525f';
      ctx.fillRect(e.x, Math.min(e.y, sl.y), 140, Math.abs(sl.y - e.y));
      ctx.globalAlpha = 1;
      ctx.strokeStyle = col;
      ctx.beginPath(); ctx.moveTo(e.x - 4, e.y); ctx.lineTo(e.x + 144, e.y); ctx.stroke();
      drawHandle(e); drawHandle({ x: e.x + 70, y: sl.y }); drawHandle({ x: e.x + 70, y: tp.y });
      const rr = this.rr(d);
      if(rr){
        ctx.fillStyle = col; ctx.font = 'bold 10px ' + C.getPropertyValue('--mono');
        ctx.fillText('R:R ' + rr.rr.toFixed(2) + '  ·  risk ' + rr.riskPct.toFixed(2) + '%  (' + Math.round(rr.ticks.risk) + 't)', e.x, (isLong ? Math.max(sl.y, e.y) + 14 : Math.min(sl.y, e.y) - 6));
        ctx.fillText('reward ' + rr.rewardPct.toFixed(2) + '%  (' + Math.round(rr.ticks.reward) + 't)', e.x, (isLong ? Math.min(tp.y, e.y) - 6 : Math.max(tp.y, e.y) + 14));
      }
    }
    else if(d.tool === 'ruler'){
      const [a, b] = pts;
      const dp = d.points[1].price - d.points[0].price;
      const pct = d.points[0].price ? dp / d.points[0].price * 100 : 0;
      const bars = CTE.bars;
      const i1 = bars.findIndex(x=>x.t === d.points[0].t), i2 = bars.findIndex(x=>x.t === d.points[1].t);
      const nBars = (i1 >= 0 && i2 >= 0) ? Math.abs(i2 - i1) : 0;
      const secs = Math.abs(d.points[1].t - d.points[0].t);
      const dur = secs > 172800 ? Math.round(secs/86400) + 'd' : Math.round(secs/3600) + 'h';
      ctx.setLineDash([4,3]);
      ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = dp >= 0 ? 'rgba(31,201,142,.9)' : 'rgba(240,82,95,.9)';
      const txt = (dp >= 0 ? '+' : '') + fmtPx(dp) + ' (' + pct.toFixed(2) + '%) · ' + nBars + ' bars · ' + dur;
      ctx.font = 'bold 10.5px ' + C.getPropertyValue('--mono');
      const w2 = ctx.measureText(txt).width + 12;
      ctx.fillRect((a.x+b.x)/2 - w2/2, (a.y+b.y)/2 - 11, w2, 20);
      ctx.fillStyle = dp >= 0 ? '#04150e' : '#fff';
      ctx.fillText(txt, (a.x+b.x)/2 - w2/2 + 6, (a.y+b.y)/2 + 3);
    }
    else if(d.tool === 'brush'){
      ctx.lineWidth = st.width || 2;
      ctx.beginPath();
      pts.forEach((p,i)=> i ? ctx.lineTo(p.x,p.y) : ctx.moveTo(p.x,p.y));
      ctx.stroke();
    }
    else if(d.tool === 'text'){
      ctx.font = '600 11.5px sans-serif';
      ctx.fillStyle = col;
      ctx.fillText(d.text || d.style.label || 'Note', pts[0].x + 6, pts[0].y - 6);
      ctx.beginPath(); ctx.arc(pts[0].x, pts[0].y, 3, 0, Math.PI*2); ctx.fill();
    }
    else if(d.tool === 'cross' || d.tool === 'cursor'){ /* passive tools */ }
    ctx.restore();
    if(selected){
      ctx.fillStyle = '#f5a524';
      for(const p of pts) { ctx.beginPath(); ctx.arc(p.x, p.y, 4, 0, Math.PI*2); ctx.fill(); }
    }
    if(selected && (d.tool !== 'long' && d.tool !== 'short')){
      for(const p of pts) drawHandle(p);
    }
  },
};

window.CTD = CTD;
})();
