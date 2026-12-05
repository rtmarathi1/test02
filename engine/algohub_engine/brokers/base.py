#!/usr/bin/env python3
"""Shared broker-gateway infrastructure — the ONLY place broker HTTP plumbing lives.

Every per-broker adapter (engine/algohub_engine/brokers/{zerodha,dhan,...}.py) imports
its plumbing from here; the registry (registry.py) is the single source of truth for
broker metadata (slugs, auth modes, OAuth authorize URLs, field allowlists).

Adapters call http_json / human_error THROUGH the module attribute (base.http_json)
so tests can monkeypatch the wire layer in one place:  base.http_json = fake_http.
"""
import base64, hashlib, hmac, json, re, threading, time, urllib.error, urllib.parse, urllib.request

# ---------------------------------------------------------------- errors
class BrokerError(Exception):
    """Human-readable broker failure: what happened + what to do (report §8.7)."""

class InvalidBroker(BrokerError):
    """Unknown / unsupported broker slug or name — the API answers HTTP 400 INVALID_BROKER.
    (The gateway NEVER silently defaults an unknown broker to Zerodha.)"""
    code = 'INVALID_BROKER'

def human_error(broker, msg):
    m = str(msg)
    if broker == 'UPSTOX':
        if 'UDAPI100097' in m:
            return BrokerError('Upstox rejected the TOTP/PIN (UDAPI100097). Action: re-check the TOTP secret and 6-digit trading PIN in connection settings.')
        if 'UDAPI100069' in m:
            return BrokerError('Upstox rejected the API key/secret (UDAPI100069). Action: verify client_id and client_secret in connection settings.')
        if 'UDAPI100070' in m:
            return BrokerError('Upstox rejected the redirect_uri (UDAPI100070). Action: it must exactly match the one registered on the Upstox app.')
        if 'UDAPI100099' in m:
            return BrokerError('Upstox rate limit hit (UDAPI100099). The circuit breaker pauses submissions automatically — retry after the pause.')
        if 'UDAPI100010' in m:
            return BrokerError('Upstox says the order was not found (UDAPI100010) — it may already be terminal; the reconciliation job will confirm.')
    if broker == 'DHAN' and ('DH-905' in m or 'Invalid IP' in m):
        return BrokerError('Broker rejected the order: order API must be called from the whitelisted static IP. Action: verify egress IP in Brokers → connection settings.')
    if re.search(r'429', m):
        return BrokerError('Broker rate limit reached (HTTP 429). The circuit breaker paused submissions automatically. Retry after the pause — no action needed.')
    if re.search(r'token|auth', m, re.I):
        return BrokerError('Broker authentication failed or token expired. Action: use one-tap re-login on the connection.')
    return BrokerError(m[:400])

# ---------------------------------------------------------------- http + totp + limiter
def http_json(url, method='GET', headers=None, body=None, timeout=15):
    """One broker HTTP call. Returns parsed JSON; raises BrokerError with status context."""
    data = None
    if body is not None:
        data = body.encode() if isinstance(body, str) else json.dumps(body).encode()
    req = urllib.request.Request(url, data=data, method=method)
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    if data is not None and not (headers or {}).get('Content-Type'):
        req.add_header('Content-Type', 'application/json')
    req.add_header('User-Agent', 'AlgoHub-Gateway/2.0 (+local engine)')
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            raw = r.read().decode()
            return json.loads(raw) if raw else {}
    except urllib.error.HTTPError as e:
        detail = ''
        try:
            detail = e.read().decode()[:400]
        except Exception:
            pass
        raise BrokerError('HTTP %s from broker: %s' % (e.code, detail or e.reason))
    except urllib.error.URLError as e:
        raise BrokerError('network error reaching broker: %s' % e.reason)

_B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'

def base32_decode(s):
    bits, value, out = 0, 0, []
    for ch in s.upper().replace('=', '').replace(' ', ''):
        i = _B32.find(ch)
        if i < 0:
            continue
        value = (value << 5) | i
        bits += 5
        if bits >= 8:
            out.append((value >> (bits - 8)) & 255)
            bits -= 8
    return bytes(out)

