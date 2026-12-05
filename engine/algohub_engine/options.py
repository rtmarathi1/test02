#!/usr/bin/env python3
"""Options analytics — European Black-Scholes pricing, implied volatility, Greeks,
Put-Call Ratio and Max Pain. Python stdlib `math` ONLY (zero dependencies).

Everything the Options Chain & Multi-Leg Builder panel renders is computed HERE so
the pricing math is identical for the chain enrichment endpoint (/options/enrich),
the backtester's future option legs and any direct engine consumer.

Conventions:
  · S    spot (underlying level)
  · K    strike
  · T    time to expiry in YEARS (365-day convention); T <= 0 → expiry valuation
  · r    continuously-compounded risk-free rate (annual, e.g. 0.065)
  · q    continuous dividend yield (0 for indices — default)
  · kind 'CE' | 'PE' (aliases: 'call'/'put', 'C'/'P')

`enrich_chain()` is the one call the Node API makes: it attaches Black-Scholes
price/delta/gamma/theta/vega and the implied volatility to every strike given the
live OI/LTP from a connected broker, then computes chain-level PCR and Max Pain.
Strikes are NEVER rejected for missing fields — a strike without a premium simply
carries null analytics and the response carries a diagnostic (the v9.2 rule:
structured diagnostics, never a raw traceback)."""
import math

MIN_IV = 1e-4       # volatility floor for the solver (0.01%)
MAX_IV = 5.0        # volatility ceiling (500%)
IV_TOL = 1e-8       # Newton-Raphson convergence tolerance (price units)
IV_MAX_ITER = 60


# ---------------------------------------------------------------- normal pdf/cdf
def _norm_pdf(x):
    return math.exp(-0.5 * x * x) / math.sqrt(2.0 * math.pi)


def _norm_cdf(x):
    """Standard normal CDF — erfc form, accurate in both tails."""
    return 0.5 * math.erfc(-x / math.sqrt(2.0))


# ---------------------------------------------------------------- kind handling
def _kind(kind):
    k = str(kind or '').strip().upper()
    if k in ('CE', 'C', 'CALL'):
        return 'CE'
    if k in ('PE', 'P', 'PUT'):
        return 'PE'
    raise ValueError("option kind must be CE/PE (call/put), got %r" % (kind,))


def _d1_d2(S, K, T, r, sigma, q=0.0):
    S, K = float(S), float(K)
    sigma = max(float(sigma), MIN_IV)
    sq_T = math.sqrt(max(float(T), 0.0))
    d1 = (math.log(S / K) + (r - q + 0.5 * sigma * sigma) * sq_T) / (sigma * sq_T)
    return d1, d1 - sigma * sq_T


# ---------------------------------------------------------------- pricing
def bs_price(S, K, T, r, sigma, kind, q=0.0):
    """European Black-Scholes price. T <= 0 or sigma <= 0 → discounted intrinsic."""
    kind = _kind(kind)
    S, K = float(S), float(K)
    T = float(T)
    r, sigma, q = float(r), max(float(sigma), 0.0), float(q)
    if T <= 0 or sigma <= 0 or S <= 0 or K <= 0:
        intrinsic = max(S - K, 0.0) if kind == 'CE' else max(K - S, 0.0)
        return round(intrinsic, 6)
    d1, d2 = _d1_d2(S, K, T, r, sigma, q)
    disc_q = math.exp(-q * T)
    disc_r = math.exp(-r * T)
    if kind == 'CE':
        px = S * disc_q * _norm_cdf(d1) - K * disc_r * _norm_cdf(d2)
    else:
        px = K * disc_r * _norm_cdf(-d2) - S * disc_q * _norm_cdf(-d1)
    return round(px, 6)


