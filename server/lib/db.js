'use strict';
/* Persistence: node:sqlite (real SQL database file at DATA_DIR/algohub.db) */
const fs = require('fs');
const path = require('path');
const {DatabaseSync} = require('node:sqlite');

const MIGRATIONS = [
  `create table if not exists users (
    id text primary key, email text unique not null, name text, role text not null default 'Viewer',
    salt text not null, hash text not null, totp_secret text, mfa_enabled integer not null default 0,
    created_at text not null, last_login text)`,
  `create table if not exists sessions (
    id text primary key, user_id text not null, token_hash text not null, created_at text not null,
    expires_at text not null, ip text, ua text)`,
  `create table if not exists instruments (
    symbol text primary key, name text, yahoo text, lot integer default 1, tick real default 0.05,
    segment text, kind text, source text, updated_at text)`,
  `create table if not exists holidays (
    date text primary key, name text, source text)`,
  `create table if not exists connectors (
    id text primary key, broker text not null, label text, client_id text, status text not null default 'PENDING_LOGIN',
    ip_status text not null default 'PENDING', config_enc text, mode text not null default 'LIVE',
    created_at text not null, last_health text)`,
  `create table if not exists strategies (
    id text primary key, name text not null, family text, stage text not null default 'DRAFT',
    version integer not null default 1, definition text not null, updated_at text, updated_by text)`,
  `create table if not exists strategy_versions (
    strategy_id text, version integer, hash text, definition text, note text, created_at text, created_by text,
    primary key (strategy_id, version))`,
  `create table if not exists deployments (
    id text primary key, strategy_id text, version integer, connector_id text, mode text not null default 'LIVE',
    capital real, multiplier real default 1, state text not null default 'PAUSED', schedule text,
    created_at text, started_at text)`,
  `create table if not exists signals (
    id text primary key, deployment_id text, symbol text, side text, reason text, bar_time text, created_at text)`,
  `create table if not exists orders (
    id text primary key, client_key text unique, deployment_id text, connector_id text, symbol text, side text,
    qty integer, filled integer default 0, type text, product text, limit_price real, trigger real,
    avg real, status text, broker_order_id text, tag text, reject_reason text, created_at text, updated_at text)`,
  `create table if not exists order_events (
    id integer primary key autoincrement, order_id text, ts text, event text, info text, raw text)`,
  `create table if not exists trades (
    id text primary key, order_id text, connector_id text, symbol text, side text, qty integer, price real,
    fees real, ts text)`,
  `create table if not exists positions (
    id text primary key, connector_id text, symbol text, product text, side text, qty integer default 0,
    avg real default 0, updated_at text, unique(connector_id, symbol, product))`,
  `create table if not exists risk_limits (
    id text primary key, scope text, scope_ref text, key text, value_num real, note text, active integer default 1)`,
  `create table if not exists risk_events (
    id text primary key, ts text, kind text, scope text, detail text)`,
  `create table if not exists killswitch ( id integer primary key check (id=1), scope text, effect text, active integer default 0, at text, by text)`,
  `create table if not exists alerts ( id text primary key, ts text, severity text, title text, body text, read integer default 0)`,
  `create table if not exists audit (
    id integer primary key autoincrement, ts text, actor text, action text, subject text,
    before text, after text, prev_hash text, hash text)`,
  `create table if not exists candles (
    symbol text, ts integer, o real, h real, l real, c real, v integer,
    primary key (symbol, ts))`,
  `create table if not exists settings ( key text primary key, value text)`,
  /* v9.2: OAuth handshake states — the EXACT redirect_uri sent to the broker is
     persisted here so the callback token exchange replays it verbatim. Reverse
     proxies / Host-header rewrites can then never cause a redirect_uri_mismatch,
     and a pending handshake survives a server restart. */
  `create table if not exists oauth_states (
    state text primary key, conn_id text not null, broker text not null,
    redirect_uri text not null, created_at text not null, expires_at text not null,
    consumed integer not null default 0, consumed_at text)`,
  /* v10 Task 3: signed external webhook receiver. The deployment-scoped HMAC secret
     is stored ENCRYPTED at rest (AES-256-GCM via encSecret) and is shown to the user
     exactly once (on create / rotate) — it can never be re-read from the API. */
  `create table if not exists webhook_secrets (
    deployment_id text primary key, secret_enc text not null,
    created_at text not null, rotated_at text)`,
  /* v10 Task 3: replay-protection ledger — one row per accepted (timestamp, nonce)
     pair; a reused nonce is a hard 409. Rows older than the 5-minute cleanup window
     are purged opportunistically on each webhook call. */
  `create table if not exists webhook_nonces (
    nonce text primary key, deployment_id text not null, created_at text not null)`,
  /* v11 Task 2: per-strategy capital allocation — the deployed notional/margin budget
     per deployment. `used` is materialised on read from open orders/positions, never
     stored (single source of truth stays the order path). */
  `create table if not exists portfolio_allocations (
    deployment_id text primary key, capital_cap real not null default 0,
    note text, active integer not null default 1, updated_at text)`,
  /* v11 Task 2: portfolio-level guard config — ONE row (id=1). max_net_delta aggregates
     across strategies per UNDERLYING; drawdown_pct arms the trailing equity breaker. */
  `create table if not exists portfolio_settings (
    id integer primary key check (id=1),
    max_net_delta real not null default 0,
    drawdown_pct real not null default 0,
    peak_equity real not null default 0,
    breaker_active integer not null default 0,
    breaker_reason text, breaker_at text,
    updated_at text)`,
  /* v11 Task 3: outbound alert channels — destination secrets are stored ENCRYPTED
     (AES-256-GCM via encSecret) and are returned only MASKED on read. They can never
     appear in the ops console (/admin) responses (jsonSafe strips *_enc anyway). */
  `create table if not exists notification_channels (
    id text primary key, kind text not null, label text, dest_enc text not null,
    events text not null default '*', active integer not null default 1,
    created_at text not null, last_test_at text, last_test_ok integer)`,
];

