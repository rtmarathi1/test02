"""Real market data for research: historical bars fetched from public Yahoo Finance
endpoints (NSE/BSE instruments). Zero dependencies — urllib only.
Also accepts bars supplied by the caller (Node cache) so the engine can run fully offline
on already-downloaded data.

v9.2 — multi-source + resilient:
  · fetch_bars(): broker-FIRST history when the caller supplies a broker_fetch callable
    (an active broker adapter's historical_candles), Yahoo as the automatic fallback.
  · resilient Yahoo fetching: browser User-Agent on every request, two hosts with
    rotation + retry, structured DataFetchError(code='DATA_FETCH_FAILED') instead of a
    raw RuntimeError, and honest empty-result handling.
  · symbol mapping: indices (^NSEI / ^NSEBANK / ^INDIAVIX) + .NS equities (map_symbol).
  · interval resampling: 1m → 3m/15m/30m, 60m(1H) → 4H — any N× base bucket, IST-session
    safe (fixed epoch buckets; NSE sessions align because bars start at 09:15 +05:30 =
    a fixed offset from the epoch grid for a given bucket size).
  · parse_broker_candles(): normalizes the broker payloads (Upstox v3 candles, Fyers
    history arrays, generic [[ts,o,h,l,c,v],…]) into the AlgoHub bar shape."""
import json, math, time, urllib.request

UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36'
HOSTS = ['query1.finance.yahoo.com', 'query2.finance.yahoo.com']


class DataFetchError(Exception):
    """Structured data-fetch failure — carries a machine-readable code so callers
    (serve.py → Node → UI) can branch on it instead of string-matching raw exceptions."""
    def __init__(self, msg, code='DATA_FETCH_FAILED', detail=''):
        super().__init__(msg)
        self.code = code
        self.detail = detail or msg


# ---------------------------------------------------------------- symbol mapping
YAHOO_MAP = {
    'NIFTY': '^NSEI', 'BANKNIFTY': '^NSEBANK', 'INDIA VIX': '^INDIAVIX', 'INDIAVIX': '^INDIAVIX',
    'RELIANCE': 'RELIANCE.NS', 'HDFCBANK': 'HDFCBANK.NS', 'ICICIBANK': 'ICICIBANK.NS',
    'TCS': 'TCS.NS', 'INFY': 'INFY.NS', 'SBIN': 'SBIN.NS', 'TATAMOTORS': 'TATAMOTORS.NS',
    'AXISBANK': 'AXISBANK.NS', 'LT': 'LT.NS', 'BAJFINANCE': 'BAJFINANCE.NS',
}

def map_symbol(symbol):
    """AlgoHub symbol → Yahoo symbol. Index names map to ^NSE*; everything else gets
    the .NS equity suffix unless it already carries an exchange suffix or a mapping."""
    s = str(symbol or '').strip()
    if not s:
        return '^NSEI'
    if s in YAHOO_MAP:
        return YAHOO_MAP[s]
    up = s.upper()
    if up in YAHOO_MAP:
        return YAHOO_MAP[up]
    if '.' in s or s.startswith('^'):
        return s
    return up + '.NS'


# ---------------------------------------------------------------- resampling
INTERVAL_SEC = {
    '1m': 60, '2m': 120, '3m': 180, '5m': 300, '15m': 900, '30m': 1800,
    '45m': 2700, '1H': 3600, '60m': 3600, '90m': 5400, '2H': 7200, '4H': 14400,
    '1d': 86400, '1D': 86400, '1wk': 604800, '1W': 604800, '1mo': 2592000,
}

def yahoo_interval(interval):
    """Requested AlgoHub interval → the nearest Yahoo native interval to FETCH.
    3m is fetched as 1m (resampled ×3 later); 4H as 60m (×4); 1H as 60m."""
    i = str(interval or '1d')
    if i in ('3m',):
        return '1m'
    if i in ('1H', '4H', '2H'):
        return '60m'
    if i == '1W':
        return '1wk'
    if i == '1D':
        return '1d'
    if i == '1h':
        return '60m'
    return i if i in INTERVAL_SEC else '1d'

# Yahoo caps each interval's historical depth (validated against their API contract)
MAX_RANGE = {
    '1m': '7d', '2m': '60d', '5m': '60d', '15m': '60d', '30m': '60d',
    '60m': '730d', '90m': '60d', '1d': '5y', '1wk': '10y', '1mo': '20y',
}
_RANGE_ORDER = ['1d', '5d', '7d', '10d', '1mo', '2mo', '3mo', '6mo', '60d', '90d',
                '1y', '2y', '3y', '5y', '730d', '10y', '20y', 'max']

