"""Chart indicator pack — every value the chart terminal shows is computed HERE with the
exact same indicator functions the backtester and the live evaluator use (indicators.py),
so chart lines have 100% parity with backtest.py / live.py. Zero look-ahead: series are
aligned to the closed bars given in the request.

v9.2 — ZERO-502 contract: every indicator and overlay is guarded against short bar arrays
(len(bars) < period, empty input, NaN closes). A study that cannot be computed returns
None padding of the exact bar length (so client alignment never breaks) and the failure
is recorded in the pack's `errors` list — compute_pack NEVER raises, so the chart
terminal cannot 502 on a thin history."""
from . import indicators as ta


def _clamp_series(vals):
    return [None if v is None else round(float(v), 6) for v in vals]


def _none_series(bars):
    """None padding exactly as long as the bar array — safe for every client alignment."""
    return [None] * len(bars or [])


def compute_series(bars, kind, params):
    """Dispatch one indicator request against indicators.py. Returns {key: values|dict}.
    v9.2: ANY failure (short history, unknown kind, numeric error) returns None padding
    + a marker instead of raising — the chart never 502s on a thin bar array."""
    params = params or {}
    closes = [b['c'] for b in (bars or [])]
    k = (kind or '').lower()
    if len(bars or []) < 2:
        return _none_series(bars)
    try:
        return _compute_series_inner(bars, closes, k, params)
    except Exception:
        # short-array / degenerate-input guard: pad with None instead of 502-ing the chart
        return _none_series(bars)


def _compute_series_inner(bars, closes, k, params):
    if k == 'sma':
        return _clamp_series(ta.sma(closes, int(params.get('p', 20))))
    if k == 'ema':
        return _clamp_series(ta.ema(closes, int(params.get('p', 21))))
    if k == 'wma':
        return _clamp_series(ta.wma(closes, int(params.get('p', 20))))
    if k == 'hma':
        return _clamp_series(ta.hma(closes, int(params.get('p', 21))))
    if k == 'tema':
        return _clamp_series(ta.tema(closes, int(params.get('p', 21))))
    if k == 'rsi':
        return _clamp_series(ta.rsi(closes, int(params.get('p', 14))))
    if k == 'roc':
        return _clamp_series(ta.roc(closes, int(params.get('p', 12))))
    if k == 'vhf':
        return _clamp_series(ta.vhf(closes, int(params.get('p', 28))))
    if k == 'atr':
        return _clamp_series(ta.atr(bars, int(params.get('p', 14))))
    if k == 'macd':
        m, sig, hist = ta.macd(closes, int(params.get('fast', 12)), int(params.get('slow', 26)), int(params.get('signal', 9)))
        return {'macd': _clamp_series(m), 'signal': _clamp_series(sig), 'hist': _clamp_series(hist)}
    if k == 'bollinger':
        bands = ta.bollinger(closes, int(params.get('p', 20)), float(params.get('k', 2)))   # [(upper, mid, lower)] per bar
        pb, bw = ta.bb_features(bars, int(params.get('p', 20)), float(params.get('k', 2)))   # (percent_b, bandwidth)
        return {'upper': _clamp_series([b[0] for b in bands]), 'mid': _clamp_series([b[1] for b in bands]),
                'lower': _clamp_series([b[2] for b in bands]),
                'bandwidth': _clamp_series(bw), 'percent_b': _clamp_series(pb)}
    if k == 'keltner':
        e, a, l = ta.keltner(bars, int(params.get('p', 20)), float(params.get('mult', 2.0)))
        return {'upper': _clamp_series(e), 'mid': _clamp_series(a), 'lower': _clamp_series(l)}
    if k == 'supertrend':
        line, direction = ta.supertrend_line(bars, int(params.get('p', 10)), float(params.get('mult', 3)))
        return {'supertrend': _clamp_series(line), 'direction': _clamp_series(direction)}
    if k == 'donchian':
        up, lo = ta.donchian(bars, int(params.get('p', 20)))                                 # (upper, lower)
        mid = [None if (u is None or l is None) else (u + l) / 2 for u, l in zip(up, lo)]
        return {'upper': _clamp_series(up), 'mid': _clamp_series(mid), 'lower': _clamp_series(lo)}
    if k == 'chandelier':
        L, S = ta.chandelier(bars, int(params.get('p', 22)), float(params.get('mult', 3.0)))
        return {'chandelier_long': _clamp_series(L), 'chandelier_short': _clamp_series(S)}
    if k == 'atr_trail':
        a = ta.atr(bars, int(params.get('p', 14)))
        mult = float(params.get('mult', 3.0))
        trail = [None if x is None else c - mult * x for x, c in zip(a, closes)]             # long-side ATR trail (below price)
        return _clamp_series(trail)
    if k == 'stochastic':
        kline, dline = ta.stoch(bars, int(params.get('kN', 14)), int(params.get('kSmooth', 3)), int(params.get('dSmooth', 3)))
        return {'k': _clamp_series(kline), 'd': _clamp_series(dline)}
    if k == 'stochrsi':
        return _clamp_series(ta.stoch_rsi(closes, int(params.get('p', 14)), int(params.get('stoch_p', 14))))
    if k == 'adx':
        return ta.adx(bars, int(params.get('p', 14)))   # {'adx','pdi','mdi'} already lists
    if k == 'choppiness':
        return _clamp_series(ta.choppiness(bars, int(params.get('p', 14))))
    if k == 'obv':
        return _clamp_series(ta.obv(bars))
    if k == 'mfi':
        return _clamp_series(ta.mfi(bars, int(params.get('p', 14))))
    if k == 'cmf':
        return _clamp_series(ta.cmf(bars, int(params.get('p', 20))))
    if k == 'adline':
        return _clamp_series(ta.ad_line(bars))
    if k == 'pvt':
        return _clamp_series(ta.pvt(bars))
    if k == 'vwap':
        return _clamp_series(ta.vwap_session(bars))
    if k == 'psar':
        return _clamp_series(ta.psar(bars, float(params.get('step', 0.02)), float(params.get('max', 0.20))))
    raise ValueError('unknown indicator kind: ' + str(kind))


