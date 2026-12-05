# AlgoHub — Multi-Broker Algo Trading Platform (v11)

A real, runnable implementation of the Master Blueprint: **Node.js backend + Python research engine + SQLite + WebSocket + web frontend**, wired to **real market data** and structured for **real broker connectivity**.

This is not a simulation harness: quotes, bars, P&L, backtests, the risk engine, the order state machine, the audit chain and persistence are all genuine. What separates you from real money is one deliberate gate: **broker credentials + a whitelisted static IP + compliance** (details below).

---

## Quick start (2 commands, zero npm dependencies)

Requirements: Node ≥ 22 (uses built-in `node:sqlite`), Python ≥ 3.10.

```bash
./start.sh              # starts engine/serve.py (:8111) + server/index.js (:3000)
open http://localhost:3000
```

1. **Create account** → the first user on an empty workspace is provisioned **OWNER** (later signups land at USER; ADMIN/OWNER are provisioned locally). Login is simple **email + password**; 2FA (TOTP + backup codes) is opt-in under **Account → Security**.
2. **Brokers → Connect** your real broker (Zerodha, Dhan, Angel One, Fyers, Upstox, Groww, INDmoney) — credentials are encrypted at rest and every order is executed by the Python gateway; the certification checklist + password step-up gate live trading.
3. **Risk Center → Set funds** (default ₹10,00,000), add limits (`daily-loss-pct`, `exposure-cap`, …).
4. **Strategies** → use a template or the 7-stage Builder → *Validate* → *Save version* (SHA-256-hashed, immutable). Definitions support **`side: long | short`**, **scale-in (`sizing.p.adds`)** and **partial exits**.
5. **Research Lab** → backtest on **real NSE bars** with costs and slippage; results render an **equity + drawdown chart**, with **Inspect on Chart** (jumps to the Chart tab with the strategy's studies and entry/exit markers) and **Deploy Strategy** one click away.
6. **Chart tab** → TradingView-style workspace (see below). **Bar Replay** supports Alt+Click on any historical bar to start, Play/Pause (Space), Step (→), 1x–10x speed, Exit — strategy signals render as trade markers while replaying.
7. **Deployments** → the runner evaluates on closed bars (daily and intraday 5m/15m), skips NSE holidays, and each deployment carries an exchange-facing **Algo-ID** (`AH-DEP-XXXXXX`) plus an optional **performance-degradation guard**.
8. **Brokers** → pre-market readiness per connection: daily **token status** (`ACTIVE` / `TOKEN_EXPIRED`), **connectivity test** (single + parallel fan-out), **MPP badge** (±0.5% MARKET→LIMIT collar), **static-IP status**, live **TOPS rate usage** (SEBI < 10 orders/s per exchange/segment).
9. **Audit** → every action is hash-chained; *Verify chain* recomputes SHA-256 over all records. The ops console (`/admin`) adds an **Algo-ID lookup** and **Perf-Guard fleet panel**.

## What is new in v11

| Area | Detail |
| --- | --- |
| **Real-time broker WebSocket streaming** | `engine/algohub_engine/ws_stream.py` (pure stdlib `asyncio` + `ssl` + `struct` + `hashlib` + `base64`): a minimal **RFC 6455 WebSocket client** with automatic **exponential-backoff reconnect** (0.5 s → 30 s cap, jittered), **heartbeat ping/pong**, and clean subscription management (`subscribe(symbols)` / `unsubscribe(symbols)`, buffered while offline and replayed on reconnect). Broker tick adapters for **Zerodha** (`wss://ws.kite.trade` binary quote packets), **Upstox** (v3 market-data feed), **Dhan** (v2 live feed), **Angel One** (`SmartStream` ctrl frames) and **FYERS** (v3 data socket) normalize every incoming packet into the canonical event `{ symbol, ltp, bid, ask, volume, oi, ts_ist, source }` plus order-status events. `engine/serve.py` exposes `POST /stream/subscribe` (start/subscribe/unsubscribe/stop), `GET /stream/events` (cursor-based **NDJSON tick push**, bounded 55 s, reconnect-friendly) and `GET /stream/status`. Node consumes the stream whenever an **ACTIVE broker session** exists (`server/lib/marketdata.js` + the `EngineBridge`), re-publishes every tick to browser WebSocket clients (channels `ticks` + `stream`) and reports **`feedSource: "broker:<slug>"`** on `GET /api/market/status` — falling back to Yahoo only when no broker stream/session can serve. `GET /api/stream/status` shows both sides (Node consumer + engine hubs + WS clients). |
| **Portfolio capital allocator & cross-strategy net-delta guard** | `server/risk/portfolio.js` sits IN the order path (after the RiskEngine verdict) and enforces three portfolio-level gates: **per-strategy capital caps** (`portfolio_allocations` table — deployed notional/margin per `deployment_id` blocks new entries past the allocation), a **cross-strategy net-delta cap** (open Equity positions contribute ±1.0/unit; Options positions contribute their **Black-Scholes delta** from `engine/algohub_engine/options.py` via the engine `/options/enrich` endpoint, aggregated per UNDERLYING across all strategies/connectors; a documented ±0.5 proxy is used and flagged when the engine is unreachable), and a **trailing portfolio equity drawdown guard** (`PORTFOLIO_DD_BREAKER` — rolling high-water mark of funds + FIFO realized + MTM; breach pauses entries automatically until an operator clears it, audited). Exposed as `GET /api/risk/portfolio` + `PUT /api/risk/portfolio` and rendered as the **Capital & Net-Delta Allocation** panel inside the Risk Center. Rejections are audited as `order.portfolio_rejected`; risk-reducing exits are never blocked; the guard fails OPEN on its own errors so it can never wedge the order path. |
| **Pre-market ops readiness & outbound alert notifier** | `server/lib/notifier.js` + `notification_channels` table: encrypted outbound destinations — **Telegram** (Bot Token + Chat ID), **Discord webhook**, or a custom **HMAC-signed HTTPS webhook** (X-AlgoHub-Timestamp/Nonce/Signature over `${timestamp}.${nonce}.${rawBody}`, mirroring the inbound receiver). Destinations are **AES-256-GCM encrypted at rest, masked on read, never leaked to `/admin`**. Structured dispatch on six events: `order.filled`, `order.rejected`, `runner.token_expired`, `perf_guard.paused`, `kill_switch.activated`, `eod.reconciled`. `POST /api/alerts/channels` + `/test` + `GET /api/ops/premarket-checklist` aggregates seven green/amber/red checks — production env guard (`live_mode`), SQLite WAL health, `detected_egress_ip` vs broker static IPs, per-connector daily OAuth token validity, adapter certification status, SHA-256 audit-chain integrity and the broker tick stream — each amber/red row carrying a one-click fix link. The **Pre-Market Ops Readiness** card sits at the top of Command Center; the **notification channels** manager lives on the Alerts view. |
| **Native ES-module frontend** | `web/app.js` (157 KB monolith) decomposed into native browser ES modules (`<script type="module">`, zero build step): **`web/lib/state.js`** (the ONE session store, `apiFetch()` wrapper, WebSocket event bus, toast & modal helpers, formatters, icon set + a `window.*` compat bridge so the classic scripts keep working) and the view modules **`views/command.js`** (Command Center + Pre-Market Readiness), **`views/strategies.js`**, **`views/builder.js`**, **`views/research.js`** (backtest, walk-forward/Monte-Carlo, sweep, options chain & multi-leg builder), **`views/deployments.js`** (Algo-IDs + webhook drawer), **`views/orders.js`** (state machine + ticket), **`views/portfolio.js`** (positions + Tax & Slippage Ledger + capital allocator), **`views/risk.js`** (limits, breakers, kill switch), **`views/audit.js`** (audit, alerts + notification channels, account) — with `web/views/brokers.js` and the `web/chart/*` stack seamlessly wired through the state bridge. |

## What is new in v10

| Area | Detail |
| --- | --- |
| **Options Chain, Black-Scholes Greeks & atomic multi-leg baskets** | `engine/algohub_engine/options.py` (stdlib `math` only): European Black-Scholes pricing, implied-vol solver (Newton-Raphson with bisection fallback), `delta / gamma / theta / vega`, Put-Call Ratio and **Max Pain**. `GET /api/options/chain?symbol&expiry&connectorId` fetches the live strike/OI/LTP chain from an ACTIVE broker adapter (Zerodha Kite optionchain, DhanHQ v2, Upstox v2, FYERS v3 — the other three answer a structured unsupported error) and enriches EVERY strike with Greeks + IV + PCR + Max Pain; with no live session the API answers a structured `400 BROKER_FEED_REQUIRED` — chains are broker feeds, never fabricated. **`POST /api/orders/basket`** executes 2–4-leg baskets (Straddle / Strangle / Iron Condor / Bull & Bear Verticals): SEBI TOPS pre-validation across **ALL legs BEFORE leg 1**, combined margin pre-validation (long premium + short SPAN proxy + buffer), ±0.5% MPP collars where required, every leg tagged with the same `basket_id` + the deployment `Algo-ID` in the SHA-256 audit chain, and a **compensating unwind** (cancel resting legs / reverse filled legs) if a later leg fails mid-basket. The **Options Chain & Multi-Leg Builder** panel lives in Research Lab / Order Ticket with a strike table, Greeks toggle and preset baskets. |
| **Walk-Forward & Monte Carlo Robustness Lab** | `run_walk_forward(bars, strategy_def, windows=4, is_ratio=0.7)` — rolling IS vs OOS windows with return/Sharpe consistency and an overfitting degradation score; `run_monte_carlo(trades, iterations=1000, seed=42)` — 1000-run randomized trade-order + adverse-slippage bootstrap producing p5/p50/p95/p99 **equity and max-drawdown curves**. Exposed as `POST /api/backtest/robustness` and rendered as the **Robustness & Monte Carlo** card with a fan chart in Research Lab. Short histories and 0-trade strategies answer with structured diagnostics — never an HTTP 500/502. |
| **Signed external webhook receiver** | `webhook_secrets` + `webhook_nonces` tables; `POST /api/deployments/:id/webhook-secret` issues/rotates an HMAC-SHA256 secret (stored **encrypted at rest**, returned exactly once). `POST /api/webhooks/tv/:deploymentId` verifies `X-AlgoHub-Signature` (HMAC-SHA256 over `${timestamp}.${nonce}.${rawBody}`), refuses timestamps outside ±60 s (`401 STALE_TIMESTAMP`) and reused nonces (`409 REPLAY_DETECTED`), enforces `rejectForbiddenSecrets()`, and routes valid BUY/SELL/EXIT through RiskEngine → MPP collar → TOPS limiter → OrderManager tagged with the deployment's Algo-ID and audited as `webhook.executed`. The **Webhook Trigger** drawer on every Deployment card shows the copyable live URL, the rotation button and a ready-to-paste alert template. |
| **Execution slippage & Indian tax/turnover ledger** | Every fill records `signal_price`, `fill_price` and signed `slippage_bps`. `GET /api/reports/tax-ledger?from&to&format=json|csv` computes realized P&L (FIFO), **§44AB intraday-speculative vs F&O-non-speculative turnover**, brokerage, STT, exchange transaction charges, SEBI turnover fees, stamp duty and GST (FY 2025-26 indicative rates, self-describing) plus **average slippage per broker** — with PII/KYC fields structurally excluded. The **Tax & Slippage Ledger** view sits in Portfolio with date filters and one-click CSV export. |
| **Containerized VPS option** | `deploy/Dockerfile` (single image: Python engine + Node API, non-root, writable `/opt/algohub/data` only, healthcheck), `deploy/docker-compose.yml` (app + nginx TLS edge, named `algohub_data` volume), `deploy/.env.example` — single-command VPS deployment with persistent `/opt/algohub/data`. |

## What was new in v9

| Area | Detail |
| --- | --- |
| **Production deployment stack** | `deploy/nginx.conf` (HTTPS reverse proxy with WebSocket upgrade + security headers), `deploy/algohub.service` (systemd unit, restart-on-failure, `.env` loading), `scripts/backup-db.sh` (online SQLite `.backup` → timestamped gzip, 14-day retention). Startup checks in `server/index.js`: under `NODE_ENV=production` a missing/default `ALGOHUB_SECRET` or a non-HTTPS `PUBLIC_URL` **blocks live mode** (`LIVE_BLOCKED_PROD` on LIVE deployments and LIVE-connector orders) — the rest of the platform keeps running read-only. |
| **Live broker certification** | `POST /api/brokers/:id/certify` + CLI `scripts/certify-broker.mjs` + a **Certify Adapter** modal on every Brokers card. Five steps: daily session → health/funds margin reads → positions + instrument-master token for RELIANCE → **live canary** (1-lot far-from-market LIMIT, modify one tick, cancel immediately, broker book must show CANCELLED with zero position left) → SHA-256 audit-chain record with the Algo-ID. Verdict (`certified_at`, `certification_report`) persists on the connector; the UI flips `UNVERIFIED → CERTIFIED`. LIVE connectors and any canary require password step-up; `--dry-run` never trades. |
| **Groww + INDmoney adapters** | 7-broker matrix. **Groww** Trade API v1 (`api.groww.in`, `Bearer` + `X-API-VERSION: 1.0`): only `clientId + apiKey + apiSecret` are collected; the daily token arrives through the OAuth / daily API-key approval flow. **INDmoney** (INDstocks, `api.indstocks.com`, raw-token `Authorization`): only `clientId` (`x-api-key` at the broker console) + the daily `accessToken` via the encrypted direct-token paste — MPIN/TOTP never reach AlgoHub (HTTP 422). Both gateways are contract-tested against their official endpoints and registered for the instrument-master. |
| **Egress-IP cross-check** | Outbound egress IP resolver (5-minute TTL cache) surfaces as `detected_egress_ip` in `GET /api/brokers/readiness` alongside each connector's `registered_static_ip` and an `ip_match` boolean — operators see immediately whether the VPS IP matches what is whitelisted at the broker (INDstocks only allows 2 slots, max one change per week). |

## What is new in v8

| Area | Detail |
| --- | --- |
| **Persistent collapsible App Sidebar** | Icon-only (52 px) by default on the Chart tab, expanded (210 px) elsewhere; `«/»` button or **Ctrl+B** toggles on any tab; choice persists in `localStorage`; monochrome 1.5 px icons for all 12 tabs; active left accent bar; hover tooltips in icon mode; distinct surface + 1 px hairline; expanding/collapsing reflows Lightweight Charts with zero clipping. |
| **Chart workspace (TV-style)** | Lightweight Charts v5 (vendored, CDN fallback): 38 px top bar, 44 px drawing rail with flyout tool groups, transparent in-chart legend with OHLC + quick SELL/BUY (1-click option), 42 px dock rail + 280 px panel (Watchlist / Object Tree / risk-checked Order Ticket / Alerts & Positions), 30 px range strip, compare, layouts, snapshot, bar replay. |
| **Research Lab ↔ Chart** | Backtest results render an **equity curve + drawdown sub-pane** (Lightweight Charts, theme-reactive); **Inspect on Chart** switches to the Chart tab with symbol, timeframe, mapped studies and trade markers; **Deploy Strategy** opens the deployment modal with the strategy preselected (LIVE asks for password step-up). |
| **Brokers readiness** | `GET /api/brokers/readiness` → per-connection token status, MPP requirement, static-IP status, last health, and live TOPS burst usage from the risk engine. |
| **Admin console (v8)** | **Audit chain `verify()`** (whole-chain recomputation), **Algo-ID lookup** (`GET /api/admin/algo/:algoId` → deployment + referencing audit records), **Perf-Guard fleet panel** (`GET /api/admin/perfguard`, `POST /api/admin/perfguard/:id/reset`), synthetic-error pipeline, masked identities by design. Simple password login for ADMIN/OWNER. |
| **Session/status integrity** | Header and bottom status bar read market session + feed status from the **same endpoint** (`GET /api/market/status`) via one shared poll — they can never contradict each other. |
| **Mobile shell** | The sidebar becomes an off-canvas drawer (topbar hamburger) below 768 px; all grids collapse to one column. |

## Architecture (v8)

```
algohub/
  server/            Node.js (zero npm deps: node:http, node:sqlite, node:crypto)
    lib/             router · sqlite schema/migrations · auth/sessions (lockout, opt-in TOTP) ·
                     WebSocket hub · market data (Yahoo provider chain, rate limiter, staleness) ·
                     holidays (NSE calendar) · instrument-master job · deployment runner · engine bridge ·
                     hash-chained audit
    risk/            risk engine (pre-trade checks, limits, breakers, kill switch, SEBI TOPS <10/s,
                     MPP collar) · order manager (state machine, idempotency, UNKNOWN→query-by-tag,
                     recon) · perf-guard (live-vs-backtest drift auto-pause)
    brokers/         base + rate limiter · zerodha · dhan · angelone · fyers · upstox ·
                     groww · indmoney · registry
    lib/             certify.js (live broker certification harness — shared by the API,
                     the CLI and the UI) · privacy.js (zero-secret allowlists)
    api.js           all REST routes (incl. /api/brokers/readiness, /api/chart/indicators,
                     /api/admin/algo/:id, /api/admin/perfguard)
    index.js         wiring, background jobs (runner, recon, EOD square-off, 06:15 master refresh),
                     static serving, WS upgrade, configurable CORS
  engine/            Python (stdlib only)
    algohub_engine/  indicators · data (real bars) · strategy compiler (7-stage JSON → plan,
                     closed-bar only, long/short) · backtester (costs, slippage, next-open fills,
                     shorts, scale-in, partial exits) · live (evaluate_last, replay_signals) ·
                     options (Black-Scholes, IV solver, Greeks, PCR, Max Pain) ·
                     chart-pack (indicator + structural overlay parity) · serve.py (:8111)
  web/               frontend
    app.js           shell, 12-tab router, sidebar, status plumbing, Research Lab, Builder
    chart.js         chart terminal orchestrator (CHC) + ch-* action routing
    chart/           engine.js (bars/aggregation/ticks) · panes.js (indicator series) ·
                     overlays.js (VP/FVG/BOS/sweeps/VWAP bands/P&L) · drawings.js ·
                     replay.js (replay + signal trade markers) · toolbar.js (menus/modals) ·
                     icons.js (1.5 px monochrome SVG set)
    admin.html/js    ops console at /admin (own session, privacy-stripped responses)
  tests/             node:test + unittest suites
  scripts/           e2e-check.sh · e2e-check.mjs (API + headless UI audit) · certify-broker.mjs
                     (live broker certification CLI) · backup-db.sh · instrument-master.js ·
                     broker-connectivity-check.js
  deploy/            Dockerfile · docker-compose.yml · .env.example (containerized VPS option) ·
                     nginx.conf (HTTPS reverse proxy template) · algohub.service (systemd unit)
  data/              algohub.db (SQLite WAL) · holidays.json (optional overrides)
```

- **The same engine** runs backtests, replay and live evaluation (blueprint §10.7). Research cannot slow the order path (separate process).
- **Broker isolation**: rate-limit tokens, breakers and kill-switch scopes are per connection (§19.6).
- **Idempotency**: unique client key per order (`AH-YYYYMMDD-XXXX`), carried as broker `tag`/`correlationId`; on timeout the order becomes **UNKNOWN** and is *never* blindly resubmitted — the broker book is queried by tag.

## Broker endpoints (2026 adapters — 7 brokers)

| Broker | Endpoints used | Login path |
| --- | --- | --- |
| Zerodha | Kite Connect v3 (`/orders/regular`, `/portfolio/positions`, `/user/margin`, historical candles) | daily `request_token` → checksum exchange (`POST /api/brokers/:id/zerodha-auth`) |
| Upstox | API v3 HFT place/modify/cancel, historical candles, funds, positions | **TOTP+PIN programmatic login** (`Login (TOTP)` button) or OAuth code exchange; token valid until 3:30 AM IST |
| Angel One | SmartAPI v2 (`apiconnect.angelone.in`) + SmartStream websocket | programmatic TOTP login (`Login (TOTP)`) |
| Dhan | DhanHQ v2 (`securityId` map, quote/order/positions) | access token (24 h) — encrypted direct-token paste |
| FYERS | API v3 (`/orders/sync`, PUT modify, `/data/history`) | OAuth code exchange |
| Groww | Trade API v1 (`api.groww.in/v1/order/create`, PUT modify, `/v1/margins/detail/user`, `/v1/positions/user`) | **OAuth / daily API-key approval flow** — `clientId + apiKey + apiSecret` only |
| INDmoney | INDstocks (`api.indstocks.com/order`, `/order/modify`, `/order/cancel`, `/order-book`, `/portfolio/positions`, `/funds`) | daily `accessToken` (valid until 07:00 IST) — encrypted direct-token paste; `clientId` is the `x-api-key` |

All seven implement `place / modify / cancel / positions / funds / health` and mark naked MARKET orders as **MPP-required** where the broker mandates price protection (converted to a ±0.5% LIMIT collar before submission, audited as `order.mpp_converted`). The zero-secret privacy policy applies to every connector: `server/lib/privacy.js` hard-rejects (HTTP 422) broker passwords, PINs/MPINs, raw TOTP secrets, PAN/Aadhaar/DOB and bank details on **all** broker endpoints.

## Production deployment

The repo root ships a `package.json` whose `start` script is a zero-dependency foreground
supervisor (`scripts/deploy-start.mjs`) that spawns the Python engine + Node server, pipes
both logs to stdout, and exits on child failure — hosted/preview platforms can deploy the
repo as a standard Node app (`npm start`, `PORT` env respected; requires Node ≥ 22 for
`node:sqlite`). `npm install` is a no-op by design.

### Containerized VPS option (v10)

```bash
cp deploy/.env.example .env          # ALGOHUB_SECRET / PUBLIC_URL / CORS_ORIGIN
docker compose -f deploy/docker-compose.yml up -d --build
# persistent SQLite state lives in the `algohub_data` volume (/opt/algohub/data in-container)
# TLS termination via the bundled deploy/nginx.conf service (ports 80/443)
```

### Bare-metal VPS

```bash
# 1. install (own user/home, e.g. /opt/algohub) and configure .env
cp .env.example .env      # ALGOHUB_SECRET (random ≥ 32 chars), PUBLIC_URL=https://…, NODE_ENV=production
#    Frame policy: the app defaults to CSP `frame-ancestors *` so hosted previews can embed
#    it in an iframe; set FRAME_ANCESTORS='self' in .env to lock framing down (nginx then
#    also sends X-Frame-Options DENY at the edge).
# 2. HTTPS reverse proxy
sudo cp deploy/nginx.conf /etc/nginx/sites-available/algohub.conf   # edit server_name + cert paths
sudo nginx -t && sudo systemctl reload nginx
# 3. service
sudo cp deploy/algohub.service /etc/systemd/system/ && sudo systemctl daemon-reload
sudo systemctl enable --now algohub
# 4. nightly backups (online, WAL-safe)
crontab -e                # 30 2 * * * /opt/algohub/scripts/backup-db.sh
```

- **`PUBLIC_URL`** must be the public HTTPS origin — it drives the broker OAuth redirect/callback URLs shown in the Brokers tab. Under `NODE_ENV=production`, a missing/default `ALGOHUB_SECRET` or a non-HTTPS `PUBLIC_URL` blocks live mode (`LIVE_BLOCKED_PROD`); every other function stays available.
- **Strict boot guard (production)**: with `NODE_ENV=production` the server refuses to start (exit 1) when `ALGOHUB_SECRET` is missing, shorter than 32 characters, or still equals the `.env.example` placeholder. LIVE trading is additionally refused unless `PUBLIC_URL` starts with `https://` **and** `CORS_ORIGIN` is explicitly set (a wildcard `*` never enables live mode in production).
- **Graceful shutdown**: `SIGTERM`/`SIGINT` (systemd stop, Ctrl-C, terminal close) are trapped — background jobs stop, new HTTP/WebSocket connections are refused, the in-flight deployment-runner tick and order state transitions are given time to settle, the SQLite WAL is checkpointed (`PRAGMA wal_checkpoint(TRUNCATE)`) and the process exits 0. A 12-second failsafe guarantees termination even if a handle refuses to close.
- **Operational health**: `GET /api/health` reports `version`, `uptime_sec`, `node_env`, `engine_status`, `db_wal_ok`, `detected_egress_ip` and `live_mode` — a complete status-page payload that contains no secret material.
- **Broker disconnect**: `DELETE /api/brokers/:id` (and the **Remove** button on every Brokers card) deletes an inactive connector, wipes its encrypted secrets and writes an immutable `broker.disconnected` audit record. It refuses the built-in PAPER template (`400 CANNOT_DELETE_PAPER`) and any connector a RUNNING deployment still trades on (`409 CONNECTOR_IN_USE` — pause/stop the deployment first).
- **Static-IP verification**: order APIs at all 7 brokers reject calls from non-whitelisted addresses. The readiness panel shows `detected_egress_ip` (5-min cache) per connector next to `registered_static_ip` + `ip_match` — set the IP in the connection's Credentials (`publicIp` field), whitelist it at the broker console, then "Mark IP verified". INDstocks allows only 2 slots and at most one change per week.
- **Backups**: `scripts/backup-db.sh` uses the SQLite online `.backup` command (consistent under WAL, no downtime), gzips to `backups/algohub-YYYYmmdd-HHMMSS.db.gz`, and prunes archives older than 14 days.

## Live broker certification (§19.7 checklist, executable)

```bash
node scripts/certify-broker.mjs --list                         # connectors + certification state
node scripts/certify-broker.mjs --connector c_xxx --dry-run    # read-only precheck — never trades
node scripts/certify-broker.mjs --connector c_xxx --live --ltp 1420.5   # explicit canary consent
```

Five steps: **1** daily 2FA/OAuth/direct token session valid → **2** `health()` + `funds()` return valid margin data → **3** `positions()` resolves and the instrument master carries a live token for RELIANCE → **4** (only with explicit consent, never in dry-run) a 1-lot **far-from-market LIMIT canary** is placed, modified by one tick, cancelled immediately, and the broker order book must reflect `CANCELLED` with zero open position → **5** an SHA-256-chained audit record carrying the Algo-ID is written and the whole chain re-verifies. The verdict + full report persist on the connector (`certified_at`, `certification_report`); the Brokers card flips `UNVERIFIED → CERTIFIED`. The UI runs the same harness (Certify Adapter button → step-by-step modal); LIVE connectors and any canary require password step-up.

## SEBI compliance controls built in

- **Static-IP whitelist**: every connector tracks `ip_status`; LIVE mode is refused until verified (§19.6), and the Brokers page shows the server's egress IP to whitelist.
- **Exchange Algo-ID**: deployments are assigned `AH-DEP-XXXXXX`; every order audit record carries `algo_id / strategy / version / regime` metadata inside the hash chain; `/admin` can resolve any Algo-ID to its deployment + audit trail.
- **TOPS order-rate**: the risk engine rejects bursts ≥ 10 orders/s per exchange/segment *before* submission; live usage surfaces on the Brokers cards.
- **MPP collar**: broker-mandated market-protection conversion is applied pre-submit and audited.
- **Audit chain**: append-only, `hash = sha256(prev_hash + record)`; `Verify chain` recomputes everything (`/api/audit/verify`, `/api/admin/audit`).
- **Performance-degradation guard**: auto-pauses a deployment whose live PF/win-rate drifts beyond tolerance from the backtest baseline.
- **Session gate + kill switch**: entries are refused outside the NSE session (holiday-aware); kill switch (password step-up) pauses entries or flattens intraday; exchange-resident stops stay.
- **Ops privacy**: `/admin` responses are recursively stripped of credentials/secrets; identities masked; ADMIN accounts are refused on every trading route.

## Configuration

Copy `.env.example` → `.env` and set at least `ALGOHUB_SECRET` (session signing + secret encryption). `PORT`, `ENGINE_PORT`, `DATA_DIR`, `WEB_DIR` are optional. In production (`NODE_ENV=production`) three settings become mandatory guards: `ALGOHUB_SECRET` ≥ 32 random chars (boot is refused otherwise), `PUBLIC_URL=https://…` and an explicit `CORS_ORIGIN` (both gate LIVE trading — see "Production deployment"). NSE holiday overrides live in `data/holidays.json`.

## Tests

```bash
node --test tests/server.test.js          # state machine, risk, audit chain, holiday calendar,
                                          # broker HTTP contracts (mocked), master job, auth, runner
python3 tests/engine.test.py              # indicators (Wilder RSI reference), compiler, backtester
                                          # invariants, shorts/partials/scale-in, replay + evaluate
python3 tests/indicators.v2.test.py       # indicator parity vs engine chart-pack
python3 tests/backtest.v2.test.py         # backtest metrics invariants + robustness jobs
python3 tests/spec.v3.test.py             # multi-broker spec guardrails (regime, sizing, exits)
python3 tests/brokers.test.py             # 7 adapters' HTTP contracts against a mock gateway
python3 tests/engine.test.py              # (also) Black-Scholes parity/IV/Greeks, PCR/Max Pain,
                                          # walk-forward + Monte Carlo invariants
bash scripts/e2e-check.sh                 # curl e2e (time-aware)
node scripts/e2e-check.mjs                # API e2e + headless UI audit (Playwright: every tab,
                                          # both themes, sidebar toggle, console-error budget)
node scripts/run-ui-audit.mjs             # standalone UI click-audit (fresh USER+ADMIN pair)
node scripts/package-final.mjs            # 21-screenshot full-lifecycle capture with a strict
                                          # zero-console-error budget
```

**Test isolation (enterprise contract):** the Node e2e (`--spawn` or `SPAWN=1`) boots its own
engine + server against a temporary `mkdtemp` `DATA_DIR` that is deleted on exit; run against
an already-running stack (`BASE=…`), every user, strategy, deployment, order row and broker
connector a script created is deleted in a `finally` cleanup block. The shell e2e supports
`SPAWN=1` the same way and cleans up via an `EXIT` trap. Running the full suite leaves
`data/` completely untouched — the append-only hash-chained audit trail is the one
intentional survivor (SEBI evidence is never rewritten by a test).

## Honest limitations

- Yahoo public data is delayed/limit-prone on shared cloud IPs (a working fallback chain is included; broker quote feeds take over automatically once you connect a broker).
- Option chains are **live broker feeds only** — `GET /api/options/chain` answers `400 BROKER_FEED_REQUIRED` until a broker is connected, and only Zerodha / Dhan / Upstox / Fyers expose a documented chain API in the gateway (Angel One, Groww and INDmoney answer a structured unsupported error; the Greeks/PCR/Max-Pain math runs for any chain the broker returns).
- The 7 real adapters follow the official API docs but are labelled **unverified against live brokers** until you certify them with your own account (`scripts/certify-broker.mjs` or Brokers → Certify Adapter — see "Live broker certification" above). Groww's OAuth authorize/token URLs and INDstocks' order fields follow their published 2026 documentation; re-verify against your API app console before going LIVE.
- TATAMOTORS no longer exists on NSE under that symbol after the 2025 demerger (TMPV/TMLCV) — it is reported `missing` by the master job until the instrument list is updated.
- Every order — manual or runner-driven — goes to a **real broker through the Python gateway**; there is no simulation mode. The risk engine, step-up MFA, IP verification and the certification checklist are the safety gates.
- Nothing here is investment advice; no return claims anywhere; the design goal is that the system **fails safely, explains itself, and stops when something is wrong**.

*Prepared December 2026 (v11.0.0). Verify every regulatory statement with current official circulars and counsel before going live.*