# ---------------------------------------------------------------- greeks
def bs_delta(S, K, T, r, sigma, kind, q=0.0):
    kind = _kind(kind)
    T = float(T)
    if T <= 0 or float(S) <= 0:
        if kind == 'CE':
            return 1.0 if S > K else (0.0 if S < K else 0.5)
        return -1.0 if S < K else (0.0 if S > K else -0.5)
    d1, _ = _d1_d2(S, K, T, r, sigma, q)
    disc_q = math.exp(-float(q) * T)
    delta = disc_q * _norm_cdf(d1) if kind == 'CE' else -disc_q * _norm_cdf(-d1)
    return round(delta, 6)


def bs_gamma(S, K, T, r, sigma, q=0.0):
    T = float(T)
    if T <= 0 or float(sigma) <= 0 or float(S) <= 0:
        return 0.0
    d1, _ = _d1_d2(S, K, T, r, sigma, q)
    disc_q = math.exp(-float(q) * T)
    return round(disc_q * _norm_pdf(d1) / (float(S) * sigma * math.sqrt(T)), 6)


def bs_vega(S, K, T, r, sigma, q=0.0):
    """Vega per 1.0 vol point (i.e. per 100 vol %) — the quote convention Indian
    desks use. Divide by 100 if you need per-unit vol."""
    T = float(T)
    if T <= 0 or float(sigma) <= 0 or float(S) <= 0:
        return 0.0
    d1, _ = _d1_d2(S, K, T, r, sigma, q)
    vega_unit = float(S) * math.exp(-float(q) * T) * math.sqrt(T) * _norm_pdf(d1)
    return round(vega_unit / 100.0, 6)


def bs_theta(S, K, T, r, sigma, kind, q=0.0):
    """Theta per calendar DAY (the convention used on Indian option chains)."""
    kind = _kind(kind)
    T = float(T)
    if T <= 0 or float(sigma) <= 0 or float(S) <= 0:
        return 0.0
    d1, d2 = _d1_d2(S, K, T, r, sigma, q)
    disc_q = math.exp(-float(q) * T)
    disc_r = math.exp(-float(r) * T)
    S, K = float(S), float(K)
    common = -(S * disc_q * _norm_pdf(d1) * sigma) / (2.0 * math.sqrt(T))
    if kind == 'CE':
        per_year = common - float(r) * K * disc_r * _norm_cdf(d2) + float(q) * S * disc_q * _norm_cdf(d1)
    else:
        per_year = common + float(r) * K * disc_r * _norm_cdf(-d2) - float(q) * S * disc_q * _norm_cdf(-d1)
    return round(per_year / 365.0, 6)


def greeks(S, K, T, r, sigma, kind, q=0.0):
    """All four quoted Greeks in one call → {delta, gamma, theta, vega, price, rho}.
    Never raises for a degenerate input — returns honest zero/near-zero values."""
    try:
        return {
            'price': bs_price(S, K, T, r, sigma, kind, q),
            'delta': bs_delta(S, K, T, r, sigma, kind, q),
            'gamma': bs_gamma(S, K, T, r, sigma, q),
            'theta': bs_theta(S, K, T, r, sigma, kind, q),
            'vega': bs_vega(S, K, T, r, sigma, q),
        }
    except Exception:
        return {'price': None, 'delta': None, 'gamma': None, 'theta': None, 'vega': None}


