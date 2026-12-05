'use strict';
/* Minimal HTTP router (zero dependencies) */
class Router {
  constructor(){ this.routes = []; }
  add(method, pattern, ...handlers){
    // pattern like /api/orders/:id  ->  regex with named groups; handlers chain as middleware
    const names = [];
    const rx = new RegExp('^' + pattern.replace(/:[^/]+/g, (m)=>{ names.push(m.slice(1)); return '([^/]+)'; }) + '$');
    this.routes.push({method, rx, names, handlers: handlers.flat()});
    return this;
  }
  get(p, ...h){ return this.add('GET', p, ...h); }
  post(p, ...h){ return this.add('POST', p, ...h); }
  put(p, ...h){ return this.add('PUT', p, ...h); }
  delete(p, ...h){ return this.add('DELETE', p, ...h); }
  match(method, path){
    for(const r of this.routes){
      if(r.method !== method) continue;
      const m = r.rx.exec(path);
      if(m){ const params = {}; r.names.forEach((n,i)=>params[n]=decodeURIComponent(m[i+1])); return {handlers:r.handlers, params}; }
    }
    return null;
  }
}
function json(res, code, obj){
  const body = JSON.stringify(obj);
  res.writeHead(code, {'Content-Type':'application/json; charset=utf-8', 'Content-Length':Buffer.byteLength(body)});
  res.end(body);
}
/* HTML escape for the few server-rendered pages (OAuth callback result screens).
   Escapes &, <, >, " and ' so broker-delivered query values can never inject markup. */
function esc(s){
  return String(s == null ? '' : s)
    .replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')
    .replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}
function readBody(req, limit=2_000_000){
  return new Promise((resolve, reject)=>{
    let size = 0; const chunks = [];
    req.on('data', c=>{ size += c.length; if(size>limit){ reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', ()=>{ try{ resolve(chunks.length? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }catch(e){ reject(new Error('invalid JSON body')); } });
    req.on('error', reject);
  });
}
/* raw bytes for HMAC verification (webhooks) — the signature is computed over the
   EXACT wire body; any re-serialisation would break it. Default cap 64 KB. */
function readRawBody(req, limit=65536){
  return new Promise((resolve, reject)=>{
    let size = 0; const chunks = [];
    req.on('data', c=>{ size += c.length; if(size>limit){ reject(new Error('webhook body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', ()=>resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
module.exports = {Router, json, readBody, readRawBody, esc};
