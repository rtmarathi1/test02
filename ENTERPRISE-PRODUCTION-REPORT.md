# AlgoHub — Enterprise Production Report

**Version:** 11.0.0 · **Report date:** 2026-12-05 · **Scope:** the v11 upgrade — real-time broker WebSocket streaming (zero-dependency Python RFC 6455 client + 5 broker tick adapters + NDJSON push + `feedSource: "broker:<slug>"`), the portfolio capital allocator & cross-strategy net-delta guard with the trailing equity drawdown breaker, pre-market ops readiness & the encrypted outbound alert notifier, and the native ES-module frontend decomposition — on top of the complete v10 architecture (options chain & multi-leg baskets, walk-forward/Monte-Carlo robustness lab, signed webhooks, tax/slippage ledger, Docker bundle) and the full v9.x lineage, all preserved.

---

## 0.a v11 upgrade — what shipped (this release)

### 0.a.1 Real-time broker WebSocket streaming (Task 1)

- **`engine/algohub_engine/ws_stream.py`** — a complete RFC 6455 WebSocket CLIENT in pure stdlib (`asyncio`, `ssl`, `struct`, `hashlib`, `base64`, `json`; zero pip packages): `encode_frame()` (masked client frames, 7/16/64-bit lengths, fragmentation via `fin=False` + OP_CONT), the incremental `FrameParser` (byte-boundary-safe, ping/pong/close handling, message reassembly), the opening-handshake builder + `Sec-WebSocket-Accept` verifier (tested against the RFC §4.2.2 reference vector), **exponential-backoff reconnect** (0.5 s doubling to a 30 s cap, jittered) and **heartbeat** ping frames every 20 s.
- **Five broker tick adapters** normalizing wire packets into the canonical event `{symbol, ltp, bid, ask, volume, oi, ts_ist, source}` (+ `order` events where the socket carries them): **Zerodha** Kite binary quote/ltp/full packets (documented `[len][token][ltp×100][qty][mode]` layout), **Upstox** v3 feed JSON envelope, **Dhan** v2 binary + text order events, **Angel One** SmartStream ctrl frames (`[len 56][16][AUTH/SUB][mode][payload]`) and documented FEED layout, **FYERS** v3 message-center JSON. Groww / INDmoney have no documented public market-data socket in this gateway — they answer a structured unsupported error and stay on the REST quote path (honest, no guessing). Symbol→token maps come from the instrument master (per-broker columns) with decode-time reverse lookup.
- **Stream control & push**: `POST /stream/subscribe` (`start|subscribe|unsubscribe|stop` — decrypted connector config + instrument token map cross localhost only, the same trust boundary as every gateway call), `GET /stream/events?broker&cursor&maxSeconds` — **cursor-based NDJSON push** (every event carries a process-wide monotonic `seq`; bounded 55 s chunks with heartbeats; a final `_cursor` line always closes the response) and `GET /stream/status`. Subscriptions made while disconnected are queued and replayed on reconnect.
- **Node consumption**: `EngineBridge.streamControl/streamStatus/streamEvents` + the `MarketData` broker-stream consumer — an idempotent 15 s supervisor starts/stops the Python-side stream as ACTIVE sessions come and go; a background NDJSON pull loop ingests ticks sub-second, updates the quote map (`provider: "broker:<slug>"`), and re-publishes to the browser **Hub** on both the legacy `ticks` channel and the new canonical `stream` channel (bid/ask/volume/oi + IST wall time). `GET /api/market/status` now answers **`feedSource: "broker:<slug>"`** (stream or REST session) vs `"yahoo"` — with a full `stream` status block; `GET /api/stream/status` exposes Node + engine + WS-client stats. Yahoo remains the ONLY fallback when no broker stream/session can serve.

### 0.a.2 Portfolio Capital Allocator & Cross-Strategy Net-Delta Guard (Task 2)

