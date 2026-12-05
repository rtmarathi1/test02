"""Live evaluation + replay signal stream — the same closed-bar logic the backtester uses,
packaged as functions so serve.py stays thin and tests can exercise them directly."""
import datetime
from . import indicators as ta
from .strategy import compile_definition, _eval_cond, entry_signal, signal_exit

def _ist_day(ms):
    return (datetime.datetime.utcfromtimestamp(ms / 1000) + datetime.timedelta(hours=5, minutes=30)).strftime('%Y-%m-%d')

def evaluate_last(bars, definition):
    """Evaluate the entry plan on the LAST CLOSED bar — full parity with the backtester:
    the SIGNAL comes from entry_signal() so the two-mode regime switch (trend/range rules
    with a dead band), N-of-M and every v3 condition behave identically live.
    day_start is recomputed for the current IST session so ORB state never mixes days.
    Also returns the dynamic-stop values (ATR trail / Chandelier / Parabolic SAR) and a
    reward:risk gate verdict so the live runner manages positions with the same numbers
    the backtester used."""
    plan = compile_definition(definition)
    day_start = 0
    if bars:
        last_day = _ist_day(bars[-1]['t'])
        for j, bb in enumerate(bars):
            if _ist_day(bb['t']) == last_day:
                day_start = j
                break
    state = {'closes': [b['c'] for b in bars], 'ind': {}, 'day_start': day_start, 'orb': None, 'orb_day': -1}
    i = len(bars) - 1
    if i < 1:
        raise ValueError('not enough bars')
    # authoritative decision — identical code path to run_backtest
    signal = entry_signal(plan, bars, i, state)
    # regime mode for the journal + SEBI audit trail
    from .strategy import regime_state
    regime = regime_state(plan, bars, i, state) or ('all-conditions' if not plan.get('regime') else 'dead-band')
    # per-condition breakdown for the UI (evaluate the rules that were actually active)
    values, results = {}, []
    active = plan['entry']
    if plan.get('regime'):
        active = plan['trend_entry'] if regime == 'trend' else plan['range_entry'] if regime == 'range' else []
    for c in active:
        ok = _eval_cond(c, bars, i, state)
        results.append(ok)
        values[c['kind']] = {'pass': ok, 'params': c}
    atr14 = ta.atr(bars, 14)[i]
    # dynamic stops for the live runner (same indicator code as the backtester)
    stops = {'atr': atr14, 'atr_trail': None, 'chandelier_long': None, 'chandelier_short': None, 'psar': None}
    trail = next((e for e in plan['exits'] if e['kind'] == 'atr_trail'), None)
    if trail and atr14:
        stops['atr_trail'] = bars[i]['c'] - trail.get('mult', 3) * atr14
    chand = next((e for e in plan['exits'] if e['kind'] == 'chandelier'), None)
    if chand:
        L, S = ta.chandelier(bars, chand.get('period', 22), chand.get('mult', 3))
        stops['chandelier_long'], stops['chandelier_short'] = L[i], S[i]
    psar_e = next((e for e in plan['exits'] if e['kind'] == 'psar_exit'), None)
    if psar_e:
        stops['psar'] = ta.psar(bars, psar_e.get('step', 0.02), psar_e.get('max', 0.2))[i]
    stops['atr_stop_mult'] = (next((e for e in plan['exits'] if e['kind'] == 'stop_atr'), None) or {}).get('mult', 2)
    # reward:risk gate — same rule the backtester enforces before entries
    min_rr = float(plan.get('minRR', 0) or 0)
    rr_ok, rr_value = True, None
    if min_rr > 0 and signal and atr14:
        tgt = next((e for e in plan['exits'] if e['kind'] == 'target'), None)
        stop_m = next((e for e in plan['exits'] if e['kind'] == 'stop_atr'), None)
        if tgt and stop_m:
            risk = (stop_m.get('mult', 2)) * atr14
            reward = tgt.get('r', 2) * atr14
            rr_value = round(reward / max(1e-9, risk), 2)
            rr_ok = rr_value >= min_rr
            if not rr_ok:
                signal = False
    bar_time = datetime.datetime.utcfromtimestamp(bars[i]['t'] / 1000).strftime('%Y-%m-%d %H:%M')
    return {'signal': bool(signal), 'side': plan.get('side', 'long'),
            'regime': regime, 'conditions': results, 'values': values,
            'rr_ok': rr_ok, 'rr': rr_value, 'min_rr': min_rr,
            'stops': {k: (round(v, 2) if isinstance(v, float) else v) for k, v in stops.items()},
            'atr': atr14, 'bar_time': bar_time,
            'why': (plan.get('side', 'long') + ' entry plan evaluated on closed bar ' + bar_time +
                    (' · regime=' + regime if regime != 'all-conditions' else ''))}

def replay_signals(bars, definition):
    """Every CLOSED bar that fires the entry plan (and signal-exit bars) — the stream behind
    the chart's replay slider. No look-ahead: signal on bar i means execution at i+1 open."""
    plan = compile_definition(definition)
    state = {'closes': [b['c'] for b in bars], 'ind': {}, 'day_start': 0, 'orb': None, 'orb_day': -1}
    daily_start = 0
    signals = []
    for i in range(1, len(bars)):
        b = bars[i]
        if b['t'] - bars[daily_start]['t'] >= 86400000:
            daily_start = i
            state['day_start'] = i
            state['orb'] = None
        sig = entry_signal(plan, bars, i, state)
        ex = signal_exit(plan, bars, i, state)
        if sig or ex:
            signals.append({'t': b['t'], 'i': i, 'kind': 'entry' if sig else 'exit',
                            'side': plan.get('side', 'long'), 'c': b['c']})
    return signals
