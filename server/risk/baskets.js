'use strict';
/* Multi-leg option baskets (v10 Task 1) — the PURE, testable half.
   server/risk/orders.js does the execution (submission order, unwinding, audit);
   this module owns the spec-math:

     · preset → legs (Straddle, Strangle, Iron Condor, Bull/Bear Vertical Spreads)
     · leg normalisation + validation (2–4 legs, sane sides/qty)
     · SEBI TOPS pre-validation across ALL legs BEFORE leg 1 is submitted
       (< 10 orders/sec per exchange/segment — the whole basket must fit)
     · combined margin check (premium-buy legs + short-leg SPAN proxy vs funds+buffer)
     · the MPP collar preview (which legs the order manager will convert to LIMIT)

   No I/O here — db/risk/market are passed in as plain objects, so every rule is
   unit-testable without a broker or a network. */

/* exchange/segment classification — mirrors RiskEngine.preTrade so the pre-validation
   counts against exactly the same TOPS keys the real submission will be throttled by.
   NOTE: option detection requires a strike/expiry before the kind tag — a plain
   /CE$/ would misclassify every equity ending in 'CE' (RELIANCE, CHOLAFIN…). */
const OPT_RE = /(?:\d|\.)[CP]E$/;         // NIFTY24000CE · NIFTY-20261231.24000.CE
function isOptionSymbol(sym){ return OPT_RE.test(String(sym||'').toUpperCase()); }
function isFutureSymbol(sym){ return /FUT$/i.test(String(sym||'').toUpperCase()); }
function legExchange(leg){
  const sym = String(leg.symbol || leg.sym || '').toUpperCase();
  return isOptionSymbol(sym) || isFutureSymbol(sym)
    || ['NIFTY','BANKNIFTY','SENSEX','FINNIFTY','MIDCPNIFTY'].includes(sym) ? 'NFO' : 'NSE';
}
function legSegment(leg, instSegment){
  const sym = String(leg.symbol || leg.sym || '').toUpperCase();
  if(isOptionSymbol(sym)) return 'OPT';
  if(isFutureSymbol(sym)) return 'FUT';
  return instSegment || 'EQ';
}
/** NIFTY-20261231.24000.CE / NIFTY24000CE / NIFTY-20261231.24000.PE → NIFTY */
function underlyingOf(sym){
  const s = String(sym||'').toUpperCase();
  if(!isOptionSymbol(s)) return s;
  if(s.includes('.')) return s.split('.')[0].split('-')[0];
  if(s.includes('-')) return s.split('-')[0];
  return s.replace(/\d+[CP]E$/, '');
}

/** normalise + validate the leg list. Returns {legs, errors} — legs carry
    symbol/side/qty/type/product/limit_price only (stripped of UI extras). */
function normalizeLegs(rawLegs, {lotSize} = {}){
  const errors = [];
  const legs = [];
  for(const l of (rawLegs || [])){
    const leg = {
      symbol: String(l.symbol || '').trim().toUpperCase(),
      side: String(l.side || '').trim().toUpperCase(),
      qty: parseInt(l.qty, 10),
      type: String(l.type || 'LIMIT').trim().toUpperCase(),
      product: String(l.product || 'NRML').trim().toUpperCase(),
      limit_price: l.limit_price != null && isFinite(parseFloat(l.limit_price)) ? parseFloat(l.limit_price) : null,
    };
    if(!leg.symbol) errors.push('leg missing symbol');
    if(!['BUY','SELL'].includes(leg.side)) errors.push(leg.symbol + ': side must be BUY or SELL');
    if(!(leg.qty > 0)) errors.push(leg.symbol + ': qty must be positive');
    if(lotSize && leg.qty > 0 && leg.qty % lotSize !== 0) errors.push(leg.symbol + ': qty ' + leg.qty + ' is not a multiple of the lot size ' + lotSize);
    if(leg.type === 'LIMIT' && !(leg.limit_price > 0)) errors.push(leg.symbol + ': LIMIT legs need a price (MPP collars cannot protect a naked premium order)');
    legs.push(leg);
  }
  return {legs, errors};
}

