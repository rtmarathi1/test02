"""Technical indicators — pure Python, no dependencies.
Conventions follow the canonical definitions used by TradingView / TA-Lib:
· ATR and ADX use Wilder's smoothing (RMA) — not a simple moving average
· Bollinger uses the population standard deviation (ddof=0)
· VWAP is session-based (resets at each day boundary)
Every function is validated against reference values in tests/engine.test.py."""
from statistics import mean, pstdev

def sma(vals, p):
    out = [None] * len(vals)
    for i in range(p - 1, len(vals)):
        out[i] = sum(vals[i - p + 1:i + 1]) / p
    return out

def ema(vals, p):
    k = 2 / (p + 1)
    out = [None] * len(vals)
    e = None
    for i, v in enumerate(vals):
        e = v if e is None else v * k + e * (1 - k)
        out[i] = e if i >= p - 1 else None
    return out

def _wma_seed(vals, p):
    """Wilder seed = simple average of the first p values (index p-1)."""
    return None if len(vals) < p else sum(vals[:p]) / p

def rsi(vals, p=14):
    """Wilder's RSI: first average over p changes, then RMA smoothing."""
    out = [None] * len(vals)
    gains = losses = 0.0
    for i in range(1, len(vals)):
        d = vals[i] - vals[i - 1]
        up, dn = max(0, d), max(0, -d)
        if i <= p:
            gains += up; losses += dn
            if i == p:
                gains /= p; losses /= p
                out[i] = 100.0 if losses == 0 else 100 - 100 / (1 + gains / losses)
        else:
            gains = (gains * (p - 1) + up) / p
            losses = (losses * (p - 1) + dn) / p
            out[i] = 100.0 if losses == 0 else 100 - 100 / (1 + gains / losses)
    return out

def true_range(bars, i):
    b, prev = bars[i], bars[i - 1]
    return max(b['h'] - b['l'], abs(b['h'] - prev['c']), abs(b['l'] - prev['c']))

def atr(bars, p=14):
    """Wilder ATR: seed = SMA of first p TRs, then RMA: (prev*(p-1)+TR)/p."""
    out = [None] * len(bars)
    prev = None
    for i in range(1, len(bars)):
        tr = true_range(bars, i)
        if i < p:
            prev = tr if prev is None else prev + tr      # accumulate
            continue
        if i == p:
            prev = (prev + tr) / p                        # seed = SMA of the first p TRs
        else:
            prev = (prev * (p - 1) + tr) / p              # Wilder smoothing
        out[i] = prev
    return out

def adx(bars, p=14):
    """Wilder ADX: smoothed +DM/-DM/TR (RMA), DX from DI spread, ADX = RMA(DX)."""
    out = [None] * len(bars)
    str_tr = str_p = str_m = None
    dxs = []
    prev_adx = None
    count = 0
    for i in range(1, len(bars)):
        b, prev_b = bars[i], bars[i - 1]
        up, dn = b['h'] - prev_b['h'], prev_b['l'] - b['l']
        plus_dm = up if up > dn and up > 0 else 0
        minus_dm = dn if dn > up and dn > 0 else 0
        tr = true_range(bars, i)
        count += 1
        if count < p:
            str_tr = tr if str_tr is None else str_tr + tr
            str_p = plus_dm if str_p is None else str_p + plus_dm
            str_m = minus_dm if str_m is None else str_m + minus_dm
            continue
        if count == p:
            str_tr += tr; str_p += plus_dm; str_m += minus_dm   # seed = sum of first p
        else:
            str_tr = str_tr - str_tr / p + tr                   # Wilder: prev - prev/p + x
            str_p = str_p - str_p / p + plus_dm
            str_m = str_m - str_m / p + minus_dm
        pdi = 100 * str_p / str_tr if str_tr else 0
        mdi = 100 * str_m / str_tr if str_tr else 0
        dx = 100 * abs(pdi - mdi) / (pdi + mdi) if (pdi + mdi) else 0
        dxs.append(dx)
        if len(dxs) == p:
            prev_adx = sum(dxs) / p
            out[i] = prev_adx
        elif len(dxs) > p:
            prev_adx = (prev_adx * (p - 1) + dx) / p
            out[i] = prev_adx
    return out

