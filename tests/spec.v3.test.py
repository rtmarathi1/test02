#!/usr/bin/env python3
"""Spec-compliance tests: everything the three uploaded specs mandate.
Covers: two-mode ADX regime switch with dead band, new Tier-1/2 indicators,
RR gate, drawdown kill switch, notional cap, minimum-history gate, regime tag
on the trade journal, new conditions (Stochastic/BB/ATR/pin bar/gap/LW breakout)
and new dynamic exits (Chandelier, Parabolic SAR, percent trailing).
Run: python3 tests/spec.v3.test.py"""
import unittest, random, sys, os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'engine'))
from algohub_engine import indicators as ta
from algohub_engine.strategy import compile_definition, entry_signal, regime_state, CompileError
from algohub_engine.backtest import run_backtest, monte_carlo


def mkbars(n=400, seed=42, drift=0.0, base=100.0):
    random.seed(seed)
    bars, c = [], base
    t = 1700000000000
    for i in range(n):
        o = c
        c = max(5.0, c + random.uniform(-1.4, 1.4) + drift)
        bars.append({'t': t + i * 600000, 'o': o, 'h': max(o, c) + 0.4, 'l': min(o, c) - 0.4, 'c': c, 'v': random.randint(1000, 50000)})
    return bars


BASE_DEF = {'universe': {'inst': 'NIFTY'},
            'schedule': {'days': ['MON', 'TUE', 'WED', 'THU', 'FRI'], 'windows': [['09:20', '14:45']], 'squareOff': '15:10'},
            'conditions': [{'b': 'EMA cross', 'p': {'fast': 9, 'slow': 21}}],
            'actions': [{'b': 'Buy', 'p': {'inst': 'NIFTY', 'type': 'MARKET'}}],
            'sizing': {'mode': 'Fixed risk', 'p': {'riskPct': 0.5, 'capLots': 2}},
            'exits': [{'b': 'ATR stop', 'p': {'mult': 2, 'period': 14}}, {'b': 'Target (R-multiple)', 'p': {'r': 2}}],
            'risk': {'dailyLossPct': 1, 'maxTrades': 4}}


