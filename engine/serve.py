#!/usr/bin/env python3
"""AlgoHub research engine + broker gateway — stdlib HTTP service on :8111 (zero dependencies).
The SAME engine runs backtests, replay and live evaluation (blueprint §10.7), and ALL
broker API connections are made here (Python broker gateway; the Node server delegates).

PROCESS ISOLATION: CPU-heavy work (backtests, sweeps, walk-forward, Monte-Carlo, chart
indicator packs) runs inside a concurrent.futures.ProcessPoolExecutor, so live
`evaluate_last()` calls and broker order calls never queue behind a backtest under the GIL —
the heavy run occupies its own process while the request threads stay responsive.

Endpoints:
  GET  /health
  GET  /gateway/meta                    -> the broker registry (slugs, auth modes, OAuth URLs, fields)
  GET  /gateway/catalog                 -> per-broker required fields, limits, docs
  POST /gateway/{broker}/{action}       -> health|quotes|place|cancel|orders|positions|funds|login|
                                           exchange_auth_code|exchange_request_token|lookup_by_tag|catalog
  POST /indicators  {series:[...], kind, params} -> values
  POST /compile     {definition} -> plan (server-side validation of the 7-stage JSON)
  POST /backtest    {symbol|bars, definition, capital, costsBp, slipBp, range} -> full result
  POST /walkforward {symbol|bars, definition} -> IS/OOS windows
"""
import json, os, signal, sys, time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.join(os.path.dirname(__file__)))
from algohub_engine import indicators as ta
from algohub_engine import strategy
from algohub_engine.strategy import compile_definition, CompileError
from algohub_engine import chartpack
from algohub_engine.backtest import run_backtest, walk_forward, monte_carlo, sweep, run_walk_forward, run_monte_carlo, robustness_suite
from algohub_engine.data import fetch_bars, fetch_yahoo_bars, parse_broker_candles, DataFetchError
from algohub_engine import options as optmath
from urllib.parse import unquote
from algohub_engine.brokers import (BrokerError, InvalidBroker, dispatch, catalog, meta as registry_meta,
                                    ADAPTERS as BROKER_ADAPTERS)
from algohub_engine import ws_stream
from algohub_engine.ws_stream import manager as stream_manager

YAHOO_MAP = {
    'NIFTY': '^NSEI', 'BANKNIFTY': '^NSEBANK', 'INDIA VIX': '^INDIAVIX',
    'RELIANCE': 'RELIANCE.NS', 'HDFCBANK': 'HDFCBANK.NS', 'ICICIBANK': 'ICICIBANK.NS',
    'TCS': 'TCS.NS', 'INFY': 'INFY.NS', 'SBIN': 'SBIN.NS', 'TATAMOTORS': 'TATAMOTORS.NS',
    'AXISBANK': 'AXISBANK.NS', 'LT': 'LT.NS',
}

# ---------------------------------------------------------------- process isolation
# CPU-heavy jobs (backtest / sweep / walkforward / montecarlo / chart-pack) submit here so
# their GIL-bound crunching happens in SEPARATE processes — live evaluation threads and the
# broker gateway never queue behind them.
_POOL = None
POOL_TIMEOUT_SEC = int(os.environ.get('ENGINE_POOL_TIMEOUT') or 180)

def heavy_pool():
    """Lazily created ProcessPoolExecutor; falls back to in-process execution if the
    runtime cannot fork (or fork servers are unavailable) — degraded, never fatal."""
    global _POOL
    if _POOL is None:
        try:
            import concurrent.futures as cf
            workers = max(1, min(4, (os.cpu_count() or 2) - 1 or 1))
            _POOL = cf.ProcessPoolExecutor(max_workers=workers)
            print('[engine] ProcessPoolExecutor ready (%s worker process(es)) — heavy jobs isolated' % workers, flush=True)
        except Exception as e:
            print('[engine] ProcessPoolExecutor unavailable (%s) — heavy jobs run in-process' % e, flush=True)
            _POOL = False
    return _POOL

def run_heavy(fn, timeout, *args, **kw):
    """Submit a CPU-heavy call to the worker pool; a None pool runs it inline."""
    pool = heavy_pool()
    if pool is False:
        return fn(*args, **kw)
    fut = pool.submit(fn, *args, **kw)
    try:
        return fut.result(timeout=timeout)
    except Exception as e:
        fut.cancel()
        import concurrent.futures as cf
        if isinstance(e, TimeoutError) or isinstance(e, cf.TimeoutError):
            raise BrokerError('heavy job timed out after %ss (%s) — the engine stayed responsive; try a shorter range'
                              % (timeout, getattr(fn, '__name__', 'job')))
        raise