# ---------------------------------------------------------------- implied volatility
def implied_vol(price, S, K, T, r, kind, q=0.0):
    """Implied vol from a market premium. Newton-Raphson on vega with a BISECTION
    fallback inside [MIN_IV, MAX_IV] (Newton fails when vega → 0, i.e. deep
    ITM/OTM or near expiry). Returns None when the premium is outside the
    no-arbitrage bounds — an honest 'cannot invert', never a fabricated number."""
    kind = _kind(kind)
    try:
        price = float(price)
        S, K, T, r = float(S), float(K), float(T), float(r)
    except (TypeError, ValueError):
        return None
    if T <= 0 or S <= 0 or K <= 0 or price <= 0:
        return None
    intrinsic = max(S - K, 0.0) if kind == 'CE' else max(K - S, 0.0)
    upper = S if kind == 'CE' else K
    if price <= intrinsic + 1e-9 or price >= upper - 1e-9:
        return None

    # --- Newton-Raphson with vega ---
    sigma = max(0.2, min(1.5, price / (0.4 * S * math.sqrt(T))))   # Brenner-Subrahmanyam seed
    for _ in range(IV_MAX_ITER):
        try:
            diff = bs_price(S, K, T, r, sigma, kind, q) - price
            v = bs_vega(S, K, T, r, sigma, q) * 100.0               # back to per-unit-vol vega
        except Exception:
            break
        if abs(diff) < IV_TOL:
            return round(sigma, 6)
        if v <= 1e-10:
            break
        sigma = sigma - diff / v
        if sigma <= MIN_IV or sigma >= MAX_IV:
            break
    if MIN_IV < sigma < MAX_IV:
        try:
            if abs(bs_price(S, K, T, r, sigma, kind, q) - price) < IV_TOL:
                return round(sigma, 6)
        except Exception:
            pass

    # --- bisection fallback (always converges inside the bracket) ---
    lo, hi = MIN_IV, MAX_IV
    for _ in range(200):
        mid = 0.5 * (lo + hi)
        try:
            diff = bs_price(S, K, T, r, mid, kind, q) - price
        except Exception:
            return None
        if abs(diff) < IV_TOL:
            return round(mid, 6)
        if diff > 0:
            hi = mid
        else:
            lo = mid
        if hi - lo < 1e-7:
            break
    mid = 0.5 * (lo + hi)
    try:
        if abs(bs_price(S, K, T, r, mid, kind, q) - price) < 1e-4:
            return round(mid, 6)
    except Exception:
        pass
    return None


# ---------------------------------------------------------------- chain analytics
def put_call_ratio(strikes):
    """PCR on open interest (the standard NSE convention), falling back to volume
    when OI is absent, and finally to traded counts. None-safe: strikes without
    OI are skipped, an empty chain yields None."""
    ce_oi = sum((_num(s.get('ce', {}).get('oi')) or 0) for s in strikes)
    pe_oi = sum((_num(s.get('pe', {}).get('oi')) or 0) for s in strikes)
    if ce_oi > 0 or pe_oi > 0:
        return round(pe_oi / ce_oi, 3) if ce_oi > 0 else None
    ce_v = sum((_num(s.get('ce', {}).get('volume')) or 0) for s in strikes)
    pe_v = sum((_num(s.get('pe', {}).get('volume')) or 0) for s in strikes)
    if ce_v > 0:
        return round(pe_v / ce_v, 3)
    return None


def max_pain(strikes):
    """Max Pain = the expiry strike where the TOTAL payout to option buyers
    (calls ITM + puts ITM, per unit OI) is minimised — the 'pin' strike dealer
    hedging argument points to. Returns the strike value, or None for an empty
    chain."""
    rows = [s for s in strikes if _num(s.get('strike')) is not None]
    if not rows:
        return None
    strikes_kv = [(_num(s['strike']), _num(s.get('ce', {}).get('oi')) or 0.0,
                   _num(s.get('pe', {}).get('oi')) or 0.0) for s in rows]
    best_k, best_pain = None, None
    for k, _, _ in strikes_kv:
        pain = 0.0
        for kk, ce_oi, pe_oi in strikes_kv:
            pain += ce_oi * max(k - kk, 0.0)      # calls expire worthless above their strike
            pain += pe_oi * max(kk - k, 0.0)      # puts expire worthless below their strike
        if best_pain is None or pain < best_pain:
            best_pain, best_k = pain, k
    return best_k


def _num(v):
    try:
        f = float(v)
        if math.isnan(f) or math.isinf(f):
            return None
        return f
    except (TypeError, ValueError):
        return None


