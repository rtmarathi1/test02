"""Strategy compiler: the 7-stage no-code definition (same JSON the builder produces)
compiles into a real evaluation plan. Signals are computed on CLOSED bars only —
structurally no look-ahead. Executes at the NEXT bar's open (+ slippage).

Supported entry blocks (name → kind, matched by lowercase substring):
  EMA cross                → ema_cross        {fast, slow}
  MACD cross               → macd_cross       {fast, slow, signal}
  Supertrend flip          → st_flip          {period, mult}
  Donchian breakout        → donchian_break   {n}
  Breaks level (ORB)       → break            {orb_n, tf}
  RSI below / RSI above    → rsi_below/above  {period, value}
  Above level (200-DMA)    → above_sma        {period}
  Below level (200-DMA)    → below_sma        {period}
  ADX above                → adx_above        {period, value}
  VWAP cross               → vwap_cross       {}
  Rising closes            → rising           {n}
  Falling closes           → falling          {n}
  Above price level        → above_level      {level}
  Below price level        → below_level      {level}
  Volume spike             → volume_spike     {mult, period}
  Higher-TF trend (EMA-D)  → mtf_trend        {period}
  N of M                   → n_of_m           {of, m}

Exit blocks: ATR stop · Fixed stop (pct) · Structure stop (n-bar low) · Target (R) ·
Trailing (ATR) · Breakeven move · Partials · Time exit · Signal exit.
Sizing modes: Fixed risk · Fixed quantity · Fixed capital · Percent of equity · ATR risk.
Risk contract: dailyLossPct · maxTrades · cooldownBars (enforced by the backtester and live runner)."""
import sys, os
sys.path.insert(0, os.path.dirname(__file__))
import indicators as ta

class CompileError(Exception):
    pass

def compile_definition(d):
    """Validate + normalize a definition into a plan the backtester/live runner can execute.
    side: 'long' (default) or 'short' — short flips the entry conditions (ORB down-break,
    EMA cross-under, below-200-DMA) at compile time so evaluation stays one-directional."""
    plan = {'symbol': (d.get('universe') or {}).get('inst') or 'NIFTY',
            'side': (d.get('side') or 'long').lower(),
            'entry': [], 'exits': [], 'sizing': d.get('sizing') or {}, 'risk': d.get('risk') or {},
            'schedule': d.get('schedule') or {}, 'source': d}
    if plan['side'] not in ('long', 'short'):
        raise CompileError("side must be 'long' or 'short' ('both' is not supported — pick one per strategy)")
    conds = d.get('conditions') or []
    if not conds:
        raise CompileError('no entry conditions defined')

    def _compile_rules(rules):
        out, nom = [], None
        for c in rules:
            norm = _norm_cond(c)
            if norm['kind'] == 'n_of_m':
                nom = norm
            else:
                out.append(_flip_for_side(norm, plan['side']))
        return out, nom

    # two-mode regime switch (spec: ADX regime first — trend rules, range rules,
    # dead band between trendMin and rangeMax trades nothing). Configurable.
    reg = d.get('regime') or {}
    if reg.get('enabled'):
        plan['regime'] = {'adxN': int(reg.get('adxN', 14)),
                          'trendMin': float(reg.get('trendMin', 25)),
                          'rangeMax': float(reg.get('rangeMax', 20))}
        if not d.get('trendRules') and not d.get('rangeRules'):
            raise CompileError('regime switch enabled but neither trendRules nor rangeRules defined')
        tr, tr_nom = _compile_rules(d.get('trendRules') or [])
        rr, rr_nom = _compile_rules(d.get('rangeRules') or [])
        plan['trend_entry'], plan['trend_n_of_m'] = tr, tr_nom
        plan['range_entry'], plan['range_n_of_m'] = rr, rr_nom
    plan['minRR'] = float((d.get('risk') or {}).get('minRR', 0) or 0)
    n_of_m = None
    for c in conds:
        norm = _norm_cond(c)
        if norm['kind'] == 'n_of_m':
            n_of_m = norm
        else:
            plan['entry'].append(_flip_for_side(norm, plan['side']))
    plan['n_of_m'] = n_of_m
    for e in d.get('exits') or []:
        plan['exits'].append(_norm_exit(e))
    if not plan['exits']:
        raise CompileError('no exit block — strategy can never close a position')
    return plan