def shutdown_pool(*_a):
    """SIGTERM/SIGINT: stop accepting work, drain the pool, exit cleanly."""
    try:
        if _POOL:
            _POOL.shutdown(wait=False, cancel_futures=True)
    except Exception:
        pass
    os._exit(0)

def resolve_bars(payload):
    """v9.2 multi-source bar resolution, in order of truth:
      1. bars supplied by the caller (Node cache / test fixtures) — used as-is
      2. brokerPayload — a raw historical_candles payload Node fetched through an ACTIVE
         broker adapter (decrypted config stays in Node; only the raw response crosses)
         — parsed leniently by data.parse_broker_candles
      3. broker_fetch via data.fetch_bars (adapter callable form)
      4. Yahoo (mapped symbol, clamped range, resampled interval) — resilient fallback
    Raises DataFetchError(code='DATA_FETCH_FAILED') only when every source fails."""
    if payload.get('bars'):
        return payload['bars'], {'provider': 'supplied'}
    broker_payload = payload.get('brokerPayload')
    broker_fetch = None
    if broker_payload is not None:
        broker_fetch = (lambda sym, iv, rng: broker_payload)   # closure: replay the pre-fetched payload
    elif isinstance(payload.get('brokerGateway'), dict) and (payload['brokerGateway'] or {}).get('broker'):
        bg = payload['brokerGateway']
        def broker_fetch(sym, iv, rng):
            return dispatch(bg['broker'], 'historical_candles', {
                'config': bg.get('config') or {}, 'instruments': bg.get('instruments') or {},
                'connectionId': bg.get('connectionId'), 'symbol': sym,
                'interval': bg.get('interval') or iv, 'range': bg.get('range') or {}})
    bars, meta = fetch_bars(payload.get('symbol') or 'NIFTY', payload.get('range') or '2y',
                            payload.get('interval') or '1d', broker_fetch=broker_fetch)
    return bars, meta