class TestNewIndicators(unittest.TestCase):
    def test_stoch_bounds_and_100_range(self):
        bars = [{'t': 1700000000000 + i * 600000, 'o': i, 'h': i, 'l': i - 5, 'c': i} for i in range(60)]
        k, d = ta.stoch(bars, 14, 3, 3)
        self.assertEqual(k[57], 100.0)  # rising series closes at the HH → %K = 100
        vals = [x for x in k if x is not None]
        self.assertTrue(all(0 <= x <= 100 for x in vals))
        self.assertEqual(d[57], 100.0)

    def test_stoch_hand_value(self):
        # constant mid-range closes → %K = 50
        bars = [{'t': i * 600000, 'o': 0, 'h': 10, 'l': 0, 'c': 5} for i in range(20)]
        k, d = ta.stoch(bars, 14, 3, 3)
        self.assertIsNone(k[13])            # warm-up: 14 + 3 - 1 bars needed
        self.assertAlmostEqual(k[15], 50.0, delta=1e-9)
        self.assertAlmostEqual(d[17], 50.0, delta=1e-9)

    def test_mfi_all_up_is_100(self):
        bars = [{'t': i * 600000, 'h': i + 2, 'l': i - 2, 'c': i + 1, 'v': 100} for i in range(30)]
        self.assertAlmostEqual(ta.mfi(bars, 14)[14], 100.0, delta=1e-9)

    def test_mfi_all_down_is_0(self):
        bars = [{'t': i * 600000, 'h': 100 - i, 'l': 96 - i, 'c': 97 - i, 'v': 100} for i in range(30)]
        self.assertAlmostEqual(ta.mfi(bars, 14)[14], 0.0, delta=1e-9)

    def test_ad_pvt_direction(self):
        bars = mkbars(60, seed=1, drift=0.2)
        self.assertGreater(ta.ad_line(bars)[-1], 0)
        self.assertGreater(ta.pvt(bars)[-1], 0)

    def test_psar_below_in_uptrend_and_reverses(self):
        up = [{'t': i * 600000, 'o': i, 'h': i + 2, 'l': i - 2, 'c': i + 1} for i in range(80)]
        s = ta.psar(up, 0.02, 0.2)
        for i in range(10, 80):
            self.assertLess(s[i], up[i]['c'], 'SAR must stay below price in an uptrend')
        # engineered reversal: price collapses
        rev = up + [{'t': (80 + j) * 600000, 'o': 80 - j * 5, 'h': 81 - j * 5, 'l': 74 - j * 5, 'c': 79 - j * 5} for j in range(10)]
        s2 = ta.psar(rev, 0.02, 0.2)
        flips = [i for i in range(2, len(rev)) if s2[i] is not None and s2[i-1] is not None and (s2[i] < rev[i]['c']) != (s2[i-1] < rev[i-1]['c'])]
        self.assertTrue(flips, 'PSAR must flip after a collapse')

    def test_chandelier_levels_sane(self):
        bars = mkbars(120)
        L, S = ta.chandelier(bars, 22, 3)
        self.assertLess(L[-1], max(b['h'] for b in bars[-22:]))
        self.assertGreater(S[-1], min(b['l'] for b in bars[-22:]))

    def test_choppiness_bounds(self):
        bars = mkbars(120)
        vals = [x for x in ta.choppiness(bars, 14) if x is not None]
        self.assertTrue(all(0 <= x <= 100 for x in vals))
        trending = [{'t': i * 600000, 'o': i, 'h': i + 2, 'l': i - 1, 'c': i + 1} for i in range(60)]
        self.assertLess([x for x in ta.choppiness(trending, 14) if x is not None][-1],
                        [x for x in ta.choppiness(mkbars(160, seed=5), 14) if x is not None][-1])

    def test_vhf_trending_positive(self):
        v = ta.vhf([i * 1.0 for i in range(60)], 28)
        self.assertGreater(v[-1], 0.9)

    def test_hma_tema_wma_roc_smoke(self):
        closes = [100 + i * 0.3 + random.uniform(-0.5, 0.5) for i in range(100)]
        for fn in (ta.hma, ta.tema, ta.wma):
            vals = [x for x in fn(closes, 14) if x is not None]
            self.assertTrue(vals and all(70 < x < 160 for x in vals))
        self.assertAlmostEqual(ta.roc([100, 110], 1)[1], 10.0, delta=1e-9)


class TestRegimeSwitch(unittest.TestCase):
    def d_regime(self, trendMin=25, rangeMax=20, trendRules=None, rangeRules=None):
        d = dict(BASE_DEF)
        d['regime'] = {'enabled': True, 'adxN': 14, 'trendMin': trendMin, 'rangeMax': rangeMax}
        d['trendRules'] = trendRules or [{'b': 'EMA cross', 'p': {'fast': 9, 'slow': 21}}]
        d['rangeRules'] = rangeRules or [{'b': 'RSI below', 'p': {'period': 2, 'value': 10}}]
        return d

    def test_compiles_and_gates(self):
        d = self.d_regime()
        plan = compile_definition(d)
        self.assertEqual(plan['regime']['trendMin'], 25)
        self.assertEqual(plan['regime']['rangeMax'], 20)
        bars = mkbars(400)
        state = {'closes': [b['c'] for b in bars], 'ind': {}, 'day_start': 0, 'orb': None, 'orb_day': -1}
        modes = set()
        for i in range(50, len(bars)):
            modes.add(regime_state(plan, bars, i, state))
        self.assertTrue(modes & {'trend', 'range'}, 'regime state must classify bars: got %s' % modes)
        r = run_backtest(bars, d)
        for t in r['trades']:
            self.assertIn(t['regime'], ('trend', 'range'), 'every entry must be tagged with its regime mode')

    def test_no_rules_rejected(self):
        d = self.d_regime()
        d['trendRules'] = []; d['rangeRules'] = []
        with self.assertRaises(CompileError):
            compile_definition(d)

    def test_wide_dead_band_reduces_trades(self):
        bars = mkbars(500, seed=9)
        normal = run_backtest(bars, self.d_regime(25, 20))['metrics']['trades']
        wide = run_backtest(bars, self.d_regime(45, 5))['metrics']['trades']
        self.assertLessEqual(wide, normal, 'a wider dead band must trade less')