def _flip_for_side(norm, side):
    """compile-time direction flip so short strategies read naturally in the builder"""
    if side != 'short':
        return norm
    if norm['kind'] in ('break', 'donchian_break'):
        norm['dir'] = 'down' if norm.get('dir') != 'down' else 'down'
    elif norm['kind'] in ('ema_cross', 'macd_cross', 'vwap_cross', 'st_flip'):
        norm['dir'] = 'down'
    elif norm['kind'] == 'above_sma':
        norm['kind'] = 'below_sma'
    elif norm['kind'] == 'rising':
        norm['kind'] = 'falling'
    elif norm['kind'] == 'above_level':
        norm['kind'] = 'below_level'
    elif norm['kind'] == 'mtf_trend':
        norm['dir'] = 'below'
    return norm

def _norm_cond(c):
    b = (c.get('b') or '').lower()
    p = c.get('p') or {}
    if 'macd' in b:
        return {'kind': 'macd_cross', 'fast': int(p.get('fast', 12)), 'slow': int(p.get('slow', 26)), 'signal': int(p.get('signal', 9))}
    if 'supertrend' in b:
        return {'kind': 'st_flip', 'period': int(p.get('period', 10)), 'mult': float(p.get('mult', 3))}
    if 'donchian' in b or ('breakout' in b and 'orb' not in b):
        return {'kind': 'donchian_break', 'n': int(p.get('n', 20))}
    if 'breaks level' in b:
        return {'kind': 'break', 'orb_n': int(p.get('orb_n', p.get('n', 3))), 'tf': p.get('tf', 'D')}
    if 'adx' in b:
        return {'kind': 'adx_above', 'period': int(p.get('period', 14)), 'value': float(p.get('value', 20))}
    if 'ema' in b and 'cross' in b:
        return {'kind': 'ema_cross', 'fast': int(p.get('fast', 9)), 'slow': int(p.get('slow', 21))}
    if 'vwap' in b:
        return {'kind': 'vwap_cross'}
    if 'rsi' in b and 'below' in b:
        return {'kind': 'rsi_below', 'period': int(p.get('period', 2)), 'value': float(p.get('value', 10))}
    if 'rsi' in b and ('above' in b or 'over' in b):
        return {'kind': 'rsi_above', 'period': int(p.get('period', 2)), 'value': float(p.get('value', 65))}
    if 'rising' in b:
        return {'kind': 'rising', 'n': int(p.get('n', 3))}
    if 'falling' in b:
        return {'kind': 'falling', 'n': int(p.get('n', 3))}
    if 'above price level' in b:
        return {'kind': 'above_level', 'level': float(p.get('level', 0))}
    if 'below price level' in b:
        return {'kind': 'below_level', 'level': float(p.get('level', 0))}
    if 'volume spike' in b:
        return {'kind': 'volume_spike', 'mult': float(p.get('mult', 2)), 'period': int(p.get('period', 20))}
    if 'higher-tf' in b or 'mtf' in b or 'higher tf' in b:
        return {'kind': 'mtf_trend', 'period': int(p.get('period', 20)), 'dir': 'below' if 'below' in b else 'above'}
    if '200-dma' in b or 'above level' in b or 'trend filter' in b:
        return {'kind': 'above_sma', 'period': int(p.get('period', 200))}
    if 'below level' in b or '200-dma below' in b:
        return {'kind': 'below_sma', 'period': int(p.get('period', 200))}
    if 'n of m' in b:
        return {'kind': 'n_of_m', 'of': int(p.get('of', 2)), 'm': int(p.get('m', 2))}
    if 'price crosses ema' in b or 'price-ema' in b:
        return {'kind': 'price_ema_cross', 'period': int(p.get('period', 21))}
    if 'stochastic' in b:
        return {'kind': 'stoch_range', 'kN': int(p.get('kN', 14)), 'kSmooth': int(p.get('kSmooth', 3)),
                'dSmooth': int(p.get('dSmooth', 3)), 'low': float(p.get('low', 20)), 'high': float(p.get('high', 80))}
    if 'bollinger' in b and ('back inside' in b or 'revers' in b):
        return {'kind': 'bb_revert', 'period': int(p.get('period', 20)), 'k': float(p.get('k', 2))}
    if 'atr expansion' in b or 'atr rising' in b:
        return {'kind': 'atr_rising', 'period': int(p.get('period', 14)), 'n': int(p.get('n', 3))}
    if 'obv' in b:
        return {'kind': 'obv_rising', 'n': int(p.get('n', 3))}
    if 'mfi' in b:
        return {'kind': 'mfi_range', 'period': int(p.get('period', 14)), 'low': float(p.get('low', 20)), 'high': float(p.get('high', 80))}
    if 'pin bar' in b:
        return {'kind': 'pin_bar', 'ratio': float(p.get('ratio', 2)), 'bodyMax': float(p.get('bodyMax', 0.35))}
    if 'doji' in b:
        return {'kind': 'doji', 'bodyMax': float(p.get('bodyMax', 0.1))}
    if 'gap up' in b:
        return {'kind': 'gap', 'dir': 'up', 'pct': float(p.get('pct', 0.5))}
    if 'gap down' in b:
        return {'kind': 'gap', 'dir': 'down', 'pct': float(p.get('pct', 0.5))}
    if 'volatility breakout' in b:
        return {'kind': 'lw_breakout', 'k': float(p.get('k', 0.3))}
    if 'golden cross' in b or 'ema state' in b:
        return {'kind': 'ema_state', 'fast': int(p.get('fast', 50)), 'slow': int(p.get('slow', 200))}
    if 'rising ema' in b or 'above rising ema' in b:
        return {'kind': 'rising_ema_state', 'period': int(p.get('period', 21)), 'n': int(p.get('n', 3))}
    if 'choppiness' in b:
        return {'kind': 'chop_below', 'period': int(p.get('period', 14)), 'value': float(p.get('value', 38.2))}
    if 'vhf' in b:
        return {'kind': 'vhf_above', 'period': int(p.get('period', 28)), 'value': float(p.get('value', 0.25))}
    if 'keltner' in b:
        return {'kind': 'keltner_break', 'period': int(p.get('period', 20)), 'mult': float(p.get('mult', 2))}
    if 'stoch rsi' in b:
        return {'kind': 'stochrsi_range', 'period': int(p.get('period', 14)), 'low': float(p.get('low', 20)), 'high': float(p.get('high', 80))}
    if 'cmf' in b or 'chaikin money flow' in b:
        return {'kind': 'cmf_positive', 'period': int(p.get('period', 20))}
    if 'tema' in b or 'hma' in b or 'wma' in b:
        return {'kind': 'ema_cross', 'fast': int(p.get('fast', 9)), 'slow': int(p.get('slow', 21))}
    raise CompileError('unsupported entry block: ' + (c.get('b') or '?') + ' — see the builder block library for supported forms')

