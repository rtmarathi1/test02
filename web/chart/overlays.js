'use strict';
/* CTO — AlgoHub overlay layer: the 4 structural overlays (Volume Profile, FVG/iFVG,
   BOS/CHoCH, and the position/P&L layer) painted on a transparent canvas ABOVE the
   Lightweight Charts surface. Every pixel position comes from LWC's own coordinate
   APIs (timeToCoordinate / priceToCoordinate), so overlays track pan/zoom/resize
   perfectly with zero price-scale distortion. Trailing stops are REAL LWC series
   (created by CTP) — this layer only draws what a series can't express. */
(function(){
const CTO = {
  cv: null, chart: null, mainSeries: null, wrap: null,
  toggles: { vp:true, fvg:true, bos:true, pos:true, sweeps:false, vwap:false },
  fvgShowMitigated: true, vpOpacity: 0.32, bins: 30, compactMarkers: true,
  tradeMarkers: [], positionLines: [], markerApi: null, tradeMeta: [],

  /* engine overlay keys: vp/fvg/bos/trail/sweeps/vwap_bands/fib — 'pos' is chart-local,
     trail/vwap_bands/sweeps are cheap so they are fetched when toggled on */
  overlayList(){
    const on = [];
    if(this.toggles.vp) on.push('vp');
    if(this.toggles.fvg) on.push('fvg');
    if(this.toggles.bos) on.push('bos');
    if(this.toggles.sweeps) on.push('sweeps');
    if(this.toggles.vwap) on.push('vwap_bands');
    return [...on, 'trail', 'fib'];
  },

  /* categorized overlay catalogue for the dropdown + object tree */
  catalog(){ return [
    { group:'Structure & Liquidity', items:[
      { key:'bos', label:'BOS / CHoCH', title:'Market structure breaks', toggle:'bos' },
      { key:'fvg', label:'FVG / iFVG', title:'Fair Value Gaps + inverse FVG (mitigated shown when enabled)', toggle:'fvg' },
      { key:'sweeps', label:'Liquidity Sweeps', title:'Stop-run wicks through prior swing highs/lows', toggle:'sweeps' },
    ]},
    { group:'Volume & Value', items:[
      { key:'vp', label:'Volume Profile (POC/VAH/VAL)', title:'Right-side volume histogram + value area', toggle:'vp' },
      { key:'vwap', label:'Session VWAP + SD bands', title:'±1σ / ±2σ volume-weighted bands', toggle:'vwap' },
    ]},
    { group:'Risk & Execution', items:[
      { key:'pos', label:'Trades & P&L', title:'Entry/exit markers, P&L connectors, position/SL/TP lines', toggle:'pos' },
      { key:'trail', label:'Trailing Stops (ATR/Chandelier/PSAR)', title:'Add via fx → Trailing Stops — real engine series', toggle:null },
    ]},
  ]; },

  bind(chart, mainSeries, wrap, cv){
    this.chart = chart; this.mainSeries = mainSeries; this.wrap = wrap; this.cv = cv;
    if(chart.timeScale().subscribeVisibleTimeRangeChange && !this._sub){
      this._sub = true;
      chart.timeScale().subscribeVisibleTimeRangeChange(()=>this.paint());
      chart.subscribeCrosshairMove(()=>{ /* crosshair repaint handled by legend */ });
    }
    if(window.ResizeObserver && wrap && !wrap._ovlRO){
      wrap._ovlRO = true;
      new ResizeObserver(()=>this.paint()).observe(wrap);
    }
    this.markerApi = LightweightCharts.createSeriesMarkers(mainSeries, []);
  },

  togglesList(){ return [
    { key:'vp',  label:'Vol Profile', title:'Volume Profile — POC / VAH / VAL' },
    { key:'fvg', label:'FVG / iFVG',  title:'Fair Value Gaps + inverse FVG zones' },
    { key:'bos', label:'BOS / CHoCH', title:'Market structure breaks' },
    { key:'pos', label:'Trades & P&L',title:'Trade markers, position lines, live P&L' },
  ]; },

  /* ---------- trade markers + position lines (live algo visualization) ---------- */
  setTrades(trades, positions, slInfo){
    // trades: [{t, side, price, kind:'entry'|'exit', pnl?}] · positions: [{side, avg, qty, pnl}] · slInfo {sl, tp}
    const markers = [];
    this.tradeMeta = [];
    for(const tr of (trades||[])){
      markers.push({
        time: Math.floor(tr.t), position: (tr.side === 'BUY' || tr.side === 'LONG') ? 'belowBar' : 'aboveBar',
        color: (tr.side === 'BUY' || tr.side === 'LONG') ? '#1fc98e' : '#f0525f',
        shape: (tr.side === 'BUY' || tr.side === 'LONG') ? 'arrowUp' : 'arrowDown',
        text: (tr.kind === 'entry' ? 'Entry' : 'Exit') + (tr.regime ? ' · ' + tr.regime : '') + (tr.pnl != null ? ' ' + (tr.pnl >= 0 ? '+' : '') + tr.pnl.toFixed(0) : ''),
      });
      this.tradeMeta.push(tr);
    }
    try{ this.markerApi.setMarkers(markers); }catch(e){}
    this.clearPositionLines();
    for(const p of (positions||[])){
      this._priceLine(p.avg, '#2962ff', 'Entry ' + fmtPx(p.avg), 'left', [4,3]);
      if(slInfo && slInfo.sl) this._priceLine(slInfo.sl, '#f0525f', 'SL-M ' + fmtPx(slInfo.sl), 'left');
      if(slInfo && slInfo.tp) this._priceLine(slInfo.tp, '#1fc98e', 'TP ' + fmtPx(slInfo.tp), 'left');
    }
    this.positions = positions || []; this.slInfo = slInfo || null;
    this.paint();
  },
  _priceLine(price, color, title, labelPos, dash){
    try{
      const pl = this.mainSeries.createPriceLine({ price, color, lineWidth:1, lineStyle: dash? LightweightCharts.LineStyle.Dashed : LightweightCharts.LineStyle.Solid,
        axisLabelVisible:true, title });
      this.positionLines.push(pl);
    }catch(e){}
  },
  clearPositionLines(){
    for(const pl of (this.positionLines||[])){ try{ this.mainSeries.removePriceLine(pl); }catch(e){} }
    this.positionLines = [];
  },

  /* ---------- the painter ---------- */
  paint(){
    const cv = this.cv; if(!cv || !this.chart || !CTE.bars.length) return;
    const wrap = this.wrap;
    const W = wrap.clientWidth, H = wrap.clientHeight;
    const dpr = window.devicePixelRatio || 1;
    if(cv.width !== Math.round(W*dpr) || cv.height !== Math.round(H*dpr)){
      cv.width = Math.round(W*dpr); cv.height = Math.round(H*dpr);
      cv.style.width = W+'px'; cv.style.height = H+'px';
    }
    const ctx = cv.getContext('2d');
    ctx.clearRect(0, 0, W, H);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this._labelBoxes = [];   // collision window is per-paint, not per-session
    const ts = this.chart.timeScale();
    const S = this.mainSeries;
    /* the canvas covers the WHOLE wrap including the price scales — overlay graphics
       must stay inside the trading pane, so compute the pane's real right edge */
    const scaleW = (id) => { try{ const s = this.chart.priceScale(id); return s && s.options && s.options.visible === false ? 0 : (s ? s.width() : 0); }catch(e){ return 0; } };
    const paneW = Math.max(60, W - scaleW('right') - scaleW('left'));
    /* X(): null for null coordinates AND for anything outside the pane — off-screen
       bars used to clamp onto the left edge (x=0) and stack into a vertical wall of
       BUY/SELL/BOS/CHoCH/FVG labels. Returning null here SKIPS them everywhere. */
    const X = t => {
      if(t == null || !isFinite(t)) return null;
      let c = null; try{ c = ts.timeToCoordinate(t); }catch(e){ return null; }
      if(c == null || !isFinite(c) || c < 0 || c > paneW) return null;
      return c;
    };
    const Y = p => { try { const c = S.priceToCoordinate(p); return (c == null || !isFinite(c) || c < 0 || c > H) ? null : c; } catch(e){ return null; } };
    /* label collision filter: a label is skipped when an already-drawn label overlaps
       it horizontally AND vertically — zoomed-out BOS/CHoCH/trade badges never stack */
    const labelFree = (x, y, w, h) => {
      for(const b of this._labelBoxes){
        if(x < b.x + b.w + 4 && x + w + 4 > b.x && y < b.y + b.h + 2 && y + h + 2 > b.y) return false;
      }
      this._labelBoxes.push({ x, y, w, h });
      return true;
    };

    const pack = CTE.pack && CTE.pack.overlays || {};

    // ---- FVG / iFVG shaded zones (clamped to the pane — never bleed under the price scale)
    if(this.toggles.fvg && Array.isArray(pack.fvg)){
      const maxSpan = 40;
      for(const g of pack.fvg){
        if(g.invalidated && !this.fvgShowMitigated) continue;
        const startIdx = Math.max(0, g.i - 2);
        const xStart = X(CTE.bars[startIdx] && CTE.bars[startIdx].t);
        const endIdx = Math.min(CTE.bars.length - 1, g.invalidatedAt || (g.i + maxSpan));
        const xEnd = X(CTE.bars[endIdx] ? CTE.bars[endIdx].t : CTE.bars[CTE.bars.length-1].t);
        const yT = Y(g.top), yB = Y(g.bot);
        if(yT == null || yB == null) continue;
        /* zone partially off-pane: clip the visible slice instead of dropping it —
           but a zone with NO visible slice (both edges off the same side) is skipped */
        const edgeT = xStart != null ? xStart : (xEnd != null ? 0 : null);
        const edgeR = xEnd != null ? xEnd : (xStart != null ? paneW : null);
        if(edgeT == null || edgeR == null || edgeR - edgeT < 1) continue;
        const w = Math.max(2, edgeR - edgeT);
        ctx.fillStyle = g.invalidated ? 'rgba(143,107,255,.10)' : (g.kind === 'bull' ? 'rgba(38,166,91,.13)' : 'rgba(240,83,105,.13)');
        ctx.fillRect(edgeT, Math.min(yT,yB), w, Math.abs(yB - yT));
        if(g.invalidated){
          ctx.strokeStyle = 'rgba(143,107,255,.55)'; ctx.setLineDash([3,3]); ctx.strokeRect(edgeT, Math.min(yT,yB), w, Math.abs(yB - yT)); ctx.setLineDash([]);
        }
        if(w > 36 && xStart != null){
          /* label only when the zone's START edge is on-screen — zones extending in from
             off-pane-left draw their rect (clipped) but NOT a label pinned at x≈3,
             which used to stack into a vertical wall at the left edge */
          const lx = edgeT + 3, ly = Math.min(yT,yB) + 11;
          ctx.fillStyle = g.invalidated ? 'rgba(143,107,255,.85)' : (g.kind === 'bull' ? 'rgba(38,166,91,.9)' : 'rgba(240,83,105,.9)');
          ctx.font = 'bold 9px sans-serif';
          if(labelFree(lx, ly - 9, 30, 12)) ctx.fillText(g.invalidated ? 'iFVG' : 'FVG', lx, ly);
        }
      }
    }

    // ---- Volume Profile: right-side histogram + POC/VAH/VAL (kept INSIDE the pane,
    //      clear of the price-scale tick labels)
    if(this.toggles.vp && pack.vp && pack.vp.vols){
      const vp = pack.vp, maxV = Math.max(...vp.vols) || 1;
      // histogram anchored at the pane's right edge (not the wrap edge — the scale lives there)
      const yHi = Y(vp.lo + vp.step * vp.bins), yLo = Y(vp.lo);
      if(yHi != null && yLo != null){
        const paneTop = Math.min(yHi, yLo), paneBot = Math.max(yHi, yLo);
        const bw = Math.min(90, paneW * 0.16);
        ctx.globalAlpha = this.vpOpacity != null ? this.vpOpacity : .32;
        for(let k = 0; k < vp.bins; k++){
          const y1 = Y(vp.lo + (k+1) * vp.step), y2 = Y(vp.lo + k * vp.step);
          if(y1 == null || y2 == null) continue;
          const w = (vp.vols[k] / maxV) * bw;
          ctx.fillStyle = '#6e7a94';
          ctx.fillRect(paneW - w, Math.min(y1,y2), w, Math.max(1, Math.abs(y2 - y1) - 1));
        }
        ctx.globalAlpha = 1;
        const vpTagYs = [];
        const line = (price, color, label) => {
          const y = Y(price); if(y == null) return;
          ctx.strokeStyle = color; ctx.setLineDash([6,4]); ctx.beginPath(); ctx.moveTo(0,y); ctx.lineTo(paneW,y); ctx.stroke(); ctx.setLineDash([]);
          // nudge the tag off the other tags and off the right-axis price labels
          let ty = y - 3;
          while(vpTagYs.some(oy => Math.abs(oy - ty) < 13)) ty += 13;
          vpTagYs.push(ty);
          ctx.fillStyle = color; ctx.font = '10px ' + getComputedStyle(document.documentElement).getPropertyValue('--mono');
          const txt = label + ' ' + fmtPx(price, 1);
          const tw = ctx.measureText(txt).width + 8;
          const tx = Math.max(4, paneW - bw - tw - 10);
          ctx.fillText(txt, tx, ty);
        };
        line(vp.poc, '#f5a524', 'POC');
        line(vp.vah, '#38bdf8', 'VAH');
        line(vp.val, '#38bdf8', 'VAL');
      }
    }

    // ---- BOS / CHoCH structure markers + break lines (collision-filtered labels)
    if(this.toggles.bos && pack.bos && Array.isArray(pack.bos.marks)){
      for(const m of pack.bos.marks){
        const b = CTE.bars[m.i]; if(!b) continue;
        const x = X(b.t), y = Y(m.px);
        if(x == null || y == null) continue;
        const upBr = m.dir === 'up';
        const col = m.kind === 'CHoCH' ? '#8f6bff' : (upBr ? 'rgba(38,166,91,.9)' : 'rgba(240,83,105,.9)');
        ctx.strokeStyle = col; ctx.globalAlpha = .45; ctx.setLineDash([4,3]);
        ctx.beginPath(); ctx.moveTo(Math.max(0, x - 70), y); ctx.lineTo(x, y); ctx.stroke(); ctx.setLineDash([]); ctx.globalAlpha = 1;
        ctx.fillStyle = col;
        ctx.beginPath(); ctx.arc(x, y, 3, 0, Math.PI*2); ctx.fill();
        ctx.font = 'bold 9px sans-serif';
        const inLegendZone = x < 300 && y < 130;   // keep the transparent header readable
        const ly = upBr ? y - 6 : y + 12;
        const lw = ctx.measureText(m.kind).width;
        if(!inLegendZone && labelFree(x + 6, ly - 9, lw, 12)){
          ctx.fillStyle = col;
          ctx.fillText(m.kind, Math.min(paneW - lw - 2, x + 6), ly);
        }
      }
    }

    // ---- Liquidity sweeps: the wick that took liquidity + the level it failed at
    if(this.toggles.sweeps && Array.isArray(pack.sweeps)){
      for(const sw of pack.sweeps){
        const b = CTE.bars[sw.i]; if(!b) continue;
        const x = X(b.t), yLv = Y(sw.level), yPx = Y(sw.px);
        if(x == null || yLv == null) continue;
        const buy = sw.kind === 'buy';
        ctx.strokeStyle = buy ? 'rgba(31,201,142,.65)' : 'rgba(240,82,95,.65)';
        ctx.setLineDash([2,3]);
        ctx.beginPath(); ctx.moveTo(Math.max(0, x - 24), yLv); ctx.lineTo(x + 10, yLv); ctx.stroke();
        ctx.setLineDash([]);
        if(yPx != null){
          ctx.beginPath(); ctx.arc(x, yPx, 2.5, 0, Math.PI*2); ctx.fillStyle = buy ? 'rgba(31,201,142,.9)' : 'rgba(240,82,95,.9)'; ctx.fill();
        }
        ctx.fillStyle = buy ? 'rgba(31,201,142,.9)' : 'rgba(240,82,95,.9)';
        ctx.font = 'bold 8.5px sans-serif';
        const sx = x - 3, sy = yPx == null ? yLv - 4 : (buy ? yPx + 11 : yPx - 5);
        if(sx >= 0 && sx <= paneW && labelFree(sx - 4, sy - 8, 12, 11)) ctx.fillText(buy ? 'B' : 'S', sx, sy);
      }
    }

    // ---- Session VWAP + SD bands (engine series drawn on the overlay canvas)
    if(this.toggles.vwap && pack.vwap_bands && pack.vwap_bands.vwap){
      const band = (arr, color, dash, width) => {
        ctx.strokeStyle = color; ctx.lineWidth = width || 1; ctx.setLineDash(dash || []);
        ctx.beginPath(); let started = false;
        for(let i = 0; i < CTE.bars.length; i++){
          const v = arr[i]; if(v == null) continue;
          const x = X(CTE.bars[i].t), y = Y(v);
          if(x == null || y == null) continue;
          if(!started){ ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
        }
        ctx.stroke(); ctx.setLineDash([]); ctx.lineWidth = 1;
      };
      band(pack.vwap_bands.sd2u, 'rgba(110,122,148,.35)', [2,4]);
      band(pack.vwap_bands.sd2l, 'rgba(110,122,148,.35)', [2,4]);
      band(pack.vwap_bands.sd1u, 'rgba(38,198,218,.35)', [5,4]);
      band(pack.vwap_bands.sd1l, 'rgba(38,198,218,.35)', [5,4]);
      band(pack.vwap_bands.vwap, 'rgba(38,198,218,.95)', [], 1.8);
    }

    // ---- trade P&L connectors (entry → exit dashed lines colored by outcome)
    if(this.toggles.pos && this.tradeMeta && this.tradeMeta.length){
      for(let i = 0; i < this.tradeMeta.length - 1; i += 2){
        const a = this.tradeMeta[i], b = this.tradeMeta[i+1];
        if(!a || !b || a.kind === 'exit') continue;
        const x1 = X(Math.floor(a.t)), x2 = X(Math.floor(b.t));
        const y1 = Y(a.price), y2 = Y(b.price);
        if(x1 == null || x2 == null || y1 == null || y2 == null) continue;
        const win = (b.side === 'SELL' || b.side === 'EXIT') ? (b.price >= a.price) : (b.price <= a.price);
        ctx.strokeStyle = win ? 'rgba(31,201,142,.7)' : 'rgba(240,82,95,.7)';
        ctx.setLineDash([5,4]); ctx.lineWidth = 1.4;
        ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke();
        ctx.setLineDash([]); ctx.lineWidth = 1;
      }
      // live unrealized P&L tag near the last price (clamped inside the pane)
      const pos = (this.positions || []).find(p => p.qty);
      if(pos && CTE.bars.length){
        const ltp = CTE.bars[CTE.bars.length-1].c;
        const pnl = (pos.side === 'LONG' ? ltp - pos.avg : pos.avg - ltp) * Math.abs(pos.qty) * (pos.mult || 1);
        const x = X(CTE.bars[CTE.bars.length-1].t), y = Y(ltp);
        if(x != null && y != null){
          const txt = (pnl >= 0 ? '+' : '') + pnl.toFixed(0) + ' (' + pos.side + ')';
          ctx.font = 'bold 10px ' + getComputedStyle(document.documentElement).getPropertyValue('--mono');
          const w2 = ctx.measureText(txt).width + 10;
          const tx = Math.min(paneW - w2, Math.max(2, x - w2 - 8));
          ctx.fillStyle = pnl >= 0 ? 'rgba(31,201,142,.92)' : 'rgba(240,82,95,.92)';
          ctx.fillRect(tx, y - 9, w2, 18);
          ctx.fillStyle = pnl >= 0 ? '#04150e' : '#fff';
          ctx.fillText(txt, tx + 5, y + 4);
        }
      }
    }
    // sub-pane oscillator legends: each pane gets its own top-left readout
    if(window.CTP && CTP.paintLegends) { try{ CTP.paintLegends(ctx, this.chart); }catch(e){} }

    // ---- v9.2: bar-replay cursor — vertical line + badge pinned to the active replay bar
    if(window.CTR && CTR.active && CTE.bars.length){
      const bar = CTE.bars[Math.min(CTR.idx, CTE.bars.length - 1)];
      const cx = X(bar && bar.t);
      if(cx != null){
        ctx.save();
        ctx.strokeStyle = 'rgba(245,165,36,.9)'; ctx.lineWidth = 1.2; ctx.setLineDash([6,4]);
        ctx.beginPath(); ctx.moveTo(cx, 0); ctx.lineTo(cx, H); ctx.stroke();
        ctx.setLineDash([]);
        const label = (CTR.playing ? '\u25B6 ' : '\u23F8 ') + 'REPLAY ' + CTR.idx + '/' + CTE.bars.length;
        ctx.font = 'bold 9.5px sans-serif';
        const w = ctx.measureText(label).width + 10;
        const bx = Math.min(cx + 4, paneW - w);
        ctx.fillStyle = 'rgba(245,165,36,.95)';
        ctx.fillRect(bx, 4, w, 17);
        ctx.fillStyle = '#231a02';
        ctx.fillText(label, bx + 5, 16);
        ctx.restore();
      }
    }
  },
};

window.CTO = CTO;
})();
