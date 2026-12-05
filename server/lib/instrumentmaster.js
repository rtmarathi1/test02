'use strict';
/* Instrument-master job: fills the per-broker symbol/token columns of the `instruments`
   table from the broker master files, so the live adapters can resolve every symbol.
   Sources (public, no auth needed):
     · Upstox  https://assets.upstox.com/market-quote/instruments/exchange/NSE.csv.gz  (gzipped CSV, refreshed ~6 AM daily)
     · Dhan    https://images.dhan.co/api-data/api-scrip-master.csv                    (plain CSV)
     · generic CSV import via the API (any broker) with an explicit column mapping
   Zerodha/Angel/Fyers masters need an authenticated session — import them as generic CSV.
   Lot sizes are taken from the front-month FUT row when available (the F&O lot is what
   the risk engine needs); equities keep lot 1. */
const zlib = require('zlib');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36';

/* --- tiny CSV parser (quoted fields, CRLF) --- */
function parseCsv(text){
  const rows = [];
  let row = [], field = '', inQ = false;
  for(let i = 0; i < text.length; i++){
    const c = text[i];
    if(inQ){
      if(c === '"'){ if(text[i+1] === '"'){ field += '"'; i++; } else inQ = false; }
      else field += c;
    } else if(c === '"'){ inQ = true; }
    else if(c === ','){ row.push(field); field = ''; }
    else if(c === '\n'){ row.push(field); field = ''; if(row.some(v=>v!=='')) rows.push(row); row = []; }
    else if(c === '\r'){ /* skip */ }
    else field += c;
  }
  if(field !== '' || row.length){ row.push(field); if(row.some(v=>v!=='')) rows.push(row); }
  const header = rows.shift() || [];
  return rows.map(r=>{
    const o = {};
    header.forEach((h, i)=>{ o[h.trim().replace(/^"|"$/g, '')] = (r[i] ?? '').trim(); });
    return o;
  });
}

/* index display-name → internal symbol (Upstox uses names for INDEX rows) */
const INDEX_NAME_MAP = {'Nifty 50':'NIFTY', 'NIFTY 50':'NIFTY', 'Nifty Bank':'BANKNIFTY', 'NIFTY BANK':'BANKNIFTY', 'India VIX':'INDIA VIX'};
const INDEX_ALIASES = {};    // internal symbol -> display-name aliases found in the master files
for(const [name, sym] of Object.entries(INDEX_NAME_MAP)){ (INDEX_ALIASES[sym] = INDEX_ALIASES[sym] || []).push(name); }

function instrumentList(db){
  return db.all(`select symbol, name, kind, lot from instruments`);
}

