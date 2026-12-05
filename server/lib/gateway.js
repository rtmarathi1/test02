'use strict';
/* Python gateway client — the Node server's ONLY path to the broker APIs.
   Every real-broker HTTP call (auth, orders, positions, funds, quotes) is executed by the
   Python engine's broker gateway on :8111/gateway/{broker}/{action}; this client
   carries the decrypted per-connection config + instrument rows over localhost.
   The gateway is stateless: tokens produced by logins are persisted here (encrypted
   at rest) and passed back on every subsequent call. */

const {fetchJson} = require('./marketdata');

class Gateway {
  constructor(base){ this.base = base || process.env.ENGINE_URL || 'http://127.0.0.1:8111'; }
  /** POST /gateway/{broker}/{action} → {ok:true,result}|{ok:false,error}.
      Broker failures arrive as HTTP 502 WITH a JSON body — parse it whatever the status;
      only a genuine network failure (engine down) becomes the "unreachable" error.
      An unknown broker arrives as HTTP 400 {code:'INVALID_BROKER'} — surfaced verbatim. */
  async call(broker, action, payload={}){
    let res, r=null;
    try{
      res = await fetch(this.base + '/gateway/' + encodeURIComponent(broker) + '/' + encodeURIComponent(action),
        {method:'POST', headers:{'Content-Type':'application/json'}, body: JSON.stringify(payload),
         signal: AbortSignal.timeout(20000)});
    }catch(e){
      throw new Error('Python engine gateway unreachable on ' + this.base +
        ' — no broker connection is possible without it. Action: start the engine (start.sh does this automatically): python3 engine/serve.py');
    }
    try{ r = await res.json(); }catch(e){}
    if(r && r.ok === true) return r.result;
    const err = new Error((r && r.error) || ('gateway ' + action + ' failed (HTTP ' + res.status + ')'));
    if(r && r.code) err.code = r.code;
    throw err;
  }
  async catalog(){
    const r = await fetchJson(this.base + '/gateway/catalog', {}, 8000);
    return (r && r.brokers) || {};
  }
  /** GET /gateway/meta — the Python registry (slugs, auth modes, OAuth URLs, fields).
      The single source of truth for broker metadata; /api/brokers/meta serves it. */
  async meta(){
    const r = await fetchJson(this.base + '/gateway/meta', {}, 8000);
    return (r && r.ok && r.brokers) ? r : null;
  }
}

module.exports = {Gateway};