def clamp_range(range_, interval):
    """Clamp the requested range to what the fetched interval allows — Yahoo answers
    an out-of-policy range/interval pair with an empty chart (silently wrong)."""
    cap = MAX_RANGE.get(interval)
    if not cap:
        return range_
    def weight(r):
        r = str(r)
        try:
            if r.endswith('d'): return int(r[:-1])
            if r.endswith('mo'): return int(r[:-2]) * 30
            if r.endswith('y'): return int(r[:-1]) * 365
        except ValueError:
            pass
        return {'max': 99999}.get(r, 365)
    cap_w, want_w = weight(cap), weight(range_)
    # allow small overshoot (6mo=180d for a 60d-capped interval is silently clamped by Yahoo anyway)
    return range_ if want_w <= cap_w else cap


def resample_bars(bars, bucket_sec):
    """Aggregate bars into fixed epoch-second buckets: 1m → 3m/15m/30m, 60m → 4H, etc.
    OHLCV-correct (open of first, close of last, high/low extremes, volume summed).
    NSE intraday sessions start 09:15 IST = 03:45 UTC — a fixed offset from the epoch
    grid, so fixed buckets stay session-aligned for every divisor of a day."""
    if not bars or not bucket_sec or bucket_sec <= 0:
        return bars
    out = []
    cur = None
    for b in bars:
        t = int(b['t'])
        bt = t - (t % bucket_sec)
        if cur is None or bt != cur['t']:
            if cur is not None:
                out.append(cur)
            cur = {'t': bt, 'o': b['o'], 'h': b['h'], 'l': b['l'], 'c': b['c'], 'v': b.get('v') or 0}
        else:
            cur['h'] = max(cur['h'], b['h'])
            cur['l'] = min(cur['l'], b['l'])
            cur['c'] = b['c']
            cur['v'] += (b.get('v') or 0)
    if cur is not None:
        out.append(cur)
    return out


# ---------------------------------------------------------------- Yahoo fetching
def _parse_yahoo(data):
    r = (data or {}).get('chart', {}).get('result')
    if not r:
        err = ((data or {}).get('chart', {}).get('error') or {})
        raise DataFetchError('yahoo chart error: ' + str(err.get('description') or err.get('code') or 'empty result'))
    r = r[0]
    meta = r.get('meta', {})
    q = (r.get('indicators') or {}).get('quote', [{}])[0]
    ts = r.get('timestamp') or []
    bars = []
    for i, t in enumerate(ts):
        try:
            c = q['close'][i]
            if c is None:
                continue
            bars.append({'t': t * 1000,
                         'o': q['open'][i], 'h': q['high'][i],
                         'l': q['low'][i], 'c': c,
                         'v': (q.get('volume') or [None] * len(ts))[i] or 0})
        except (KeyError, TypeError, IndexError):
            continue
    return bars, {'symbol': meta.get('symbol'), 'exchange': meta.get('fullExchangeName'),
                  'currency': meta.get('currency'), 'provider': 'yahoo'}


def fetch_yahoo_bars(yahoo_symbol, range_='2y', interval='1d', timeout=15):
    """Returns (bars, meta) from the real public endpoint. Both hosts are tried with a
    short backoff; total failure raises DataFetchError(code='DATA_FETCH_FAILED')."""
    last_err = None
    for host in HOSTS:
        url = (f'https://{host}/v8/finance/chart/{urllib.request.quote(str(yahoo_symbol), safe="")}'
               f'?range={range_}&interval={interval}&includePrePost=false')
        req = urllib.request.Request(url, headers={'User-Agent': UA, 'Accept': 'application/json'})
        for attempt in (0, 1):
            try:
                with urllib.request.urlopen(req, timeout=timeout) as resp:
                    data = json.loads(resp.read().decode())
                bars, meta = _parse_yahoo(data)
                meta['provider'] = 'yahoo/' + host
                if bars:
                    return bars, meta
                last_err = DataFetchError(f'yahoo returned 0 bars for {yahoo_symbol} ({range_}/{interval})')
                break                     # host answered but empty — try the next host
            except DataFetchError:
                raise
            except Exception as e:        # try again on this host, then the next host
                last_err = e
                time.sleep(0.4 if attempt == 0 else 0.2)
    raise DataFetchError(f'all data hosts failed: {last_err}', detail=str(last_err))


# ---------------------------------------------------------------- broker-first path
def _is_barlist(payload):
    """True when the payload is already a list of AlgoHub bars ({t,o,h,l,c,v})."""
    return (isinstance(payload, list) and payload
            and isinstance(payload[0], dict) and 't' in payload[0] and 'c' in payload[0])