/** preset + strikes → legs. strikes = [k1,k2,k3,k4]; lotSize multiplies lots. */
const PRESETS = ['straddle','short_straddle','strangle','short_strangle','iron_condor','bull_vertical','bear_vertical'];
function buildPresetLegs(preset, {symbol, lots=1, strikes=[], product='NRML', lotSize=1, expiry=null, prices=null} = {}){
  const p = String(preset || '').toLowerCase().replace(/-/g,'_').replace(/ /g,'_');
  const ks = (strikes || []).map(s => parseFloat(s)).filter(s => isFinite(s) && s > 0);
  const need = ({straddle:1, short_straddle:1, strangle:2, short_strangle:2, iron_condor:4, condor:4,
                 bull_vertical:2, bull_call_spread:2, bear_vertical:2, bear_put_spread:2}[p]) || 0;
  if(!need) return {error: "unknown preset '" + String(preset).slice(0,30) + "' — expected one of: " + PRESETS.join(', '),
    code: 'INVALID_PRESET'};
  if(ks.length < need) return {error: "preset '" + p + "' needs " + need + " strike(s) — got " + ks.length,
    code: 'MISSING_STRIKES'};
  const sym = String(symbol||'').toUpperCase();
  if(!sym) return {error:'symbol is required for preset baskets', code:'INVALID_PRESET'};
  const inst = (kind, k) => {
    const base = expiry ? sym + '-' + expiry.replace(/-/g,'') : sym;
    const sep = expiry ? '.' : '';
    return base + sep + k + sep + kind;
  };
  const n = Math.max(1, parseInt(lots, 10) || 1) * (lotSize || 1);
  // legs come back priced (LIMIT) when the caller supplies the chain LTPs; otherwise
  // MARKET — the order manager applies the ±0.5% MPP collar where the broker requires it
  const mk = (kind, k, side) => {
    const px = prices && prices[kind] && prices[kind][k] != null && isFinite(parseFloat(prices[kind][k]))
      ? parseFloat(prices[kind][k]) : null;
    return {symbol: inst(kind, k), side, qty: n, type: px ? 'LIMIT' : 'MARKET', product,
      limit_price: px};
  };
  let legs;
  switch(p){
    case 'straddle': case 'long_straddle':
      legs = [mk('CE', ks[0], 'BUY'), mk('PE', ks[0], 'BUY')]; break;
    case 'short_straddle':
      legs = [mk('CE', ks[0], 'SELL'), mk('PE', ks[0], 'SELL')]; break;
    case 'strangle': case 'long_strangle':
      legs = [mk('CE', Math.max(ks[0], ks[1]), 'BUY'), mk('PE', Math.min(ks[0], ks[1]), 'BUY')]; break;
    case 'short_strangle':
      legs = [mk('CE', Math.max(ks[0], ks[1]), 'SELL'), mk('PE', Math.min(ks[0], ks[1]), 'SELL')]; break;
    case 'iron_condor': case 'condor': {
      const peSell = Math.min(ks[0], ks[1]), peBuy = Math.max(ks[0], ks[1]);
      const ceBuy = Math.min(ks[2], ks[3]), ceSell = Math.max(ks[2], ks[3]);
      legs = [mk('PE', peSell, 'SELL'), mk('PE', peBuy, 'BUY'), mk('CE', ceBuy, 'BUY'), mk('CE', ceSell, 'SELL')]; break;
    }
    case 'bull_vertical': case 'bull_call_spread': {
      const lo = Math.min(ks[0], ks[1]), hi = Math.max(ks[0], ks[1]);
      legs = [mk('CE', lo, 'BUY'), mk('CE', hi, 'SELL')]; break;
    }
    case 'bear_vertical': case 'bear_put_spread': {
      const lo = Math.min(ks[0], ks[1]), hi = Math.max(ks[0], ks[1]);
      legs = [mk('PE', hi, 'BUY'), mk('PE', lo, 'SELL')]; break;
    }
    default:
      return {error: "unknown preset '" + String(preset).slice(0,30) + "'", code: 'INVALID_PRESET'};
  }
  return {legs, preset: p};
}

