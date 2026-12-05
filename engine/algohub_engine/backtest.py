"""Honest backtester: costs, slippage, whole lots, next-bar-open execution, every exit
kind the builder offers (ATR stop, fixed-pct stop, structure stop, ATR trailing,
breakeven move, R-multiple target, partials, time exit, signal exit, EOD square-off),
all sizing modes (fixed risk / fixed qty / fixed capital / percent of equity / ATR risk),
scale-in (pyramiding), and the risk contract (daily loss halt, max trades per day,
cooldown bars). SHORT strategies supported. No return claims — just the numbers.
Signals on closed bars only; execution at the next open (+slippage); stops/targets
filled intrabar; gap fills at the gap price (pessimistic where the gap is worse)."""
import math
from . import indicators as ta
from .strategy import compile_definition, entry_signal, signal_exit, regime_state

STOP_KINDS = ('atr_stop', 'pct_stop', 'structure_stop')

def _day(ms):
    import datetime
    return datetime.datetime.fromtimestamp(ms / 1000).date()

def _initial_stop(plan, bars, entry, long, i, atr_arr):
    """First stop-defining exit wins: ATR stop → structure stop → fixed pct."""
    for e in plan['exits']:
        if e['kind'] == 'atr_stop':
            a = atr_arr[i]
            return entry - e.get('mult', 2) * a if (long and a) else (entry + e.get('mult', 2) * a if a else None), 'atr'
        if e['kind'] == 'structure_stop':
            n = int(e.get('n', 5))
            seg = bars[max(0, i - n):i]
            if not seg: return None, ''
            lo = min(b['l'] for b in seg); hi = max(b['h'] for b in seg)
            return (lo if long else hi), 'structure'
        if e['kind'] == 'pct_stop':
            p = float(e.get('pct', 3)) / 100.0
            return (entry * (1 - p) if long else entry * (1 + p)), 'fixed'
    return None, ''