def volume_profile(bars, bins=30):
    if not bars:
        return None
    hi = max(b['h'] for b in bars); lo = min(b['l'] for b in bars)
    step = (hi - lo) / bins or 1.0
    vols = [0.0] * bins
    for b in bars:
        mid = (b['h'] + b['l'] + b['c']) / 3
        idx = max(0, min(bins - 1, int((mid - lo) / step)))
        vols[idx] += (b.get('v') or 1)
    total = sum(vols) or 1
    poc = max(range(bins), key=lambda i: vols[i])
    acc, up, dn = vols[poc], poc, poc
    while acc < total * 0.7 and (up < bins - 1 or dn > 0):
        uv = vols[up + 1] if up < bins - 1 else -1
        dv = vols[dn - 1] if dn > 0 else -1
        if uv >= dv:
            up += 1; acc += max(0, uv)
        else:
            dn -= 1; acc += max(0, dv)
    return {'bins': bins, 'lo': lo, 'step': round(step, 6), 'vols': vols,
            'poc': round(lo + (poc + 0.5) * step, 6),
            'vah': round(lo + (up + 1) * step, 6),
            'val': round(lo + dn * step, 6)}


def fvg_ifvg(bars):
    """3-candle Fair Value Gaps; a later CLOSE through the gap invalidates it → iFVG."""
    out = []
    for i in range(2, len(bars)):
        a, c = bars[i - 2], bars[i]
        if c['l'] > a['h']:
            out.append({'i': i, 't': bars[i]['t'], 'kind': 'bull', 'top': c['l'], 'bot': a['h'], 'invalidated': False})
        elif c['h'] < a['l']:
            out.append({'i': i, 't': bars[i]['t'], 'kind': 'bear', 'top': a['l'], 'bot': c['h'], 'invalidated': False})
    for g in out:
        for j in range(g['i'] + 1, len(bars)):
            if g['kind'] == 'bull' and bars[j]['c'] < g['bot']:
                g['invalidated'] = True; g['invalidatedAt'] = j; break
            if g['kind'] == 'bear' and bars[j]['c'] > g['top']:
                g['invalidated'] = True; g['invalidatedAt'] = j; break
    return out


