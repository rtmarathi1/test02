'use strict';
/* Privacy contract (data-minimization + zero-secret collection):
   AlgoHub NEVER collects broker login passwords, PINs/MPINs, raw TOTP secrets,
   government identity (PAN/Aadhaar/DOB), contact details, or bank details.
   Broker connections carry ONLY app-level API credentials (client id, API key /
   app id, API secret) and the daily access token delivered through the OAuth
   redirect callback (or pasted for direct-token brokers like Dhan).
   rejectForbiddenSecrets() runs on EVERY broker-connector endpoint payload and
   hard-rejects (HTTP 422) any request that attempts to submit forbidden fields.

   CANONICAL METADATA NOTE: the single source of truth for per-broker metadata is
   the Python registry (engine/algohub_engine/brokers/registry.py) — served to the
   UI through GET /api/brokers/meta (GET /gateway/meta on the engine). The tables
   below are the offline FALLBACK used only when the engine has not answered yet;
   they must be kept identical to registry.py (tested in tests/server.test.js). */

const FORBIDDEN = ['password','passwd','mpin','pin','totp_secret','totpsecret','totp',
  'pan','aadhaar','bank_account','bankaccount','account_number','dob','phone','mobile'];

const HUMAN = {
  password:'login password', passwd:'login password', mpin:'MPIN', pin:'PIN / MPIN',
  totp_secret:'raw TOTP secret', totpsecret:'raw TOTP secret', totp:'raw TOTP secret',
  pan:'PAN', aadhaar:'Aadhaar number', bank_account:'bank account details',
  bankaccount:'bank account details', account_number:'bank account details',
  dob:'date of birth', phone:'phone number', mobile:'phone number',
};

/* strict per-broker allowlist of operational API fields (mirrors registry.py fields;
   'apiSecret' kept as an accepted alias for FYERS/UPSTOX 'secret' legacy payloads) */
const ALLOWED_FIELDS = {
  'ZERODHA':   ['apiKey','apiSecret','accessToken'],
  'FYERS':     ['appId','secret','apiSecret','accessToken'],
  'UPSTOX':    ['apiKey','secret','apiSecret','accessToken'],
  'ANGEL ONE': ['clientCode','apiKey','publicIp'],
  'DHAN':      ['clientId','accessToken'],
  'GROWW':     ['clientId','apiKey','apiSecret','accessToken'],
  'INDMONEY':  ['clientId','accessToken'],
};

/* OAuth redirect metadata: authorize URL template + the query param the broker
   appends to the callback. {APIKEY}/{CB}/{STATE} are substituted server-side.
   Canonical slugs (lowercase, the ONLY identifiers the API accepts):
   zerodha · upstox · fyers · dhan · angelone · groww · indmoney */
const OAUTH_META = {
  'ZERODHA':   { slug:'zerodha',  tokenMode:'oauth',  codeParam:'request_token',
    authorize:'https://kite.zerodha.com/connect/login?v=3&api_key={APIKEY}&redirect_params=true',
    note:'Add the callback URL as the "Postback / Redirect URL" of your Kite Connect app, then sign in — the daily request_token comes back to AlgoHub automatically.' },
  'UPSTOX':    { slug:'upstox',   tokenMode:'oauth',  codeParam:'code',
    authorize:'https://api.upstox.com/v2/login/authorization/dialog?client_id={APIKEY}&redirect_uri={CB}&state={STATE}&response_type=code',
    note:'Set the callback URL as the Redirect URL of your Upstox app, then sign in. Token is valid until 3:30 AM IST.' },
  'FYERS':     { slug:'fyers',    tokenMode:'oauth',  codeParam:'code',
    authorize:'https://api-t1.fyers.in/api/v3/authorization-link?client_id={APIKEY}&redirect_uri={CB}&state={STATE}',
    note:'Set the callback URL as the Redirect URL of your FYERS API app (V3), then authorize.' },
  'DHAN':      { slug:'dhan',     tokenMode:'direct', codeParam:null, authorize:null,
    note:'DhanHQ issues a 24 h access token directly from the web console — paste it in the direct-token section. No broker password is ever requested.' },
  'ANGEL ONE': { slug:'angelone', tokenMode:'oauth',  codeParam:'access_token',
    authorize:'https://smartapi.angelone.in/login',
    note:'Sign in at SmartAPI, then deliver the daily token through the callback (AlgoHub accepts it on this page) — broker PIN/TOTP never reaches AlgoHub.' },
  'GROWW':     { slug:'groww',    tokenMode:'oauth',  codeParam:'code',
    authorize:'https://api.groww.in/v1/oauth/authorize?client_id={APIKEY}&redirect_uri={CB}&state={STATE}',
    note:'Set the callback URL as the Redirect URL of your Groww Trade API app, then approve access — the daily API token is exchanged server-side. Groww login passwords/TOTP secrets are never collected.' },
  'INDMONEY':  { slug:'indmoney', tokenMode:'direct', codeParam:null, authorize:null,
    note:'INDstocks (INDmoney) issues a daily access token (valid until 07:00 IST next day) from the API-trading dashboard — paste it in the direct-token section. The token travels encrypted; TOTP/MPIN never reaches AlgoHub.' },
};

const slugFor = broker => (OAUTH_META[broker] || {}).slug || String(broker||'').toLowerCase().replace(/[^a-z0-9]+/g,'-');
/* canonical slug → internal name; 'angel-one' stays as a legacy alias for old redirect links */
const brokerForSlug = slug => {
  const s = String(slug||'').toLowerCase();
  if(s === 'angel-one') return 'ANGEL ONE';
  return (Object.entries(OAUTH_META).find(([,m]) => m.slug === s) || [null])[0];
};

/* throws HTTP 422 when any forbidden key (at any depth) appears in the payload */
function rejectForbiddenSecrets(payload){
  const found = [];
  const scan = (obj, prefix) => {
    if(!obj || typeof obj !== 'object') return;
    for(const [k, v] of Object.entries(obj)){
      const key = String(k).toLowerCase().replace(/[^a-z_]/g,'');
      if(FORBIDDEN.includes(key)) found.push((prefix ? prefix + '.' : '') + k);
      else if(v && typeof v === 'object') scan(v, (prefix ? prefix + '.' : '') + k);
    }
  };
  scan(payload, '');
  if(found.length){
    const err = new Error('privacy violation — AlgoHub never accepts these fields: '
      + [...new Set(found.map(f => HUMAN[String(f.split('.').pop()).toLowerCase()] || f))].join(', ')
      + '. Broker connections need only the app-level API key/secret; the daily token arrives via the OAuth redirect.');
    err.status = 422; err.code = 'FORBIDDEN_FIELDS'; err.fields = found;
    throw err;
  }
}

/* keeps only the broker's allowlisted operational fields; returns what was dropped */
function minimalPayload(broker, secrets){
  const allow = new Set(ALLOWED_FIELDS[broker] || []);
  const out = {}; const dropped = [];
  for(const [k, v] of Object.entries(secrets || {})){
    if(allow.has(k)) out[k] = String(v).slice(0, 400);
    else dropped.push(k);
  }
  return { secrets: out, dropped };
}

module.exports = { rejectForbiddenSecrets, minimalPayload, ALLOWED_FIELDS, OAUTH_META, FORBIDDEN, slugFor, brokerForSlug };