def enrich_strike(row, spot, T, r=0.065, q=0.0):
    """Attach BS analytics to ONE strike row (mutates and returns it).
    Row shape: {'strike': K, 'ce': {ltp, oi, ...}, 'pe': {ltp, oi, ...}} — every
    extra broker field passes through untouched."""
    K = _num(row.get('strike'))
    if K is None or not row.get('ce') and not row.get('pe'):
        row.setdefault('diagnostics', []).append('strike row missing strike/legs — analytics skipped')
        return row
    T = max(float(T or 0.0), 0.0)
    for leg_key, kind in (('ce', 'CE'), ('pe', 'PE')):
        leg = row.get(leg_key)
        if not isinstance(leg, dict):
            row[leg_key] = leg = {}
        ltp = _num(leg.get('ltp'))
        if ltp is None or ltp <= 0 or spot is None or spot <= 0:
            leg['iv'] = None
            leg['greeks'] = {'delta': None, 'gamma': None, 'theta': None, 'vega': None, 'price': None}
            continue
        iv = implied_vol(ltp, spot, K, T, r, kind, q)
        leg['iv'] = iv
        sigma = iv if iv is not None else 0.0
        leg['greeks'] = greeks(spot, K, T, r, sigma, kind, q) if sigma > 0 \
            else {'price': None, 'delta': None, 'gamma': None, 'theta': None, 'vega': None}
        # BS price from the solved IV lets the UI show model-vs-market skew
    return row


def enrich_chain(strikes, spot, expiry_ts=None, r=0.065, q=0.0, now_ts=None):
    """Full chain enrichment — the /options/enrich endpoint payload.
    strikes: broker rows [{'strike': K, 'ce': {...}, 'pe': {...}}, ...]
    spot:    underlying level (broker-supplied; falls back to the ATM forward proxy)
    expiry_ts: expiry epoch ms — T is derived from it (365-day year). Missing
               expiry → T defaults to 7 calendar days and a diagnostic says so.
    Returns {'strikes': [...], 'pcr', 'maxPain', 'spot', 'atm', 'T', 'diagnostics': []}"""
    diagnostics = []
    rows = [s for s in (strikes or []) if isinstance(s, dict)]
    if not rows:
        return {'strikes': [], 'pcr': None, 'maxPain': None, 'spot': _num(spot),
                'atm': None, 'T': None, 'diagnostics': ['empty chain — nothing to enrich']}
    rows.sort(key=lambda s: _num(s.get('strike')) or 0.0)
    spot_n = _num(spot)
    if spot_n is None or spot_n <= 0:
        # ATM proxy: the strike closest to the mid of the quoted strike range
        ks = [k for k in (_num(s.get('strike')) for s in rows) if k is not None]
        spot_n = round(sum(ks) / len(ks), 2) if ks else None
        diagnostics.append('broker did not supply a spot — ATM midpoint %.2f used for Greeks'
                           % spot_n if spot_n else 'no spot and no strikes — Greeks skipped')
    if expiry_ts:
        try:
            now_ms = float(now_ts) if now_ts else _now_ms()
            T = max((float(expiry_ts) - now_ms) / (1000.0 * 365.0 * 24.0 * 3600.0), 0.0)
            if T <= 0:
                diagnostics.append('expiry already reached — intrinsic valuation used (T=0)')
        except (TypeError, ValueError):
            T = 7.0 / 365.0
            diagnostics.append('unparseable expiry timestamp — T defaulted to 7 days')
    else:
        T = 7.0 / 365.0
        diagnostics.append('no expiry supplied — T defaulted to 7 days; pass expiryTs for accurate theta/IV')
    for row in rows:
        enrich_strike(row, spot_n, T, r, q)
    pcr = put_call_ratio(rows)
    if pcr is None:
        diagnostics.append('no OI/volume on either side — PCR unavailable')
    mp = max_pain(rows)
    if mp is None:
        diagnostics.append('no strikes with OI — Max Pain unavailable')
    atm = None
    if spot_n:
        atm = min(rows, key=lambda s: abs((_num(s.get('strike')) or 1e18) - spot_n)).get('strike')
    return {'strikes': rows, 'pcr': pcr, 'maxPain': mp, 'spot': spot_n, 'atm': atm,
            'T': round(T, 8), 'diagnostics': diagnostics}