const SEED_INSTRUMENTS = [
  // real NSE instruments mapped to real data sources; lot sizes per NSE (verify daily — instruments master job)
  ['NIFTY',      'NIFTY 50 Index',        '^NSEI',    75, 0.05, 'IDX', 'index',   'yahoo'],
  ['BANKNIFTY',  'NIFTY Bank Index',      '^NSEBANK', 30, 0.05, 'IDX', 'index',   'yahoo'],
  ['INDIA VIX',  'India VIX',             '^INDIAVIX',1,  0.01, 'IDX', 'volatility','yahoo'],
  ['RELIANCE',   'Reliance Industries',   'RELIANCE.NS', 1, 0.05, 'EQ', 'equity',  'yahoo'],
  ['HDFCBANK',   'HDFC Bank',             'HDFCBANK.NS', 1, 0.05, 'EQ', 'equity',  'yahoo'],
  ['ICICIBANK',  'ICICI Bank',            'ICICIBANK.NS',1, 0.05, 'EQ', 'equity',  'yahoo'],
  ['TCS',        'Tata Consultancy Services','TCS.NS', 1, 0.05, 'EQ', 'equity',   'yahoo'],
  ['INFY',       'Infosys',               'INFY.NS',  1, 0.05, 'EQ', 'equity',  'yahoo'],
  ['SBIN',       'State Bank of India',   'SBIN.NS',  1, 0.05, 'EQ', 'equity',  'yahoo'],
  ['BAJFINANCE', 'Bajaj Finance',         'BAJFINANCE.NS',1,0.05,'EQ','equity', 'yahoo'],
  ['AXISBANK',   'Axis Bank',             'AXISBANK.NS',1, 0.05, 'EQ', 'equity',  'yahoo'],
  ['LT',         'Larsen & Toubro',       'LT.NS',    1, 0.05, 'EQ', 'equity',  'yahoo']
];