class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _send(self, code, obj):
        body = json.dumps(obj).encode()
        self.send_response(code)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Access-Control-Allow-Origin', '*')
        self.end_headers()
        self.wfile.write(body)

    # ---- v11 Task 1: NDJSON tick push (bounded, reconnect-friendly) ----
    def _send_ndjson_stream(self, broker, cursor, max_seconds):
        """Stream normalized tick/order events as NDJSON lines until max_seconds
        elapses (capped at 55 s — the Node consumer reconnects with its cursor).
        HTTP/1.0 framing (no Content-Length): the body ends at connection close.
        Every event line carries its global `seq`; a final _cursor line closes out
        the response so consumers always learn where to resume."""
        max_seconds = min(max_seconds or 20, 55)
        self.send_response(200)
        self.send_header('Content-Type', 'application/x-ndjson')
        self.send_header('Cache-Control', 'no-store')
        self.send_header('Access-Control-Allow-Origin', '*')
        self.send_header('Connection', 'close')
        self.end_headers()
        deadline = time.time() + max_seconds
        cur = cursor
        sent = 0
        last_hb = 0.0
        def line(payload):
            self.wfile.write((json.dumps(payload) + '\n').encode())
            self.wfile.flush()
        try:
            evs, cur = stream_manager().since(cur, broker)
            for ev in evs:
                line(ev); sent += 1
            while time.time() < deadline:
                time.sleep(0.15)
                try:
                    evs, cur = stream_manager().since(cur, broker)
                except Exception:
                    evs = []
                for ev in evs:
                    line(ev); sent += 1
                if not evs and time.time() - last_hb > 1.0:
                    line({'hb': True, 'cursor': cur, 'ts': ws_stream.ts_ist()})
                    last_hb = time.time()
            st = stream_manager().status()
            if broker and broker in st.get('brokers', {}):
                st = st['brokers'][broker]
            line({'_cursor': cur, '_status': st, '_events': sent})
        except (BrokenPipeError, ConnectionResetError):
            return
        except Exception as e:
            try:
                line({'_error': str(e)[:200], '_cursor': cur})
            except Exception:
                pass
            return
        finally:
            try:
                self.wfile.flush()
            except Exception:
                pass

    def do_GET(self):
        if self.path == '/health':
            pool_state = 'fork-unavailable' if _POOL is False else ('ready' if _POOL else 'lazy')
            return self._send(200, {'ok': True, 'service': 'algohub-engine', 'python': sys.version.split()[0],
                                    'pool': pool_state, 'stream': {'brokers': sorted(ws_stream.ADAPTERS.keys())},
                                    'gateway': {'brokers': sorted(BROKER_ADAPTERS.keys()), 'version': 2}})
        if self.path == '/gateway/meta':
            return self._send(200, {'ok': True, **registry_meta()})
        if self.path == '/gateway/catalog':
            return self._send(200, {'ok': True, 'brokers': catalog()})
        if self.path.startswith('/stream/status'):
            return self._send(200, {'ok': True, **stream_manager().status()})
        if self.path.startswith('/stream/events'):
            from urllib.parse import urlparse, parse_qs
            qs = parse_qs(urlparse(self.path).query)
            broker = (qs.get('broker') or [None])[0]
            try:
                cursor = int((qs.get('cursor') or ['0'])[0])
            except ValueError:
                cursor = 0
            try:
                max_seconds = float((qs.get('maxSeconds') or ['20'])[0])
            except ValueError:
                max_seconds = 20.0
            return self._send_ndjson_stream(broker, cursor, max_seconds)
        self._send(404, {'error': 'not found'})
    def do_POST(self):
        try:
            length = int(self.headers.get('Content-Length') or 0)
            payload = json.loads(self.rfile.read(length) or b'{}')
        except Exception as e:
            return self._send(400, {'error': 'invalid JSON: ' + str(e)})
        try:
            if self.path == '/indicators':
                series = payload['series']; kind = payload['kind']; p = payload.get('params') or {}
                fn = {'sma': lambda: ta.sma(series, p.get('p', 20)), 'ema': lambda: ta.ema(series, p.get('p', 9)),
                      'rsi': lambda: ta.rsi(series, p.get('p', 14)), 'adx': lambda: ta.adx(payload.get('bars', [{'h': v, 'l': v, 'c': v, 'o': v} for v in series]), p.get('p', 14)),
                      'supertrend': lambda: ta.supertrend(payload.get('bars', [{'h': v, 'l': v, 'c': v, 'o': v} for v in series]), p.get('p', 10), p.get('mult', 3)),
                      'vwap': lambda: ta.vwap_session(payload.get('bars', [])),
                      'obv': lambda: ta.obv(payload.get('bars', [])),
                      'donchian': lambda: ta.donchian(payload.get('bars', []), p.get('p', 20))}[kind]
                return self._send(200, {'values': fn()})
            if self.path == '/chart-pack':
                bars = payload.get('bars') or []
                result = run_heavy(chartpack.compute_pack, 30, bars, payload.get('list'), payload.get('overlays'))
                return self._send(200, {'bars_used': len(bars), **result})
            if self.path == '/compile':
                return self._send(200, {'plan': compile_definition(payload['definition'])})
            if self.path == '/backtest':
                try:
                    bars, meta = resolve_bars(payload)
                except DataFetchError as e:
                    # structured failure (never a raw traceback) — the UI renders it verbatim
                    return self._send(502, {'error': 'historical data unavailable for ' + str(payload.get('symbol') or '?')
                                            + ': ' + str(e), 'code': 'DATA_FETCH_FAILED',
                                            'diagnostics': ['every data source failed (broker adapter and both Yahoo hosts)',
                                                            'detail: ' + str(getattr(e, 'detail', '') or e)[:200]],
                                            'metrics': {}, 'trades': [], 'equity': [], 'monthly': []})
                if len(bars) < 30:
                    # v9.2: never a hard 422 — an honest ZEROED result with diagnostics lets the
                    # Research Lab render an empty state that EXPLAINS itself
                    result = run_backtest(bars, payload['definition'],
                                          capital=payload.get('capital', 300000),
                                          costs_bp=payload.get('costsBp', 6), slip_bp=payload.get('slipBp', 2),
                                          lot=payload.get('lot', 1), risk_pct=payload.get('riskPct', 0.5))
                    result['meta'] = meta
                    result['bars_used'] = len(bars)
                    result.setdefault('diagnostics', []).insert(0,
                        'only %d usable bars were returned for %s — the strategy never reached its evaluation window; try a longer range or a lower timeframe' % (len(bars), payload.get('symbol', '?')))
                    return self._send(200, result)
                result = run_heavy(run_backtest, POOL_TIMEOUT_SEC, bars, payload['definition'],
                                   capital=payload.get('capital', 300000),
                                   costs_bp=payload.get('costsBp', 6),
                                   slip_bp=payload.get('slipBp', 2),
                                   lot=payload.get('lot', 1),
                                   risk_pct=payload.get('riskPct', 0.5))
                # keep payloads sane
                result['equity'] = result['equity'][::max(1, len(result['equity']) // 400)]
                result['meta'] = meta
                result['bars_used'] = len(bars)
                return self._send(200, result)
            if self.path in ('/evaluate', '/replay'):
                payload['bars'] = [{'t': b.get('t', b.get('ts')), **b} for b in (payload.get('bars') or [])]
            if self.path == '/evaluate':
                # live evaluation of the entry plan on the LAST CLOSED bar (real bars supplied by Node)
                # — deliberately NOT pooled: it is latency-critical and must never queue behind a backtest
                bars = payload.get('bars') or []
                definition = payload.get('definition') or {}
                from algohub_engine.live import evaluate_last
                return self._send(200, evaluate_last(bars, definition))
            if self.path == '/replay':
                # signal stream for the chart's replay slider: every CLOSED bar that fires the
                # entry plan (and exit-signal bars) — same compiler/backtester logic, no look-ahead
                bars = payload.get('bars') or []
                definition = payload.get('definition') or {}
                from algohub_engine.live import replay_signals
                signals = replay_signals(bars, definition)
                return self._send(200, {'signals': signals, 'side': (payload.get('definition') or {}).get('side', 'long'),
                                        'bars_used': len(bars), 'note': 'closed-bar signals only; execution is at the next open'})
            if self.path == '/montecarlo':
                return self._send(200, run_heavy(monte_carlo, 60, payload.get('trades') or [],
                                                 payload.get('capital', 300000),
                                                 runs=payload.get('runs', 800),
                                                 horizon=payload.get('horizon')))
            if self.path == '/options/enrich':
                # Black-Scholes enrichment of a broker-supplied chain (engine/algohub_engine/options.py)
                # — Greeks, IV, PCR and Max Pain for every strike; never raises for degenerate rows.
                result = optmath.enrich_chain(payload.get('strikes') or [], payload.get('spot'),
                                              expiry_ts=payload.get('expiryTs'),
                                              r=payload.get('r', 0.065), q=payload.get('q', 0.0))
                return self._send(200, {'ok': True, **result})
            if self.path == '/robustness':
                # v10 Walk-Forward + Monte Carlo robustness lab (Task 2) — one heavy job,
                # structured diagnostics, never an HTTP 500 for short histories.
                payload = dict(payload)
                if not payload.get('bars'):
                    bars_r, meta = resolve_bars(payload)
                    payload['bars'] = bars_r
                    payload['meta'] = meta
                return self._send(200, run_heavy(robustness_suite, POOL_TIMEOUT_SEC, payload))
            if self.path == '/sweep':
                bars, meta = resolve_bars(payload)
                return self._send(200, run_heavy(sweep, POOL_TIMEOUT_SEC, bars, payload['definition'], payload.get('path') or [],
                                                 payload.get('values') or [],
                                                 capital=payload.get('capital', 300000),
                                                 costs_bp=payload.get('costsBp', 6),
                                                 slip_bp=payload.get('slipBp', 2)))
            if self.path == '/walkforward':
                bars, meta = resolve_bars(payload)
                return self._send(200, run_heavy(walk_forward, POOL_TIMEOUT_SEC, bars, payload['definition'],
                                                 windows=payload.get('windows', 6),
                                                 capital=payload.get('capital', 300000)))
            if self.path == '/stream/subscribe':
                # v11 Task 1 — stream control. Body: {broker, action: start|subscribe|unsubscribe|stop,
                # symbols: [...], config (decrypted connector config, localhost-only), instruments (token map)}
                broker = str(payload.get('broker') or '').lower()
                if not broker:
                    return self._send(400, {'ok': False, 'error': 'broker is required', 'code': 'BROKER_REQUIRED',
                                            'supported': sorted(ws_stream.ADAPTERS.keys())})
                action = str(payload.get('action') or 'start').lower()
                symbols = payload.get('symbols') or []
                try:
                    if broker not in ws_stream.ADAPTERS:
                        return self._send(400, {'ok': False, 'error': 'no stream adapter for broker %s' % broker,
                                                'code': 'INVALID_BROKER', 'supported': sorted(ws_stream.ADAPTERS.keys())})
                    if action == 'stop':
                        stopped = stream_manager().stop(broker)
                        return self._send(200, {'ok': True, 'action': 'stop', 'stopped': stopped,
                                                'status': stream_manager().status()})
                    if action in ('start', 'connect'):
                        # per-broker native stream token — only the ACTIVE broker's column is authoritative
                        TOKEN_KEYS = {'zerodha': ['kite_instrument_token', 'kite_tradingsymbol'],
                                      'upstox': ['upstox_key'],
                                      'dhan': ['dhan_security_id'],
                                      'angelone': ['angel_token'],
                                      'fyers': ['fyers_symbol']}
                        keys = TOKEN_KEYS.get(broker, [])
                        symbol_map = {}
                        for sym, row in (payload.get('instruments') or {}).items():
                            if isinstance(row, dict):
                                for k in keys:
                                    if row.get(k):
                                        symbol_map[sym] = row[k]
                                        break
                        for sym, tok in (payload.get('symbolMap') or {}).items():
                            symbol_map[sym] = tok
                        st = stream_manager().start(broker, payload.get('config') or {}, symbol_map)
                        r = stream_manager().subscribe(broker, symbols)
                        return self._send(200, {'ok': True, 'action': 'start', 'hub': st, 'subscribe': r,
                                                'status': stream_manager().status()})
                    if action == 'subscribe':
                        return self._send(200, {'ok': True, 'action': 'subscribe',
                                                'subscribe': stream_manager().subscribe(broker, symbols),
                                                'status': stream_manager().status()})
                    if action == 'unsubscribe':
                        return self._send(200, {'ok': True, 'action': 'unsubscribe',
                                                'unsubscribe': stream_manager().unsubscribe(broker, symbols),
                                                'status': stream_manager().status()})
                    return self._send(400, {'ok': False, 'error': 'unknown action: %s' % action,
                                            'code': 'INVALID_ACTION', 'supported': ['start', 'subscribe', 'unsubscribe', 'stop']})
                except ValueError as e:
                    return self._send(400, {'ok': False, 'error': str(e), 'code': 'INVALID_BROKER'})
                except Exception as e:
                    return self._send(500, {'ok': False, 'error': '%s: %s' % (type(e).__name__, str(e)[:300])})
            if self.path.startswith('/gateway/'):
                # broker gateway: POST /gateway/{broker}/{action}
                # body: {config (decrypted secrets — localhost only), instruments, connectionId, order, …}
                parts = self.path.strip('/').split('/')   # ['gateway', broker, action]
                if len(parts) != 3:
                    return self._send(404, {'error': 'use /gateway/{broker}/{action}'})
                broker, action = unquote(parts[1]), unquote(parts[2]).lower()
                if action == 'meta':
                    return self._send(200, {'ok': True, **registry_meta()})
                if action == 'catalog':
                    return self._send(200, {'ok': True, 'brokers': catalog()})
                try:
                    return self._send(200, {'ok': True, 'result': dispatch(broker, action, payload)})
                except InvalidBroker as e:
                    # an unknown broker is a CLIENT error (400), never a silent Zerodha default
                    return self._send(400, {'ok': False, 'error': str(e), 'code': 'INVALID_BROKER',
                                            'supported': sorted(BROKER_ADAPTERS.keys())})
                except BrokerError as e:
                    return self._send(502, {'ok': False, 'error': str(e)})
                except KeyError as e:
                    return self._send(422, {'ok': False, 'error': 'missing field: %s' % e})
                except Exception as e:
                    return self._send(500, {'ok': False, 'error': '%s: %s' % (type(e).__name__, str(e)[:300])})
            return self._send(404, {'error': 'unknown path'})
        except CompileError as e:
            return self._send(422, {'error': str(e)})
        except Exception as e:
            import traceback
            return self._send(500, {'error': str(e), 'trace': traceback.format_exc()[-800:]})

if __name__ == '__main__':
    port = int(os.environ.get('ENGINE_PORT') or 8111)
    signal.signal(signal.SIGTERM, shutdown_pool)
    signal.signal(signal.SIGINT, shutdown_pool)
    print(f'algohub-engine listening on :{port} (stdlib only)', flush=True)
    ThreadingHTTPServer(('127.0.0.1', port), Handler).serve_forever()