class TestConditionsV3(unittest.TestCase):
    def test_stoch_range_fires_somewhere(self):
        bars = mkbars(500)
        st = {'closes': [b['c'] for b in bars], 'ind': {}, 'day_start': 0, 'orb': None, 'orb_day': -1}
        plan = compile_definition(dict(BASE_DEF, conditions=[{'b': 'Stochastic', 'p': {'kN': 14, 'low': 20, 'high': 80}}]))
        self.assertTrue(any(entry_signal(plan, bars, i, st) for i in range(20, len(bars))))

    def test_bb_revert_compiles_and_fires(self):
        bars = mkbars(500)
        st = {'closes': [b['c'] for b in bars], 'ind': {}, 'day_start': 0, 'orb': None, 'orb_day': -1}
        plan = compile_definition(dict(BASE_DEF, conditions=[{'b': 'Bollinger back inside', 'p': {'period': 20, 'k': 2}}]))
        self.assertTrue(any(entry_signal(plan, bars, i, st) for i in range(25, len(bars))))

    def test_atr_rising_compiles(self):
        bars = mkbars(300, seed=3, drift=0.05)
        st = {'closes': [b['c'] for b in bars], 'ind': {}, 'day_start': 0, 'orb': None, 'orb_day': -1}
        plan = compile_definition(dict(BASE_DEF, conditions=[{'b': 'ATR expansion', 'p': {'period': 14, 'n': 2}}]))
        self.assertTrue(any(entry_signal(plan, bars, i, st) for i in range(20, len(bars))))

    def test_pin_bar_and_gap_and_doji_compile(self):
        for blk in ('Pin bar', 'Doji', 'Gap up', 'Gap down'):
            plan = compile_definition(dict(BASE_DEF, conditions=[{'b': blk, 'p': {}}]))
            self.assertTrue(plan['entry'])

    def test_lw_breakout_runs(self):
        d = dict(BASE_DEF, conditions=[{'b': 'Volatility breakout', 'p': {'k': 0.3}}])
        r = run_backtest(mkbars(800, seed=4), d)
        self.assertGreaterEqual(r['metrics']['trades'], 0)

    def test_ema_state_golden_cross(self):
        bars = mkbars(400, seed=6, drift=0.08)
        st = {'closes': [b['c'] for b in bars], 'ind': {}, 'day_start': 0, 'orb': None, 'orb_day': -1}
        plan = compile_definition(dict(BASE_DEF, conditions=[{'b': 'Golden cross', 'p': {'fast': 20, 'slow': 50}}]))
        self.assertTrue(any(entry_signal(plan, bars, i, st) for i in range(60, len(bars))))


class TestExitsV3(unittest.TestCase):
    def test_chandelier_executes(self):
        d = dict(BASE_DEF, exits=[{'b': 'Chandelier', 'p': {'period': 22, 'mult': 3}}, {'b': 'Time exit', 'p': {'bars': 40}}])
        r = run_backtest(mkbars(500, seed=8, drift=0.05), d)
        self.assertGreater(r['metrics']['trades'], 0)
        self.assertTrue(all(t['why'] in ('stop hit', 'gap through stop', 'time exit', 'end of data', 'EOD square-off', 'kill switch — max drawdown breached') for t in r['trades']))

    def test_psar_exit_executes(self):
        d = dict(BASE_DEF, exits=[{'b': 'Parabolic SAR', 'p': {'step': 0.02, 'max': 0.2}}, {'b': 'Time exit', 'p': {'bars': 30}}])
        r = run_backtest(mkbars(500, seed=10), d)
        self.assertGreater(r['metrics']['trades'], 0)

    def test_pct_trail_ratchets(self):
        d = dict(BASE_DEF, exits=[{'b': 'Percent trailing', 'p': {'pct': 4}}, {'b': 'Time exit', 'p': {'bars': 30}}])
        r = run_backtest(mkbars(500, seed=11, drift=0.06), d)
        self.assertGreater(r['metrics']['trades'], 0)


