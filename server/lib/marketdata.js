'use strict';
/* Market data: broker-first with automatic Yahoo fallback.
   - broker: whenever a user has an ACTIVE broker session, live quotes are fetched
     from the Python broker gateway FIRST (the broker's own market-data API through
     engine/algohub_engine/brokers/<broker>.py quotes()) — the feed the user's real
     orders will see. Every quote is tagged with the provider that served it.
   - yahoo: public NSE/BSE quotes + historical candles via query1/query2.finance.yahoo.com
     (unauthenticated) — the fallback when no broker session is active, when the broker
     gateway fails or cannot map a symbol.
   v9.2: HISTORICAL candles are also broker-first — an ACTIVE adapter's documented
   historical_candles endpoint is tried (8 s cap) before Yahoo, with a lenient shape
   parser (Upstox v3 candles / Fyers history arrays / generic tuples) and a ≥ 30-bar
   floor. Staleness is detected and surfaced honestly (degraded mode) rather than
   shown as fresh. */
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/* per-broker native historical-interval mapping (documented API values) — brokers
   without an entry here stay on the Yahoo path (no guessing) */
const BROKER_HIST_INTERVAL = {
  UPSTOX: {'1m':'1minute','3m':'3minute','5m':'5minute','15m':'15minute','30m':'30minute','1H':'60minute','1d':'day','1W':'week'},
  FYERS:  {'1m':'1','3m':'3','5m':'5','15m':'15','30m':'30','1H':'60','1d':'1D','1W':'D'},
};
const RANGE_DAYS = {'1d':1,'5d':5,'10d':10,'1mo':30,'2mo':60,'3mo':91,'6mo':182,'60d':60,'90d':90,'1y':365,'2y':730,'3y':1095,'5y':1825,'10y':3650};

/* Yahoo rejects an out-of-policy range/interval pair with an error (the /market/bars
   route used to 502 for e.g. 3m = 10d @ 1m). Clamp the range to the interval's cap. */
const YAHOO_RANGE_CAP = {'1m':'7d','2m':'60d','5m':'60d','15m':'60d','30m':'60d','60m':'730d','90m':'60d','1d':'5y','1wk':'10y','1mo':'20y'};
function capRangeForInterval(range, interval){
  const cap = YAHOO_RANGE_CAP[interval];
  if(!cap) return range;
  const w = r => {
    const m = /^(\d+)(d|mo|y)$/.exec(String(r));
    if(!m) return 365;
    return m[2] === 'd' ? +m[1] : m[2] === 'mo' ? +m[1] * 30 : +m[1] * 365;
  };
  return w(range) <= w(cap) ? range : cap;
}

/** AlgoHub interval/range → the broker's native {interval, range:{from,to}} request.
    Returns null when the broker has no documented mapping — callers skip broker-first. */
function nativeHistoryRequest(broker, interval, range){
  const map = BROKER_HIST_INTERVAL[String(broker || '').toUpperCase()];
  if(!map) return null;
  const iv = map[interval] || map['1d'];
  const days = RANGE_DAYS[range] || 730;
  const iso = d => d.toISOString().slice(0, 10);
  return { interval: iv, range: { from: iso(new Date(Date.now() - days * 86400000)), to: iso(new Date()) } };
}

/** Lenient normalizer for raw broker historical payloads → AlgoHub bars [{t(ms),o,h,l,c,v}].
    Node-side mirror of the engine's data.parse_broker_candles (same accepted shapes). */
function parseBrokerCandles(payload){
  const out = [];
  try{
    if(Array.isArray(payload) && payload.length && typeof payload[0] === 'object' && 't' in payload[0] && 'c' in payload[0]) return payload;
    const data = (payload && typeof payload.data === 'object' && payload.data) ? payload.data : payload;
    if(!data) return out;
    if(Array.isArray(data.candles) && data.candles.length){
      for(const row of data.candles){
        try{
          let ts = parseFloat(row[0]);
          if(ts < 1e11) ts *= 1000;                       // epoch seconds → ms
          out.push({ t: Math.floor(ts), o: +row[1], h: +row[2], l: +row[3], c: +row[4], v: +(row[5] || 0) });
        }catch(e){ continue; }
      }
    } else if(Array.isArray(data.c) && data.c.length){   // Fyers history arrays
      for(let i = 0; i < data.c.length; i++){
        try{
          let t = parseFloat(data.t[i]);
          if(t < 1e11) t *= 1000;
          out.push({ t: Math.floor(t), o: +data.o[i], h: +data.h[i], l: +data.l[i], c: +data.c[i], v: +(data.v[i] || 0) });
        }catch(e){ continue; }
      }
    }
  }catch(e){ /* unrecognized shape — the caller falls back to Yahoo */ }
  return out.filter(b => Number.isFinite(b.t) && Number.isFinite(b.c));
}