/* columns added after the initial release — ALTERed only when missing (real migrations on an existing DB file) */
const COLUMN_MIGRATIONS = [
  ['instruments', 'upstox_key', 'text'],
  ['instruments', 'upstox_tradingsymbol', 'text'],
  ['instruments', 'dhan_security_id', 'text'],
  ['instruments', 'dhan_symbol', 'text'],
  ['instruments', 'kite_tradingsymbol', 'text'],
  ['instruments', 'angel_symbol', 'text'],
  ['instruments', 'angel_token', 'text'],
  ['instruments', 'fyers_symbol', 'text'],
  ['instruments', 'expiry_weekday', 'text'],
  ['users', 'backup_codes', 'text'],
  ['users', 'disabled', 'integer not null default 0'],
  /* SEBI audit enrichment: structured order metadata carried alongside the hash chain */
  ['audit', 'meta', 'text'],
  ['audit', 'algo_id', 'text'],
  ['audit', 'strategy_id', 'text'],
  ['audit', 'strategy_version', 'integer'],
  ['audit', 'regime_state', 'text'],
  ['deployments', 'algo_id', 'text'],
  /* v9: broker certification harness — persisted verdict + report on the connector */
  ['connectors', 'certified_at', 'text'],
  ['connectors', 'certification_report', 'text'],
  /* v9: Groww + INDmoney instrument-master token columns */
  ['instruments', 'groww_tradingsymbol', 'text'],
  ['instruments', 'indmoney_security_id', 'text'],
  /* v10: multi-leg basket execution — every leg of one basket carries the same id
     so the audit chain, the unwinder and the UI can reconstruct the basket atomically */
  ['orders', 'basket_id', 'text'],
  /* v10 Task 4: execution slippage ledger — signal price (quote at decision time),
     fill price and the signed slippage in basis points on every fill */
  ['orders', 'signal_price', 'real'],
  ['orders', 'slippage_bps', 'real'],
  ['trades', 'signal_price', 'real'],
  ['trades', 'fill_price', 'real'],
  ['trades', 'slippage_bps', 'real'],
];
function ensureColumns(db){
  for(const [table, col, type] of COLUMN_MIGRATIONS){
    const cols = db.prepare(`pragma table_info(${table})`).all().map(r=>r.name);
    if(!cols.includes(col)) db.exec(`alter table ${table} add column ${col} ${type}`);
  }
}
function openDb(dataDir){
  const db = dataDir === ':memory:' ? new DatabaseSync(':memory:') : (()=>{
    fs.mkdirSync(dataDir, {recursive:true});
    const file = path.join(dataDir, 'algohub.db');
    const d = new DatabaseSync(file);
    d.exec('pragma busy_timeout = 5000');   // concurrent writers (server + ops scripts) wait instead of throwing SQLITE_BUSY
    try{ fs.chmodSync(file, 0o600); }catch(e){}   // confidential account material inside — owner-only file mode
    return d;
  })();
  db.exec('pragma journal_mode = WAL;');
  db.exec('pragma foreign_keys = on;');
  for(const m of MIGRATIONS) db.exec(m);
  ensureColumns(db);
  try{ db.exec(`update deployments set algo_id = 'AH-DEP-' || upper(substr(replace(id,'-',''),-6)) where algo_id is null or algo_id = ''`); }catch(e){}
  /* TATAMOTORS was dropped from the real broker masters after the 2025 demerger — replaced by
     BAJFINANCE (present in every master, top-liquidity F&O). One-time data migration. */
  try{
    const tm = db.prepare(`select 1 from instruments where symbol='TATAMOTORS'`).get();
    const bf = db.prepare(`select 1 from instruments where symbol='BAJFINANCE'`).get();
    if(tm && !bf){
      const now = new Date().toISOString();
      db.prepare(`insert or replace into instruments (symbol,name,yahoo,lot,tick,segment,kind,source,updated_at) values (?,?,?,?,?,?,?,?,?)`)
        .run('BAJFINANCE','Bajaj Finance','BAJFINANCE.NS',1,0.05,'EQ','equity','yahoo',now);
      db.prepare(`delete from instruments where symbol='TATAMOTORS'`).run();
      console.log('[db] TATAMOTORS → BAJFINANCE (dropped from real broker masters after the demerger)');
    }
  }catch(e){}
  const n = db.prepare('select count(*) as c from instruments').get().c;
  if(n === 0){
    const ins = db.prepare('insert or replace into instruments (symbol,name,yahoo,lot,tick,segment,kind,source,updated_at) values (?,?,?,?,?,?,?,?,?)');
    const now = new Date().toISOString();
    for(const s of SEED_INSTRUMENTS) ins.run(s[0], s[1], s[2], s[3], s[4], s[5], s[6], s[7], now);
  }
  db.exec('insert or ignore into killswitch (id, active) values (1, 0)');
  db.exec('insert or ignore into portfolio_settings (id, max_net_delta, drawdown_pct, peak_equity, breaker_active) values (1, 0, 0, 0, 0)');
  return db;
}

/* tiny query helpers */
function wrap(db){
  return {
    raw: db,
    get:(sql,...p)=>db.prepare(sql).get(...p),
    all:(sql,...p)=>db.prepare(sql).all(...p),
    run:(sql,...p)=>db.prepare(sql).run(...p),
    exec:(sql)=>db.exec(sql),
    tx(fn){ db.exec('begin'); try{ const r = fn(); db.exec('commit'); return r; }catch(e){ db.exec('rollback'); throw e; } }
  };
}
module.exports = {openDb, wrap, SEED_INSTRUMENTS};