def _norm_exit(e):
    b = (e.get('b') or '').lower()
    p = e.get('p') or {}
    if 'atr stop' in b: return {'kind': 'atr_stop', 'mult': float(p.get('mult', 2)), 'period': int(p.get('period', 14))}
    if 'trailing' in b: return {'kind': 'atr_trail', 'mult': float(p.get('mult', 3)), 'period': int(p.get('period', 14))}
    if 'breakeven' in b: return {'kind': 'breakeven', 'atR': float(p.get('atR', 1))}
    if 'structure stop' in b: return {'kind': 'structure_stop', 'n': int(p.get('n', 5))}
    if 'fixed stop' in b: return {'kind': 'pct_stop', 'pct': float(p.get('pct', 3))}
    if 'target' in b: return {'kind': 'target', 'r': float(p.get('r', 2))}
    if 'partial' in b: return {'kind': 'partial', 'pct': float(p.get('pct', 50)), 'atR': float(p.get('atR', 1))}
    if 'time exit' in b: return {'kind': 'time', 'bars': int(p.get('bars', 10))}
    if 'signal exit' in b: return {'kind': 'signal_exit', 'expr': p.get('expr', 'rsi(2) > 65')}
    if 'chandelier' in b: return {'kind': 'chandelier', 'period': int(p.get('period', 22)), 'mult': float(p.get('mult', 3))}
    if 'parabolic' in b: return {'kind': 'psar_exit', 'step': float(p.get('step', 0.02)), 'max': float(p.get('max', 0.2))}
    if 'percent trailing' in b or 'pct trailing' in b: return {'kind': 'pct_trail', 'pct': float(p.get('pct', 5))}
    raise CompileError('unsupported exit block: ' + (e.get('b') or '?'))