class RateLimiter { // token bucket per host
  constructor(rps){ this.rps = rps; this.tokens = rps; this.last = Date.now(); }
  take(){ const now = Date.now(); this.tokens = Math.min(this.rps, this.tokens + (now-this.last)/1000*this.rps); this.last = now;
    if(this.tokens >= 1){ this.tokens -= 1; return true; } return false; }
}
async function fetchJson(url, opts={}, timeoutMs=8000){
  const ctrl = new AbortController(); const t = setTimeout(()=>ctrl.abort(), timeoutMs);
  try{
    // resolved through globalThis at call time so tests can stub the network
    const res = await globalThis.fetch(url, {...opts, signal: ctrl.signal, headers: {'User-Agent': UA, ...(opts.headers||{})}});
    if(!res.ok){ const err = new Error('HTTP ' + res.status); err.status = res.status; throw err; }
    return await res.json();
  } finally { clearTimeout(t); }
}
class MarketData {
  constructor(db, hub, alertFn, errors){
    this.db = db; this.hub = hub; this.alert = alertFn || (()=>{}); this.errors = errors || null;
    this.quotes = new Map();          // symbol -> {ltp, chg, ts, provider, stale}
    this.yahooHosts = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com'];
    this.yahooIdx = 0;
    this.limiter = new RateLimiter(3); // <=3 req/s to one host — be a good citizen
    this.stale = false;
    this.lastError = null;
    this.timer = null;
    this.providers = [];
    /* broker feed wiring — set via attachBrokerFeed() (the BrokerRegistry + gateway).
       Active-session detection: the first connector with status='ACTIVE'. */
    this.brokerFeed = null;
    this.brokerErrors = new Map();    // broker -> {error, at} — circuit-breaker for the feed (60 s)
    /* ---------- v11 Task 1: broker WebSocket tick stream ----------
       The Python engine (engine/algohub_engine/ws_stream.py) owns the real broker
       sockets; Node consumes its normalized NDJSON events and re-publishes every
       tick to the browser Hub. EngineBridge is attached by index.js via attachEngine(). */
    this.engine = null;
    this.stream = {cursor:0, broker:null, connectorId:null, active:false, ticks:0, orders:0,
                   lastError:null, startedAt:null, mode:null};
    this._streamPulling = false;
    this._streamStopped = false;
  }
  /** called once by server/index.js after the BrokerRegistry exists */
  attachBrokerFeed(registry, gateway){
    this.brokerFeed = {registry, gateway: gateway || (registry && registry.gateway) || null};
  }
  /** v11: attach the EngineBridge so the broker tick stream can be consumed */
  attachEngine(engine){ this.engine = engine; }
  /** the ACTIVE broker session for the live feed — null when only Yahoo can serve */
  activeSession(){
    if(!this.brokerFeed) return null;
    try{
      const c = this.db.get(`select id,broker from connectors where status='ACTIVE' order by created_at limit 1`);
      return c || null;
    }catch(e){ return null; }
  }

