'use strict';
/* CTE — chart data engine. Bars, timeframe aggregation (3m/4H/1W from base intervals),
   Heikin-Ashi / hollow transforms, the engine-computed indicator pack (/api/chart/indicators)
   and live tick → last-candle updates. All values come from the server feed + Python engine. */
(function(){
const TF_MAP = {
  '1m': {range:'5d',  interval:'1m',  agg:1},
  '3m': {range:'5d',  interval:'1m',  agg:3},   // Yahoo caps 1m history at 7d — 10d used to 502 the whole TF
  '5m': {range:'10d', interval:'5m',  agg:1},
  '15m':{range:'15d', interval:'15m', agg:1},
  '30m':{range:'1mo', interval:'30m', agg:1},
  '1H': {range:'3mo', interval:'60m', agg:1},
  '4H': {range:'6mo', interval:'60m', agg:4},
  '1D': {range:'2y',  interval:'1d',  agg:1},
  '1W': {range:'5y',  interval:'1wk', agg:1},
};

/* ---------- IST (Asia/Kolkata) time formatting — the single source of truth ----------
   Lightweight Charts formats epoch timestamps in the BROWSER's timezone by default, so
   NSE intraday bars rendered on a UTC machine showed 04:00–10:00 instead of 09:15–15:30.
   Every formatter below pins the timezone to Asia/Kolkata via Intl, and the chart boot
   wires them into localization.timeFormatter + timeScale.tickMarkFormatter. */
const IST_TZ = 'Asia/Kolkata';
const IST = {
  hm:   new Intl.DateTimeFormat('en-IN', { timeZone: IST_TZ, hour: '2-digit', minute: '2-digit', hour12: false }),
  day:  new Intl.DateTimeFormat('en-IN', { timeZone: IST_TZ, day: 'numeric', month: 'short' }),
  my:   new Intl.DateTimeFormat('en-IN', { timeZone: IST_TZ, month: 'short', year: 'numeric' }),
  full: new Intl.DateTimeFormat('en-IN', { timeZone: IST_TZ, day: 'numeric', month: 'short', year: 'numeric' }),
  dm_hm:new Intl.DateTimeFormat('en-IN', { timeZone: IST_TZ, day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit', hour12: false }),
  /* hour-of-day in IST — used to separate sessions on the axis */
  hourOf(t){ const p = this.hm.formatToParts(new Date(t * 1000)).find(p => p.type === 'hour'); return p ? +p.value : 0; },
  /* HH:mm IST — crosshair x-label + intraday tick marks */
  time(t){ return this.hm.format(new Date(t * 1000)); },
  date(t){ return this.day.format(new Date(t * 1000)); },
  /* tick-mark text: intraday bars show HH:mm IST, day/month/year spacing shows dates.
     type: 0 Year · 1 Month · 2 Day · 3 Time · 4 TimeWithSeconds (LWC TickMarkType). */
  tick(t, type){
    const d = new Date(t * 1000);
    if(type === 3 || type === 4) return this.hm.format(d);
    if(type === 1) return this.my.format(d).replace(' ', ' ');
    if(type === 0) return String(new Intl.DateTimeFormat('en-IN', { timeZone: IST_TZ, year: 'numeric' }).format(d));
    return this.day.format(d);
  },
};
const INTRADAY_TFS = new Set(['1m','3m','5m','15m','30m','1H','4H']);

function aggregate(bars, n){
  if(!n || n <= 1) return bars;
  const out = [];
  for(let i = 0; i < bars.length; i += n){
    const grp = bars.slice(i, i + n);
    if(!grp.length) break;
    out.push({ t: grp[0].t, o: grp[0].o, h: Math.max(...grp.map(b=>b.h)), l: Math.min(...grp.map(b=>b.l)),
      c: grp[grp.length-1].c, v: grp.reduce((a,b)=>a+(b.v||0), 0) });
  }
  return out;
}

/* ---------- v9.2: client-side interval resampling ----------
   The backend is asked for a specific interval, but providers degrade: Yahoo silently
   clamps a range/interval pair, a broker feed may answer 1m/5m when 15m/30m/4H was
   requested. The realized bar spacing is DETECTED (median of inter-bar deltas) and, when
   it is finer than the requested timeframe, bars are bucketed up to the target so every
   bottom-bar timeframe renders VALID candles instead of mislabeled ones. */
const TF_SEC = {'1m':60,'3m':180,'5m':300,'15m':900,'30m':1800,'1H':3600,'4H':14400,'1D':86400,'1W':604800};

function medianSpacing(bars){
  if(!bars || bars.length < 3) return 0;
  const diffs = [];
  for(let i = 1; i < Math.min(bars.length, 240); i++){
    const d = bars[i].t - bars[i-1].t;
    if(d > 0) diffs.push(d);
  }
  if(!diffs.length) return 0;
  diffs.sort((a,b)=>a-b);
  return diffs[Math.floor(diffs.length/2)];
}

function resampleTo(bars, bucketSec){
  if(!bars.length || !bucketSec || bucketSec <= 0) return bars;
  const out = [];
  let cur = null;
  for(const b of bars){
    const bt = b.t - (b.t % bucketSec);
    if(!cur || bt !== cur.t){
      if(cur) out.push(cur);
      cur = { t: bt, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v || 0 };
    } else {
      cur.h = Math.max(cur.h, b.h); cur.l = Math.min(cur.l, b.l);
      cur.c = b.c; cur.v += (b.v || 0);
    }
  }
  if(cur) out.push(cur);
  return out;
}

/* Monday-09:15-IST-aligned weekly buckets (epoch grid would start on a Thursday) */
function resampleWeekly(bars){
  if(!bars.length) return bars;
  const IST_OFF = 19800;                       // +05:30
  const out = [];
  let cur = null;
  for(const b of bars){
    const dayIdx = Math.floor((b.t + IST_OFF) / 86400);
    const dow = (dayIdx + 4) % 7;              // 1970-01-01 = Thursday → Monday index 0
    const bt = (dayIdx - dow) * 86400 - IST_OFF;
    if(!cur || bt !== cur.t){
      if(cur) out.push(cur);
      cur = { t: bt, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v || 0 };
    } else {
      cur.h = Math.max(cur.h, b.h); cur.l = Math.min(cur.l, b.l);
      cur.c = b.c; cur.v += (b.v || 0);
    }
  }
  if(cur) out.push(cur);
  return out;
}

function heikinAshi(bars){
  const out = [];
  for(let i = 0; i < bars.length; i++){
    const b = bars[i];
    const hc = (b.o + b.h + b.l + b.c) / 4;
    const ho = i === 0 ? (b.o + b.c) / 2 : (out[i-1].o + out[i-1].c) / 2;
    out.push({ t: b.t, o: ho, h: Math.max(b.h, ho, hc), l: Math.min(b.l, ho, hc), c: hc, v: b.v });
  }
  return out;
}

/* split into (rising → hollow) and (falling → filled) so the hollow style reads cleanly */
function hollowSplit(bars){
  const up = [], dn = [];
  for(const b of bars){
    const rising = b.c >= b.o;
    up.push(rising ? { ...b, o: b.c, c: b.o } : { t: b.t, o: b.c, h: b.c, l: b.c, c: b.c });   // body ghost (thin) with border
    dn.push(rising ? { t: b.t, o: b.o, h: b.o, l: b.o, c: b.o } : b);
  }
  return { up, dn };
}

const CTE = {
  TF_MAP, IST,
  sym: 'NIFTY', tf: '1m', bars: [], baseBars: [], rawBars: [],
  pack: null, packFor: '', loading: false, resampled: '',
  listeners: [],

  emit(evt){ this.listeners.forEach(fn => { try{ fn(evt); }catch(e){ console.error('[cte listener]', e); } }); },
  on(fn){ this.listeners.push(fn); },

  tfInfo(){ return TF_MAP[this.tf] || TF_MAP['1m']; },
  isIntraday(tf){ return INTRADAY_TFS.has(tf || this.tf); },

  /* nearest REAL bar to an epoch-seconds timestamp (binary search). The drawing
     layer snaps anchors to this so points placed in the right margin always keep
     a valid timeScale coordinate. */
  nearestBar(t){
    const bars = this.bars; if(!bars.length) return null;
    if(t <= bars[0].t) return bars[0];
    const last = bars.length - 1;
    if(t >= bars[last].t) return bars[last];
    let lo = 0, hi = last;
    while(lo <= hi){
      const mid = (lo + hi) >> 1;
      if(bars[mid].t === t) return bars[mid];
      if(bars[mid].t < t) lo = mid + 1; else hi = mid - 1;
    }
    return (lo <= last && Math.abs(bars[lo].t - t) < Math.abs(t - bars[hi].t)) ? bars[lo] : bars[hi];
  },

  async loadBars(sym, tf, force){
    this.sym = sym || this.sym; this.tf = tf || this.tf;
    const key = this.sym + '|' + this.tf;
    if(this._loadPromise && !force){          // a load is in flight — wait for it, don't drop
      await this._loadPromise.catch(()=>{});
      if(this.packFor === key) return this.bars;
    }
    if(this.packFor === key && !force) return this.bars;
    this.loading = true; this.emit({ type:'loading' });
    const run = (async () => {
      try{
        const info = this.tfInfo();
        const r = await api('GET', '/market/bars/' + encodeURIComponent(this.sym) + '?range=' + info.range + '&interval=' + info.interval)
          .catch(()=>({ body:{ bars: [] } }));
        /* validate the TIME as well as the OHLC — a bar with a NaN/undefined epoch-ms
           reaches Lightweight Charts as an unusable time value and crashes its
           business-day conversion ("Cannot read properties of undefined (reading
           'year')"). Times must also be strictly ascending numbers for LWC setData. */
        const raw = (r.body.bars || []).map(b => ({ t: Math.floor((b.t != null ? b.t : b.ts) / 1000), o:b.o, h:b.h, l:b.l, c:b.c, v:b.v || 0 }))
          .filter(b => Number.isFinite(b.t) && b.t > 0 && isFinite(b.o) && isFinite(b.h) && isFinite(b.l) && isFinite(b.c))
          .sort((a, b) => a.t - b.t)
          .filter((b, i, arr) => i === 0 || b.t > arr[i-1].t);   // strictly ascending — duplicate stamps crash LWC updates
        this.rawBars = raw;
        /* v9.2: provider-interval honesty check — if the feed answered a FINER interval
           than requested (1m/5m instead of 15m/30m/4H…), resample cleanly to the target
           timeframe so the chart shows true candles for the selected TF. */
        const want = TF_SEC[this.tf] || 0;
        const got = medianSpacing(raw);
        let resampled = '';
        if(want && got && got > 0 && want > got * 1.5){
          if(this.tf === '1W' && got < 604800){
            this.baseBars = resampleWeekly(raw);
            resampled = 'weekly buckets from ' + Math.round(got/60) + 'm bars';
          } else if(this.tf === '1D' && got < 86400){
            this.baseBars = resampleTo(raw, 86400);
            resampled = 'daily buckets from ' + Math.round(got/60) + 'm bars';
          } else if(this.tf !== '1W' && this.tf !== '1D' && want % got === 0){
            this.baseBars = resampleTo(raw, want);
            resampled = Math.round(got/60) + 'm → ' + this.tf;
          } else {
            this.baseBars = raw;
          }
        } else {
          this.baseBars = aggregate(raw, info.agg);
        }
        this.resampled = resampled;
        this.bars = this.baseBars;
        this.packFor = key;
        await this.loadPack();
        this.emit({ type:'bars', bars: this.bars });
      } finally { this.loading = false; this._loadPromise = null; }
      return this.bars;
    })();
    this._loadPromise = run;
    return run;
  },

  /* indicator series + structural overlays, computed by the Python engine for parity */
  async loadPack(){
    const want = [];
    const inds = (window.CTP && CTP.activeList()) || [];
    for(const it of inds) want.push({ kind: it.kind, params: it.params, key: it.key });
    const ovl = (window.CTO && CTO.overlayList && CTO.overlayList()) || ['vp','fvg','bos','trail','fib'];
    try{
      const r = await api('POST', '/chart/indicators', { symbol: this.sym, bars: this.bars, list: want, overlays: ovl }, {toast:false});
      if(r.status === 200){ this.pack = r.body; }
      else { this.pack = { series:{}, overlays:{}, error: (r.body && r.body.error) || ('HTTP ' + r.status) }; }
    }catch(e){ this.pack = { series:{}, overlays:{}, error: e.message }; }
    this.emit({ type:'pack', pack: this.pack });
  },

  /* live tick → mutate the last candle and notify (zoom/scroll/drawings untouched).
     v9.2: a STALE feed must not fabricate candles. When the last bar lags the clock by
     more than two buckets (closed market / feed hiccup), appending catch-up buckets used
     to push phantom bars past the engine indicator pack — every legend readout went '—'
     and the axis grew fake candles. Now the series only extends into the immediate next
     bucket of a LIVE session; stale ticks merely mark the existing last bar. */
  applyTick(ltp){
    if(!this.bars.length || !ltp) return;
    const last = this.bars[this.bars.length - 1];
    const tickSec = Math.floor(Date.now()/1000);
    const info = this.tfInfo();
    const tfSec = ({'1m':60,'3m':180,'5m':300,'15m':900,'30m':1800,'1H':3600,'4H':14400,'1D':86400,'1W':604800})[this.tf] || 60;
    if(tickSec - last.t >= tfSec){
      // extend ONLY when the clock is within the next two buckets of the last real bar
      if(tickSec - last.t <= tfSec * 2){
        this.bars.push({ t: last.t + tfSec, o: ltp, h: ltp, l: ltp, c: ltp, v: 1 });
        this.packBehind = true;               // pack no longer covers the newest bar
      }
      // else: stale feed — record the tick on the existing last bar, never invent bars
      last.c = ltp;
      last.h = Math.max(last.h, ltp);
      last.l = Math.min(last.l, ltp);
    } else {
      last.c = ltp;
      last.h = Math.max(last.h, ltp);
      last.l = Math.min(last.l, ltp);
      last.v = (last.v || 0) + 1;
    }
    this.emit({ type:'tick', bars: this.bars });
  },

  styleData(style){
    const bars = this.bars;
    if(style === 'heikin') return heikinAshi(bars);
    return bars;
  },

  reset(){ this.pack = null; this.packFor = ''; this.bars = []; this.rawBars = []; },
};

window.CTE = CTE;
})();