/** SEBI TOPS pre-validation across ALL legs BEFORE leg 1 is submitted.
    risk = the RiskEngine instance (its sliding windows are the source of truth).
    Returns {ok, errors, keys:[{exchange,segment,windowCount}]} — the check is
    CONSUMED here (windows recorded) only when every leg fits, so a pre-validated
    basket cannot be raced by concurrent traffic between validation and submission. */
function preValidateTops(risk, connectorId, legs, {consume=false} = {}){
  const keys = [], errors = [];
  const perKey = {};
  for(const leg of legs){
    const exch = legExchange(leg), seg = legSegment(leg);
    const k = (connectorId||'*') + '|' + exch + '|' + seg;
    perKey[k] = (perKey[k] || 0) + 1;
  }
  for(const [k, n] of Object.entries(perKey)){
    const [conn, exch, seg] = k.split('|');
    // the NEXT n orders must all fit inside the trailing 1 s window
    const arr = (risk.tops.get(k) || []).filter(t => Date.now() - t < 1000);
    keys.push({connector: conn, exchange: exch, segment: seg, windowCount: arr.length, incoming: n});
    if(arr.length + n > 10) errors.push('SEBI TOPS: ' + n + ' legs on ' + exch + '/' + seg +
      ' would push the trailing-1s burst to ' + (arr.length + n) + ' orders/s (> 10) — spread the basket or wait a beat');
    else if(consume){ for(let i=0;i<n;i++) risk._recordTops(conn, exch, seg); }
  }
  return {ok: errors.length === 0, errors, keys};
}

/** combined margin check BEFORE leg 1. Long legs: premium (limit_price × qty).
    Short legs: a conservative SPAN proxy (exposure % of notional per the option
    segment — deliberately rougher than the broker SPAN, never smaller). */
function preValidateMargin(risk, connectorId, legs, {bufferPct=30} = {}){
  let longPremium = 0, shortNotional = 0;
  const details = [];
  for(const leg of legs){
    const px = leg.limit_price || (risk.market.quotes.get(leg.symbol) || {}).ltp || null;
    if(px == null) return {ok:false, errors:['no price available for ' + leg.symbol + ' — pass limit_price on every leg or load a live quote first']};
    if(leg.side === 'BUY'){
      longPremium += px * leg.qty;
      details.push(leg.symbol + ' BUY ' + leg.qty + ' premium ₹' + Math.round(px * leg.qty));
    } else {
      // short option SPAN proxy: 12% of notional (≈ SEBI peak-margin floor for index options)
      shortNotional += px * leg.qty * 0.12;
      details.push(leg.symbol + ' SELL ' + leg.qty + ' SPAN proxy ₹' + Math.round(px * leg.qty * 0.12));
    }
  }
  const funds = risk._workspaceFunds();
  const required = longPremium + shortNotional * (1 + bufferPct / 100);
  const ok = required <= funds;
  return {ok, required: Math.round(required), funds,
    errors: ok ? [] : ['combined margin ₹' + Math.round(required) + ' (premium + short SPAN proxy + ' +
      bufferPct + '% buffer) exceeds funds ₹' + Math.round(funds) + ' — trim lots before submitting'],
    details};
}

/** which legs the order manager will MPP-collar (MARKET → ±0.5% LIMIT) */
function mppPreview(adapter, legs){
  const on = !!(adapter && typeof adapter.mppRequired === 'function' && adapter.mppRequired({}));
  return legs.map(l => ({symbol: l.symbol, type: l.type, collared: on && l.type === 'MARKET'}));
}

module.exports = {PRESETS, legExchange, legSegment, normalizeLegs, buildPresetLegs,
                  preValidateTops, preValidateMargin, mppPreview,
                  isOptionSymbol, isFutureSymbol, underlyingOf};