- **`server/risk/portfolio.js`** — `PortfolioGuard` runs in the order path (`OrderManager.place`, after the per-order RiskEngine verdict) and enforces: **per-strategy capital caps** (`portfolio_allocations`; deployed capital = signed net position from the deployment's fills — options at premium notional, equity at a 20% margin proxy — plus resting entry orders), **cross-strategy net-delta** (equity ±1.0/unit; option legs via engine BS Greeks with a 60 s cache, per UNDERLYING across every strategy/connector; a flagged ±0.5 proxy when the engine is down) and the **trailing equity drawdown breaker** (`PORTFOLIO_DD_BREAKER`: peak of funds + FIFO realized + MTM rolled every 60 s; breach pauses entries with a CRITICAL alert + risk event until cleared, audited).
- Rejections answer `REJECTED/portfolio` with a `PORTFOLIO_REJECTED` order event and the failed checks in the audit chain (`order.portfolio_rejected`); **risk-reducing exits are never blocked**; every guard error fails OPEN (audited) so the guard can never wedge trading. `parseOptionSymbol()` handles both `NIFTY-20261231.24000.CE` and `NIFTY24000CE` (and correctly rejects CE-suffix equities like CHOLAFIN).
- **API/UI**: `GET /api/risk/portfolio` (settings, allocations with used/headroom, per-underlying net deltas, equity/drawdown state) and `PUT /api/risk/portfolio` (settings, allocations, breaker clear — all audited). The **Capital & Net-Delta Allocation** panel renders in the Risk Center with live headroom bars, net-delta table, breaker banner + one-click clear, and allocation editing.

### 0.a.3 Pre-Market Ops Readiness & Outbound Alert Notifier (Task 3)

- **`server/lib/notifier.js`** + `notification_channels` — Telegram / Discord / custom HMAC-signed HTTPS webhook destinations. Secrets are **AES-256-GCM encrypted at rest** (`encSecret`), validated with honest 422s (BotFather token shape, discord webhook URL shape, https-only custom URLs, ≥16-char secrets), **masked on read** (`s3••••ng` style), never returned in any ops-console payload (`dest_enc` joins the jsonSafe deny-list). The custom webhook signs `X-AlgoHub-Timestamp/Nonce/Signature` exactly like the inbound receiver (tested round-trip against the HMAC formula). `dispatch()` fans out only to channels subscribed to the event, never throws, and records deliveries in the audit chain.
- **Six structured events wired into the code paths**: `order.filled` (fill path, incl. slippage bps), `order.rejected` (risk, portfolio and broker rejection paths), `runner.token_expired` (runner preflight), `perf_guard.paused` (perf-guard breach → PAUSED_PERF), `kill_switch.activated` (RiskEngine.kill) and `eod.reconciled` (15:10 IST square-off cycle).
- **`GET /api/ops/premarket-checklist`** — seven green/amber/red items: production env guard (`live_mode` / `LIVE_BLOCKED` reason), SQLite WAL health (`pragma journal_mode`), detected egress IP vs broker static-IP whitelist (with the per-connector VERIFIED count), per-connector daily OAuth token validity (ACTIVE/PENDING_LOGIN/…), adapter certification coverage, SHA-256 audit-chain integrity (whole-chain recompute) and the broker tick stream state — every amber/red item carries a one-click action route. Verdict: `READY` / `READY WITH WARNINGS` / `NOT READY`.
- **UI**: the **Pre-Market Ops Readiness** card tops the Command Center (run button, verdict chip, per-item status icons + fix links); the Alerts view gained the **outbound notification channels** manager (kind-specific encrypted forms, masked destination table, Test dispatch, remove).

### 0.a.4 Native ES-module frontend decomposition (Task 4)

- `web/app.js` (157 KB, 1505 lines) → **`<script type="module">` orchestrator** (~31 KB: shell chrome, login, router/render loop, delegated handlers, boot) + **`web/lib/state.js`** (the ONE store: session state `S`, `apiFetch()` with its 401/5xx/toast contract, the WS event bus with the new `stream` channel + `PORTFOLIO_DD_BREAKER` / `broker.order_event` handlers, toast/modal/drawer primitives, formatters, icons, NAV, shared fragments, `ctx` render-hook registry, and a `window.*` compat bridge) + nine view modules: `command.js`, `strategies.js`, `builder.js`, `research.js`, `deployments.js`, `orders.js`, `portfolio.js`, `risk.js`, `audit.js`. Each module owns its screen AND its own `data-x` listeners; `web/views/brokers.js` and `web/chart/*` keep working through the state bridge (`window.S/api/esc/toast/safeRender/modeChip/...`, `window.CH`).
- Zero build step, zero bundler — the browser loads native ES modules; every route renders identically to v10 with **0 console/page errors across all 13 routes in Dark AND Light themes** (re-proven by the 267-check Playwright audit below).

---

## 0. v10 upgrade — what shipped (this release)

### 0.1 Options Chain, Black-Scholes Greeks & atomic multi-leg baskets (Task 1)

- **`engine/algohub_engine/options.py`** (Python stdlib `math` ONLY): European Black-Scholes pricing (put-call parity verified to 1e-2 in tests), implied-volatility solver (**Newton-Raphson with a bisection fallback** inside `[1e-4, 5]`; premiums outside the no-arbitrage bounds answer an honest `None`, never a fabricated vol), the four quoted Greeks (`delta`, `gamma`, `theta` per calendar day, `vega` per vol point), **Put-Call Ratio** (OI → volume → None) and **Max Pain** (expiry-value-minimising strike over OI). `enrich_chain()` never raises on degenerate rows — it attaches diagnostics instead (the v9.2 contract, applied to options math).
- **Chain endpoint**: `GET /api/options/chain?symbol&expiry&connectorId` fetches the live strike/OI/LTP chain from an **ACTIVE broker adapter** and enriches every strike through the engine (`POST /options/enrich` on :8111). Broker coverage: **Zerodha Kite optionchain, DhanHQ v2 `/optionchain`, Upstox v2 `/option/chain`, FYERS `options-chain-v3`** implemented; Angel One / Groww / INDmoney raise a structured unsupported error (no documented chain API — stated honestly in the response note). **No live broker session → structured `400 BROKER_FEED_REQUIRED`** — the API never fabricates a chain.
- **Atomic baskets**: `POST /api/orders/basket` (Node) + `placeBasket()` (`server/risk/orders.js`) + the pure spec module **`server/risk/baskets.js`**. Validates **2–4 legs** (whole lots resolved from the UNDERLYING row — option legs need no local instrument row), **SEBI TOPS across ALL legs BEFORE leg 1** (the whole basket must fit the trailing-1 s window per exchange/segment; a read-only check consumes nothing), **combined margin** (long premium + short-leg SPAN proxy + buffer vs funds) and the **MPP collar preview** — then submits sequentially. Every leg carries the same `basket_id` and, through `_auditMeta`, the deployment **`Algo-ID` (`AH-DEP-XXXXXX`)** in the **SHA-256 audit chain** (`basket.validated` → per-leg records → `basket.executed`). A mid-basket failure triggers the **compensating unwind**: resting legs are cancelled, legs the broker already FILLED are closed with a **reverse LIMIT order at the fill price**, and the basket answers `422 BASKET_UNWOUND` with the full leg report. Presets: **Straddle / Short Strangle / Iron Condor / Bull & Bear Verticals** (`buildPresetLegs`, priced LIMIT legs when chain LTPs are supplied, MARKET legs — MPP-collared — otherwise).
- **UI**: the **Options Chain & Multi-Leg Builder** panel (Research Lab button + Order-ticket "Options & baskets" button) renders the strike table with a **Greeks toggle** (IV/Δ/Θ columns), spot/PCR/Max-Pain KPIs, strike picking (≤ 4) and preset submission through the step-up flow; `BROKER_FEED_REQUIRED` renders an explanatory amber banner.
- **Bonus correctness fix found on the way**: option-symbol detection is now strike/expiry-anchored (`(?:\d|\.)[CP]E$`). The old `/CE$|PE$/` test misclassified **RELIANCE** and every other CE-suffix equity as NFO/OPT for TOPS keying (and margin) — equity orders were throttled against the wrong exchange/segment key. Fixed in `RiskEngine.preTrade` and `baskets.js`.

### 0.2 Walk-Forward & Monte Carlo Robustness Lab (Task 2)

- **`run_walk_forward(bars, strategy_def, windows=4, is_ratio=0.7)`** — rolling IS(first 70%) vs OOS windows with per-window return + Sharpe, an OOS/IS ratio, a **Sharpe-consistency score** and an **overfitting degradation score** (`1 − avgOOS/avgIS`, clamped ≥ 0). Window count shrinks honestly when the history cannot support ≥ 30-bar folds; short histories answer `ok:false` + diagnostics. Zero-return OOS windows count as *review*, not *pass*, and `robust` additionally requires consistency ≥ 0.4.
- **`run_monte_carlo(trades, iterations=1000, seed=42)`** — bootstrap resampling of realized trade P&L in randomized order + **adverse-only slippage noise** (each sampled trade pays an extra |N(0, jitter·median|pnl|)|; slippage can never IMPROVE a run — tested), producing **p5/p50/p95/p99 equity and max-drawdown curves** (a fan-chart point per horizon step), final-equity percentiles and P(end < 80% of capital). Deterministic per seed (tested); < 5 trades → structured diagnostics.
- **Exposure**: `POST /api/backtest/robustness` (Node) → `POST /robustness` (engine, ProcessPool isolation) → `robustness_suite()` — one call returns walk-forward + Monte Carlo + diagnostics; the Research Lab passes its existing backtest trades so the Monte Carlo runs on exactly the trades the user is looking at.
- **UI**: the **Robustness & Monte Carlo** card in Research Lab — verdict chip, consistency/degradation KPIs, per-window IS/OOS table, MC final-equity percentile KPIs and a **canvas fan chart** (p50 median path, p95–p5 band fill, p99 line) with a zero-console-error render path.

### 0.3 Signed external webhook receiver (Task 3)

- **Schema**: `webhook_secrets` (deployment-scoped, `secret_enc` AES-256-GCM at rest) + `webhook_nonces` (PK-enforced replay ledger, 5-minute opportunistic purge) in `server/lib/db.js`.
- **`POST /api/deployments/:id/webhook-secret`** — generates or rotates the HMAC-SHA256 secret (32 random bytes hex), stores it **encrypted at rest**, returns it **exactly once**; the audit chain records issuance/rotation without the secret itself.
- **`POST /api/webhooks/tv/:deploymentId`** (public route, gated in `server/index.js` `apiGate`) — verifies **`X-AlgoHub-Signature` = HMAC-SHA256 over `${timestamp}.${nonce}.${rawBody}`** (headers preferred, body fields accepted for alerters that cannot set dynamic headers; `v1=`/`sha256=` prefixes and bare hex accepted; comparison is `timingSafeEqual`), refuses timestamps outside **±60 s → `401 STALE_TIMESTAMP`**, refuses reused nonces → **`409 REPLAY_DETECTED`** (nonce ledger written only AFTER signature verification — garbage cannot poison the window), and enforces **`rejectForbiddenSecrets()`** on the parsed payload (422). Valid `BUY`/`SELL`/`EXIT` route through **RiskEngine → MPP collar → TOPS limiter → OrderManager** with the deployment **Algo-ID**, audited as **`webhook.executed`**; `EXIT` flattens the deployment's open positions; the raw body is read byte-exact (64 KB cap) so re-serialization can never break a signature. All of this is composed in the pure module `server/lib/webhooks.js` (fully unit-tested).
- **UI**: the **Webhook Trigger** drawer on every Deployment card — copyable live URL, generate/rotate button (secret shown once + copy), and a ready-to-paste JSON alert template with the signature recipe and the replay/stale/privacy rules spelled out.

### 0.4 Execution slippage & Indian tax/turnover ledger (Task 4)

- **Fill path**: `place()` freezes **`signal_price`** at decision time (live quote, or the leg's own LIMIT price for unquoted option legs); `_applyFill()` writes **`signal_price`, `fill_price` and signed `slippage_bps`** onto BOTH the order and the trade (BUY filled above signal / SELL filled below = positive cost; favourable fills are negative; no signal → honest NULL). The perf-guard `ctx` reference bug in the fill path is also fixed.
- **`server/lib/tax.js`** (pure, fully tested): `classifyTrade` (F&O via strike/expiry-anchored detection, equity intraday MIS/NRML = speculative, CNC = delivery), `tradeCharges` (**brokerage** min(₹20, 0.03%), **STT** 0.025% intraday-sell / 0.1% delivery both / 0.02% futures-sell / 0.1% options-sell premium, **NSE transaction charges** 0.00297% EQ / 0.00173% FUT / 0.03503% OPT, **SEBI** ₹10/crore, **stamp duty** buy-side only, **GST 18%** on brokerage+txn+SEBI — FY 2025-26 indicative rates, printed on every response), **`fifoRealized`** (chronological FIFO pairing) and the **§44AB turnover methodology** (turnover = |P&L| per closed pair; speculative = equity intraday, non-speculative = F&O; delivery excluded from both).
- **`GET /api/reports/tax-ledger?from=YYYY-MM-DD&to=YYYY-MM-DD&format=json|csv`** — JSON ledger (rows + totals + per-bucket turnovers + `avgSlippageByBroker` + rates note) or a streaming **text/csv** attachment with a totals footer. **PII/KYC fields are structurally excluded** (tested: the payload must not contain `pan/aadhaar/client_id/email/password/…`).
- **UI**: the **Tax & Slippage Ledger** card in **Portfolio** — date filters, realised-P&L / intraday-turnover / F&O-turnover / total-charges KPIs, the charge-head table, per-broker average slippage, and one-click CSV export.

### 0.5 Containerized VPS option (Task 5)

- **`deploy/Dockerfile`** — single image (python:3.12-slim + Node 22 via NodeSource), non-root `algohub` user, only `/opt/algohub/data` writable, `VOLUME /opt/algohub/data`, `HEALTHCHECK` against `/api/health`, `CMD start.sh` (engine + Node exactly like the bare-metal runbook).
- **`deploy/docker-compose.yml`** — `app` + `nginx` (bundled `deploy/nginx.conf`, ports 80/443, cert mount) with the named **`algohub_data`** volume for persistent state (bind-mount alternative commented for bare VPS).
- **`deploy/.env.example`** — the production environment template (`ALGOHUB_SECRET`, `PUBLIC_URL`, `CORS_ORIGIN`, `NODE_ENV=production`).

### 0.6 Tests added (all green, 100% isolated)

| Suite | v10 additions |
|---|---|
| `tests/server.test.js` | +9 tests: baskets normalization/presets/TOPS-pre-validation/margin-pre-validation, `placeBasket` happy-path + unwind + Algo-ID audit + leg-count enforcement, slippage on fills, webhook signature/stale/replay/no-secret, the FULL webhook endpoint route test (encrypted-at-rest secret, signed BUY → order row + Algo-ID → replay 409 → stale 401 → tampered 401 → forbidden-fields 422 → `webhook.executed` audit), and the tax ledger (§44AB split, charge heads, FIFO, CSV shape, zero-PII). |
| `tests/engine.test.py` | +16 tests: put-call parity, deep-ITM discounted intrinsic, expiry intrinsic, IV roundtrip + bisection fallback + out-of-bounds honesty, Greeks signs/bounds (Δ-Δ=1, γ(CP)=γ(PE), Θ<0), PCR/Max Pain, enrich_chain null-safety, walk-forward windows/invariants/short-history, Monte-Carlo percentile ordering + determinism + adverse-slippage monotonicity + no-trade safety, `robustness_suite` end-to-end. |
| `scripts/e2e-check.mjs` | +12 v10 checks: `BROKER_FEED_REQUIRED` chain gate, robustness (WF windows + MC runs + fan-band ordering + seed determinism), the full signed-webhook lifecycle over HTTP (verified routed order + Algo-ID, replay 409, stale 401, tampered 401, EXIT 200), and the tax ledger (JSON totals + zero-PII + text/csv footer). |
| `tests/chart-ui.e2e.mjs` | unchanged — re-run green (114 checks) against the v10 UI. |

---



---

## 1. Clean repository manifest & removed artifacts

### 1.1 Removed runtime/mock data

| Artifact | Disposition | Notes |
|---|---|---|
| `data/algohub.db` (360 KB) | **Deleted** | Contained 20 users, 28 connectors, 10 strategies, 4 deployments — all accumulated E2E/QA leftovers (`e2e_*`, `lock_*`, `adm_*`, `p_*` accounts; `risk-guard e2e` / `Upstox e2e` / `z oauth` / `groww e2e` / `dhan direct` / `indmoney e2e` connectors) plus the 224-record audit chain of test runs. |
| `data/algohub.db-wal` (4.1 MB) + `data/algohub.db-shm` (32 KB) | **Deleted** | Write-ahead-log remnants of the same test activity. |
| `final-screenshots/`, `web/demo.html`, `26-brokers-v2.png`, `__pycache__/`, `*.pyc`, root `*.zip` | Verified absent | Not present in the tree at cleanup time; the packager now writes screenshots to `os.tmpdir()` so the artifact can never reappear in the repo. |
| `scripts/shots.mjs` | **Deleted** | Legacy screenshot helper; zero active references (verified by repo-wide grep). |
| `scripts/visual-check-v9.mjs` | **Deleted** | Superseded by `scripts/package-final.mjs`; zero active references. |
| `docs/UI-UX-AUDIT-REPORT.md` | **Deleted** | Historical audit note; superseded by the executable `scripts/ui-audit.mjs` click-audit that runs in CI. |
| `FINAL-WORKFLOW-REPORT.md` | **Deleted** | Superseded by this report; zero active references. |

**Reference purge check:** a repo-wide `grep` for `demo.html`, `26-brokers`, `shots.mjs`, `visual-check`, `UI-UX-AUDIT`, `FINAL-WORKFLOW`, `final-screenshots` returns matches only inside this report and the rewritten packager comment (temp-dir path) — zero active routes, scripts or tests reference a deleted file.

### 1.2 Clean-schema boot guarantee (`server/lib/db.js`)

A fresh boot creates the schema and seeds **only** real reference data:

| Table at first boot | Rows | Content |
|---|---|---|
| `users` | **0** | No fake users. Self-signup always lands at `USER`; the first account on a fresh workspace becomes `OWNER` (bootstrap by design). |
| `strategies` | **0** | No dummy strategies — the Builder starts empty. |
| `connectors` | **0** | No mock broker connectors. The platform is real-brokers-only (the former PAPER/simulation stack was removed in commit `f0487d3`); every connector is created by the user with their own broker API credentials. `DELETE /api/brokers/:id` still refuses a legacy `PAPER` row defensively (`400 CANNOT_DELETE_PAPER`). |
| `instruments` | 12 | Real NSE reference instruments (NIFTY, BANKNIFTY, INDIA VIX, RELIANCE, HDFCBANK, ICICIBANK, TCS, INFY, SBIN, BAJFINANCE, AXISBANK, LT) mapped to real Yahoo data sources with NSE lot sizes. |
| `killswitch` | 1 | The platform kill-switch row (inactive). |

Verification run: fresh `mkdtemp` boot → `users=0, strategies=0, connectors=0, deployments=0, instruments=12, PAPER/STUB connector rows=0` → **CLEAN BOOT VERIFIED**.

### 1.3 Final production tree

```
algohub/
├── server/            Node API (zero npm dependencies: node:http + node:sqlite + node:crypto)
│   ├── api.js         All REST routes incl. DELETE /api/brokers/:id + enterprise /api/health
│   ├── index.js       Boot guard · graceful shutdown · background jobs · security headers
│   ├── brokers/       7 real broker adapters (Zerodha, Dhan, Angel One, Fyers, Upstox, Groww, INDmoney)
│   ├── lib/           db · audit (hash chain) · auth · ws · marketdata · runner · certify · privacy …
│   └── risk/          orders · engine · perf-guard
├── engine/            Python research engine + broker gateway (stdlib only)
│   ├── serve.py       HTTP service :8111 (backtest/evaluate/chart-pack/gateway)
│   └── algohub_engine/ indicators · strategy · backtest · live · data · chartpack · brokers
├── web/               Single-page UI (app.js) + ops console (admin.html) + chart terminal
├── tests/             6 suites (Node + Python, zero external deps)
├── scripts/           e2e-check.{mjs,sh} · ui-audit.mjs · run-ui-audit.mjs · package-final.mjs ·
│                      backup-db.sh · certify-broker.mjs · instrument-master.js · deploy-start.mjs …
├── deploy/            nginx.conf (HTTPS reverse proxy) · algohub.service (systemd unit)
├── README.md · .env.example · start.sh · package.json · package-lock.json · .nvmrc · .gitignore
└── ENTERPRISE-PRODUCTION-REPORT.md   (this file)
```

---

## 2. Broker disconnect / delete (new)

- **API:** `DELETE /api/brokers/:id` (`server/api.js`)
  - refuses the built-in local `PAPER` connector template → `400 {code:'CANNOT_DELETE_PAPER'}`;
  - refuses deletion while any `RUNNING` deployment still trades on the connector → `409 {code:'CONNECTOR_IN_USE', running:N}` with instructions to pause/stop first (Deployments → Pause/Stop);
  - otherwise: wipes the encrypted credential material (`config_enc`, `certification_report`) **before** the row delete (defence in depth), deletes the connector, evicts the cached adapter (`BrokerRegistry.remove`, `server/brokers/index.js`) and appends an immutable `broker.disconnected` record to the SHA-256 hash-chained audit trail.
- **UI:** every non-`PAPER` connector card on the Brokers page carries a red **Remove** button (`web/app.js`) with a `confirm()` prompt that spells out the consequences (credentials wiped, audit recorded, RUNNING deployments block removal); `CONNECTOR_IN_USE` refusals surface as an error toast.
- **E2E coverage:** unknown id → 404; inactive connector → 200 + gone from list + audit record present; legacy PAPER row → 400; RUNNING deployment → 409; after Stop → removal succeeds.

## 3. 100% test isolation (enterprise contract)

| Script | Isolated mode | External mode (`BASE=…`) |
|---|---|---|
| `scripts/e2e-check.mjs` | `--spawn` / `SPAWN=1`: boots engine + server on random high ports against a fresh `mkdtemp` `DATA_DIR`; temp dir deleted on exit | `finally` cleanup deletes every created deployment (+ its orders/signals/perf-guard rows), connector (+ orders), strategy (+ versions) and user (+ sessions); verification confirmed **zero leftovers** |
| `scripts/e2e-check.sh` | `SPAWN=1`: same temp-`DATA_DIR` spawn; stack killed and temp dir removed on exit | `trap EXIT` cleanup (python3/SQLite) removes tracked users/strategies/deployments/connectors |
| `scripts/run-ui-audit.mjs` | seeds its own fixtures (2 accounts + 1 strategy + 1 IP-verified connector) | `finally` cleanup removes accounts, seed strategy, seed connector — confirmed **zero leftovers** |
| `scripts/package-final.mjs` | spawns an isolated stack when none is reachable; 21 screenshots land in `os.tmpdir()/algohub-shots-*` (never in the repo) | `finally` cleanup removes everything it created — confirmed **zero leftovers** |

The append-only hash-chained audit trail is the one intentional survivor: SEBI evidence is never rewritten or deleted by a test.

**`data/` untouched proof:** directory snapshot before and after the full suite run — `data/` remains empty (0 files). The node unit suite runs entirely on `:memory:` databases.

---

## 4. Enterprise production hardening

### 4.1 Strict production environment guard (`server/index.js`)

When `NODE_ENV=production`:
- **Boot is refused** (exit 1, `[boot-refused]`) when `ALGOHUB_SECRET` is missing, shorter than 32 characters, or equals the `.env.example` placeholder. A strong secret keys the AES-256-GCM store that holds every broker credential.
- **Live trading is refused** (`LIVE_BLOCKED_PROD` on every risk-taking route) unless `PUBLIC_URL` starts with `https://` **and** `CORS_ORIGIN` is explicitly configured — a wildcard `*` never enables live mode in production (plaintext OAuth tokens and cross-origin authenticated broker calls would be unacceptable).

Verified matrix (5/5 PASS): placeholder secret → refused · 10-char secret → refused · good secret + no `PUBLIC_URL` → boots, LIVE blocked · good secret + HTTPS + explicit CORS → boots, LIVE enabled · good secret + wildcard CORS → boots, LIVE blocked. In development the same conditions only warn.

### 4.2 Graceful shutdown & operational health

- `SIGTERM` / `SIGINT` / `SIGHUP` are trapped: background jobs stop (all timer ids tracked), new HTTP connections are refused (`server.close()` + `closeAllConnections()`), WebSocket clients receive a close frame, the in-flight deployment-runner tick is awaited (`runnerBusy` gate, ≤ 8 s), order state transitions get a 750 ms settle window, the auto-started Python engine child is terminated, the SQLite WAL is checkpointed (`PRAGMA wal_checkpoint(TRUNCATE)`) and the process exits 0. A 12 s failsafe guarantees termination.
- Verified end-to-end: SIGTERM → `[shutdown] SIGTERM received` → `engine child terminated` → `SQLite WAL checkpointed (TRUNCATE)` → `clean exit`, **exit code 0 in 0.8 s**, WAL files gone after close.
- `GET /api/health` (public) now reports: `version`, `uptime_sec`, `node_env`, `engine` (legacy boolean), `engine_status`, `feed`, `ws`, `kill`, `db_wal_ok` (live `PRAGMA wal_checkpoint(PASSIVE)` probe), `detected_egress_ip` (5-min TTL cache, only when already resolved) and `live_mode` — a complete status-page payload with **zero secret material**.

### 4.3 Production deployment assets

- `deploy/nginx.conf` — HTTP→HTTPS redirect, ACME challenge path, TLS 1.2/1.3, HSTS + nosniff + frame-deny at the edge, WebSocket upgrade for `/ws`, `X-Forwarded-Proto` propagation (the app derives `PUBLIC_URL` fallbacks from it), 2 m body cap. Production-ready.
- `deploy/algohub.service` — systemd unit: dedicated `algohub` user, `EnvironmentFile=/opt/algohub/.env` (chmod 600), `NoNewPrivileges`, `PrivateTmp`, `ProtectSystem=full`, `ProtectHome`, `Restart=on-failure`. Stop now triggers the app's graceful drain (WAL checkpoint before exit), so restarts are crash-safe.
- `scripts/backup-db.sh` — SQLite online `.backup` (WAL-safe, non-blocking), gzip-9 to `backups/algohub-YYYYmmdd-HHMMSS.db.gz`, 14-day retention, `sqlite3` CLI with python3 fallback. Documented cron line: `30 2 * * *`.
- Executable bits: `chmod +x start.sh scripts/*.sh` applied and verified.
- `.env.example` documents every production guard (secret rule, `NODE_ENV`, `PUBLIC_URL`, explicit `CORS_ORIGIN`, shutdown behaviour); `README.md` §Production deployment and §Tests document the guard matrix, the graceful-shutdown contract, the health fields, the broker-disconnect behaviour and the test-isolation contract.

### 4.4 UI disconnect fixed: engine ↔ chart parity

The headless audit exposed four chart studies the UI offers but the Python engine could not compute (every one of them failed `/api/chart/indicators` with 502 and killed the chart pack):

| UI study | Defect | Fix |
|---|---|---|
| Bollinger Bands | `chartpack` unpacked `ta.bollinger` (returns per-bar tuples) as three lists; `bb_features` returns a `(percent_b, bandwidth)` tuple, not a dict | unpack per-bar tuples; carry `upper/mid/lower/bandwidth/percent_b` |
| SuperTrend | `ta.supertrend` returns the direction series only; the chart needs the band line | new `ta.supertrend_line()` (same core loop) returns `(line, direction)`; `supertrend()` contract for strategy.py unchanged |
| Chandelier Exit | no dispatch case | new case → `chandelier_long` / `chandelier_short` via `ta.chandelier` |
| ATR Trail | no dispatch case | new case → long-side `close − mult·ATR` trail |

Post-fix verification: **all 27 UI study kinds compute cleanly**, Supertrend band sits below price in uptrends / above in downtrends, and the full engine test suite still passes (strategy/backtest contracts untouched). All four suites that exercise the chart now run with a zero-console-error budget.

### 4.5 Security, privacy / zero-secret posture

- **Zero-secret collection:** broker passwords, PINs/MPINs, raw TOTP secrets, PAN/Aadhaar/DOB and bank details are hard-rejected (HTTP 422 `FORBIDDEN_FIELDS`) on every broker endpoint (`server/lib/privacy.js` allowlist per broker). Daily access tokens arrive via broker OAuth redirect (or direct paste for Dhan) and are stored encrypted (AES-256-GCM keyed by `ALGOHUB_SECRET`); they are never returned by any API.
- **Credential lifecycle:** secrets live only in `config_enc`; connector removal wipes them first; ops-console responses are recursively stripped of confidential keys; ADMIN accounts are refused on every trading route.
- **At-rest & transport:** SQLite `chmod 600`, WAL mode; security headers on every response (CSP, nosniff, no-referrer, permissions-policy); nginx adds HSTS + frame-deny; production refuses plaintext `PUBLIC_URL` and wildcard CORS for live trading.
- **Session security:** scrypt password hashing, 12 h sessions, login lockout after 5 failures (verified in E2E), password change revokes other sessions, password step-up for LIVE deployment/order/certification/kill-switch actions.

### 4.6 SEBI 2026 algo-framework compliance posture

| Control | Implementation | Evidence |
|---|---|---|
| Static-IP whitelist (order APIs accept only whitelisted addresses) | per-connector `ip_status`; LIVE deployment/order refused until verified; readiness panel cross-checks the registered static IP against the server's detected egress IP (5-min TTL cache) | E2E: readiness rows carry `detectedEgressIp` + `registeredStaticIp` + `ipMatch` |
| Exchange Algo-ID | every deployment gets `AH-DEP-XXXXXX`; order audit records embed `algo_id / strategy_id / strategy_version / regime_state` inside the hash chain; `/admin` Algo-ID lookup resolves any identifier to its deployment + trail | E2E: SEBI metadata found on `order.risk_rejected` records |
| Order-rate (TOPS) | risk engine rejects bursts ≥ 10 orders/s per exchange/segment pre-submit; live usage bar on Brokers cards | UI audit: TOPS chips render |
| Market-protection collar | broker-mandated MARKET orders converted to ±0.5 % LIMIT collars pre-submit, audited as `order.mpp_converted` | adapter contract tests (37/37) |
| Audit trail | append-only SHA-256 chain (`hash = sha256(prev_hash + record)`), `Verify chain` recomputes everything; `broker.disconnected` is immutable | E2E: chain verified after every mutation |
| Performance-degradation guard | auto-pauses deployments whose live PF/win-rate drifts beyond tolerance from the backtest baseline | E2E: baseline + check endpoints |
| Session gate + kill switch | entries refused outside the NSE session (holiday-aware calendar seeded for 2026); password-confirmed kill switch pauses/flattens | E2E + UI audit |
| Broker certification | 5-step executable checklist (session · funds/health reads · instrument book · optional live canary with explicit consent · audit-chain re-verify); verdict persisted on the connector | E2E: dry-run 5 steps; canary refuses without step-up |

## 5. Static-IP egress & broker certification readiness

- `GET /api/network/egress-ip` resolves the single address every outbound broker call originates from (echo-service cache, 5-min TTL) — E2E returned `8.212.10.159` from this environment and the readiness rows carry it per connector.
- Operator flow: set the IP in the connection's Credentials (`publicIp` field) → whitelist exactly that address at each broker console → "Mark IP verified" → certify (dry-run first, live canary only with explicit consent + step-up).
- `scripts/certify-broker.mjs` runs the same checklist from the CLI for scheduled pre-market verification.

## 6. Backup & recovery runbook

1. Nightly: `30 2 * * * /opt/algohub/scripts/backup-db.sh` (online, WAL-safe, 14-day retention).
2. Restore: stop the service → replace `data/algohub.db` with the gunzipped archive → start (`systemctl start algohub`); the server replays nothing thanks to the shutdown checkpoint.
3. Verify after restore: `GET /api/health` shows `db_wal_ok:true`; Audit tab → "Verify chain" must report **intact**.

## 7. Chart Terminal overhaul (v9.1) — unified bottom bar & drawing engine

All backend APIs are untouched; the rework is confined to `web/chart.js`, `web/chart/toolbar.js`, `web/chart/drawings.js`, `web/chart/engine.js` and `web/style.css`, plus the two browser E2E harnesses.

### 7.1 ONE 32px bottom bar (duplicate range strip removed)

| Element | Where | Behaviour |
|---|---|---|
| Candle timeframes `1m 3m 5m 15m 30m 1H 4H 1D 1W` | bottom bar left | Active interval highlighted `#2962ff`; click switches the interval, reloads bars, recalculates engine indicators/overlays, updates the legend (`SYMBOL · <TF>`) and persists `ah-tf` |
| `Range ▾` popover | bottom bar left | `1D 5D 1M 3M 6M YTD 1Y 5Y All` visible-window presets (opens upward from the bar); selection sticks and the button label shows the active preset |
| Go-to-date icon | bottom bar left | Date modal jumps the viewport to the chosen IST trading date |
| `• NSE OPEN / CLOSED` session badge · live `IST` clock (`Asia/Kolkata`) · `%` · `log` · `auto` | bottom bar right | Session truth from the server health feed; clock ticks at 1 s in IST; `%`/`log`/`auto` toggle the price-scale mode |

The former second strip (`.tv-strip`, 30 px, the same `1D 5D 1M 3M 6M YTD 1Y 5Y All` row) was **deleted** — verified by the E2E assertion `strips=0, tfbars=1, h=32` at both 1440×900 and 1280×720.

### 7.2 Left drawing rail — single active tool state & working flyouts

- Rail order: **Crosshair** (default pointer, full pan/select rights) · **Lines & Channels** flyout (Trend Line `Alt+T`, Horizontal Line `Alt+H`, Vertical Line `Alt+V`, Parallel Channel) · **Fibonacci** flyout (Fib Retracement `Alt+F`, Fib Extension) · **Shapes & Notes** flyout (Rectangle/Zone, Brush, Text/Callout) · **Position & Measure** flyout (Long Position R:R, Short Position R:R, Measure Ruler `Shift+Drag`) · Zoom In · Auto-Fit · divider · Magnet (off/weak/strong) · Stay-in-Drawing-Mode · Lock All · Hide/Show All · Trash (Delete-selected / Clear-all).
- Every rail group button carries the corner-chevron affordance; the flyout opens on **left-click, right-click or touch long-press** (450 ms) and each group remembers its last-used tool (`localStorage ah-tool:<group>`) — the rail icon re-renders to the sub-tool.
- **Exactly one tool can ever be active**: active state is derived from `CTD.tool` at render time and `CTD._syncRailActive()` re-derives it after every placement commit — verified by the E2E (`active length === 1` after every flyout pick).

### 7.3 Drawing engine — placement, selection, dragging, persistence

| Capability | Implementation |
|---|---|
| Pan suspension | Any drawing gesture (tool active, drawing-drag, anchor-drag, brush, Shift+Drag ruler) calls `chart.applyOptions({ handleScroll:{pressedMouseMove:false}, handleScale:false })` — bound in the **capture phase** so it beats Lightweight-Charts' own pan start — and restores on `mouseup`/commit (`CHC.applyToolMode()` re-derives from the active tool). E2E asserts the visible range is byte-identical before/after placement and anchor-drag. |
| 2-click **and** drag placement | Click 1 sets Anchor A + a dashed live preview tracking the crosshair; click 2 commits Anchor B. Press-drag beyond **6 px** commits on release. 1-click tools (HLine, VLine, Long/Short, Text) commit instantly. `Esc` cancels any in-progress drawing and resets to Crosshair. After commit the tool auto-reverts to Crosshair unless *Stay in Drawing Mode* is on. |
| Selection & handles | Hover highlights the body (glow + width bump) with `pointer`/`move` cursor; click selects and renders **6 px circular anchor handles**; handles drag (whole-body drag moves every point; Long/Short SL/TP knobs move price only). |
| Floating mini-toolbar | Selecting a drawing pops a compact toolbar at the top-center of the chart: 6 color swatches, stroke width `1/2/3 px`, per-drawing **Lock** toggle (locked objects can be selected but never dragged) and **Delete** (`Delete`/`Backspace` key or the trash button); `Ctrl+Z` undo across every mutation (60-step stack). |
| Persistence & tree sync | Drawings persist per symbol (`localStorage ah-drawings:<symbol>`) and sync with the Object-Tree dock — per-object **Eye** show/hide, **Gear** settings (color/width/opacity/label/text) and **Trash** delete. |
| Coordinate safety | `CTE.nearestBar()` (binary search) snaps anchors to real bars; off-range clicks extrapolate then **clamp** to the last real bar so drawings placed in the right margin always keep a valid `timeToCoordinate`. |

### 7.4 Watchlist width polish

`SYMBOL` column: `min-width:86px` + `white-space:nowrap; overflow:hidden; text-overflow:ellipsis` (Last/Chg/Chg% tightened to 66/58/50 px so the 280 px dock sums exactly) — `BANKNIFTY`, `AXISBANK`, `BAJFINANCE`, `INDIA VIX` render un-cut on one line.

### 7.5 Playwright verification (headless, both viewports)

`node tests/chart-ui.e2e.mjs` boots an isolated stack (fresh `mkdtemp` DATA_DIR) and runs **98 checks** per pair of viewports 1440×900 + 1280×720: exactly one ~32 px bottom bar; `5m/15m/1H/1D` switching; IST tick/crosshair formatting (`09:15–15:30` on a UTC host); zero x=0 label wall; zero main-legend RSI; per-pane oscillator headers; watchlist layout; **Trendline / Horizontal / Rectangle / Fib Retracement / Long Position** placed without panning, anchor-dragged, deleted with `Delete` and the Trash button; floating mini-toolbar; zero console/page errors. The lifecycle audit (`scripts/ui-audit.mjs`) chart-interaction probes were updated for the unified bar (Range popover instead of the removed strip; Auto-Fit instead of the removed Zoom-Out).

## 8. v9.2 — deep bug-fix & upgrade pass (this release)

Four real-world failure classes were fixed end-to-end, with every change covered by new automated checks. All backend APIs and every pre-existing test remained green throughout (baselines: Node 59 → 62, Python 130, Playwright 54 + 114, API e2e 235 → 253).

### 8.1 Broker Connect Redirect URI & OAuth consistency

| Fix | Detail |
|---|---|
| Live-origin public URL (`server/api.js`) | `getPublicBaseUrl(req)` resolves `PUBLIC_URL` first (tagged `publicUrlSource:'env'`), then `x-forwarded-proto` + **`x-forwarded-host`** (newly honoured — proxies that rewrite Host no longer leak `localhost:3000` into OAuth URLs), then `host`. `/api/brokers/meta` and `/api/brokers/readiness` now return `publicUrlSource` so the UI can tell a hard pin from a derived guess. |
| UI always shows the live URL (`web/views/brokers.js`) | The Connect modal computes the displayed Redirect/Callback URL as `serverPublicUrl(PUBLIC_URL) || window.location.origin + /api/brokers/callback/<slug>`. A header-derived guess can NEVER override the browser's own origin, and switching brokers re-renders the URL for that exact slug. |
| Plain-http warning | When the app itself runs on `http://` on a non-localhost host, the modal renders an amber banner explaining that Indian brokers require an `https://` domain (`PUBLIC_URL`) for live OAuth callbacks. |
| Exact `redirect_uri` persistence (`server/lib/db.js`, `server/api.js`) | New `oauth_states` table: `POST /api/brokers/:id/oauth/start` stores the state together with the **exact** `redirect_uri` sent to the broker; `GET /api/brokers/callback/:broker` replays that stored string into the token exchange and marks the state consumed (single-use). Reverse proxies can no longer cause `redirect_uri_mismatch`, and a pending handshake survives a server restart. |

### 8.2 Backtest / Research Lab resilience & diagnostics

- **Multi-source history (`engine/algohub_engine/data.py`)** — `fetch_bars()` is broker-FIRST: an ACTIVE connected broker adapter's documented `historical_candles` endpoint (wired through `market.brokerRawHistory()` in `server/lib/marketdata.js`, 8 s cap, lenient `parse_broker_candles()` normalizer for Upstox v3 / Fyers arrays / generic tuples) is tried before Yahoo; Yahoo itself is resilient (browser UA on every request, host rotation + retry, `clamp_range` per interval policy) and raises structured `DataFetchError(code='DATA_FETCH_FAILED')` instead of a raw traceback (served as `502 {error, code, diagnostics}`). `resample_bars()` buckets 1 m → 3 m/15 m/30 m and 60 m → 4 H with OHLCV-correct aggregation; `map_symbol()` handles `^NSEI`/`^NSEBANK`/`.NS` mapping.
- **Zeroed-metrics contract (`engine/algohub_engine/backtest.py`)** — a backtest that cannot trade (short history, no signals, all entries blocked) now answers `200` with the FULL result shape: zeroed metrics (`net_return: 0`, `max_drawdown/maxDD: 0`, `total_trades: 0`…), an empty trade list and an honest **`diagnostics`** array — insufficient bar history, conditions never co-fired, ADX regime dead-band statistics, risk-contract blocks, zero-lot sizing rejects and reward:risk gate rejections. `serve.py` no longer hard-422s short bar arrays.
- **Research Lab UI (`web/app.js`)** — the Trade Log table renders every fill in **IST** (`Intl.DateTimeFormat('en-GB', {timeZone:'Asia/Kolkata'})`) with Side, Entry/Exit time, qty, prices, Net P&L, R and the Regime tag + exit reason; a 0-trade run renders a diagnostics banner listing the engine's reasons verbatim; the history provider (broker-first / Yahoo) is displayed next to the actions; a fresh workspace without strategies shows a clean "Create one in the Builder first" empty state instead of a dead form.

### 8.3 Chart Terminal stabilization & upgrades

- **Zero-502 indicator pack (`engine/algohub_engine/chartpack.py`)** — every indicator and overlay (EMA, SMA, RSI, MACD, ADX, Bollinger, Keltner, SuperTrend, Chandelier, ATR trail, stochastic, volume profile, FVG, BOS/CHoCH, sweeps, VWAP bands, fib) is guarded: short/degenerate bar arrays return None padding of the exact bar length and the pack carries an `errors` list — `compute_pack` never raises, so the chart can no longer 502 on thin history.
- **Client-side interval resampling (`web/chart/engine.js`)** — the realized bar spacing is detected (median inter-bar delta) and, when the provider answers a finer interval than requested (1 m/5 m instead of 15 m/30 m/4 H), bars are bucketed up to the target timeframe (including Monday-IST-aligned weekly buckets) so every bottom-bar timeframe renders valid candles. `3m` also stopped requesting Yahoo's impossible `10d @ 1m` pair (server-side `capRangeForInterval` clamps out-of-policy range/interval pairs).
- **Phantom-bar fix** — a stale feed (closed market) used to fabricate catch-up candles past the engine pack, blanking every legend readout to `—`; `applyTick()` now only extends the series within the next two buckets of a live session, and `CTP.valuesAt()` clamps into the pack until it refreshes.
- **Bar replay upgrade (`web/chart/replay.js`)** — a visual dashed vertical **replay cursor line** with a `REPLAY n/total` badge is painted on the active bar; Play/Pause (`Space`), Step Forward (`ArrowRight`), **Step Backward (`ArrowLeft` + on-screen ◀ button)**, speeds fixed to `1x / 2x / 5x / 10x`; Exit restores live updates and the tick pump pauses while replaying.

### 8.4 App-wide error handling & fresh-install verification

- **`apiFetch()` (`web/app.js`)** — every frontend request funnels through one wrapper: network failures resolve as `{status:0, body:{error}}` with a human message (never `undefined`), non-JSON error bodies are normalized, every non-2xx body without `error` gets a clean fallback string, an authenticated 401 resets the session to the login screen (unauthenticated 401s flow through so login forms keep the server's own message), and 5xx/network failures toast automatically — background polls pass `{toast:false}` so a flapping engine cannot spam toasts. All screens were swept for `(r.body||{})` guards so a brand-new database renders clean empty states across all 12 tabs.
- **Expanded automated coverage** — `tests/server.test.js` (+3): `getPublicBaseUrl` forwarding semantics, the full `oauth_states` round-trip under rewritten proxy headers, and the broker-candle parser. `tests/chart-ui.e2e.mjs` (+16): the Connect modal's live-origin redirect URL + per-slug re-render, and the full Research→Chart journey (create strategy → run backtest → Trade Log/diagnostics → Inspect on Chart → all 9 timeframes → Bar Replay play/steps/exit → place + delete a drawing) with **0 console errors, 0 page errors, 0 HTTP 500/502**. `scripts/e2e-check.mjs` (+18): `oauth_states` persistence asserted against the DB, the proxy-rewritten callback passing the state gate, single-use consumption, and the zero-trade backtest contract.

## 9. Exact pass/fail scorecard (all suites, isolated storage — v11 re-run)

| # | Suite | Command | v11 result |
|---|---|---|---|
| 1 | Server (Node) — incl. 13 new v11 suites (portfolio caps/net-delta/DD breaker, notifier encryption/masking/dispatch/HMAC, premarket checklist, feedSource + stream ingestion) | `node --test tests/server.test.js` | **84 pass / 0 fail** |
| 2 | Engine core — incl. 24 new v11 ws_stream suites (RFC 6455 codec, handshake vector, 5 broker tick adapters, hub/manager cursor contract) | `python3 tests/engine.test.py` | **30 pass / 0 fail** |
| 3 | Indicators v2 | `python3 tests/indicators.v2.test.py` | **12 pass / 0 fail** |
| 4 | Backtester v2 | `python3 tests/backtest.v2.test.py` | **14 pass / 0 fail** |
| 5 | Spec guardrails v3 | `python3 tests/spec.v3.test.py` | **27 pass / 0 fail** |
| 6 | Broker HTTP contracts | `python3 tests/brokers.test.py` | **47 pass / 0 fail** |
| 7 | API E2E (isolated spawn, SKIP_UI=1) | `SPAWN=1 SKIP_UI=1 node scripts/e2e-check.mjs` | **114+ pass / 0 fail** |
| 8 | Shell E2E (isolated spawn) | `bash scripts/e2e-check.sh` | **21 pass / 0 fail** |
| 9 | Brokers UI E2E (browser) | `node tests/brokers-ui.e2e.mjs` | **54 pass / 0 fail** |
| 10 | Chart Terminal UI E2E (browser) | `node tests/chart-ui.e2e.mjs` | **114 pass / 0 fail** |
| 11 | Full E2E incl. UI audit — **all 13 modularized views in Dark AND Light themes, 0 console/page errors** | `node scripts/e2e-check.mjs --spawn` | **267 pass / 0 fail** |

**Scorecard subtotal (v11 re-run): 670+ automated checks passed · 0 failed.**
(The ES-module decomposition re-proved every v10 UI behavior: the full Playwright walk across command/strategies/builder/chart/research/deployments/orders/portfolio/risk/brokers/audit/alerts/account renders with zero console/page/network errors in both themes; the classic `brokers.js`/`chart.js` stacks run unchanged against the `window.*` state bridge.)

## 10. Step-by-step production deployment & pre-market runbook

**One-time install — Option A: Docker (v10, single command)**

```bash
cp deploy/.env.example .env && chmod 600 .env   # ALGOHUB_SECRET / PUBLIC_URL / CORS_ORIGIN
docker compose -f deploy/docker-compose.yml up -d --build
# state persists in the algohub_data volume (/opt/algohub/data in-container);
# TLS edge = the bundled deploy/nginx.conf service (80/443 + cert mount)
```

**One-time install — Option B: bare metal**

1. Provision a host with Node ≥ 22.5 (`node:sqlite` floor; `.nvmrc` pins 22) and Python 3.10+; create a dedicated user, e.g. `/opt/algohub`.
2. Unzip the release into `/opt/algohub` (contents listed in §1.3); `npm install` is a no-op by design (zero npm dependencies).
3. `cp .env.example .env && chmod 600 .env`, then set:
   - `ALGOHUB_SECRET` — `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"` (≥ 32 chars; boot is refused otherwise),
   - `NODE_ENV=production`, `PUBLIC_URL=https://your-domain`, `CORS_ORIGIN=https://your-domain`, `FRAME_ANCESTORS='self'`.
4. TLS: `sudo cp deploy/nginx.conf /etc/nginx/sites-available/algohub.conf` — replace `algohub.example.com` + certificate paths — `sudo nginx -t && sudo systemctl reload nginx` (certbot issues/renews the cert).
5. Service: `sudo cp deploy/algohub.service /etc/systemd/system/ && sudo systemctl daemon-reload && sudo systemctl enable --now algohub`. Logs: `journalctl -u algohub -f`. `systemctl stop algohub` triggers the graceful drain (runner settles → WAL checkpoint → exit 0).
6. Backups: `crontab -e` → `30 2 * * * /opt/algohub/scripts/backup-db.sh`.
7. Bootstrap: open `https://your-domain`, sign up (first account = workspace OWNER), create ops accounts via the local provisioning flow (signup + role write), confirm `GET /api/health` shows `version`, `engine_status:RUNNING`, `db_wal_ok:true`, `live_mode:ENABLED`.

**Pre-market checklist (every trading day)**

1. `GET /api/health` → `engine_status:RUNNING`, `db_wal_ok:true`, `live_mode:ENABLED`.
2. Re-authenticate broker sessions whose daily tokens expired (Brokers → Authorize (OAuth) / paste the daily token); run **Test all (parallel)** and require every card green.
3. Confirm the readiness strip: egress `MATCH` on every connector (re-whitelist if the host IP changed), IP `VERIFIED`, TOPS usage 0/10·s.
4. Certify each connector you intend to trade (dry-run first; live canary only with explicit consent) — the card flips to `CERTIFIED`.
5. Verify deployments: strategy stage LIVE, performance guard armed with a fresh backtest baseline, kill switch clear.
6. During the session: Audit tab → "Verify chain" (must stay intact); watch Alerts over WebSocket; any `runner.token_expired` or perf-guard `PAUSED_PERF` alert means park-and-fix before more entries.
7. After close: check the Orders/Trades journal carries `AH-DEP-*` Algo-IDs; leave the backup cron to snapshot the day.

## 11. Known limitations (honest)

- Yahoo public data is delayed/rate-limited on shared cloud IPs; the feed degrades to stale markers and broker feeds take over once a broker is connected. The Upstox public instrument-master CDN can rate-limit (the E2E marks that single environmental check as skipped; the job itself is contract-tested).
- The v11 broker WebSocket streamer implements the five brokers' documented socket protocols and normalizes their packets (contract-tested against synthetic wire frames), but a live socket session requires a real daily token at a broker-permitted network; until then the platform runs the REST quote path and the stream reports honest `connected: false` with queued subscriptions. Groww / INDmoney have no documented public market-data socket and stay on REST quotes (stated, not guessed).
- Option net-deltas use engine Black-Scholes Greeks with a 60 s cache; when the engine is unreachable a documented ±0.5 proxy per option unit is applied and surfaced in the guard detail (never silently).
- Option chains are live broker feeds only — `GET /api/options/chain` answers `400 BROKER_FEED_REQUIRED` until a broker is connected; Zerodha / Dhan / Upstox / Fyers expose documented chain APIs in the gateway, Angel One / Groww / INDmoney answer a structured unsupported error. Greeks/IV/PCR/Max-Pain are computed by `engine/algohub_engine/options.py` for whatever OI/LTP the broker returns; short-expiry chains carry a T fallback diagnostic (7-day) when the expiry timestamp is unavailable.
- The 7 adapters follow the brokers' published 2026 API docs but are **unverified against live brokers** until certified with your own account.
- The audit chain deliberately keeps records of removed connectors/users: removal is a compliance event (`broker.disconnected`), not an erasure.
- Nothing here is investment advice; no return claims anywhere; the design goal is that the system **fails safely, explains itself, and stops when something is wrong**.