/** one broker mapping pass over already-parsed rows (pure — testable offline) */
function applyRows(db, broker, rows, opts={}){
  const insts = instrumentList(db);
  const eqBySymbol = new Map(), idxByName = new Map(), futByBase = new Map();
  for(const r of rows){
    if(broker === 'UPSTOX'){
      const type = (r.instrument_type || '').toUpperCase();
      if(type === 'EQUITY') eqBySymbol.set(r.tradingsymbol, r);
      else if(type === 'INDEX') idxByName.set((r.name || '').trim(), r);
      else if(type === 'FUTIDX' || type === 'FUTSTK'){ const base = (r.tradingsymbol || '').replace(/(\d{2}(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)FUT|FUT)$/i, ''); if(base) futByBase.set(base, r); }
    } else if(broker === 'DHAN'){
      const sem = (r.SEM_INSTRUMENT_NAME || r.SEM_INSTRUMENT || '').toUpperCase();
      const sym = (r.SEM_TRADING_SYMBOL || '').trim();
      if(sem === 'EQUITY') eqBySymbol.set(sym, r);
      else if(sem === 'INDEX') idxByName.set((r.SEM_SM_SYMBOL_NAME || sym).trim(), r);
      else if(sem === 'FUTIDX' || sem === 'FUTSTK') futByBase.set(sym, r);
    } else if(broker === 'ANGEL'){
      const seg = (r.exch_seg || '').toUpperCase(), it = (r.instrumenttype || '').toUpperCase();
      if(seg === 'NSE' && (it === 'EQ' || it === '')){
        const s = String(r.symbol || '');
        if(/-EQ$/.test(s)) eqBySymbol.set(s.slice(0, -3), r);      // only the main -EQ series (cash market)
      }
      else if(seg === 'NSE' && it === 'AMXIDX') idxByName.set(String(r.symbol || '').trim(), r);
      else if(seg === 'NFO' && (it === 'FUTIDX' || it === 'FUTSTK')) futByBase.set(String(r.name || '').trim().toUpperCase(), r);
    } else if(broker === 'FYERS'){
      // pre-normalised rows from fetchFyersRows(): {__id,__name,__lot,__symbol,__base}
      const base = String(r.__base || '').trim().toUpperCase();
      if(base && /FUT$/.test(String(r.__name || '').trim())) futByBase.set(base, r);
    } else { /* generic: caller pre-normalised rows into {symbol, token, tradingsymbol, lot, fut} buckets */ }
    if(opts.maxRows && (eqBySymbol.size + idxByName.size + futByBase.size) > opts.maxRows) break;
  }
  const res = {matched: [], missing: [], lotUpdates: 0, ts: new Date().toISOString()};
  for(const inst of insts){
    let row = null, futRow = null;
    if(inst.kind === 'index' || inst.kind === 'volatility'){
      const aliases = [inst.symbol, inst.name || '', ...(INDEX_ALIASES[inst.symbol] || [])];
      row = aliases.map(a=>idxByName.get(a.trim())).find(Boolean);
      futRow = futByBase.get(inst.symbol);
    } else {
      row = eqBySymbol.get(inst.symbol);
      futRow = futByBase.get(inst.symbol);
    }
    // Fyers publishes no equity-cash file: the F&O master's FUT row IS the match for the
    // underlying — lot from it, symbol from the documented cash/index symbology.
    // Indices without F&O futures (INDIA VIX) map via the documented index codes directly.
    if(broker === 'FYERS' && !row && futRow) row = futRow;
    if(broker === 'FYERS' && !row && FYERS_INDEX_CODES[inst.symbol]) row = {__lot: String(inst.lot)};
    if(!row){ res.missing.push(inst.symbol); continue; }
    if(broker === 'UPSTOX'){
      db.run(`update instruments set upstox_key=?, upstox_tradingsymbol=?, updated_at=? where symbol=?`,
        row.instrument_key, row.tradingsymbol, res.ts, inst.symbol);
    } else if(broker === 'DHAN'){
      db.run(`update instruments set dhan_security_id=?, dhan_symbol=?, updated_at=? where symbol=?`,
        row.SEM_SMST_SECURITY_ID || '', row.SEM_CUSTOM_SYMBOL || row.SEM_TRADING_SYMBOL || '', res.ts, inst.symbol);
    } else if(broker === 'ANGEL'){
      db.run(`update instruments set angel_symbol=?, angel_token=?, updated_at=? where symbol=?`,
        row.symbol, row.token, res.ts, inst.symbol);
    } else if(broker === 'FYERS'){
      // F&O master confirms the underlying + lot; cash/index symbols use the documented Fyers
      // symbology (NSE:SYM-EQ · NSE:NIFTY50-INDEX) grounded in that match
      const f = FYERS_INDEX_CODES[inst.symbol] || ('NSE:' + inst.symbol + '-EQ');
      db.run(`update instruments set fyers_symbol=?, updated_at=? where symbol=?`, f, res.ts, inst.symbol);
    } else if(broker === 'GENERIC'){
      db.run(`update instruments set ${opts.colName}=? where symbol=?`, String(row.__token || ''), inst.symbol);
    }
    const lot = parseInt((futRow && (futRow.lot_size ?? futRow.SEM_LOT_UNITS ?? futRow.lotsize ?? futRow.__lot)) || '0', 10);
    // F&O lot sizes apply to index/derivative instruments only — equities trade in units (lot 1)
    if(lot > 0 && lot !== inst.lot && (inst.kind === 'index' || inst.kind === 'volatility')){
      db.run(`update instruments set lot=? where symbol=?`, lot, inst.symbol);
      res.lotUpdates++;
    }
    res.matched.push(inst.symbol);
  }
  return res;
}

async function download(url, timeoutMs = 60000){
  const ctrl = new AbortController(); const t = setTimeout(()=>ctrl.abort(), timeoutMs);
  try{
    const res = await globalThis.fetch(url, {signal: ctrl.signal, headers:{'User-Agent': UA}});
    if(!res.ok) throw new Error('HTTP ' + res.status + ' for ' + url);
    return Buffer.from(await res.arrayBuffer());
  } finally { clearTimeout(t); }
}

async function fetchUpstoxRows(){
  const buf = await download('https://assets.upstox.com/market-quote/instruments/exchange/NSE.csv.gz');
  return parseCsv(zlib.gunzipSync(buf).toString('utf8'));
}
async function fetchDhanRows(){
  const buf = await download('https://images.dhan.co/api-data/api-scrip-master.csv');
  return parseCsv(buf.toString('utf8'));
}
/* Angel One: one big public JSON array (~36 MB) — token/symbol/name/lotsize/instrumenttype/exch_seg.
   Equities: exch_seg NSE · instrumenttype EQ · symbol 'RELIANCE-EQ'. Indices: instrumenttype AMXIDX. */
