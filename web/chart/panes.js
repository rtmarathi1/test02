'use strict';
/* CTP — indicator pane manager. Builds the searchable indicator catalog (grouped by class),
   creates/removes Lightweight Charts v5 series in the MAIN pane or stacked SUB-PANES,
   stores per-indicator params + colors, and reads crosshair values for the legend.
   All indicator DATA comes from the engine pack (CTE.pack) — computed in Python. */
(function(){
const MAIN_PANE = new Set(['ema','sma','wma','hma','tema','bollinger','keltner','donchian','supertrend','vwap','psar','atr_trail','chandelier']);

const CATALOG = [
  { group:'Trend', items:[
    { kind:'ema', name:'EMA', p:{p:21}, color:'#f5a524', type:'line' },
    { kind:'sma', name:'SMA', p:{p:50}, color:'#38bdf8', type:'line' },
    { kind:'wma', name:'WMA', p:{p:20}, color:'#f0729b', type:'line' },
    { kind:'hma', name:'HMA', p:{p:21}, color:'#26c6da', type:'line' },
    { kind:'tema', name:'TEMA', p:{p:21}, color:'#8f6bff', type:'line' },
    { kind:'supertrend', name:'SuperTrend', p:{p:10, mult:3}, color:'#1fc98e', type:'st' },
    { kind:'vwap', name:'VWAP (session)', p:{}, color:'#26c6da', type:'line' },
  ]},
  { group:'Momentum', items:[
    { kind:'rsi', name:'RSI', p:{p:14}, color:'#8f6bff', type:'line', pane:{bands:[70,30], min:0, max:100} },
    { kind:'macd', name:'MACD', p:{fast:12, slow:26, signal:9}, color:'#2962ff', type:'macd' },
    { kind:'roc', name:'ROC', p:{p:12}, color:'#f5a524', type:'line' },
    { kind:'stochastic', name:'Stochastic', p:{kN:14, kSmooth:3, dSmooth:3}, color:'#38bdf8', type:'stoch', pane:{bands:[80,20], min:0, max:100} },
    { kind:'stochrsi', name:'Stoch RSI', p:{p:14, stoch_p:14}, color:'#f0729b', type:'line', pane:{min:0, max:100} },
    { kind:'vhf', name:'VHF', p:{p:28}, color:'#26c6da', type:'line' },
  ]},
  { group:'Volatility', items:[
    { kind:'atr', name:'ATR', p:{p:14}, color:'#f5a524', type:'line' },
    { kind:'bollinger', name:'Bollinger Bands', p:{p:20, k:2}, color:'#6e7a94', type:'bb' },
    { kind:'keltner', name:'Keltner Channel', p:{p:20, mult:2}, color:'#8f6bff', type:'bb' },
    { kind:'choppiness', name:'Choppiness Index', p:{p:14}, color:'#38bdf8', type:'line', pane:{bands:[61.8,38.2], min:0, max:100} },
  ]},
  { group:'Volume', items:[
    { kind:'obv', name:'OBV', p:{}, color:'#2962ff', type:'line' },
    { kind:'mfi', name:'MFI', p:{p:14}, color:'#1fc98e', type:'line', pane:{bands:[80,20], min:0, max:100} },
    { kind:'cmf', name:'CMF', p:{p:20}, color:'#f5a524', type:'line' },
    { kind:'adline', name:'A/D Line', p:{}, color:'#8f6bff', type:'line' },
    { kind:'pvt', name:'PVT', p:{}, color:'#f0729b', type:'line' },
  ]},
  { group:'Regime', items:[
    { kind:'adx', name:'ADX + DI', p:{p:14}, color:'#2962ff', type:'adx', pane:{bands:[25,20]} },
    { kind:'bollinger', name:'BB Bandwidth', p:{p:20, k:2}, color:'#6e7a94', type:'bbw' },
  ]},
  { group:'Trailing Stops', items:[
    { kind:'atr_trail', name:'ATR Trail', p:{mult:3, p:14}, color:'#f0729b', type:'line' },
    { kind:'chandelier', name:'Chandelier Exit', p:{p:22, mult:3}, color:'#f5a524', type:'chand' },
    { kind:'psar', name:'Parabolic SAR', p:{step:0.02, max:0.2}, color:'#26c6da', type:'psar' },
  ]},
];

let seq = 0;
const CTP = {
  active: [],          // {key, kind, name, params, color, type, hidden, paneIndex, series:{}, catalog}
  chart: null, mainSeries: null,

  catalog(){ return CATALOG; },
  isMainPane(kind){ return MAIN_PANE.has(kind); },
  activeList(){ return this.active.map(a => ({ kind:a.kind, params:a.params, key:a.key })); },

  bind(chart, mainSeries){ this.chart = chart; this.mainSeries = mainSeries; },

  find(kind, params){
    const key = params && params.key;
    if(key) return this.active.find(a => a.key === key);
    const entry = CATALOG.flatMap(g=>g.items).find(i=>i.kind===kind);
    return this.active.find(a => a.kind === kind && JSON.stringify(a.params) === JSON.stringify(entry ? entry.p : {}));
  },

  add(kind, params, color){
    const entry = CATALOG.flatMap(g=>g.items).find(i=>i.kind===kind);
    if(!entry) return null;
    const inst = { key: kind + ':' + (seq++), kind, name: entry.name, params: {...entry.p, ...(params||{})},
      color: color || entry.color, type: entry.type, hidden: false, pane: entry.pane || null, series: {} };
    this.active.push(inst);
    this.rebuild(inst);
    return inst;
  },

  remove(inst){
    for(const k of Object.keys(inst.series || {})){
      try{ this.chart.removeSeries(inst.series[k]); }catch(e){}
    }
    inst.series = {};
    this.active = this.active.filter(a => a !== inst);
  },

  clearAll(){ [...this.active].forEach(a => this.remove(a)); },

  /* (re)create LWC series for one indicator instance from the engine pack */
  rebuild(inst){
    for(const k of Object.keys(inst.series || {})){ try{ this.chart.removeSeries(inst.series[k]); }catch(e){} }
    inst.series = {};
    if(!this.chart || !CTE.pack || !CTE.pack.series) return;
    const data = CTE.pack.series[inst.key];
    if(!data) return;
    const toLine = vals => CTE.bars.map((b,i)=>({ time: b.t, value: vals[i] })).filter(d=>d.value != null);
    // reuse the pane assigned on first build — rebuilding must NOT reallocate panes
    const paneIdx = MAIN_PANE.has(inst.kind) ? 0 : (inst.paneIndex != null ? inst.paneIndex : this._nextPane());
    const L = window.LightweightCharts;
    const mkLine = (color, width, pane, key) => {
      const s = this.chart.addSeries(L.LineSeries, { color, lineWidth: width || 2, priceLineVisible:false, lastValueVisible:false,
        crosshairMarkerVisible: false, pointMarkersVisible: false }, pane);
      inst.series[key || 'main'] = s; return s;
    };
    if(inst.type === 'line'){ mkLine(inst.color, 2, paneIdx).setData(toLine(data)); }
    else if(inst.type === 'macd'){
      mkLine('#26c6da', 1, paneIdx, 'macd').setData(toLine(data.macd));
      mkLine('#f5a524', 1, paneIdx, 'signal').setData(toLine(data.signal));
      const hist = this.chart.addSeries(L.HistogramSeries, { priceLineVisible:false, lastValueVisible:false }, paneIdx);
      hist.setData(CTE.bars.map((b,i)=> data.hist[i]==null? null : { time:b.t, value:data.hist[i],
        color: data.hist[i] >= (data.hist[i-1]||0) ? 'rgba(31,201,142,.85)' : 'rgba(240,82,95,.85)',
        borderVisible: false }).filter(Boolean));
      inst.series.hist = hist;
    }
    else if(inst.type === 'bb'){
      mkLine(inst.color, 1, paneIdx, 'up').setData(toLine(data.upper));
      mkLine(inst.color, 1, paneIdx, 'lo').setData(toLine(data.lower));
      mkLine(inst.color, 2, paneIdx, 'mid').setData(toLine(data.mid));
    }
    else if(inst.type === 'st'){   // supertrend: green when direction up, red when down
      const up = [], dn = [];
      CTE.bars.forEach((b,i)=>{ if(data.supertrend[i]==null) return;
        ((data.direction[i]||0) > 0 ? dn : up).push({ time:b.t, value:data.supertrend[i] }); });
      mkLine('#1fc98e', 2, paneIdx, 'up').setData(up);
      mkLine('#f0525f', 2, paneIdx, 'dn').setData(dn);
    }
    else if(inst.type === 'chand'){
      mkLine(inst.color, 2, paneIdx, 'long').setData(toLine(data.chandelier_long));
      mkLine('#f0729b', 2, paneIdx, 'short').setData(toLine(data.chandelier_short));
    }
    else if(inst.type === 'psar'){
      const s = this.chart.addSeries(L.LineSeries, { color: inst.color, lineWidth: 1, priceLineVisible:false, lastValueVisible:false,
        pointMarkersVisible: true, lineVisible: false, crosshairMarkerVisible: false }, paneIdx);
      s.setData(toLine(data)); inst.series.main = s;
    }
    else if(inst.type === 'stoch'){
      mkLine(inst.color, 2, paneIdx, 'k').setData(toLine(data.k));
      mkLine('#f0729b', 1, paneIdx, 'd').setData(toLine(data.d));
    }
    else if(inst.type === 'adx'){
      mkLine(inst.color, 2, paneIdx, 'adx').setData(toLine(data.adx));
      mkLine('#1fc98e', 1, paneIdx, 'pdi').setData(toLine(data.pdi));
      mkLine('#f0525f', 1, paneIdx, 'mdi').setData(toLine(data.mdi));
    }
    else if(inst.type === 'bbw'){
      const hist = this.chart.addSeries(L.HistogramSeries, { color: inst.color, priceLineVisible:false, lastValueVisible:false }, paneIdx);
      hist.setData(CTE.bars.map((b,i)=> data.bandwidth[i]==null? null : { time:b.t, value:data.bandwidth[i] }).filter(Boolean));
      inst.series.main = hist;
    }
    inst.paneIndex = paneIdx;
    if(inst.pane && inst.pane.min != null){
      const s = inst.series.main || inst.series.k || Object.values(inst.series)[0];
      try{ s.applyOptions({ autoscaleInfoProvider: () => ({ priceRange: { minValue: inst.pane.min, maxValue: inst.pane.max } }) }); }catch(e){}
    }
    this._syncPanes();
  },

  _nextPane(){
    // every non-main indicator gets its own sub-pane; existing pane counts stay stable
    return Math.max(0, ...this.active.filter(a=>a.paneIndex != null && a.paneIndex > 0).map(a=>a.paneIndex)) + 1;
  },

  _syncPanes(){
    try{
      const panes = this.chart.panes();
      panes.forEach((p, i) => { if(i > 0) p.setHeight(Math.max(110, Math.min(220, 620 / Math.max(1, panes.length - 1)))); });
    }catch(e){}
  },

  /* per-pane legends: each sub-pane oscillator gets a DOM header attached to its OWN
     pane element (via LWC v5 pane.getHTMLElement()) — title, live numeric value and
     Eye/Gear/Remove controls live strictly inside that pane, never in the main legend. */
  syncPaneHeaders(){
    if(!this.chart || typeof this.chart.panes !== 'function') return;
    let panes = [];
    try{ panes = this.chart.panes(); }catch(e){ return; }
    const byPane = {};
    for(const a of this.active){
      if(CTP.isMainPane(a.kind)) continue;
      const pi = a.paneIndex != null ? a.paneIndex : 0;
      (byPane[pi] = byPane[pi] || []).push(a);
    }
    const ic = n => (window.CHART_ICONS && CHART_ICONS[n]) ? CHART_ICONS[n](13) : '';
    panes.forEach((p, i) => {
      if(i === 0) return;
      const host = (()=>{ try{ return p.getHTMLElement(); }catch(e){ return null; } })();
      if(!host) return;
      let hdr = null;
      try{ hdr = host.querySelector(':scope > .ct-subhdr'); }catch(e){}
      const list = byPane[i] || [];
      if(!list.length){ if(hdr) hdr.remove(); return; }
      if(!hdr){
        hdr = document.createElement('div');
        hdr.className = 'ct-subhdr';
        try{ if(getComputedStyle(host).position === 'static') host.style.position = 'relative'; }catch(e){}
        host.appendChild(hdr);
      }
      hdr.innerHTML = list.map(a => {
        const title = a.name + (Object.keys(a.params || {}).length ? ' ' + Object.values(a.params).join(' ') : '');
        return '<span class="ct-subind' + (a.hidden ? ' off' : '') + '" data-key="' + esc(a.key) + '" style="color:' + a.color + '">' +
          '<b>' + esc(title) + '</b>' +
          '<span class="ct-subval">—</span>' +
          '<span class="ct-subctl">' +
          '<button class="chev" data-x="ch-tree-eye" data-t="' + esc(a.key) + '" data-tip="' + (a.hidden ? 'Show' : 'Hide') + '">' + (a.hidden ? ic('eyeOff') : ic('eye')) + '</button>' +
          '<button class="chev" data-x="ch-tree-gear" data-t="' + esc(a.key) + '" data-tip="Settings">' + ic('settings') + '</button>' +
          '<button class="chev" data-x="ch-tree-del" data-t="' + esc(a.key) + '" data-tip="Remove">' + ic('close') + '</button>' +
          '</span></span>';
      }).join('');
    });
    this.updatePaneHeaders(this._hdrIdx != null ? this._hdrIdx : (CTE.bars.length ? CTE.bars.length - 1 : 0));
  },

  /* refresh the numeric readout inside every sub-pane header (crosshair-aware:
     i = hovered bar while hovering, latest bar on mouse leave) */
  updatePaneHeaders(i){
    this._hdrIdx = i;
    const vals = {};
    for(const v of this.valuesAt(i)) vals[v.inst.key] = v;
    document.querySelectorAll('.ct-subhdr .ct-subind').forEach(el => {
      const a = this.active.find(x => x.key === el.getAttribute('data-key'));
      const v = a && vals[a.key];
      const val = el.querySelector('.ct-subval');
      if(val) val.textContent = v && v.value != null ? v.fmt : '—';
      el.classList.toggle('off', !!(a && a.hidden));
    });
  },

  /* canvas fallback kept for environments without the v5 pane DOM API */
  paintLegends(ctx, chart){
    let ok = false;
    try{ ok = !!this.chart.panes()[1] && !!this.chart.panes()[1].getHTMLElement(); }catch(e){}
    if(ok){ this.syncPaneHeaders(); return; }   // DOM headers own the job
    if(!chart || !this.active.length) return;
    const bars = CTE.bars; if(!bars.length) return;
    let heights = [];
    try{ heights = chart.panes().map(p => p.getHeight()); }catch(e){ return; }
    const i = bars.length - 1;
    const byPane = {};
    for(const a of this.active){
      if(a.hidden || CTP.isMainPane(a.kind) || a.paneIndex == null || a.paneIndex < 1) continue;
      (byPane[a.paneIndex] = byPane[a.paneIndex] || []).push(a);
    }
    const dark = (document.documentElement.getAttribute('data-theme') || 'dark') === 'dark';
    const sub = dark ? 'rgba(209,212,220,.92)' : 'rgba(19,23,34,.92)';
    for(const [pi, list] of Object.entries(byPane)){
      const paneIdx = +pi;
      if(paneIdx >= heights.length) continue;
      let top = 0;
      for(let k = 0; k < paneIdx; k++) top += heights[k];
      ctx.textAlign = 'left';
      let x = 10;
      for(const a of list){
        const v = this.valuesAt(i).find(v2 => v2.inst === a);
        ctx.font = '600 10.5px ' + getComputedStyle(document.documentElement).getPropertyValue('--mono');
        const label = (v ? v.text : a.name).toString();
        ctx.fillStyle = a.color;
        ctx.fillText(label, x, top + 15);
        x += ctx.measureText(label).width + 14;
      }
      ctx.fillStyle = sub;
    }
  },

  /* legend values at a bar index — structured: title, numeric value and its formatting.
     v9.2: the index is CLAMPED into the pack series — a live tick appending the newest
     bucket (pack computed one bar earlier) used to blank every readout to '—'; the last
     computed value is shown instead until the pack refreshes. */
  valuesAt(i){
    return this.active.filter(a=>!a.hidden).map(a => {
      const d = CTE.pack && CTE.pack.series && CTE.pack.series[a.key];
      const title = a.name + (Object.keys(a.params || {}).length ? ' ' + Object.values(a.params).join(' ') : '');
      if(!d) return { inst:a, name: title, value: null, fmt: '—', text: title + ' —' };
      const val = (arr, idx) => {
        if(!arr || !arr.length) return null;
        const j = Math.max(0, Math.min(idx, arr.length - 1));
        return arr[j] != null ? arr[j] : null;
      };
      let v = null;
      if(a.type === 'macd') v = val(d.macd, i);
      else if(a.type === 'bb') v = val(d.upper, i);
      else if(a.type === 'st') v = val(d.supertrend, i);
      else if(a.type === 'chand') v = val(d.chandelier_long, i);
      else if(a.type === 'stoch') v = val(d.k, i);
      else if(a.type === 'adx') v = val(d.adx, i);
      else if(a.type === 'bbw') v = val(d.bandwidth, i);
      else v = Array.isArray(d) ? val(d, i) : null;
      const fmt = (v != null && Math.abs(v) < 10) ? (Math.abs(v) < 1 ? v.toFixed(3) : v.toFixed(2)) : (v != null ? fmtPx(v) : '—');
      return { inst:a, name: title, value: v, fmt, text: title + ' ' + fmt };
    });
  },
};

window.CTP = CTP;
})();