def totp(secret_b32, t=None, step=30, digits=6):
    """RFC 6238 (SHA-1, 6 digits) — same implementation as the platform's own login MFA."""
    counter = int((time.time() if t is None else t) // step)
    buf = counter.to_bytes(8, 'big')
    h = hmac.new(base32_decode(secret_b32), buf, hashlib.sha1).digest()
    o = h[-1] & 0x0F
    code = ((h[o] & 0x7F) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]
    return str(code % 10 ** digits).zfill(digits)

class RateBucket:
    """Token bucket per (broker, connection): published limits enforced at the gateway."""
    def __init__(self, per_second, per_minute):
        self.ps, self.pm, self.limits = [], [], (per_second, per_minute)
        self.lock = threading.Lock()

    def take(self):
        """One slot if within both windows, else False (caller sleeps and retries)."""
        with self.lock:
            now = time.time()
            self.ps = [t for t in self.ps if now - t < 1]
            self.pm = [t for t in self.pm if now - t < 60]
            if len(self.ps) < self.limits[0] and len(self.pm) < self.limits[1]:
                self.ps.append(now)
                self.pm.append(now)
                return True
            return False

    def wait(self):
        while not self.take():
            time.sleep(0.12)

# ---------------------------------------------------------------- shared helpers
def idx_or_eq(symbol):
    return 'NFO' if symbol in ('NIFTY', 'BANKNIFTY') else 'NSE'

def need(cfg, *keys):
    missing = [k for k in keys if not cfg.get(k)]
    if missing:
        raise BrokerError('missing credentials: %s — set them in connection settings (stored encrypted)' % ', '.join(missing))

def map_instrument(instruments, symbol, key_col, fallback=None):
    row = (instruments or {}).get(symbol) or {}
    return row, row.get(key_col) or fallback

def norm_order(o):
    return {
        'symbol': o['symbol'], 'side': o['side'], 'qty': int(o['qty']),
        'type': o.get('type') or 'MARKET', 'product': o.get('product') or 'MIS',
        'limitPrice': o.get('limitPrice'), 'trigger': o.get('trigger'),
        'clientKey': o.get('clientKey') or '', 'tag': o.get('tag') or '',
        'modifyId': o.get('modifyId') or '',
    }


def expiry_to_ms(expiry):
    """'YYYY-MM-DD' → epoch ms at 15:30 IST (NSE expiry close). Returns None for
    anything unparseable — callers treat it as 'expiry unknown'."""
    try:
        import datetime
        d = datetime.datetime.strptime(str(expiry).strip(), '%Y-%m-%d')
        return int((d.replace(hour=15, minute=30) - datetime.datetime(1970, 1, 1)
                    - datetime.timedelta(hours=5, minutes=30)).total_seconds() * 1000)
    except (ValueError, TypeError):
        return None

# ---------------------------------------------------------------- adapters
class _PassThrough:
    """Limiter used when an adapter runs outside dispatch() (unit tests) — no throttle."""
    def wait(self):
        pass

class BaseBroker:
    """Shared adapter base: dispatch() replaces rl with the per-connection token bucket."""
    per_second, per_minute = 5, 100
    def __init__(self):
        self.rl = _PassThrough()

    def quotes(self, cfg, instruments, symbols):
        """Live quotes for the broker-first market feed. Returns {SYMBOL: {ltp, prevClose, ts}}
        keyed by the requested AlgoHub symbol; symbols that cannot be mapped carry
        {'error': ...} so the Node feed falls back to Yahoo for exactly those symbols."""
        raise BrokerError('this broker does not expose a quote endpoint in the gateway yet')

    def historical_candles(self, cfg, instruments, symbol, interval='1day', rng=None):
        raise BrokerError('this broker does not expose historical candles in the gateway yet')

    def option_chain(self, cfg, instruments, symbol, expiry=None):
        """Live option chain for an underlying: {'spot', 'expiry', 'expiryTs', 'strikes':[
           {'strike': K, 'ce': {ltp, oi, volume, …}, 'pe': {ltp, oi, volume, …}}], 'raw': …}.
        Adapters WITHOUT a documented chain endpoint raise this structured error —
        the Node API surfaces it verbatim (never a silent empty chain)."""
        raise BrokerError('%s does not expose an option-chain endpoint in the gateway yet '
                          '— use a broker with a documented chain API (Zerodha Kite, DhanHQ v2, '
                          'Upstox v2, FYERS v3) for live chains' % self.label())