async function fetchAngelRows(){
  const ctrl = new AbortController(); const t = setTimeout(()=>ctrl.abort(), 120000);
  try{
    const res = await globalThis.fetch('https://margincalculator.angelbroking.com/OpenAPI_File/files/OpenAPIScripMaster.json',
      {signal: ctrl.signal, headers:{'User-Agent': UA}});
    if(!res.ok) throw new Error('HTTP ' + res.status + ' for OpenAPIScripMaster.json');
    const text = await res.text();
    if(text.length > 140 * 1024 * 1024) throw new Error('angel master too large: ' + Math.round(text.length/1048576) + ' MB');
    const arr = JSON.parse(text);
    if(!Array.isArray(arr)) throw new Error('angel master: unexpected shape');
    return arr;
  } finally { clearTimeout(t); }
}
/* Fyers: the public sym_details files. The equity-cash file is not published; the F&O master
   (NSE_FO.csv, comma-separated, NO header) carries every underlying with lot sizes and the
   official Fyers symbol format. Cash symbols use the documented symbology NSE:SYM-EQ and
   index codes NSE:NIFTY50-INDEX etc., grounded in the master-matched underlying. */
async function fetchFyersRows(){
  const buf = await download('https://public.fyers.in/sym_details/NSE_FO.csv', 90000);
  const text = buf.toString('utf8');
  const rows = [];
  for(const line of text.split('\n')){
    if(!line || line.length < 10) continue;
    const c = line.split(',');
    if(c.length < 15) continue;
    rows.push({__id: c[0], __name: c[1], __lot: c[3], __symbol: c[9], __base: c[13]});
  }
  return rows;
}
const FYERS_INDEX_CODES = {NIFTY:'NSE:NIFTY50-INDEX', BANKNIFTY:'NSE:BANKNIFTY-INDEX', 'INDIA VIX':'NSE:INDIAVIX-INDEX'};

/** run the whole job for one broker; returns a human-readable result */
async function runJob(db, broker){
  if(broker === 'UPSTOX'){
    const rows = await fetchUpstoxRows();
    return {broker, ...applyRows(db, 'UPSTOX', rows), source:'assets.upstox.com/market-quote/instruments/exchange/NSE.csv.gz'};
  }
  if(broker === 'DHAN'){
    const rows = await fetchDhanRows();
    return {broker, ...applyRows(db, 'DHAN', rows), source:'images.dhan.co/api-data/api-scrip-master.csv'};
  }
  if(broker === 'ANGEL'){
    const rows = await fetchAngelRows();
    return {broker, ...applyRows(db, 'ANGEL', rows), source:'margincalculator.angelbroking.com OpenAPIScripMaster.json'};
  }
  if(broker === 'FYERS'){
    const rows = await fetchFyersRows();
    return {broker, ...applyRows(db, 'FYERS', rows), source:'public.fyers.in/sym_details/NSE_FO.csv (lots+underlying) · cash symbols per documented symbology'};
  }
  throw new Error('no reachable public master for ' + broker + ' — archives.kite.trade may be blocked from this network; import its CSV via POST /api/instruments/import (column kite_tradingsymbol)');
}

/** generic CSV import (any broker): {csv, columnMap:{symbol, token, lot?}, broker-column like kite_tradingsymbol} */
function importGeneric(db, {csv, columnMap, targetCol}){
  const rows = parseCsv(csv);
  const norm = [];
  for(const r of rows){
    const sym = r[columnMap.symbol]; if(!sym) continue;
    norm.push({symbol: sym, __token: r[columnMap.token], lot: columnMap.lot ? r[columnMap.lot] : ''});
  }
  const res = {matched: [], missing: [], lotUpdates: 0, ts: new Date().toISOString()};
  const eqBySymbol = new Map();
  for(const r of norm) eqBySymbol.set(r.symbol, r);
  if(!/^[a-z_]+$/.test(targetCol || '')) throw new Error('invalid target column');
  const cols = db.prepare('pragma table_info(instruments)').all().map(c=>c.name);
  if(!cols.includes(targetCol)) throw new Error('unknown instrument column: ' + targetCol);
  for(const inst of instrumentList(db)){
    const row = eqBySymbol.get(inst.symbol);
    if(!row){ res.missing.push(inst.symbol); continue; }
    db.run(`update instruments set ${targetCol}=?, updated_at=? where symbol=?`, String(row.__token || ''), res.ts, inst.symbol);
    res.matched.push(inst.symbol);
  }
  return {broker: 'GENERIC→' + targetCol, ...res};
}

function status(db){
  return db.all(`select symbol, kind, lot,
    upstox_key is not null as upstox, dhan_security_id is not null as dhan,
    kite_tradingsymbol is not null as kite, angel_token is not null as angel, fyers_symbol is not null as fyers
    from instruments order by symbol`);
}
module.exports = {parseCsv, applyRows, runJob, importGeneric, status, fetchUpstoxRows, fetchDhanRows, fetchAngelRows, fetchFyersRows, INDEX_NAME_MAP, FYERS_INDEX_CODES};