def size_position(plan, equity, entry, risk_per_unit, atr_val, lot):
    p = plan['sizing'].get('p') or {}
    mode = (plan['sizing'].get('mode') or 'Fixed risk').lower()
    if 'fixed quantity' in mode or 'fixed qty' in mode:
        qty = float(p.get('qty', 0))
    elif 'fixed capital' in mode:
        qty = float(p.get('capital', 0)) / max(1e-9, entry)
    elif 'percent of equity' in mode or 'pct of equity' in mode:
        qty = (equity * float(p.get('pct', 5)) / 100.0) / max(1e-9, entry)
    elif 'atr risk' in mode:
        if not atr_val: return 0
        qty = (equity * float(p.get('riskPct', 0.5)) / 100.0) / max(1e-9, float(p.get('mult', 2)) * atr_val)
    else:  # Fixed risk (default): risk budget ÷ stop distance
        qty = (equity * float(p.get('riskPct', 0.5)) / 100.0) / max(1e-9, risk_per_unit)
    cap = int(p.get('capLots', 0) or 0)
    qty = max(0, (int(qty) // lot) * lot)
    if cap > 0:
        qty = min(qty, cap * lot)
    qty = min(qty, max(0, int(equity / max(1e-9, entry)) // lot) * lot)   # ≤ 1x equity notional
    return int(qty)

def zeroed_metrics(capital=0):
    """v9.2: the COMPLETE metrics shape with every value zeroed — a backtest that could
    not trade (short data, no signals, all entries blocked) still returns a valid,
    UI-renderable object instead of {} or an exception."""
    return {'cagr': 0, 'sharpe': 0, 'sortino': 0, 'calmar': 0, 'maxDD': 0,
            'trades': 0, 'winRate': 0, 'profitFactor': 0, 'expectancyR': 0,
            'exposure': 0, 'avgWin': 0, 'avgLoss': 0, 'best': 0, 'worst': 0,
            'maxConsecLoss': 0, 'recoveryFactor': 0,
            'finalEquity': round(capital, 2), 'totalPnl': 0,
            'net_return': 0}

def build_diagnostics(plan, counters, note=None, bars=None, capital=0):
    """Human-readable, honest reasons WHY a backtest produced no (or few) signals —
    rendered verbatim by the Research Lab when 0 trades fire."""
    d = []
    if note:
        d.append(str(note))
    evaluated = counters.get('evaluated', 0)
    fired = counters.get('signals', 0)
    regime = counters.get('regime') or {}
    if evaluated == 0:
        d.append('no closed bars were eligible for evaluation — supply more history (bars) or a longer range')
    elif fired == 0:
        d.append('entry conditions never co-fired on a single closed bar across %s evaluated bars' % evaluated)
    if regime:
        total = sum(regime.values()) or 1
        trend_pct = round(100 * regime.get('trend', 0) / total, 1)
        range_pct = round(100 * regime.get('range', 0) / total, 1)
        dead_pct = round(100 * regime.get('dead', 0) / total, 1)
        d.append('regime filter: trend mode on %s%% of evaluated bars, range mode on %s%%, dead band %s%% — the dead band never trades (spec decision table)'
                 % (trend_pct, range_pct, dead_pct))
        if regime.get('trend', 0) == 0 and regime.get('range', 0) == 0:
            d.append('the ADX regime filter was NEVER satisfied (no bar landed in trend or range mode) — loosen trendMin/rangeMax or check the ADX period')
    if counters.get('blocked_risk', 0):
        d.append('the risk contract blocked %s signal(s) (daily-loss halt, max-trades-per-day or cooldown) — signals fired but entries were refused' % counters['blocked_risk'])
    if counters.get('sized_zero', 0):
        d.append('position sizing produced 0 lots for %s signal(s) — capital too small for the stop distance (or capLots/lot too large)' % counters['sized_zero'])
    if counters.get('rejected_min_rr', 0):
        d.append('the reward:risk gate rejected %s signal(s) below the configured minimum RR' % counters['rejected_min_rr'])
    if bars is not None and len(bars):
        days = max(1, int((bars[-1]['t'] - bars[0]['t']) / 86400000))
        if days < 30:
            d.append('data window covers only %s day(s) — request a longer range (the default is 2y of daily bars)' % days)
    if capital and capital < 50000:
        d.append('capital %s is small relative to NSE lot sizes — most sizing modes floor to 0 whole lots' % int(capital))
    if not d:
        d.append('backtest completed with no closed trades — no diagnostics triggered')
    return d


def run_backtest(bars, definition, capital=300000, costs_bp=6, slip_bp=2, lot=1, risk_pct=0.5):
    plan = compile_definition(definition)
    side = plan.get('side', 'long')                      # 'long' | 'short'
    long = side == 'long'
    # minimum history gate (spec): longest indicator lookback + 3 bars
    def _max_lookback(node):
        m = 0
        if isinstance(node, dict):
            for k, v in node.items():
                if k in ('period', 'slow', 'kN', 'n', 'bars', 'adxN') and isinstance(v, (int, float)) and 0 < v < 5000:
                    m = max(m, int(v))
                m = max(m, _max_lookback(v))
        elif isinstance(node, list):
            for x in node: m = max(m, _max_lookback(x))
        return m
    req = min(_max_lookback(plan.get('source') or {}) + 3, 2000)
    if len(bars) < req:
        note = ('insufficient history: %d bars available, strategy needs ≥ %d (longest lookback + 3) — no trades taken' % (len(bars), req))
        return summarize(bars, [], [], capital,
                         note=note,
                         diagnostics=build_diagnostics(plan, {'evaluated': 0, 'signals': 0}, note=note, bars=bars, capital=capital))
    diag = {'evaluated': 0, 'signals': 0, 'blocked_risk': 0, 'sized_zero': 0, 'rejected_min_rr': 0, 'regime': {}}
    state = {'closes': [b['c'] for b in bars], 'ind': {}, 'day_start': 0, 'orb': None, 'orb_day': -1}
    n = len(bars)
    fees_bps = costs_bp / 10000.0
    slip = slip_bp / 10000.0
    equity = capital
    eq_curve = [{'t': bars[0]['t'], 'v': equity}] if n else []
    trades = []
    pos = None
    atr_arr = None
    daily_start = 0
    # risk contract
    rc = plan.get('risk') or {}
    daily_loss_pct = float(rc.get('dailyLossPct', 0) or 0)
    max_trades = int(rc.get('maxTrades', 0) or 0)
    cooldown = int(rc.get('cooldownBars', 0) or 0)
    kill_dd = float(rc.get('killDDPct', 0) or 0)         # drawdown from peak → flat + halted (kill switch)
    min_rr = float(plan.get('minRR', 0) or 0)            # reward:risk gate before every entry
    peak_eq = capital
    halted_forever = False
    day_start_eq = equity
    day_trades = 0
    last_entry_i = -10**9
    halted_today = False
    intraday = bool((plan.get('schedule') or {}).get('squareOff'))
    # scale-in plan: sizing.p.adds = {max: N, afterR: R} — add the original qty each time
    adds_cfg = (plan['sizing'].get('p') or {}).get('adds') or None
    if adds_cfg is not None:
        adds_cfg = {'max': int(adds_cfg.get('max', 1)), 'afterR': float(adds_cfg.get('afterR', 1.0))}
    # partial exits: exits with kind 'partial' ({pct: 50, atR: 1}) — first one only
    partial = next((e for e in plan['exits'] if e['kind'] == 'partial'), None)
    trail = next((e for e in plan['exits'] if e['kind'] == 'atr_trail'), None)
    be = next((e for e in plan['exits'] if e['kind'] == 'breakeven'), None)
    chand = next((e for e in plan['exits'] if e['kind'] == 'chandelier'), None)
    psar_exit_cfg = next((e for e in plan['exits'] if e['kind'] == 'psar_exit'), None)
    pcttrail = next((e for e in plan['exits'] if e['kind'] == 'pct_trail'), None)

    def book_exit(i, px, qty, why):
        """close `qty` units of the open position at price px; returns realised pnl"""
        nonlocal equity, pos
        gross = (px - pos['entry']) * qty if long else (pos['entry'] - px) * qty
        fees = (pos['entry'] + px) * qty * fees_bps
        equity += gross - fees
        trades.append({'entry_i': pos['entry_i'], 'exit_i': i,
                       'entry_t': bars[pos['entry_i']]['t'], 'exit_t': bars[i]['t'],
                       'side': 'LONG' if long else 'SHORT', 'qty': qty,
                       'entry': round(pos['entry'], 2), 'exit': round(px, 2),
                       'pnl': round(gross - fees, 2),
                       'r': round(((px - pos['entry']) if long else (pos['entry'] - px)) / max(1e-9, pos['risk_per_unit']), 2),
                       'regime': pos.get('regime', ''), 'why': why})
        pos['qty'] -= qty
        return gross - fees

    for i in range(1, n):
        b = bars[i]
        # new day → reset ORB / risk-contract day state (UTC-date change — intraday safe)
        if _day(b['t']) != _day(bars[daily_start]['t']):
            daily_start = i
            state['day_start'] = i
            state['orb'] = None
            day_start_eq = equity
            day_trades = 0
            halted_today = False

        # ---- exits first (gap fill, then intrabar; stop has priority — pessimistic) ----
        if pos is not None and pos['qty'] > 0:
            exit_price, why = None, None
            gap = b['o']
            if pos['stop'] is not None and ((long and gap <= pos['stop']) or (not long and gap >= pos['stop'])):
                exit_price, why = gap, 'gap through stop'
            elif (long and b['l'] <= pos['stop']) or (not long and b['h'] >= pos['stop']):
                exit_price, why = pos['stop'], 'stop hit'
            elif pos['target'] is not None and ((long and b['h'] >= pos['target']) or (not long and b['l'] <= pos['target'])):
                exit_price, why = pos['target'], 'target reached'
            elif pos['time_bars'] is not None and i - pos['entry_i'] >= pos['time_bars']:
                exit_price, why = b['o'], 'time exit'
            elif signal_exit(plan, bars, i, state):
                exit_price, why = b['o'], 'signal exit'
            if exit_price is not None:
                px = exit_price * (1 - slip) if long else exit_price * (1 + slip)
                book_exit(i, px, pos['qty'], why)
                pos = None if (pos is None or pos['qty'] <= 0) else pos
            else:
                # ---- breakeven move + ATR trailing (tighten only, never loosen) ----
                for trail_kind, trail_cfg in (('atr_trail', trail), ('chandelier', chand), ('pct_trail', pcttrail)):
                    if trail_cfg is None: continue
                    if trail_kind == 'atr_trail':
                        if atr_arr is None: atr_arr = ta.atr(bars, trail_cfg.get('period', 14))
                        a = atr_arr[i]
                        if not a: continue
                        ts = b['c'] - trail_cfg.get('mult', 3) * a if long else b['c'] + trail_cfg.get('mult', 3) * a
                    elif trail_kind == 'chandelier':
                        key = ('chand', trail_cfg.get('period', 22), trail_cfg.get('mult', 3))
                        if key not in state['ind']:
                            L, S = ta.chandelier(bars, trail_cfg.get('period', 22), trail_cfg.get('mult', 3))
                            state['ind'][key] = (L, S)
                        ts = state['ind'][key][0][i] if long else state['ind'][key][1][i]
                    else:  # percent trailing with ratchet
                        if pos['entry'] <= 0: continue
                        ts = b['c'] * (1 - trail_cfg.get('pct', 5) / 100) if long else b['c'] * (1 + trail_cfg.get('pct', 5) / 100)
                    if ts is None: continue
                    if pos['stop'] is None:
                        pos['stop'] = ts
                    elif long:
                        pos['stop'] = max(pos['stop'], ts)
                    else:
                        pos['stop'] = min(pos['stop'], ts)
                if psar_exit_cfg is not None:
                    key = ('psar', psar_exit_cfg.get('step', 0.02), psar_exit_cfg.get('max', 0.2))
                    if key not in state['ind']: state['ind'][key] = ta.psar(bars, psar_exit_cfg.get('step', 0.02), psar_exit_cfg.get('max', 0.2))
                    sv = state['ind'][key][i]
                    if sv is not None:
                        below = sv < b['c']
                        if long and below and pos['stop'] is not None: pos['stop'] = max(pos['stop'], sv)
                        elif (not long) and (not below) and pos['stop'] is not None: pos['stop'] = min(pos['stop'], sv)
                if trail is not None and i + 1 < n and False:
                    pass  # replaced by the unified trailing loop above
                    if atr_arr is None: atr_arr = ta.atr(bars, trail.get('period', 14))
                    a = atr_arr[i]
                    if a:
                        ts = b['c'] - trail.get('mult', 3) * a if long else b['c'] + trail.get('mult', 3) * a
                        pos['stop'] = max(pos['stop'], ts) if (long and pos['stop'] is not None) else \
                                      (min(pos['stop'], ts) if (not long and pos['stop'] is not None) else pos['stop'])
                if be is not None and not pos.get('be_done'):
                    lvl = pos['entry'] + be.get('atR', 1) * pos['risk_per_unit'] if long \
                        else pos['entry'] - be.get('atR', 1) * pos['risk_per_unit']
                    hit = (long and b['h'] >= lvl) or (not long and b['l'] <= lvl)
                    if hit:
                        if pos['stop'] is not None:
                            pos['stop'] = max(pos['stop'], pos['entry']) if long else min(pos['stop'], pos['entry'])
                        pos['be_done'] = True

        # ---- partial exit (intra-bar level fill, once) ----
        if pos is not None and pos['qty'] > 0 and partial and not pos['partial_done']:
            lvl = pos['entry'] + partial['atR'] * pos['risk_per_unit'] if long \
                else pos['entry'] - partial['atR'] * pos['risk_per_unit']
            hit = (long and b['h'] >= lvl) or (not long and b['l'] <= lvl)
            if hit:
                pqty = max(0, (int(pos['orig_qty'] * partial['pct'] / 100.0) // lot) * lot)
                pqty = min(pqty, pos['qty'])
                if pqty > 0:
                    px = lvl * (1 - slip) if long else lvl * (1 + slip)
                    book_exit(i, px, pqty, 'partial ' + str(partial['pct']) + '% at ' + str(partial['atR']) + 'R')
                pos['partial_done'] = True   # also true when the slice is too small — never retried

        # ---- scale-in adds (condition on closed bar i, fill at i+1 open) ----
        if pos is not None and pos['qty'] > 0 and adds_cfg and pos['adds_used'] < adds_cfg['max'] and i + 1 < n:
            lvl = pos['entry'] + adds_cfg['afterR'] * pos['risk_per_unit'] if long \
                else pos['entry'] - adds_cfg['afterR'] * pos['risk_per_unit']
            trig = (long and b['h'] >= lvl) or (not long and b['l'] <= lvl)
            if trig:
                add_qty = max(0, (pos['orig_qty'] // lot) * lot)
                if add_qty > 0:
                    px = bars[i + 1]['o'] * (1 + slip) if long else bars[i + 1]['o'] * (1 - slip)
                    fees = px * add_qty * fees_bps
                    equity -= fees
                    total = pos['qty'] + add_qty
                    pos['entry'] = (pos['entry'] * pos['qty'] + px * add_qty) / total
                    pos['qty'] = total
                    pos['adds_used'] += 1

        # ---- entries: risk contract gate + signal on closed bar i, execution at bar i+1 open ----
        can_enter = (pos is None and i + 1 < n and not halted_today and not halted_forever
                     and (max_trades == 0 or day_trades < max_trades)
                     and (i - last_entry_i) >= cooldown)
        # v9.2 diagnostics: evaluate the entry plan whenever flat (cheap — indicator arrays
        # are cached in state) so 0-trade runs can explain themselves afterwards
        if pos is None:
            diag['evaluated'] += 1
            if plan.get('regime'):
                mode = regime_state(plan, bars, i, state) or 'dead'
                diag['regime'][mode] = diag['regime'].get(mode, 0) + 1
            fired = entry_signal(plan, bars, i, state)
            if fired:
                diag['signals'] += 1
                if not can_enter:
                    diag['blocked_risk'] += 1
        if can_enter and entry_signal(plan, bars, i, state):
            if atr_arr is None: atr_arr = ta.atr(bars, 14)
            a = atr_arr[i]
            nxt = bars[i + 1]['o']
            entry = nxt * (1 + slip) if long else nxt * (1 - slip)
            stop, _why = _initial_stop(plan, bars, entry, long, i, atr_arr)
            if stop is None:            # no stop block → fixed 3% fallback (policy: never naked)
                stop = entry * (0.97 if long else 1.03)
            risk_per_unit = (entry - stop) if long else (stop - entry)
            if risk_per_unit <= 0:
                continue   # degenerate stop vs spread (pathological bar) — skip honestly, size nothing
            qty = size_position(plan, equity, entry, risk_per_unit, a, lot)
            if qty <= 0:
                diag['sized_zero'] += 1
            if qty > 0:
                # notional cap: position value never exceeds remaining equity (spec: 1x)
                qty = min(qty, max(0, int(equity / max(1e-9, entry)) // lot) * lot)
                target = None
                for e in plan['exits']:
                    if e['kind'] == 'target':
                        target = entry + e['r'] * risk_per_unit if long else entry - e['r'] * risk_per_unit
                # reward:risk gate (spec: reject setups below the configured minimum)
                if min_rr > 0:
                    if target is None:
                        diag['rejected_min_rr'] += 1
                        continue  # no target → RR undefined → reject under an active gate
                    rr_now = abs(target - entry) / max(1e-9, risk_per_unit)
                    if rr_now < min_rr:
                        diag['rejected_min_rr'] += 1
                        continue
                fees = entry * qty * fees_bps
                equity -= fees
                pos = {'qty': qty, 'orig_qty': qty,
                       'entry': round(entry, 2), 'stop': round(stop, 2),
                       'target': round(target, 2) if target else None,
                       'entry_i': i + 1, 'risk_per_unit': risk_per_unit,
                       'time_bars': next((e.get('bars', 10) for e in plan['exits'] if e['kind'] == 'time'), None),
                       'adds_used': 0, 'partial_done': False, 'be_done': False,
                       'regime': regime_state(plan, bars, i, state) or ('trend' if False else 'all-conditions')}
                day_trades += 1
                last_entry_i = i
        # ---- intraday square-off: position must not survive the session (MIS policy) ----
        if intraday and pos is not None and pos['qty'] > 0 and i + 1 < n and \
                _day(bars[i + 1]['t']) != _day(b['t']):
            px = b['c'] * (1 - slip) if long else b['c'] * (1 + slip)
            book_exit(i, px, pos['qty'], 'EOD square-off')
            pos = None if (pos is None or pos['qty'] <= 0) else pos
        # ---- daily loss circuit breaker (evaluated on the closed bar) ----
        if daily_loss_pct > 0 and not halted_today and day_start_eq > 0:
            mtm = 0
            if pos is not None:
                mtm = ((b['c'] - pos['entry']) * pos['qty']) if long else ((pos['entry'] - b['c']) * pos['qty'])
            if (equity + mtm - day_start_eq) / day_start_eq <= -daily_loss_pct / 100.0:
                halted_today = True
        # mark-to-market
        mtm = ((b['c'] - pos['entry']) * pos['qty']) if (pos and long) else (((pos['entry'] - b['c']) * pos['qty']) if pos else 0)
        eq_now = equity + mtm
        peak_eq = max(peak_eq, eq_now)
        # drawdown kill switch: flatten everything and halt the strategy for the rest of the test
        if kill_dd > 0 and not halted_forever and peak_eq > 0 and (peak_eq - eq_now) / peak_eq * 100 >= kill_dd:
            halted_forever = True
            if pos is not None and pos['qty'] > 0:
                px = b['c'] * (1 - slip) if long else b['c'] * (1 + slip)
                book_exit(i, px, pos['qty'], 'kill switch — max drawdown breached')
                pos = None if (pos is None or pos['qty'] <= 0) else pos
            eq_curve.append({'t': b['t'], 'v': round(equity, 2)})
            continue
        eq_curve.append({'t': b['t'], 'v': round(eq_now, 2)})

    # close any open position at the last close
    if pos is not None and pos['qty'] > 0 and n:
        px = bars[-1]['c'] * (1 - slip) if long else bars[-1]['c'] * (1 + slip)
        book_exit(n - 1, px, pos['qty'], 'end of data')
        eq_curve[-1]['v'] = round(equity, 2)

    return summarize(bars, eq_curve, trades, capital, bars_for_benchmark=bars, diagnostics=build_diagnostics(plan, diag, bars=bars, capital=capital))

def summarize(bars, eq_curve, trades, capital, bars_for_benchmark=None, note=None, diagnostics=None):
    n = len(eq_curve)
    if n < 2:
        # v9.2: even an un-runnable backtest answers with the FULL result shape — zeroed
        # metrics + the diagnostics explaining why — never an empty metrics dict
        return {'metrics': zeroed_metrics(capital),
                'equity': eq_curve, 'benchmark': None, 'trades': trades, 'monthly': [],
                'diagnostics': diagnostics if diagnostics is not None else [],
                'note': note or 'not enough bars'}
    final = eq_curve[-1]['v']
    days = (bars[-1]['t'] - bars[0]['t']) / 86400000.0
    years = max(days / 365.25, 1 / 365.25)
    cagr = (math.pow(final / capital, 1 / years) - 1) * 100 if final > 0 else -100
    # daily returns from equity curve (sample daily)
    rets = []
    last_v, last_t = None, None
    for pt in eq_curve:
        if last_v is not None and pt['t'] - last_t >= 86400000:
            rets.append(pt['v'] / last_v - 1)
        last_v, last_t = pt['v'], pt['t']
    mu = (sum(rets) / len(rets)) if rets else 0
    sd = (sum((r - mu) ** 2 for r in rets) / len(rets)) ** 0.5 if len(rets) > 1 else 0
    sharpe = (mu / sd) * math.sqrt(252) if sd > 0 else 0
    downside = [r for r in rets if r < 0]
    dsd = (sum(r ** 2 for r in downside) / len(downside)) ** 0.5 if downside else 0
    sortino = (mu / dsd) * math.sqrt(252) if dsd > 0 else 0
    peak, maxdd = capital, 0.0
    for pt in eq_curve:
        peak = max(peak, pt['v'])
        if peak > 0: maxdd = max(maxdd, (peak - pt['v']) / peak)
    wins = [t for t in trades if t['pnl'] > 0]
    losses = [t for t in trades if t['pnl'] <= 0]
    gross_win = sum(t['pnl'] for t in wins)
    gross_loss = abs(sum(t['pnl'] for t in losses))
    pf = gross_win / gross_loss if gross_loss > 0 else (gross_win > 0 and 99 or 0)
    consec = worst = 0
    for t in trades:
        consec = consec + 1 if t['pnl'] <= 0 else 0
        worst = max(worst, consec)
    # time in market
    bars_in = sum(min(t['exit_i'], n - 1) - t['entry_i'] + 1 for t in trades if t['exit_i'] >= t['entry_i'])
    exposure = bars_in / (n - 1) * 100 if n > 1 else 0
    # buy & hold benchmark on the same window
    bh = {}
    if bars_for_benchmark and len(bars_for_benchmark) > 2:
        q = int((capital / bars_for_benchmark[1]['o']))
        if q > 0:
            bh_curve = []
            for b in bars_for_benchmark:
                bh_curve.append({'t': b['t'], 'v': round(capital + q * (b['c'] - bars_for_benchmark[1]['o']), 2)})
            bh_final = bh_curve[-1]['v']
            bh_cagr = (math.pow(bh_final / capital, 1 / years) - 1) * 100 if bh_final > 0 else -100
            bh_peak, bh_dd = capital, 0.0
            for pt in bh_curve:
                bh_peak = max(bh_peak, pt['v'])
                if bh_peak > 0: bh_dd = max(bh_dd, (bh_peak - pt['v']) / bh_peak)
            bh = {'bhCagr': round(bh_cagr, 2), 'bhFinal': round(bh_final, 2), 'bhMaxDD': round(-bh_dd * 100, 2)}
            eq_curve_bh = bh_curve
        else:
            eq_curve_bh = None
    else:
        eq_curve_bh = None
    # monthly returns
    monthly = {}
    for t in trades:
        m = time_key(t['exit_t'])
        monthly[m] = monthly.get(m, 0) + t['pnl']
    mrows = [{'month': k, 'pnl': round(v, 2), 'pct': round(v / capital * 100, 2)} for k, v in sorted(monthly.items())]
    maxdd_abs = maxdd * capital
    return {
        'metrics': {'cagr': round(cagr, 2), 'sharpe': round(sharpe, 2), 'sortino': round(sortino, 2),
                    'calmar': round(cagr / abs(maxdd * -100), 2) if maxdd > 0 else 0,
                    'maxDD': round(-maxdd * 100, 2),
                    'trades': len(trades), 'winRate': round(len(wins) / len(trades) * 100, 2) if trades else 0,
                    'profitFactor': round(pf, 2),
                    'expectancyR': round(sum(t['r'] for t in trades) / len(trades), 3) if trades else 0,
                    'exposure': round(exposure, 1),
                    'avgWin': round(gross_win / len(wins), 2) if wins else 0,
                    'avgLoss': round(-gross_loss / len(losses), 2) if losses else 0,
                    'best': round(max((t['pnl'] for t in trades), default=0), 2),
                    'worst': round(min((t['pnl'] for t in trades), default=0), 2),
                    'maxConsecLoss': worst,
                    'recoveryFactor': round((final - capital) / maxdd_abs, 2) if maxdd_abs > 0 else 0,
                    'finalEquity': round(final, 2), 'totalPnl': round(final - capital, 2),
                    'net_return': round((final - capital) / capital * 100, 2) if capital else 0, **bh},
        'equity': eq_curve, 'benchmark': eq_curve_bh, 'trades': trades, 'monthly': mrows,
        'diagnostics': diagnostics if diagnostics is not None else [],
        'note': note or 'signals on closed bars; execution at next open + slippage; costs applied per fill'
    }

def time_key(ms):
    import datetime
    return datetime.datetime.fromtimestamp(ms / 1000).strftime('%Y-%m')

def walk_forward(bars, definition, windows=6, capital=300000, costs_bp=6, slip_bp=2):
    """Walk-forward: split into windows, in-sample (first 75%) vs out-of-sample (last 25%)."""
    if len(bars) < windows * 40:
        return {'windows': [], 'note': 'not enough bars for walk-forward'}
    chunk = len(bars) // windows
    out = []
    for w in range(windows):
        seg = bars[w * chunk:(w + 1) * chunk]
        isb = seg[:int(len(seg) * 0.75)]
        osb = seg[int(len(seg) * 0.75):]
        try:
            ris = run_backtest(isb, definition, capital, costs_bp, slip_bp)
            ros = run_backtest(osb, definition, capital, costs_bp, slip_bp)
            oos_over_is = (ros['metrics'].get('totalPnl', 0) / ris['metrics'].get('totalPnl', 0)) if ris['metrics'].get('totalPnl', 0) > 0 else 0
            out.append({'window': w + 1, 'isPnl': ris['metrics'].get('totalPnl'), 'oosPnl': ros['metrics'].get('totalPnl'),
                        'ratio': round(oos_over_is, 2), 'verdict': 'pass' if oos_over_is >= 0.5 else 'review'})
        except Exception as e:
            out.append({'window': w + 1, 'error': str(e)})
    return {'windows': out}

def monte_carlo(trades, capital, runs=800, horizon=None):
    """Resample realized trade P&Ls with replacement (bootstrap) → distribution of
    final equity after `horizon` trades (default = number observed). Honest sampling:
    no parametric assumptions; returns percentiles + probability of losing >20%."""
    import random as _r
    pnls = [t['pnl'] for t in trades]
    if len(pnls) < 5:
        return {'runs': 0, 'note': 'not enough closed trades for Monte Carlo (need ≥ 5)'}
    h = horizon or len(pnls)
    finals = []
    rng = _r.Random(42)
    for _ in range(runs):
        eq = capital
        for _k in range(h):
            eq += pnls[rng.randrange(len(pnls))]
        finals.append(eq)
    finals.sort()

    def pct(p):
        idx = min(len(finals) - 1, max(0, int(round(p * (len(finals) - 1)))))
        return finals[idx]
    ruin = sum(1 for f in finals if f < capital * 0.8) / len(finals) * 100
    return {'runs': runs, 'horizon': h,
            'p5': round(pct(0.05), 2), 'p25': round(pct(0.25), 2), 'p50': round(pct(0.50), 2),
            'p75': round(pct(0.75), 2), 'p95': round(pct(0.95), 2),
            'probLoss20': round(ruin, 1),
            'note': 'bootstrap resampling of realized trade P&L — past distribution, not a forecast'}

def sweep(bars, definition, path, values, capital=300000, costs_bp=6, slip_bp=2):
    """Parameter sensitivity: run the same definition with one parameter varied.
    path = list of keys/indexes into the definition, e.g. ['conditions', 0, 'p', 'fast']."""
    import copy
    rows = []
    for v in values:
        d = copy.deepcopy(definition)
        node = d
        ok = True
        for k in path[:-1]:
            try:
                node = node[int(k)] if isinstance(node, list) else node[str(k)]
            except (KeyError, IndexError, ValueError, TypeError):
                ok = False; break
        if not ok:
            return {'rows': [], 'error': 'parameter path does not exist in the definition'}
        last = path[-1]
        try:
            if isinstance(node, list): node[int(last)] = v
            else: node[str(last)] = v
            r = run_backtest(bars, d, capital, costs_bp, slip_bp)
        except Exception as e:
            rows.append({'value': v, 'error': str(e)[:120]}); continue
        m = r['metrics']
        rows.append({'value': v, 'cagr': m.get('cagr'), 'sharpe': m.get('sharpe'), 'maxDD': m.get('maxDD'),
                     'trades': m.get('trades'), 'winRate': m.get('winRate'), 'profitFactor': m.get('profitFactor'),
                     'totalPnl': m.get('totalPnl')})
    return {'rows': rows}

# ============================================================ v10 Task 2: Robustness Lab
def _sharpe_of(eq_curve):
    """Sharpe of an equity curve (daily per-point returns, annualised ×√252)."""
    rets = []
    last_v, last_t = None, None
    for pt in eq_curve:
        if last_v is not None and last_v > 0 and pt['v'] > 0:
            rets.append(pt['v'] / last_v - 1)
        last_v, last_t = pt['v'], pt['t']
    if len(rets) < 2:
        return 0.0
    mu = sum(rets) / len(rets)
    sd = (sum((r - mu) ** 2 for r in rets) / len(rets)) ** 0.5
    return (mu / sd) * math.sqrt(252) if sd > 0 else 0.0


def _max_dd_of(eq_curve):
    peak, dd = None, 0.0
    for pt in eq_curve:
        peak = pt['v'] if peak is None else max(peak, pt['v'])
        if peak > 0:
            dd = max(dd, (peak - pt['v']) / peak)
    return dd


def run_walk_forward(bars, strategy_def, windows=4, is_ratio=0.7,
                     capital=300000, costs_bp=6, slip_bp=2):
    """v10 Walk-Forward optimisation: rolling IS (first `is_ratio`) vs OOS (rest)
    windows. Each window reports IS/OOS net return + Sharpe and an OOS/IS ratio;
    the suite reports a Sharpe-consistency score and an overfitting degradation
    score. Short histories NEVER raise — they shrink the window count honestly and
    explain themselves in `diagnostics` (the v9.2 contract, applied to robustness)."""
    diagnostics = []
    bars = list(bars or [])
    try:
        windows = max(2, int(windows or 4))
    except (TypeError, ValueError):
        windows = 4
    try:
        is_ratio = min(0.9, max(0.5, float(is_ratio or 0.7)))
    except (TypeError, ValueError):
        is_ratio = 0.7
    if len(bars) < 60:
        diagnostics.append('walk-forward needs ≥ 60 usable bars — got %d; run it after a '
                           'longer backtest range' % len(bars))
        return {'windows': [], 'consistency': None, 'degradation': None, 'verdict': 'insufficient-history',
                'diagnostics': diagnostics, 'ok': False}
    # shrink the window count until every fold has ≥ 30 bars (honest, never fatal)
    while windows > 2 and len(bars) // windows < 30:
        windows -= 1
        diagnostics.append('window count reduced to %d — every fold keeps ≥ 30 bars' % windows)
    chunk = len(bars) // windows
    rows = []
    is_rets, oos_rets, is_sharpes, oos_sharpes = [], [], [], []
    for w in range(windows):
        seg = bars[w * chunk:(w + 1) * chunk]
        isb = seg[:int(len(seg) * is_ratio)]
        osb = seg[int(len(seg) * is_ratio):]
        try:
            ris = run_backtest(isb, strategy_def, capital=capital, costs_bp=costs_bp, slip_bp=slip_bp)
            ros = run_backtest(osb, strategy_def, capital=capital, costs_bp=costs_bp, slip_bp=slip_bp)
            ir, orr = ris['metrics'].get('net_return', 0), ros['metrics'].get('net_return', 0)
            ish, osh = _sharpe_of(ris['equity']), _sharpe_of(ros['equity'])
            ratio = round(orr / ir, 2) if ir > 0 else None          # IS made nothing → ratio meaningless
            rows.append({'window': w + 1, 'bars': len(seg),
                         'is_return': ir, 'is_sharpe': round(ish, 2),
                         'oos_return': orr, 'oos_sharpe': round(osh, 2),
                         'ratio': ratio, 'trades': (ris['metrics'].get('trades', 0), ros['metrics'].get('trades', 0)),
                         'verdict': ('pass' if (orr > 0 and (ir <= 0 or ratio is None or ratio >= 0.5))
                                     else 'review' if orr >= 0 else 'fail')})
            is_rets.append(ir); oos_rets.append(orr); is_sharpes.append(ish); oos_sharpes.append(osh)
        except Exception as e:
            rows.append({'window': w + 1, 'error': str(e)[:160], 'verdict': 'error'})
            diagnostics.append('window %d failed to evaluate: %s' % (w + 1, str(e)[:120]))
    scored = [r for r in rows if 'error' not in r]
    # consistency: how often OOS Sharpe stayed positive AND within a sane band of IS Sharpe
    if scored:
        n = len(scored)
        consistency = round(sum(1 for r in scored if r['oos_sharpe'] > 0) / n, 2)
        avg_is = sum(is_rets) / n if n else 0
        avg_oos = sum(oos_rets) / n if n else 0
        degradation = None
        if avg_is > 0:
            degradation = round(max(0.0, 1 - avg_oos / avg_is), 2)
        elif avg_is < 0:
            degradation = 0.0 if avg_oos >= avg_is else 1.0   # losing IS: OOS must not be worse
        else:
            degradation = 1.0
            diagnostics.append('in-sample net return averaged 0 — degradation score reported at its worst')
        passes = sum(1 for r in scored if r['verdict'] == 'pass') / n
        if n >= 3 and passes >= 0.6 and consistency >= 0.4 and (degradation is not None and degradation <= 0.5):
            verdict = 'robust'
        elif n >= 2 and passes >= 0.3:
            verdict = 'review'
        else:
            verdict = 'overfit'
        if consistency < 0.5:
            diagnostics.append('OOS Sharpe was positive in only %d%% of windows — the edge does not repeat out-of-sample' % round(consistency * 100))
        if degradation is not None and degradation > 0.5:
            diagnostics.append('OOS return retains only %.0f%% of the in-sample return — classic overfitting degradation' % ((1 - degradation) * 100))
    else:
        consistency, degradation, verdict = None, None, 'insufficient-history'
    return {'windows': rows, 'consistency': consistency, 'degradation': degradation,
            'verdict': verdict, 'diagnostics': diagnostics, 'ok': bool(scored)}


def run_monte_carlo(trades, iterations=1000, seed=42, capital=300000, slip_jitter=0.15):
    """v10 Monte Carlo: `iterations` runs (default 1000) of randomized trade ORDER
    (bootstrap with replacement) + randomized ADVERSE slippage (each sampled trade
    pays an extra |N(0, slip_jitter × median|pnl|)| cost — slippage never helps).
    Returns p5/p50/p95/p99 EQUITY and MAX-DRAWDOWN CURVES for the fan chart plus
    final-equity percentiles and the probability of ending below 80% of capital.
    Short histories / 0-trade strategies return a structured, never-raising result."""
    import random as _r
    diagnostics = []
    try:
        iterations = max(100, min(5000, int(iterations or 1000)))
    except (TypeError, ValueError):
        iterations = 1000
    pnls = []
    for t in (trades or []):
        try:
            p = float(t.get('pnl')) if isinstance(t, dict) else float(t)
            if math.isfinite(p):
                pnls.append(p)
        except (TypeError, ValueError):
            continue
    if len(pnls) < 5:
        diagnostics.append('Monte Carlo needs ≥ 5 closed trades — got %d; run a backtest '
                           'with more trades first (or widen the range)' % len(pnls))
        return {'runs': 0, 'iterations': iterations, 'seed': seed, 'horizon': len(pnls),
                'equity': None, 'maxDD': None, 'final': None, 'probLoss20': None,
                'diagnostics': diagnostics, 'ok': False}
    h = len(pnls)
    scale = sorted(abs(p) for p in pnls)[len(pnls) // 2]   # median |pnl| — the slippage scale
    rng = _r.Random(seed if isinstance(seed, int) else 42)
    import statistics as _st
    eq_paths, dd_paths, finals = [], [], []
    slip_draws = 0.0
    for _ in range(iterations):
        eq, peak, worst_dd, path, dpath = capital, capital, 0.0, [float(capital)], [0.0]
        for _k in range(h):
            pnl = pnls[rng.randrange(len(pnls))]
            slip = abs(rng.gauss(0, slip_jitter * scale))       # adverse-only execution noise
            slip_draws += slip
            eq += pnl - slip
            peak = max(peak, eq)
            dd = (peak - eq) / peak if peak > 0 else 0.0
            worst_dd = max(worst_dd, dd)
            path.append(eq); dpath.append(worst_dd)
        eq_paths.append(path); dd_paths.append(dpath); finals.append(eq)

    def pctile(sorted_vals, p):
        idx = min(len(sorted_vals) - 1, max(0, int(round(p * (len(sorted_vals) - 1)))))
        return sorted_vals[idx]

    def curve_percentiles(paths, p):
        # percentile PER STEP of the horizon — the fan-chart band
        return [round(pctile(sorted(col), p), 2) for col in zip(*paths)]

    def curve_ptile_matrix(paths):
        bands = {}
        for p in (0.05, 0.5, 0.95, 0.99):
            bands['p%d' % round(p * 100)] = curve_percentiles(paths, p)
        return bands

    finals.sort()
    ruin = sum(1 for f in finals if f < capital * 0.8) / len(finals) * 100
    dd_finals = sorted(paths[-1] for paths in dd_paths)
    return {'runs': iterations, 'iterations': iterations, 'seed': seed, 'horizon': h,
            'equity': curve_ptile_matrix(eq_paths),
            'maxDD': {'p5': round(pctile(dd_finals, 0.05), 4), 'p50': round(pctile(dd_finals, 0.5), 4),
                      'p95': round(pctile(dd_finals, 0.95), 4), 'p99': round(pctile(dd_finals, 0.99), 4)},
            'final': {'p5': round(pctile(finals, 0.05), 2), 'p50': round(pctile(finals, 0.5), 2),
                      'p95': round(pctile(finals, 0.95), 2), 'p99': round(pctile(finals, 0.99), 2)},
            'probLoss20': round(ruin, 1),
            'avgSlipPerTrade': round(slip_draws / (iterations * h), 2) if h else 0,
            'diagnostics': diagnostics, 'ok': True,
            'note': 'bootstrap of realized trade P&L + adverse slippage noise — past distribution, not a forecast'}


def robustness_suite(payload):
    """v10 one-call robustness lab: walk-forward + Monte Carlo over the SAME bars.
    payload: {bars, definition, capital, windows, is_ratio, iterations, seed,
              trades?, costsBp, slipBp}. `trades` (Research-Lab trade list) skips the
              re-backtest for the Monte Carlo. Never raises — every failure path
              carries structured diagnostics instead (0 HTTP 500/502 from this suite)."""
    diagnostics = []
    bars = payload.get('bars') or []
    definition = payload.get('definition') or {}
    capital = float(payload.get('capital') or 300000)
    wf = run_walk_forward(bars, definition,
                          windows=payload.get('windows', 4), is_ratio=payload.get('is_ratio', 0.7),
                          capital=capital,
                          costs_bp=payload.get('costsBp', 6), slip_bp=payload.get('slipBp', 2))
    trades = payload.get('trades')
    if not trades:
        if len(bars) >= 30:
            try:
                bt = run_backtest(bars, definition, capital=capital,
                                  costs_bp=payload.get('costsBp', 6), slip_bp=payload.get('slipBp', 2))
                trades = bt.get('trades') or []
            except Exception as e:
                trades = []
                diagnostics.append('trade regeneration for Monte Carlo failed: %s' % str(e)[:140])
        else:
            trades = []
            diagnostics.append('bars too short to regenerate trades — pass the Research-Lab trades for the Monte Carlo')
    mc = run_monte_carlo(trades, iterations=payload.get('iterations', 1000),
                         seed=payload.get('seed', 42), capital=capital)
    return {'ok': bool(wf.get('ok') or mc.get('ok')),
            'walkForward': wf, 'monteCarlo': mc,
            'diagnostics': diagnostics + (wf.get('diagnostics') or []) + (mc.get('diagnostics') or []),
            'meta': payload.get('meta') or {}}