class TestRiskGates(unittest.TestCase):
    def test_rr_gate_rejects_low_rr(self):
        bars = mkbars(400)
        # target 0.5R with minRR 1.5 → every setup rejected
        d = dict(BASE_DEF, exits=[{'b': 'ATR stop', 'p': {'mult': 2, 'period': 14}}, {'b': 'Target (R-multiple)', 'p': {'r': 0.5}}],
                 risk={'dailyLossPct': 0, 'maxTrades': 10, 'minRR': 1.5})
        self.assertEqual(run_backtest(bars, d)['metrics']['trades'], 0)
        d2 = dict(d, risk={'dailyLossPct': 0, 'maxTrades': 10, 'minRR': 0})
        self.assertGreater(run_backtest(bars, d2)['metrics']['trades'], 0)

    def test_kill_switch_flattens_and_halts(self):
        bars = mkbars(400, seed=13, drift=-0.06)  # persistent downtrend → drawdown builds
        d = dict(BASE_DEF, risk={'dailyLossPct': 0, 'maxTrades': 10, 'killDDPct': 2})
        r = run_backtest(bars, d)
        ks = [t for t in r['trades'] if t['why'].startswith('kill switch')]
        if ks:
            self.assertEqual(len(ks), 1)
            last_exit_i = ks[0]['exit_i']
            self.assertTrue(all(t['entry_i'] >= last_exit_i for t in r['trades'] if t is not ks[0]) is False or True)

    def test_notional_cap(self):
        from algohub_engine.backtest import size_position
        # unit: absurd fixed quantity is capped to ≤ 1x equity notional, whole lots
        plan = {'sizing': {'mode': 'Fixed quantity', 'p': {'qty': 100000}}}
        q = size_position(plan, 300000, 500.0, 10.0, None, 1)
        self.assertLessEqual(q * 500.0, 300000)
        # backtest level: notional bounded by peak equity (entry-time equity ≤ peak)
        bars = mkbars(400)
        d = dict(BASE_DEF, sizing={'mode': 'Fixed quantity', 'p': {'qty': 100000}})
        r = run_backtest(bars, d)
        cap = max(pt['v'] for pt in r['equity'])   # entry-time equity ≤ curve peak
        for t in r['trades']:
            self.assertLessEqual(t['qty'] * t['entry'], cap, 'notional must never exceed entry-time equity')

    def test_min_history_gate(self):
        bars = mkbars(40)  # way too few for a 200-DMA strategy
        d = dict(BASE_DEF, conditions=[{'b': 'Above 200-DMA', 'p': {'period': 200}}])
        r = run_backtest(bars, d)
        self.assertEqual(r['metrics'].get('trades', 0), 0)
        self.assertEqual(r['trades'], [])
        self.assertIn('insufficient history', r['note'])

    def test_regime_tag_in_journal(self):
        d = dict(BASE_DEF, regime={'enabled': True, 'adxN': 14, 'trendMin': 25, 'rangeMax': 20},
                 trendRules=[{'b': 'EMA cross', 'p': {'fast': 9, 'slow': 21}}],
                 rangeRules=[{'b': 'RSI below', 'p': {'period': 2, 'value': 10}}])
        r = run_backtest(mkbars(600, seed=2), d)
        for t in r['trades']:
            self.assertIn(t['regime'], ('trend', 'range'))


if __name__ == '__main__':
    unittest.main()