def bollinger(vals, p=20, k=2):
    """(upper, mid, lower) with population stdev (ddof=0) — matches TA-Lib/TradingView."""
    out = []
    for i in range(len(vals)):
        if i < p - 1:
            out.append((None, None, None)); continue
        win = vals[i - p + 1:i + 1]
        mu = mean(win)
        sd = pstdev(win)
        out.append((mu + k * sd, mu, mu - k * sd))
    return out

def macd(vals, fast=12, slow=26, signal=9):
    """(macd_line, signal_line, histogram). Lines are None until both EMAs exist."""
    ef, es = ema(vals, fast), ema(vals, slow)
    line = [None if (a is None or b is None) else a - b for a, b in zip(ef, es)]
    first = next((i for i, v in enumerate(line) if v is not None), None)
    sig = [None] * len(vals)
    hist = [None] * len(vals)
    if first is not None:
        seg = line[first:]
        s = ema(seg, signal)
        for j, v in enumerate(s):
            sig[first + j] = v
            if v is not None and line[first + j] is not None:
                hist[first + j] = line[first + j] - v
    return line, sig, hist

def donchian(bars, p=20):
    """(upper, lower) = rolling highest high / lowest low of the last p bars."""
    up = [None] * len(bars)
    lo = [None] * len(bars)
    for i in range(p - 1, len(bars)):
        seg = bars[i - p + 1:i + 1]
        up[i] = max(b['h'] for b in seg)
        lo[i] = min(b['l'] for b in seg)
    return up, lo

def supertrend(bars, p=10, mult=3):
    """Canonical Supertrend direction series (+1/-1/None) — the contract consumed by
    strategy.py (state['ind']) and tests/engine.test.py. For the chart band line use
    supertrend_line() (same core loop, also returns the active band value)."""
    _, dirs = supertrend_line(bars, p, mult)
    return dirs

def supertrend_line(bars, p=10, mult=3):
    """(active_band_line, direction) per closed bar. Same core loop as the canonical
    direction series above — in an uptrend the active band is `up` (below price, carried
    with max while price stays above it); a close below the previous `up` flips down.
    Symmetric for the downtrend with `dn`. The chart terminal draws this line."""
    n = len(bars)
    line = [None] * n
    dirs = [None] * n
    a = atr(bars, p)
    trend = 1
    prev_up = prev_dn = None
    for i in range(1, n):
        if a[i] is None: continue
        hl2 = (bars[i]['h'] + bars[i]['l']) / 2
        up = hl2 - mult * a[i]
        dn = hl2 + mult * a[i]
        if prev_up is None:
            prev_up, prev_dn = up, dn
            dirs[i] = trend; line[i] = up if trend == 1 else dn
            continue
        up = max(up, prev_up) if bars[i - 1]['c'] > prev_up else up
        dn = min(dn, prev_dn) if bars[i - 1]['c'] < prev_dn else dn
        if trend == 1 and bars[i]['c'] < prev_up: trend = -1
        elif trend == -1 and bars[i]['c'] > prev_dn: trend = 1
        prev_up, prev_dn = up, dn
        dirs[i] = trend; line[i] = up if trend == 1 else dn
    return line, dirs

def vwap_session(bars):
    """Session VWAP: cumulative Σ(tp·v)/Σv, reset at each day boundary (UTC date).
    Intraday usage matches how brokers/exchanges anchor VWAP to the trading session."""
    pv = vv = 0
    out = []
    day = None
    import datetime
    for b in bars:
        d = datetime.datetime.utcfromtimestamp(b['t'] / 1000).date()
        if d != day:
            day = d; pv = vv = 0
        tp = (b['h'] + b['l'] + b['c']) / 3
        pv += tp * (b.get('v') or 1); vv += (b.get('v') or 1)
        out.append(pv / vv)
    return out

