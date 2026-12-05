'use strict';
/* Bridge to the Python research engine (stdlib HTTP service on :8111).
   The engine is a separate process (engine/serve.py) — the same engine runs
   backtests, replay and live evaluation (§10.7). */
const {fetchJson} = require('./marketdata');
class EngineBridge {
  constructor(url = process.env.ENGINE_URL || 'http://127.0.0.1:8111'){
    this.url = url; this.healthy = false;
  }
  async health(){
    try{ const r = await fetchJson(this.url + '/health', {}, 2500); this.healthy = !!(r && r.ok); }
    catch(e){ this.healthy = false; }
    return this.healthy;
  }
  async post(path, body, timeoutMs=120000){
    const ctrl = new AbortController(); const t = setTimeout(()=>ctrl.abort(), timeoutMs);
    try{
      const res = await fetch(this.url + path, {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(body), signal: ctrl.signal});
      if(!res.ok) throw new Error('engine HTTP ' + res.status + ': ' + (await res.text()).slice(0,300));
      return await res.json();
    } finally { clearTimeout(t); }
  }
  backtest(payload){ return this.post('/backtest', payload); }
  compile(definition){ return this.post('/compile', {definition}); }
  indicators(series, kind, params){ return this.post('/indicators', {series, kind, params}); }
  replay(payload){ return this.post('/replay', payload); }

  /* ---------- v11 Task 1: broker WebSocket stream (Python side) ----------
     Stream control + NDJSON tick push. The engine owns the actual broker
     sockets (asyncio + ssl, stdlib only); Node consumes normalized events and
     re-publishes them to browser WebSocket clients via the Hub. */
  streamControl(payload, timeoutMs=8000){ return this.post('/stream/subscribe', payload, timeoutMs); }
  async streamStatus(timeoutMs=4000){
    try{
      const ctrl = new AbortController(); const t = setTimeout(()=>ctrl.abort(), timeoutMs);
      try{
        const res = await fetch(this.url + '/stream/status', {signal: ctrl.signal});
        if(!res.ok) return null;
        return await res.json();
      } finally { clearTimeout(t); }
    }catch(e){ return null; }
  }
  /** ONE NDJSON pull from the engine: resolves {events, cursor, status}.
      The engine holds the connection open up to `maxSeconds` (55 s cap) writing
      lines as ticks arrive; this reads until the closing `_cursor` line (or the
      abort timer) so the consumer gets true push semantics. */
  async streamEvents({cursor=0, broker=null, maxSeconds=8, timeoutMs}={}){
    const tmo = timeoutMs || Math.min((maxSeconds + 5) * 1000, 65000);
    const ctrl = new AbortController(); const t = setTimeout(()=>ctrl.abort(), tmo);
    const q = new URLSearchParams({cursor: String(cursor), maxSeconds: String(Math.min(maxSeconds, 55))});
    if(broker) q.set('broker', String(broker));
    try{
      const res = await fetch(this.url + '/stream/events?' + q.toString(), {signal: ctrl.signal});
      if(!res.ok) throw new Error('stream HTTP ' + res.status);
      const text = await res.text();
      const events = []; let outCursor = cursor; let status = null; let error = null;
      for(const lineRaw of text.split('\n')){
        const line = lineRaw.trim();
        if(!line) continue;
        let obj; try{ obj = JSON.parse(line); }catch(e){ continue; }
        if(obj._cursor != null){ outCursor = obj._cursor; status = obj._status || status; continue; }
        if(obj._error){ error = obj._error; continue; }
        if(obj.hb || obj.cursor != null && obj.ltp == null && obj.type == null) continue;   // heartbeat
        if(obj.seq != null && (obj.ltp != null || obj.type === 'order')) events.push(obj);
      }
      return {events, cursor: outCursor, status, error};
    } finally { clearTimeout(t); }
  }
}
module.exports = {EngineBridge};