def _rules_pass(rules, nom, bars, i, state):
    results = [_eval_cond(c, bars, i, state) for c in rules]
    if nom:
        of, m = nom['of'], nom['m']
        return len(results) >= m and sum(results) >= min(of, len(results))
    return all(results) if results else False

def regime_state(plan, bars, i, state):
    """Returns 'trend' | 'range' | None for the closed bar i under the regime switch.
    Dead band (rangeMax, trendMin) → None: no new entries there (spec decision table)."""
    reg = plan.get('regime')
    if not reg: return None
    key = ('adx', reg['adxN'])
    if key not in state['ind']: state['ind'][key] = ta.adx(bars, reg['adxN'])
    v = state['ind'][key][i]
    if v is None: return None
    if v >= reg['trendMin']: return 'trend'
    if v <= reg['rangeMax']: return 'range'
    return None

def entry_signal(plan, bars, i, state):
    """Evaluate entry conditions on the CLOSED bar i. Returns True/False.
    state carries indicator arrays (cached), ORB levels and daily aggregation.
    With the regime switch enabled, trend rules trade only in trend mode and
    range rules only in range mode; the dead band never trades."""
    reg = plan.get('regime')
    if reg:
        mode = regime_state(plan, bars, i, state)
        if mode == 'trend':
            return bool(plan['trend_entry']) and _rules_pass(plan['trend_entry'], plan.get('trend_n_of_m'), bars, i, state)
        if mode == 'range':
            return bool(plan['range_entry']) and _rules_pass(plan['range_entry'], plan.get('range_n_of_m'), bars, i, state)
        return False
    results = [_eval_cond(c, bars, i, state) for c in plan['entry']]
    n_of_m = plan.get('n_of_m')
    if n_of_m:
        of, m = n_of_m['of'], n_of_m['m']
        return len(results) >= m and sum(results) >= min(of, len(results))
    return all(results) if results else False

def _daily_closes(bars, state):
    """UTC-day aggregated closes for higher-TF filters (cached)."""
    if 'daily_closes' not in state:
        import datetime
        seq, last = [], None
        for b in bars:
            d = datetime.datetime.fromtimestamp(b['t'] / 1000).date()
            if d != last:
                seq.append({'d': d, 'c': b['c']}); last = d
            else:
                seq[-1]['c'] = b['c']
        state['daily_closes'] = seq
        state['daily_dates'] = [x['d'] for x in seq]
    return state['daily_closes']