def _now_ms():
    import time
    return time.time() * 1000.0


# ---------------------------------------------------------------- multi-leg presets
# Leg rows for the five supported basket presets (2-4 legs). qty is in LOTS — the
# caller multiplies by the instrument lot size before submission.
def preset_legs(preset, strikes, lots=1, side='BUY'):
    """Build legs for a named preset. strikes = [k1, k2, k3, k4] (extra entries ignored).
    Returns a list of dicts {kind, strike, side, lots} or raises ValueError for an
    unknown preset / missing strikes."""
    p = str(preset or '').strip().lower().replace('-', '_').replace(' ', '_')
    n = max(1, int(lots or 1))
    k = [x for x in (strikes or []) if _num(x) is not None]
    if p in ('straddle', 'long_straddle'):
        _need(k, 1, p)
        return [{'kind': 'CE', 'strike': k[0], 'side': 'BUY', 'lots': n},
                {'kind': 'PE', 'strike': k[0], 'side': 'BUY', 'lots': n}]
    if p == 'short_straddle':
        _need(k, 1, p)
        return [{'kind': 'CE', 'strike': k[0], 'side': 'SELL', 'lots': n},
                {'kind': 'PE', 'strike': k[0], 'side': 'SELL', 'lots': n}]
    if p in ('strangle', 'long_strangle'):
        _need(k, 2, p)
        return [{'kind': 'CE', 'strike': max(k[0], k[1]), 'side': 'BUY', 'lots': n},
                {'kind': 'PE', 'strike': min(k[0], k[1]), 'side': 'BUY', 'lots': n}]
    if p == 'short_strangle':
        _need(k, 2, p)
        return [{'kind': 'CE', 'strike': max(k[0], k[1]), 'side': 'SELL', 'lots': n},
                {'kind': 'PE', 'strike': min(k[0], k[1]), 'side': 'SELL', 'lots': n}]
    if p in ('iron_condor', 'condor'):
        _need(k, 4, p)
        pe_sell, pe_buy = sorted(k[0:2])
        ce_buy, ce_sell = sorted(k[2:4])
        return [{'kind': 'PE', 'strike': pe_sell, 'side': 'SELL', 'lots': n},
                {'kind': 'PE', 'strike': pe_buy, 'side': 'BUY', 'lots': n},
                {'kind': 'CE', 'strike': ce_buy, 'side': 'BUY', 'lots': n},
                {'kind': 'CE', 'strike': ce_sell, 'side': 'SELL', 'lots': n}]
    if p in ('bull_vertical', 'bull_call_spread'):
        _need(k, 2, p)
        lo, hi = sorted(k[0:2])
        return [{'kind': 'CE', 'strike': lo, 'side': 'BUY', 'lots': n},
                {'kind': 'CE', 'strike': hi, 'side': 'SELL', 'lots': n}]
    if p in ('bear_vertical', 'bear_put_spread'):
        _need(k, 2, p)
        lo, hi = sorted(k[0:2])
        return [{'kind': 'PE', 'strike': hi, 'side': 'BUY', 'lots': n},
                {'kind': 'PE', 'strike': lo, 'side': 'SELL', 'lots': n}]
    raise ValueError("unknown basket preset '%s' — expected straddle, strangle, "
                     "iron_condor, bull_vertical or bear_vertical" % (preset,))


def _need(strikes, n, preset):
    if len(strikes) < n:
        raise ValueError("preset '%s' needs %d strike(s) — got %d"
                         % (preset, n, len(strikes)))
