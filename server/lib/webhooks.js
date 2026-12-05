'use strict';
/* Signed external webhook receiver (v10 Task 3) — the PURE, testable half.
   TradingView (or any external alert source) POSTs to
   POST /api/webhooks/tv/:deploymentId with:
     · X-AlgoHub-Timestamp  — unix seconds (client clock)
     · X-AlgoHub-Nonce      — a unique-per-call string (UUID/alert-id)
     · X-AlgoHub-Signature  — hex HMAC-SHA256 over `${timestamp}.${nonce}.${rawBody}`
   (the values may alternatively travel in the JSON body as timestamp/nonce — some
   alerters cannot set dynamic headers; headers win when both are present).

   Rules enforced here and in the route:
     · signature must match the stored secret                → 401 INVALID_SIGNATURE
     · timestamp outside ±60 s of the server clock           → 401 STALE_TIMESTAMP
     · a nonce seen before (5-minute ledger, PK-enforced)    → 409 REPLAY_DETECTED
   The nonce ledger is only written AFTER the signature check — an attacker cannot
   poison the replay window with garbage. */
const crypto = require('crypto');

const TIMESTAMP_WINDOW_SEC = 60;
const NONCE_TTL_MS = 300000;          // replay-ledger retention: 5 minutes

function canonicalString(timestamp, nonce, rawBody){
  return `${timestamp}.${nonce}.${rawBody}`;
}
function hmacHex(secret, s){
  return crypto.createHmac('sha256', String(secret)).update(s).digest('hex');
}
function timingSafeEqual(a, b){
  const ab = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

/** normalize the signature header: 'v1=<hex>' | 'sha256=<hex>' | bare hex → hex */
function parseSignatureHeader(sig){
  const s = String(sig || '').trim();
  const m = /^(?:v1|sha256)\s*=\s*([0-9a-fA-F]+)$/.exec(s);
  return m ? m[1].toLowerCase() : (s && /^[0-9a-fA-F]{32,128}$/.test(s) ? s.toLowerCase() : null);
}

/** one-shot verification. Returns {ok, code, status, reason} — never throws. */
function verifyWebhookSignature({secret, timestamp, nonce, rawBody, signature, nowMs = Date.now()}){
  if(!secret) return {ok:false, code:'NO_SECRET', status:409, reason:'no webhook secret configured for this deployment — generate one on the deployment card first'};
  if(timestamp == null || nonce == null || !signature || rawBody == null)
    return {ok:false, code:'MISSING_PARTS', status:400,
            reason:'webhook needs X-AlgoHub-Timestamp, X-AlgoHub-Nonce and X-AlgoHub-Signature (HMAC-SHA256 over `${timestamp}.${nonce}.${rawBody}`)'};
  const ts = Number(timestamp);
  if(!isFinite(ts)) return {ok:false, code:'BAD_TIMESTAMP', status:400, reason:'timestamp is not a number'};
  const nowSec = Math.floor(nowMs / 1000);
  if(Math.abs(nowSec - ts) > TIMESTAMP_WINDOW_SEC)
    return {ok:false, code:'STALE_TIMESTAMP', status:401,
            reason:`timestamp outside the ±${TIMESTAMP_WINDOW_SEC}s window (server ${nowSec}, webhook ${Math.floor(ts)}) — sync the alerting clock`};
  const sigHex = parseSignatureHeader(signature);
  if(!sigHex) return {ok:false, code:'INVALID_SIGNATURE', status:401, reason:'X-AlgoHub-Signature is not a hex HMAC'};
  const expected = hmacHex(secret, canonicalString(String(Math.floor(ts)), String(nonce), String(rawBody)));
  if(!timingSafeEqual(expected, sigHex))
    return {ok:false, code:'INVALID_SIGNATURE', status:401,
            reason:'signature mismatch — the payload, timestamp, nonce or secret differs; re-copy the secret from the deployment card'};
  return {ok:true, code:'OK', status:200, timestamp: Math.floor(ts), nonce: String(nonce)};
}

/** nonce ledger against the DB (PK-enforced). Rows older than the TTL are purged
    opportunistically. Returns true when the nonce is fresh (claimed), false when
    it was already seen (replay). */
function claimNonce(db, deploymentId, nonce){
  const cutoff = new Date(Date.now() - NONCE_TTL_MS).toISOString();
  try{ db.run('delete from webhook_nonces where created_at < ?', cutoff); }catch(e){ /* ledger cleanup must not block */ }
  try{
    db.run('insert into webhook_nonces (nonce, deployment_id, created_at) values (?,?,?)',
      String(nonce).slice(0,120), deploymentId, new Date().toISOString());
    return true;
  }catch(e){
    return false;   // PK conflict → this exact nonce was already accepted once
  }
}

module.exports = {TIMESTAMP_WINDOW_SEC, NONCE_TTL_MS, canonicalString, hmacHex,
                  parseSignatureHeader, verifyWebhookSignature, claimNonce, timingSafeEqual};