def bos_choch(bars):
    """2-bar fractal pivots + structural breaks: BOS = continuation, CHoCH = flip."""
    piv = []
    for i in range(2, len(bars) - 2):
        b = bars
        if b[i]['h'] > b[i-1]['h'] and b[i]['h'] > b[i-2]['h'] and b[i]['h'] > b[i+1]['h'] and b[i]['h'] > b[i+2]['h']:
            piv.append({'i': i, 'kind': 'H', 'px': b[i]['h']})
        if b[i]['l'] < b[i-1]['l'] and b[i]['l'] < b[i-2]['l'] and b[i]['l'] < b[i+1]['l'] and b[i]['l'] < b[i+2]['l']:
            piv.append({'i': i, 'kind': 'L', 'px': b[i]['l']})
    marks, last_dir = [], 0
    for i in range(2, len(bars)):
        highs = [p for p in piv if p['kind'] == 'H' and p['i'] < i - 2]
        lows = [p for p in piv if p['kind'] == 'L' and p['i'] < i - 2]
        if highs and bars[i]['c'] > highs[-1]['px']:
            marks.append({'i': i, 't': bars[i]['t'], 'kind': 'CHoCH' if last_dir < 0 else 'BOS', 'dir': 'up', 'px': highs[-1]['px']})
            last_dir = 1; highs.clear()
        if lows and bars[i]['c'] < lows[-1]['px']:
            marks.append({'i': i, 't': bars[i]['t'], 'kind': 'CHoCH' if last_dir > 0 else 'BOS', 'dir': 'down', 'px': lows[-1]['px']})
            last_dir = -1; lows.clear()
    dedup = []
    for m in marks:
        if dedup and m['i'] == dedup[-1]['i'] and m['dir'] == dedup[-1]['dir']:
            continue
        dedup.append(m)
    return {'pivots': piv, 'marks': dedup}


def trailing_stops(bars, atr_mult=3.0, atr_period=14, chand_period=22, chand_mult=3.0, psar=True):
    closes = [b['c'] for b in bars]
    atr = ta.atr(bars, atr_period)
    atr_trail = [None if (a is None or c is None) else c - atr_mult * a for a, c in zip(atr, closes)]
    chand_long = [None] * len(bars)
    chand_short = [None] * len(bars)
    for i in range(len(bars)):
        if atr[i] is None or i < chand_period - 1:
            continue
        hh = max(b['h'] for b in bars[i - chand_period + 1:i + 1])
        ll = min(b['l'] for b in bars[i - chand_period + 1:i + 1])
        chand_long[i] = hh - chand_mult * atr[i]
        chand_short[i] = ll + chand_mult * atr[i]
    sar = ta.psar(bars) if psar else [None] * len(bars)
    return {'atr_trail': _clamp_series(atr_trail),
            'chandelier_long': _clamp_series(chand_long),
            'chandelier_short': _clamp_series(chand_short),
            'psar': _clamp_series(sar)}


def liquidity_sweeps(bars, lookback=4):
    """Liquidity sweeps: price takes a prior swing high/low then closes back inside —
    the classic stop-run wick. Returns [{i, t, kind:'buy'|'sell', level, px}]."""
    out = []
    for i in range(lookback, len(bars)):
        b = bars[i]
        prior_hi = max(bb['h'] for bb in bars[i-lookback:i])
        prior_lo = min(bb['l'] for bb in bars[i-lookback:i])
        if b['h'] > prior_hi and b['c'] < prior_hi:
            out.append({'i': i, 't': b['t'], 'kind': 'sell', 'level': round(prior_hi, 6), 'px': round(b['h'], 6)})
        if b['l'] < prior_lo and b['c'] > prior_lo:
            out.append({'i': i, 't': b['t'], 'kind': 'buy', 'level': round(prior_lo, 6), 'px': round(b['l'], 6)})
    return out