  /* ==================== v11 Task 1: broker tick stream lifecycle ==================== */
  /** instruments to subscribe — every instrument row (the master keeps them broker-mappable) */
  _streamSymbols(){
    try{ return this.db.all('select symbol from instruments order by symbol').map(r=>r.symbol); }
    catch(e){ return []; }
  }
  /** idempotent: start the Python broker stream for the ACTIVE session (if any).
      Never throws — the feed degrades to the REST/Yahoo path on any failure. */
  async ensureStream(){
    if(!this.engine || !this.brokerFeed) return this.stream;
    const session = this.activeSession();
    if(!session){
      if(this.stream.active){ try{ await this.engine.streamControl({broker: this.stream.broker, action:'stop'}); }catch(e){} }
      this.stream = {cursor:0, broker:null, connectorId:null, active:false, ticks:this.stream.ticks||0,
                     orders:this.stream.orders||0, lastError:null, startedAt:null, mode:null};
      return this.stream;
    }
    if(this.stream.active && this.stream.connectorId === session.id && this.stream.broker === String(session.broker).toLowerCase())
      return this.stream;                          // already streaming the right session
    try{
      const adapter = this.brokerFeed.registry.adapterFor(session.id);
      if(!adapter || typeof adapter.streamInfo !== 'function') { this.stream.lastError = 'adapter has no stream descriptor'; return this.stream; }
      const info = adapter.streamInfo(this._streamSymbols());
      const r = await this.engine.streamControl({broker: info.broker, action:'start', symbols: this._streamSymbols(),
                                                 config: info.config, instruments: info.instruments});
      if(r && r.ok){
        this.stream = {cursor:0, broker:info.broker, connectorId:session.id, active:true,
                       ticks:this.stream.ticks||0, orders:this.stream.orders||0, lastError:null,
                       startedAt:new Date().toISOString(), mode:'websocket'};
        this.alert('OK', 'Broker stream live', info.broker + ' WebSocket ticks flowing through the Python engine (ws.kite-style normalized feed).');
        if(!this._streamPulling) this._streamPullLoop().catch(()=>{});
      } else {
        this.stream.lastError = (r && r.error) || 'stream start refused';
      }
    }catch(e){
      this.stream.lastError = String(e.message || e).slice(0, 200);
      if(this.errors) this.errors.record('stream', this.stream.lastError, session.broker);
    }
    return this.stream;
  }
  /** background NDJSON pull: holds each request open up to 12 s, ingests ticks
      sub-second as they arrive, resumes from the engine cursor. Reconnects forever
      while an ACTIVE broker session exists — the REST feed keeps flowing meanwhile. */
  async _streamPullLoop(){
    if(this._streamPulling) return;
    this._streamPulling = true;
    while(!this._streamStopped){
      if(!this.stream.active || !this.engine){ await new Promise(r=>setTimeout(r, 3000)); continue; }
      try{
        const r = await this.engine.streamEvents({cursor:this.stream.cursor, broker:this.stream.broker, maxSeconds:12});
        for(const ev of (r.events||[])) this.ingestStreamEvent(ev);
        this.stream.cursor = r.cursor || this.stream.cursor;
        const st = (r.status || {});
        if(st.connected === false && this.stream.active){
          // the engine socket dropped — it reconnects on its own; surface honestly
          this.stream.mode = 'websocket (reconnecting)';
        } else if(st.connected === true){ this.stream.mode = 'websocket'; }
      }catch(e){
        this.stream.lastError = String(e.message || e).slice(0, 160);
        await new Promise(r=>setTimeout(r, 2500));
      }
      await new Promise(r=>setTimeout(r, 150));
    }
    this._streamPulling = false;
  }
  /** ONE normalized engine event → quote update + Hub push (browser WS clients).
      Order-status events flow through on the 'orders' channel. */
  ingestStreamEvent(ev){
    if(!ev || typeof ev !== 'object') return;
    if(ev.type === 'order'){
      this.stream.orders = (this.stream.orders||0) + 1;
      this.hub.publish('orders', {type:'broker.order_event', source:ev.source, brokerOrderId:ev.broker_order_id||'', status:ev.status||'', ts:ev.ts_ist||null});
      return;
    }
    const symbol = String(ev.symbol || '');
    if(!symbol || ev.ltp == null || !isFinite(Number(ev.ltp))) return;
    const ltp = Number(ev.ltp);
    const prev = this.quotes.get(symbol);
    const chg = (prev && prev.prevClose && ltp) ? (ltp - prev.prevClose)/prev.prevClose*100 : prev ? prev.chg : null;
    this.quotes.set(symbol, {ltp, chg, ts:Date.now(), provider:'broker:' + (ev.source||this.stream.broker),
                             stale:false, prevClose: prev ? prev.prevClose : null, source:'broker-stream'});
    this.stale = false; this.lastError = null;
    this.stream.ticks = (this.stream.ticks||0) + 1;
    /* live ticks to the browser: legacy compact shape on 'ticks' + full canonical
       event on 'stream' (bid/ask/volume/oi + IST wall time + source broker) */
    this.hub.publish('ticks', {type:'tick', symbol, ltp, chg, ts:Date.now()});
    this.hub.publish('stream', {type:'tick', symbol, ltp, bid:ev.bid, ask:ev.ask, volume:ev.volume,
                                oi:ev.oi, ts:ev.ts_ist, source:ev.source||this.stream.broker});
  }
  /** stream state for /api/market/status — feedSource is the ONE wire answer */
  streamStatus(){
    const s = this.stream || {};
    return {active: !!s.active, broker: s.broker||null, connectorId: s.connectorId||null, mode: s.mode||null,
            cursor: s.cursor||0, ticks: s.ticks||0, orderEvents: s.orders||0,
            lastError: s.lastError||null, startedAt: s.startedAt||null};
  }
  yahooSymbol(symbol){ const i = this.db.get('select yahoo from instruments where symbol=?', symbol); return i ? i.yahoo : null; }
  async yahooChart(sym, range='1d', interval='1m'){
    const host = this.yahooHosts[this.yahooIdx++ % this.yahooHosts.length];
    const url = `https://${host}/v8/finance/chart/${encodeURIComponent(sym)}?range=${range}&interval=${interval}&includePrePost=false`;
    while(!this.limiter.take()) await new Promise(r=>setTimeout(r, 60));
    return fetchJson(url);
  }
  parseChart(json){
    const r = json && json.chart && json.chart.result && json.chart.result[0];
    if(!r) throw new Error('empty chart');
    const m = r.meta || {};
    const q = (r.indicators && r.indicators.quote && r.indicators.quote[0]) || {};
    const bars = (r.timestamp||[]).map((ts,i)=>({ts:ts*1000,
      o:q.open&&q.open[i], h:q.high&&q.high[i], l:q.low&&q.low[i], c:q.close&&q.close[i], v:q.volume&&q.volume[i]}))
      .filter(b=>b.c!=null);
    const prev = m.chartPreviousClose != null ? m.chartPreviousClose : (m.regularMarketPrice != null ? m.regularMarketPrice : null);
    const chg = (prev && m.regularMarketPrice != null) ? (m.regularMarketPrice - prev)/prev*100 : (m.regularMarketChangePercent ?? null);
    return {price: m.regularMarketPrice, chg, bars, marketTime: (m.regularMarketTime||0)*1000, currency: m.currency, exchange: m.fullExchangeName};
  }
  /** one symbol through the ACTIVE broker's quote API (Python gateway). Throws on failure. */
  async brokerQuote(session, symbol){
    const err = this.brokerErrors.get(session.broker);
    if(err && Date.now() - err.at < 60000) throw new Error(err.error);   // 60 s circuit breaker per broker
    const adapter = this.brokerFeed.registry.adapterFor(session.id);
    if(!adapter || typeof adapter.quotes !== 'function') throw new Error('no broker quote adapter');
    const r = await adapter.quotes([symbol]);
    const row = (r || {})[symbol];
    if(!row || row.error || row.ltp == null) throw new Error((row && row.error) || 'broker returned no quote for ' + symbol);
    return {ltp: row.ltp, prevClose: row.prevClose ?? null};
  }
  async refreshOne(symbol){
    const session = this.activeSession();
    /* ---- broker-first: the ACTIVE connector's own market-data API ---- */
    if(session){
      try{
        const q = await this.brokerQuote(session, symbol);
        const prevClose = q.prevClose ?? (this.quotes.get(symbol) || {}).prevClose;
        const chg = (prevClose && q.ltp) ? (q.ltp - prevClose)/prevClose*100 : (this.quotes.get(symbol) || {}).chg ?? null;
        this.quotes.set(symbol, {ltp:q.ltp, chg, ts:Date.now(), provider:'broker:'+session.broker, stale:false,
                                 prevClose, source:'broker'});
        this.stale = false; this.lastError = null;
        this.hub.publish('ticks', {type:'tick', symbol, ltp:q.ltp, chg, ts:Date.now()});
        return;
      }catch(e){
        this.brokerErrors.set(session.broker, {error:String(e.message||e).slice(0,200), at:Date.now()});
        if(this.errors) this.errors.record('feed.broker', String(e.message||e).slice(0,200), session.broker + ' ' + symbol);
        /* fall through to Yahoo — the fallback is intentional and tagged as such */
      }
    }
    /* ---- fallback: Yahoo public feed ---- */
    const y = this.yahooSymbol(symbol);
    if(!y) return;
    try{
      const data = await this.yahooChart(y, '1d', '1m');
      const p = this.parseChart(data);
      const prev = this.quotes.get(symbol);
      this.quotes.set(symbol, {ltp:p.price, chg:p.chg, ts:Date.now(), provider: session ? 'yahoo (fallback)' : 'yahoo', stale:false,
                               prevClose:prev?prev.prevClose:p.price, source:'yahoo'});
      this.stale = false; this.lastError = null;
      // cache 1m bars at most once a minute (quotes still stream every cycle)
      if(p.bars.length && this._candleFlush){
        this._candleFlush = false;
        const stmt = this.db.raw.prepare('insert or replace into candles (symbol,ts,o,h,l,c,v) values (?,?,?,?,?,?,?)');
        this.db.exec('begin');
        for(const b of p.bars.slice(-120)) stmt.run(symbol, b.ts, b.o, b.h, b.l, b.c, b.v||0);
        this.db.exec('commit');
      }
      this.hub.publish('ticks', {type:'tick', symbol, ltp:p.price, chg:p.chg, ts:Date.now()});
    }catch(e){
      this.lastError = String(e.message || e);
      if(this.errors) this.errors.record('feed', this.lastError, symbol);
      const q = this.quotes.get(symbol);
      if(q && Date.now() - q.ts > 30000 && !this.stale){
        this.stale = true;
        this.alert('WARN', 'Market data stale', 'feed unreachable from this host (' + this.lastError + '). Values shown with age; entries pause per failure policy. Add a broker feed or run on a machine with open access.');
      }
    }
  }
  async refreshAll(){
    const symbols = this.db.all(`select symbol from instruments`).map(r=>r.symbol);
    for(const s of symbols) await this.refreshOne(s);
  }
  start(intervalMs=5000){
    this.stop();
    this._streamStopped = false;
    const loop = async ()=>{
      if(this._running) return;              // never overlap cycles when the feed is slow
      this._running = true;
      try{ await this.refreshAll(); }catch(e){}
      this._running = false;
    };
    loop();
    this.timer = setInterval(loop, intervalMs);
    this.candleTimer = setInterval(()=>{ this._candleFlush = true; }, 60000);  // persist candles once a minute
    /* v11: broker WebSocket stream supervisor — starts/stops the Python-side
       stream as ACTIVE sessions come and go (idempotent, self-healing) */
    this.streamTimer = setInterval(()=>{ this.ensureStream().catch(()=>{}); }, 15000);
    this.ensureStream().catch(()=>{});
  }
  stop(){ if(this.timer) clearInterval(this.timer); if(this.candleTimer) clearInterval(this.candleTimer); if(this.streamTimer) clearInterval(this.streamTimer);
    this.timer = this.candleTimer = this.streamTimer = null; this._streamStopped = true; }
  snapshot(){ const o = {}; for(const [k,v] of this.quotes) o[k] = v; return o; }
  /** feed status — honestly tagged with the ACTIVE source. /api/market/status serves this:
      feedSource 'broker:<slug>' when the broker owns the feed (WebSocket stream or the
      REST quotes path), 'yahoo' only when no broker stream/session can serve. */
  status(){
    const session = this.activeSession();
    const brokerErr = session ? this.brokerErrors.get(session.broker) : null;
    const perSymbol = {};
    for(const [k,v] of this.quotes) perSymbol[k] = v.provider || null;
    const providers = [...new Set([...this.quotes.values()].map(v=>v.provider).filter(Boolean))];
    let sessions = 0;
    try{ sessions = this.db.get(`select count(*) as c from connectors where status='ACTIVE'`).c; }catch(e){}
    const st = this.stream || {};
    const streamLive = !!(st.active && st.broker);
    const feedSource = streamLive ? ('broker:' + st.broker)
      : session ? ('broker:' + String(session.broker).toLowerCase()) : 'yahoo';
    return {stale:this.stale, lastError:this.lastError,
            provider: session ? 'broker' : 'yahoo',
            providerDetail: streamLive ? ('broker:' + st.broker + ' (WebSocket stream · ' + (st.mode||'') + ' · ' + (st.ticks||0) + ' ticks)')
              : session ? ('broker:' + session.broker + (brokerErr ? ' (broker feed failing — serving yahoo fallback: ' + brokerErr.error + ')' : ''))
              : 'yahoo (public feed — no ACTIVE broker session)',
            feedSource,
            stream: this.streamStatus(),
            activeBroker: session ? session.broker : null,
            activeConnectorId: session ? session.id : null,
            brokerSessions: sessions,
            providers, perSymbol,
            symbols:this.quotes.size, ts:Date.now()};
  }
  /** v9.2 broker-first history: the ACTIVE adapter's documented historical_candles
      endpoint (8 s cap). Returns the RAW broker payload, or null when no ACTIVE
      session / no documented interval mapping / any failure — callers fall back to
      Yahoo. Never throws. */
  async brokerRawHistory(symbol, range='2y', interval='1d'){
    try{
      if(!this.brokerFeed) return null;
      const session = this.activeSession();
      if(!session) return null;
      const nat = nativeHistoryRequest(session.broker, interval, range);
      if(!nat) return null;
      const a = this.brokerFeed.registry.adapterFor(session.id);
      if(!a || typeof a.historicalCandles !== 'function') return null;
      const raw = await Promise.race([
        a.historicalCandles(symbol, nat.interval, nat.range),
        new Promise((_, rej) => setTimeout(() => rej(new Error('broker history timeout (8s)')), 8000)),
      ]);
      return raw || null;
    }catch(e){
      if(this.errors) this.errors.record('feed.broker.history', String(e.message || e).slice(0, 200), symbol + ' ' + interval);
      return null;
    }
  }