def obv(bars):
    """On-balance volume: running Σ ±volume by close direction."""
    out = [0] * len(bars)
    for i in range(1, len(bars)):
        d = bars[i]['c'] - bars[i - 1]['c']
        out[i] = out[i - 1] + ((bars[i].get('v') or 0) if d > 0 else (-(bars[i].get('v') or 0) if d < 0 else 0))
    return out

def pivots(prev_day):
    """Classic floor-trader pivots from the previous session's H/L/C:
    returns dict PP/R1/S1/R2/S2."""
    h, l, c = prev_day['h'], prev_day['l'], prev_day['c']
    pp = (h + l + c) / 3
    return {'pp': pp, 'r1': 2 * pp - l, 's1': 2 * pp - h, 'r2': pp + (h - l), 's2': pp - (h - l)}


def wma(vals, p):
    """Linearly weighted moving average (weights 1..p)."""
    out = [None] * len(vals)
    wsum = p * (p + 1) / 2
    for i in range(p - 1, len(vals)):
        win = vals[i - p + 1:i + 1]
        out[i] = sum((j + 1) * v for j, v in enumerate(win)) / wsum
    return out

def hma(vals, p):
    """Hull MA: WMA(2*WMA(p/2) - WMA(p), sqrt(p))."""
    w1, w2 = wma(vals, max(1, p // 2)), wma(vals, p)
    raw = [None if (a is None or b is None) else 2 * a - b for a, b in zip(w1, w2)]
    first = next((i for i, v in enumerate(raw) if v is not None), None)
    if first is None: return [None] * len(vals)
    sq = wma(raw[first:], max(1, int(round(p ** 0.5))))
    return [None] * first + sq

def tema(vals, p):
    """Triple EMA: 3e1 - 3e2 + e3. e2/e3 are EMAs of the valid e1 segment —
    warm-up values stay None (never seeded from zeros)."""
    e1 = ema(vals, p)
    first = next((i for i, v in enumerate(e1) if v is not None), None)
    out = [None] * len(vals)
    if first is None: return out
    e2seg = ema(e1[first:], p)
    e2 = [None] * len(vals)
    for j, v in enumerate(e2seg):
        if v is not None: e2[first + j] = v
    first2 = next((i for i, v in enumerate(e2) if v is not None), None)
    if first2 is None: return out
    e3seg = ema(e2[first2:], p)
    e3 = [None] * len(vals)
    for j, v in enumerate(e3seg):
        if v is not None: e3[first2 + j] = v
    for i in range(len(vals)):
        if e1[i] is None or e2[i] is None or e3[i] is None: continue
        out[i] = 3 * e1[i] - 3 * e2[i] + e3[i]
    return out

def roc(vals, p=12):
    """Rate of change: 100 * (C_now / C_p_ago - 1)."""
    out = [None] * len(vals)
    for i in range(p, len(vals)):
        if vals[i - p]:
            out[i] = 100 * (vals[i] / vals[i - p] - 1)
    return out

def stoch(bars, kN=14, kSmooth=3, dSmooth=3):
    """Slow Stochastic: raw %K = 100*(C - LL(kN))/(HH(kN) - LL(kN));
    slow %K = SMA(raw, kSmooth); %D = SMA(slowK, dSmooth). Returns (slowK, D)."""
    raw = [None] * len(bars)
    for i in range(kN - 1, len(bars)):
        hh = max(b['h'] for b in bars[i - kN + 1:i + 1])
        ll = min(b['l'] for b in bars[i - kN + 1:i + 1])
        raw[i] = 100.0 if hh == ll else 100 * (bars[i]['c'] - ll) / (hh - ll)
    # smooth over valid values only — warm-up stays None (canonical behaviour)
    k = [None] * len(bars)
    seg = raw[kN - 1:]
    ks = sma(seg, kSmooth)
    for j, v in enumerate(ks):
        k[kN - 1 + j] = v
    d = [None] * len(bars)
    valid_k = [v if v is not None else 0 for v in k]
    ds = sma(valid_k, dSmooth)
    for j, v in enumerate(ds):
        d[j] = v if k[j] is not None else None
    return k, d

def stoch_rsi(vals, p=14, stoch_p=14):
    """Stochastic RSI: (RSI - min(RSI, stoch_p)) / (max - min) * 100."""
    r = rsi(vals, p)
    out = [None] * len(vals)
    for i in range(p + stoch_p - 2, len(vals)):
        win = [x for x in r[i - stoch_p + 1:i + 1] if x is not None]
        if len(win) == stoch_p:
            lo, hi = min(win), max(win)
            out[i] = 50.0 if hi == lo else 100 * (r[i] - lo) / (hi - lo)
    return out

def mfi(bars, p=14):
    """Money Flow Index: volume-weighted RSI on typical price. 20/80 standard levels."""
    out = [None] * len(bars)
    pos = neg = 0.0
    win = []
    for i, b in enumerate(bars):
        tp = (b['h'] + b['l'] + b['c']) / 3
        v = b.get('v') or 0
        if i > 0:
            ptp = (bars[i - 1]['h'] + bars[i - 1]['l'] + bars[i - 1]['c']) / 3
            flow = tp * v
            win.append((flow if tp >= ptp else -flow, v))
            if len(win) > p:
                f0, v0 = win.pop(0)
                if f0 >= 0: pos -= f0
                else: neg += f0
            # recount window sums (cheap: p ≤ 30)
            pos = sum(f for f, _v in win if f >= 0)
            neg = sum(-f for f, _v in win if f < 0)
            if len(win) == p:
                out[i] = 100.0 if neg == 0 else 100 - 100 / (1 + pos / neg)
    return out

def ad_line(bars):
    """Accumulation/Distribution: Σ ((C-L)-(H-C))/(H-L) * V."""
    out = [0.0] * len(bars)
    for i, b in enumerate(bars):
        rng = b['h'] - b['l']
        mfm = 0.0 if rng == 0 else ((b['c'] - b['l']) - (b['h'] - b['c'])) / rng
        out[i] = (out[i - 1] if i else 0) + mfm * (b.get('v') or 0)
    return out

def pvt(bars):
    """Price Volume Trend: Σ ((C - prevC)/prevC) * V."""
    out = [0.0] * len(bars)
    for i in range(1, len(bars)):
        pc = bars[i - 1]['c']
        out[i] = out[i - 1] + (((bars[i]['c'] - pc) / pc) * (bars[i].get('v') or 0) if pc else 0)
    return out

def cmf(bars, p=20):
    """Chaikin Money Flow: Σ(MF Volume, p) / Σ(V, p)."""
    out = [None] * len(bars)
    mfs, vs = [], []
    for b in bars:
        rng = b['h'] - b['l']
        mfv = 0.0 if rng == 0 else ((b['c'] - b['l']) - (b['h'] - b['c'])) / rng * (b.get('v') or 0)
        mfs.append(mfv); vs.append(b.get('v') or 0)
        if len(mfs) > p: mfs.pop(0); vs.pop(0)
        if len(mfs) == p:
            sv = sum(vs)
            out[-1] = 0.0 if sv == 0 else sum(mfs) / sv
    return out

def psar(bars, step=0.02, mx=0.20):
    """Parabolic SAR (Wilder stop-and-reverse). Returns list of SAR values.
    Standard algorithm: EP tracked per trend; af rises by step each new EP, capped at max."""
    n = len(bars)
    out = [None] * n
    if n < 2: return out
    bull = bars[1]['c'] >= bars[0]['c']
    sar = bars[0]['l'] if bull else bars[0]['h']
    ep = bars[1]['h'] if bull else bars[1]['l']
    af = step
    for i in range(1, n):
        sar = sar + af * (ep - sar)
        if bull:
            sar = min(sar, bars[i - 1]['l'], bars[i - 2]['l'] if i > 1 else bars[i - 1]['l'])
            if bars[i]['l'] < sar:                    # reversal
                bull, sar, ep, af = False, ep, bars[i]['l'], step
            elif bars[i]['h'] > ep:
                ep, af = bars[i]['h'], min(af + step, mx)
        else:
            sar = max(sar, bars[i - 1]['h'], bars[i - 2]['h'] if i > 1 else bars[i - 1]['h'])
            if bars[i]['h'] > sar:
                bull, sar, ep, af = True, ep, bars[i]['h'], step
            elif bars[i]['l'] < ep:
                ep, af = bars[i]['l'], min(af + step, mx)
        out[i] = sar
    return out

def chandelier(bars, p=22, mult=3.0):
    """Chandelier exit levels: long stop = HH(p) - mult*ATR(p); short = LL(p) + mult*ATR(p)."""
    a = atr(bars, p)
    longs = [None] * len(bars)
    shorts = [None] * len(bars)
    for i in range(p - 1, len(bars)):
        if a[i] is None: continue
        longs[i] = max(b['h'] for b in bars[i - p + 1:i + 1]) - mult * a[i]
        shorts[i] = min(b['l'] for b in bars[i - p + 1:i + 1]) + mult * a[i]
    return longs, shorts

def choppiness(bars, p=14):
    """Choppiness Index: 100 * log10(ΣTR(p) / (HH(p)-LL(p))) / log10(p).
    >61.8 = choppy, <38.2 = trending."""
    out = [None] * len(bars)
    import math
    trs = [None] + [true_range(bars, i) for i in range(1, len(bars))]
    for i in range(p, len(bars)):
        tr_sum = sum(trs[i - p + 1:i + 1])
        hi = max(b['h'] for b in bars[i - p + 1:i + 1])
        lo = min(b['l'] for b in bars[i - p + 1:i + 1])
        rng = hi - lo
        out[i] = 100 * math.log10(tr_sum / rng) / math.log10(p) if rng > 0 and tr_sum > 0 else None
    return out

def vhf(vals, p=28):
    """Vertical Horizontal Filter: (C_now - C_p_ago) / Σ|ΔC|, p bars. Higher = trending."""
    out = [None] * len(vals)
    for i in range(p, len(vals)):
        denom = sum(abs(vals[j] - vals[j - 1]) for j in range(i - p + 1, i + 1))
        out[i] = (vals[i] - vals[i - p]) / denom if denom > 0 else 0
    return out

def keltner(bars, p=20, mult=2.0):
    """Keltner Channels: EMA(p) ± mult*ATR(p)."""
    closes = [b['c'] for b in bars]
    e = ema(closes, p)
    a = atr(bars, p)
    up = [None if (e[i] is None or a[i] is None) else e[i] + mult * a[i] for i in range(len(bars))]
    lo = [None if (e[i] is None or a[i] is None) else e[i] - mult * a[i] for i in range(len(bars))]
    return up, e, lo

def bb_features(bars_or_vals, p=20, k=2):
    """(percent_b, bandwidth) per bar. %b = (C - lower)/(upper - lower);
    bandwidth = (upper - lower)/mid."""
    vals = bars_or_vals if isinstance(bars_or_vals[0], (int, float)) else [b['c'] for b in bars_or_vals]
    bands = bollinger(vals, p, k)
    pb, bw = [], []
    for i, (u, m, l) in enumerate(bands):
        c = vals[i]
        if u is None or u == l:
            pb.append(None); bw.append(None)
        else:
            pb.append((c - l) / (u - l))
            bw.append((u - l) / m if m else None)
    return pb, bw

def fibonacci(hi, lo):
    """Retracement levels for a swing hi→lo (standard set from the spec) + extensions."""
    d = hi - lo
    return {'23.6': hi - 0.236 * d, '38.2': hi - 0.382 * d, '50': hi - 0.5 * d,
            '61.8': hi - 0.618 * d, '78.6': hi - 0.786 * d,
            'ext_126': hi + 0.26 * d, 'ext_138': hi + 0.38 * d, 'ext_162': hi + 0.62 * d}


def first_n_range(bars, start, n):
    """Opening range of the first n bars of a session — used by ORB-style entries."""
    seg = bars[start:start + n]
    if not seg: return (None, None)
    return (max(b['h'] for b in seg), min(b['l'] for b in seg))