def _eval_cond(c, bars, i, state):
    closes = state['closes']
    if i <= 0: return False
    if c['kind'] == 'break':
        # opening-range break on the intraday session: range of first orb_n bars of the day
        orb_n = c['orb_n']
        day_start = state.get('day_start', 0)
        if i - day_start < orb_n + 1: return False
        if state.get('orb') is None or state.get('orb_day') != day_start:
            seg = bars[day_start:day_start + orb_n]
            hi = max(b['h'] for b in seg) if seg else None
            lo = min(b['l'] for b in seg) if seg else None
            state['orb'] = (hi, lo); state['orb_day'] = day_start
        hi, lo = state['orb']
        if hi is None: return False
        if c.get('dir') == 'down':
            return bars[i]['c'] < lo
        return bars[i]['c'] > hi
    if c['kind'] == 'donchian_break':
        n = c['n']
        key = ('donch_up', n); key2 = ('donch_lo', n)
        if key not in state['ind']:
            up, lo = ta.donchian(bars, n)
            state['ind'][key] = up; state['ind'][key2] = lo
        if c.get('dir') == 'down':
            v = state['ind'][key2][i]
            return v is not None and bars[i]['c'] < v
        v = state['ind'][key][i]
        return v is not None and bars[i]['c'] > v
    if c['kind'] == 'adx_above':
        key = ('adx', c['period'])
        if key not in state['ind']: state['ind'][key] = ta.adx(bars, c['period'])
        v = state['ind'][key][i]
        return v is not None and v > c['value']
    if c['kind'] == 'st_flip':
        key = ('st', c['period'], c['mult'])
        if key not in state['ind']: state['ind'][key] = ta.supertrend(bars, c['period'], c['mult'])
        s0, s1 = state['ind'][key][i - 1], state['ind'][key][i]
        if s0 is None or s1 is None: return False
        if c.get('dir') == 'down':
            return s0 == 1 and s1 == -1
        return s0 == -1 and s1 == 1
    if c['kind'] == 'macd_cross':
        kf, ks, ksig = ('ema', c['fast']), ('ema', c['slow']), None
        key = ('macd', c['fast'], c['slow'], c['signal'])
        if key not in state['ind']:
            line, sig, hist = ta.macd(closes, c['fast'], c['slow'], c['signal'])
            state['ind'][key] = (line, sig)
        line, sig = state['ind'][key]
        l0, l1 = line[i - 1], line[i]
        g0, g1 = sig[i - 1], sig[i]
        if None in (l0, l1, g0, g1): return False
        if c.get('dir') == 'down':
            return l0 >= g0 and l1 < g1
        return l0 <= g0 and l1 > g1
    if c['kind'] == 'ema_cross':
        kf, ks = ('ema', c['fast']), ('ema', c['slow'])
        if kf not in state['ind']: state['ind'][kf] = ta.ema(closes, c['fast'])
        if ks not in state['ind']: state['ind'][ks] = ta.ema(closes, c['slow'])
        f0, f1 = state['ind'][kf][i - 1], state['ind'][kf][i]
        s0, s1 = state['ind'][ks][i - 1], state['ind'][ks][i]
        if None in (f0, f1, s0, s1): return False
        if c.get('dir') == 'down':
            return f0 >= s0 and f1 < s1
        return f0 <= s0 and f1 > s1
    if c['kind'] == 'vwap_cross':
        key = 'vwap_session'
        if key not in state['ind']: state['ind'][key] = ta.vwap_session(bars)
        v0, v1 = state['ind'][key][i - 1], state['ind'][key][i]
        p0, p1 = closes[i - 1], closes[i]
        if any(x is None for x in (v0, v1)): return False
        if c.get('dir') == 'down':
            return p0 >= v0 and p1 < v1
        return p0 <= v0 and p1 > v1
    if c['kind'] == 'rising':
        n = c['n']
        return i >= n and all(closes[i - k] > closes[i - k - 1] for k in range(n))
    if c['kind'] == 'falling':
        n = c['n']
        return i >= n and all(closes[i - k] < closes[i - k - 1] for k in range(n))
    if c['kind'] == 'above_level':
        return c['level'] > 0 and closes[i] > c['level']
    if c['kind'] == 'below_level':
        return c['level'] > 0 and closes[i] < c['level']
    if c['kind'] == 'volume_spike':
        vols = state.get('volumes')
        if vols is None:
            vols = [(b.get('v') or 0) for b in bars]
            state['volumes'] = vols
        key = ('sma', 'vol', c['period'])
        if key not in state['ind']: state['ind'][key] = ta.sma(vols, c['period'])
        v = state['ind'][key][i]
        return v is not None and v > 0 and vols[i] > c['mult'] * v
    if c['kind'] == 'mtf_trend':
        dc = _daily_closes(bars, state)
        key = ('ema_daily', c['period'])
        if key not in state['ind']:
            state['ind'][key] = ta.ema([x['c'] for x in dc], c['period'])
        import datetime
        d = datetime.datetime.fromtimestamp(bars[i]['t'] / 1000).date()
        idx = state['daily_dates'].index(d)
        v = state['ind'][key][idx]
        if v is None: return False
        if c.get('dir') == 'below':
            return closes[i] < v
        return closes[i] > v
    if c['kind'] == 'price_ema_cross':
        key = ('ema', c['period'])
        if key not in state['ind']: state['ind'][key] = ta.ema(closes, c['period'])
        e0, e1 = state['ind'][key][i - 1], state['ind'][key][i]
        p0, p1 = closes[i - 1], closes[i]
        if None in (e0, e1): return False
        if c.get('dir') == 'down':
            return p0 >= e0 and p1 < e1
        return p0 <= e0 and p1 > e1
    if c['kind'] == 'stoch_range':
        key = ('stoch', c['kN'], c['kSmooth'], c['dSmooth'])
        if key not in state['ind']: state['ind'][key] = ta.stoch(bars, c['kN'], c['kSmooth'], c['dSmooth'])
        k0, k1 = state['ind'][key][0][i - 1], state['ind'][key][0][i]
        if None in (k0, k1): return False
        if c.get('dir') == 'down':
            return k0 >= c['high'] and k1 < c['high']   # leaving the overbought zone downward
        return k0 <= c['low'] and k1 > c['low']         # leaving the oversold zone upward
    if c['kind'] == 'stochrsi_range':
        key = ('stochrsi', c['period'])
        if key not in state['ind']: state['ind'][key] = ta.stoch_rsi(closes, c['period'], c['period'])
        v0, v1 = state['ind'][key][i - 1], state['ind'][key][i]
        if None in (v0, v1): return False
        if c.get('dir') == 'down':
            return v0 >= c['high'] and v1 < c['high']
        return v0 <= c['low'] and v1 > c['low']
    if c['kind'] == 'bb_revert':
        key = ('bb', c['period'], c['k'])
        if key not in state['ind']: state['ind'][key] = ta.bollinger(closes, c['period'], c['k'])
        u1, m1, l1 = state['ind'][key][i]
        u0, m0, l0 = state['ind'][key][i - 1]
        if None in (u0, l0, u1, l1): return False
        was_out_up, was_out_dn = closes[i - 1] > u0, closes[i - 1] < l0
        if c.get('dir') == 'down':
            return was_out_dn and closes[i] >= l1       # back inside the lower band
        return was_out_up and closes[i] <= u1           # back inside the upper band
    if c['kind'] == 'atr_rising':
        key = ('atr', c['period'])
        if key not in state['ind']: state['ind'][key] = ta.atr(bars, c['period'])
        a = state['ind'][key]
        n = c['n']
        vals = [a[i - k2] for k2 in range(n + 1)]
        return not any(v is None for v in vals) and all(vals[k2] > vals[k2 + 1] for k2 in range(n))
    if c['kind'] == 'obv_rising':
        key = 'obv'
        if key not in state['ind']: state['ind'][key] = ta.obv(bars)
        n = c['n']
        o = state['ind'][key]
        return i >= n and all(o[i - k2] > o[i - k2 - 1] for k2 in range(n))
    if c['kind'] == 'mfi_range':
        key = ('mfi', c['period'])
        if key not in state['ind']: state['ind'][key] = ta.mfi(bars, c['period'])
        v0, v1 = state['ind'][key][i - 1], state['ind'][key][i]
        if None in (v0, v1): return False
        if c.get('dir') == 'down':
            return v0 >= c['high'] and v1 < c['high']
        return v0 <= c['low'] and v1 > c['low']
    if c['kind'] == 'pin_bar':
        b = bars[i]
        body = abs(b['c'] - b['o'])
        lower_tail = min(b['c'], b['o']) - b['l']
        upper_tail = b['h'] - max(b['c'], b['o'])
        rng = b['h'] - b['l']
        if rng <= 0: return False
        bull = lower_tail >= c['ratio'] * max(body, rng * 0.02) and lower_tail > upper_tail * 2
        bear = upper_tail >= c['ratio'] * max(body, rng * 0.02) and upper_tail > lower_tail * 2
        if c.get('dir') == 'down': return bear
        return bull
    if c['kind'] == 'doji':
        b = bars[i]
        rng = b['h'] - b['l']
        return rng > 0 and abs(b['c'] - b['o']) <= c['bodyMax'] * rng
    if c['kind'] == 'gap':
        b, prev = bars[i], bars[i - 1]
        pct = abs(b['o'] - prev['c']) / prev['c'] * 100 if prev['c'] else 0
        if c['dir'] == 'up': return b['o'] > prev['c'] and pct >= c['pct']
        return b['o'] < prev['c'] and pct >= c['pct']
    if c['kind'] == 'lw_breakout':
        # Larry Williams volatility breakout: today's range trigger = open + k x prior-day range
        prev_day_hi = state.get('lw_hi'); prev_day_lo = state.get('lw_lo'); prev_day_idx = state.get('lw_i', -1)
        import datetime as _dt
        d = _dt.datetime.fromtimestamp(bars[i]['t'] / 1000).date()
        if prev_day_idx != d:
            # previous session's bars (any bar with a UTC date < d)
            seg = [x for x in bars[max(0, i - 400):i] if _dt.datetime.fromtimestamp(x['t'] / 1000).date() != d]
            seg = [x for x in seg if _dt.datetime.fromtimestamp(x['t'] / 1000).date() == _dt.datetime.fromtimestamp(bars[i - 1]['t'] / 1000).date()] if seg else []
            if seg:
                state['lw_hi'] = max(x['h'] for x in seg); state['lw_lo'] = min(x['l'] for x in seg)
                state['lw_prev_day'] = True
            else:
                state['lw_prev_day'] = False
            state['lw_i'] = d
        if not state.get('lw_prev_day'): return False
        if c.get('dir') == 'down':
            return bars[i]['c'] < b['o'] - c['k'] * (state['lw_hi'] - state['lw_lo'])
        return bars[i]['c'] > b['o'] + c['k'] * (state['lw_hi'] - state['lw_lo'])
    if c['kind'] == 'ema_state':
        kf, ks = ('ema', c['fast']), ('ema', c['slow'])
        if kf not in state['ind']: state['ind'][kf] = ta.ema(closes, c['fast'])
        if ks not in state['ind']: state['ind'][ks] = ta.ema(closes, c['slow'])
        f, sl = state['ind'][kf][i], state['ind'][ks][i]
        if None in (f, sl): return False
        if c.get('dir') == 'down': return f < sl
        return f > sl
    if c['kind'] == 'rising_ema_state':
        key = ('ema', c['period'])
        if key not in state['ind']: state['ind'][key] = ta.ema(closes, c['period'])
        e = state['ind'][key]
        n = c['n']
        rising = not any(e[i - k2] is None for k2 in range(n + 1)) and all(e[i - k2] > e[i - k2 - 1] for k2 in range(n))
        if c.get('dir') == 'down': return rising and closes[i] < e[i]
        return rising and closes[i] > e[i]
    if c['kind'] == 'chop_below':
        key = ('chop', c['period'])
        if key not in state['ind']: state['ind'][key] = ta.choppiness(bars, c['period'])
        v = state['ind'][key][i]
        return v is not None and v < c['value']
    if c['kind'] == 'vhf_above':
        key = ('vhf', c['period'])
        if key not in state['ind']: state['ind'][key] = ta.vhf(closes, c['period'])
        v = state['ind'][key][i]
        return v is not None and v > c['value']
    if c['kind'] == 'keltner_break':
        key = ('kelt', c['period'], c['mult'])
        if key not in state['ind']: state['ind'][key] = ta.keltner(bars, c['period'], c['mult'])
        u1, l1 = state['ind'][key][0][i], state['ind'][key][2][i]
        if None in (u1, l1): return False
        if c.get('dir') == 'down': return closes[i] < l1
        return closes[i] > u1
    if c['kind'] == 'cmf_positive':
        key = ('cmf', c['period'])
        if key not in state['ind']: state['ind'][key] = ta.cmf(bars, c['period'])
        v = state['ind'][key][i]
        if v is None: return False
        return v > 0 if c.get('dir') != 'down' else v < 0
    if c['kind'] == 'rsi_below':
        key = ('rsi', c['period'])
        if key not in state['ind']: state['ind'][key] = ta.rsi(closes, c['period'])
        v = state['ind'][key][i]
        return v is not None and v < c['value']
    if c['kind'] == 'rsi_above':
        key = ('rsi', c['period'])
        if key not in state['ind']: state['ind'][key] = ta.rsi(closes, c['period'])
        v = state['ind'][key][i]
        return v is not None and v > c['value']
    if c['kind'] == 'above_sma':
        key = ('sma', c['period'])
        if key not in state['ind']: state['ind'][key] = ta.sma(closes, c['period'])
        v = state['ind'][key][i]
        return v is not None and closes[i] > v
    if c['kind'] == 'below_sma':      # short side of the 200-DMA trend filter
        key = ('sma', c['period'])
        if key not in state['ind']: state['ind'][key] = ta.sma(closes, c['period'])
        v = state['ind'][key][i]
        return v is not None and closes[i] < v
    return False

def signal_exit(plan, bars, i, state):
    """Signal-based exits (RSI(2) > 65 etc.) evaluated on the closed bar.
    Supports '>' (long exits) and '<' (short exits) forms."""
    for e in plan['exits']:
        if e['kind'] == 'signal_exit':
            expr = (e['expr'] or '').lower()
            import re
            m = re.match(r'rsi\((\d+)\)\s*([<>])\s*([\d.]+)', expr)
            if m:
                key = ('rsi', int(m.group(1)))
                if key not in state['ind']: state['ind'][key] = ta.rsi(state['closes'], int(m.group(1)))
                v = state['ind'][key][i]
                if v is None: continue
                if m.group(2) == '>' and v > float(m.group(3)): return True
                if m.group(2) == '<' and v < float(m.group(3)): return True
    return False