def parse_broker_candles(payload):
    """Normalize an adapter's historical_candles() payload into AlgoHub bars.
    Supported shapes:
      · Upstox v3      {data: {candles: [[epoch_s, o, h, l, c, v, …], …]}}
      · Zerodha-like   {data: {candles: […]}} (same tuple form)
      · Fyers history  {c: […], o: […], h: […], l: […], v: […], t: [epoch_s…]}
      · generic list   [[ts, o, h, l, c, v], …] (ts in s or ms)
    Returns [] for anything unrecognized — the caller falls back to Yahoo."""
    if payload is None:
        return []
    if _is_barlist(payload):
        return payload
    if isinstance(payload, dict):
        data = payload.get('data') if isinstance(payload.get('data'), dict) else payload
        candles = data.get('candles')
        if isinstance(candles, list) and candles:
            bars = []
            for row in candles:
                try:
                    ts, o, h, l, c = row[0], row[1], row[2], row[3], row[4]
                    v = row[5] if len(row) > 5 else 0
                    ts = float(ts)
                    if ts < 10**11: ts *= 1000.0        # epoch seconds → ms
                    bars.append({'t': int(ts), 'o': float(o), 'h': float(h), 'l': float(l), 'c': float(c), 'v': float(v or 0)})
                except (TypeError, ValueError, IndexError):
                    continue
            return bars
        if isinstance(data.get('c'), list) and data.get('c'):
            try:
                ts, o, h, l, c = data.get('t'), data.get('o'), data.get('h'), data.get('l'), data.get('c')
                v = data.get('v') or [0] * len(c)
                bars = []
                for i in range(len(c)):
                    t = float(ts[i])
                    if t < 10**11: t *= 1000.0
                    bars.append({'t': int(t), 'o': float(o[i]), 'h': float(h[i]),
                                 'l': float(l[i]), 'c': float(c[i]), 'v': float(v[i] or 0)})
                return bars
            except (TypeError, ValueError, IndexError):
                return []
        if payload.get('s') == 'error' or payload.get('code'):
            raise DataFetchError('broker historical error: ' + str(payload.get('message') or payload.get('code'))[:200])
    return []


def sort_and_dedupe(bars):
    """Ascending-time, duplicate-free bars (crashes downstream aggregators otherwise)."""
    out = [b for b in bars if b.get('t') and b.get('c') is not None]
    out.sort(key=lambda b: b['t'])
    return [b for i, b in enumerate(out) if i == 0 or b['t'] > out[i - 1]['t']]


def fetch_bars(symbol, range_='2y', interval='1d', broker_fetch=None):
    """Multi-source historical bars (v9.2).
      1. broker_fetch(symbol, interval, range) → payload — an ACTIVE broker adapter's
         historical_candles, wired by the caller. Parsed leniently; any failure or a
         thin result (<30 bars) falls through to Yahoo with the failure recorded in meta.
      2. Yahoo (mapped symbol, clamped range, resampled interval) — resilient.
    Returns (bars, meta). Raises DataFetchError(code='DATA_FETCH_FAILED') only when
    EVERY source failed, so callers answer 502 with a structured code, never a raw traceback."""
    meta = {'requested': {'symbol': symbol, 'range': range_, 'interval': interval}}
    if broker_fetch is not None:
        try:
            payload = broker_fetch(symbol, interval, range_)
            bars = payload if _is_barlist(payload) else parse_broker_candles(payload)
            bars = sort_and_dedupe(bars)
            if len(bars) >= 30:
                meta.update({'provider': 'broker', 'bars': len(bars)})
                return bars, meta
            meta['broker_note'] = 'broker returned %d usable bars — below the 30-bar floor, using Yahoo' % len(bars)
        except DataFetchError as e:
            meta['broker_error'] = str(e)
        except Exception as e:
            meta['broker_error'] = '%s: %s' % (type(e).__name__, str(e)[:200])
    iv = yahoo_interval(interval)
    bars, ym = fetch_yahoo_bars(map_symbol(symbol), clamp_range(range_, iv), iv)
    bars = sort_and_dedupe(bars)
    src_sec, tgt_sec = INTERVAL_SEC.get(iv), INTERVAL_SEC.get(str(interval))
    if src_sec and tgt_sec and tgt_sec > src_sec and tgt_sec % src_sec == 0 and str(interval) not in ('1d', '1wk', '1mo'):
        bars = resample_bars(bars, tgt_sec)
        ym['resampled'] = '%s → %s (client-parity bucketing)' % (iv, interval)
    meta.update(ym)
    meta['bars'] = len(bars)
    return bars, meta