  /** real historical bars for research — broker-first, then cache, then provider */
  async bars(symbol, range='2y', interval='1d'){
    /* ---- v9.2 broker-first: the ACTIVE session's own historical endpoint ---- */
    const raw = await this.brokerRawHistory(symbol, range, interval);
    if(raw){
      const bb = parseBrokerCandles(raw);
      if(bb.length >= 30){
        bb.sort((a, b) => a.t - b.t);
        return bb.map(b => ({t: b.t, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v || 0}));
      }
    }
    if(interval === '1d' && (range === '2y' || range === '1y' || range === '3y')){
      const rows = this.db.all(`select ts,o,h,l,c,v from candles where symbol=? order by ts`, symbol);
      if(interval === '1d' && rows.length < 30){ /* cache likely only has 1m bars — fetch fresh */ }
      else if(rows.length >= 30) return rows.map(r=>({t:r.ts, o:r.o, h:r.h, l:r.l, c:r.c, v:r.v}));
    }
    const y = this.yahooSymbol(symbol);
    if(!y) return [];
    const data = await this.yahooChart(y, capRangeForInterval(range, interval), interval);
    const p = this.parseChart(data);
    if(interval === '1d'){
      const stmt = this.db.raw.prepare('insert or replace into candles (symbol,ts,o,h,l,c,v) values (?,?,?,?,?,?,?)');
      for(const b of p.bars) stmt.run(symbol, b.ts, b.o, b.h, b.l, b.c, b.v||0);
    }
    // ONE shape for every caller (engine, chart, replay): epoch-ms epoch in `t` (daily cache path already does this)
    return p.bars.map(b=>({t: b.t != null ? b.t : b.ts, o:b.o, h:b.h, l:b.l, c:b.c, v:b.v||0}));
  }
}
module.exports = {MarketData, fetchJson, RateLimiter, nativeHistoryRequest, parseBrokerCandles};