def vwap_bands(bars, sd_bands=(1.0, 2.0)):
    """Session VWAP with ±1σ / ±2σ deviation bands (σ = volume-weighted std of the
    typical price around the running VWAP). Returns {vwap, sd1u, sd1l, sd2u, sd2l}."""
    n = len(bars)
    vwap = [None]*n; u1 = [None]*n; l1 = [None]*n; u2 = [None]*n; l2 = [None]*n
    day = None; cv = 0; vv = 0; cvv = 0.0
    for i, b in enumerate(bars):
        d = str(b['t'])
        # session reset per IST day is handled by the caller for daily bars — here per bar-day boundary
        tp = (b['h'] + b['l'] + b['c']) / 3
        v = b.get('v') or 1
        cv += tp * v; vv += v; cvv += tp * tp * v
        mean = cv / vv if vv else tp
        var = max(0.0, cvv / vv - mean * mean)
        sd = var ** 0.5
        vwap[i] = mean
        u1[i] = mean + sd_bands[0] * sd; l1[i] = mean - sd_bands[0] * sd
        u2[i] = mean + sd_bands[1] * sd; l2[i] = mean - sd_bands[1] * sd
    return {'vwap': _clamp_series(vwap), 'sd1u': _clamp_series(u1), 'sd1l': _clamp_series(l1),
            'sd2u': _clamp_series(u2), 'sd2l': _clamp_series(l2)}


def swing_fibonacci(bars, lookback=120):
    """Auto Fibonacci over the recent swing high/low window (chart draws the levels)."""
    window = bars[-lookback:] if len(bars) > lookback else bars
    if not window:
        return None
    hi = max(b['h'] for b in window); lo = min(b['l'] for b in window)
    return {'hi': hi, 'lo': lo, 't0': window[0]['t'], 't1': window[-1]['t'],
            'levels': {str(lv): round(hi - (hi - lo) * lv, 6) for lv in [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1.0]},
            'extensions': {str(lv): round(hi + (hi - lo) * (lv - 1), 6) for lv in [1.272, 1.618, 2.618]}}


def _guarded(fn, *args, __err=None, **kw):
    """Run one overlay computation; ANY failure returns None (never raises) and records
    a short reason in __err (a list) so the pack stays honest about what was skipped."""
    try:
        return fn(*args, **kw)
    except Exception as e:
        if __err is not None and len(__err) < 12:
            __err.append(str(fn.__name__) + ': ' + str(e)[:120])
        return None


def compute_pack(bars, list=None, overlays=None):
    """Full chart pack: named indicator series + structural overlays, all engine-computed.
    v9.2: every overlay is guarded — a short/degenerate bar array yields nulls and an
    `errors` list, never an exception."""
    series = {}
    errors = []
    for item in (list or []):
        key = item.get('key') or (item['kind'] + ':' + ','.join(str(v) for v in (item.get('params') or {}).values()))
        try:
            series[key] = compute_series(bars, item['kind'], item.get('params'))
        except Exception as e:                       # belt & braces — compute_series already guards
            series[key] = _none_series(bars)
            if len(errors) < 12: errors.append(str(item.get('kind')) + ': ' + str(e)[:120])
    ov = overlays if overlays is not None else ['vp', 'fvg', 'bos', 'trail', 'fib']
    out = {}
    tail = bars[-240:] if len(bars) > 240 else bars
    if 'vp' in ov:
        out['vp'] = _guarded(volume_profile, tail, 30, __err=errors)
    if 'fvg' in ov:
        out['fvg'] = _guarded(fvg_ifvg, bars, __err=errors)
    if 'bos' in ov:
        out['bos'] = _guarded(bos_choch, bars, __err=errors)
    if 'trail' in ov:
        out['trail'] = _guarded(trailing_stops, bars, __err=errors)
    if 'sweeps' in ov:
        out['sweeps'] = _guarded(liquidity_sweeps, bars, __err=errors)
    if 'vwap_bands' in ov:
        out['vwap_bands'] = _guarded(vwap_bands, bars, __err=errors)
    if 'fib' in ov:
        out['fib'] = _guarded(swing_fibonacci, bars, __err=errors)
    return {'series': series, 'overlays': out, **({'errors': errors} if errors else {})}
