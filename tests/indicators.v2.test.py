#!/usr/bin/env python3
"""Additional reference tests for the upgraded indicator set (canonical formulas).
Run with: python3 tests/indicators.v2.test.py"""
import unittest, random, sys, os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'engine'))
from algohub_engine import indicators as ta


class TestATRWilder(unittest.TestCase):
    def bars_from_trs(self):
        # bars engineered so TR(i) is known: TR = max(h-l, |h-pc|, |l-pc|)
        bars = [{'o': 10, 'h': 12, 'l': 8, 'c': 10}]
        trs = [4.0, 2.0, 3.0, 1.0, 5.0, 2.5, 3.5, 2.0]
        c = 10.0
        for tr in trs:
            # close moves up by tr above prior high-touch; construct h = c+tr/2, l = c-tr/2
            c2 = c + tr / 2
            bars.append({'o': c, 'h': c2 + tr / 2, 'l': c2 - tr / 2, 'c': c2})
            c = c2
        return bars, trs

    def test_wilder_recursion_exact(self):
        bars, _ = self.bars_from_trs()
        p = 4
        trs = [ta.true_range(bars, i) for i in range(1, len(bars))]
        a = ta.atr(bars, p)
        self.assertAlmostEqual(a[p], sum(trs[:p]) / p, delta=1e-9)          # seed = SMA(TR1..TRp)
        exp = (a[p] * (p - 1) + trs[p]) / p                                  # Wilder step
        self.assertAlmostEqual(a[p + 1], exp, delta=1e-9)
        exp = (exp * (p - 1) + trs[p + 1]) / p
        self.assertAlmostEqual(a[p + 2], exp, delta=1e-9)

    def test_tr_hand_values(self):
        bars = [{'o': 0, 'h': 10, 'l': 4, 'c': 8}, {'o': 8, 'h': 11, 'l': 7, 'c': 9}]
        self.assertEqual(ta.true_range(bars, 1), 4)  # max(11-7, 11-8, |7-8|) = 4


class TestADXWilder(unittest.TestCase):
    def test_trending_market_strong_adx(self):
        # monotone uptrend → +DI dominates → DX high → ADX should be strong (> 25)
        bars = [{'o': i, 'h': i + 3, 'l': i - 1, 'c': i + 1} for i in range(120)]
        adx = [x for x in ta.adx(bars, 14) if x is not None]
        self.assertTrue(adx and max(adx) > 25, 'ADX on a pure uptrend should be strong, got %s' % max(adx))
        self.assertTrue(all(0 <= x <= 100 for x in adx))

    def test_chop_market_low_adx(self):
        random.seed(11)
        bars = []
        c = 100.0
        for i in range(160):
            o = c
            c2 = c + random.uniform(-1.2, 1.2)
            bars.append({'o': o, 'h': max(o, c2) + 0.2, 'l': min(o, c2) - 0.2, 'c': c2})
            c = c2
        adx = [x for x in ta.adx(bars, 14) if x is not None][-20:]
        self.assertTrue(max(adx) < 50, 'pure chop should not sustain extreme ADX')


class TestMACD(unittest.TestCase):
    def test_line_is_ema_difference(self):
        vals = [50 + i * 0.7 + random.uniform(-1, 1) for i in range(120)]
        line, sig, hist = ta.macd(vals, 12, 26, 9)
        ef, es = ta.ema(vals, 12), ta.ema(vals, 26)
        for i, v in enumerate(line):
            if v is not None:
                self.assertAlmostEqual(v, ef[i] - es[i], delta=1e-9)
        for i, v in enumerate(hist):
            if v is not None:
                self.assertAlmostEqual(v, line[i] - sig[i], delta=1e-9)
        self.assertIsNone(line[24])   # slow EMA needs 26 points
        self.assertIsNotNone(line[25])

    def test_signal_start(self):
        vals = [float(i % 7) for i in range(100)]
        line, sig, hist = ta.macd(vals)
        first = next(i for i, v in enumerate(line) if v is not None)
        self.assertEqual(sig[first], None)  # signal EMA needs 9 macd points


class TestDonchian(unittest.TestCase):
    def test_rolling_extremes_exact(self):
        bars = [{'o': 0, 'h': h, 'l': l, 'c': (h + l) / 2} for h, l in
                [(5, 1), (7, 2), (6, 3), (9, 4), (8, 1), (6, 2), (7, 3)]]
        up, lo = ta.donchian(bars, 3)
        self.assertEqual(up[2], 7)   # max(5,7,6)
        self.assertEqual(lo[2], 1)   # min(1,2,3)
        self.assertEqual(up[4], 9)   # max(6,9,8)
        self.assertEqual(lo[4], 1)   # min(3,4,1)
        self.assertIsNone(up[1])

    def test_doubling_matches_ta_reference(self):
        # 20-bar Donchian upper == highest high of window (classic Turtle entry)
        bars = [{'o': 0, 'h': i % 10, 'l': -(i % 7), 'c': 0} for i in range(40)]
        up, lo = ta.donchian(bars, 20)
        self.assertEqual(up[25], max(b['h'] for b in bars[6:26]))
        self.assertEqual(lo[25], min(b['l'] for b in bars[6:26]))


class TestVWAPSession(unittest.TestCase):
    def test_resets_at_day_boundary(self):
        DAY = 86400000
        bars = [{'t': 0 + i * 600000, 'h': 100, 'l': 90, 'c': 95, 'v': 10} for i in range(3)]
        bars += [{'t': DAY + i * 600000, 'h': 200, 'l': 190, 'c': 195, 'v': 5} for i in range(2)]
        v = ta.vwap_session(bars)
        tp1 = (100 + 90 + 95) / 3
        self.assertAlmostEqual(v[2], tp1, delta=1e-9)          # day 1 cumulative stays tp (same bars)
        tp2 = (200 + 190 + 195) / 3
        self.assertAlmostEqual(v[3], tp2, delta=1e-9)          # reset — not blended with day 1
        self.assertAlmostEqual(v[4], tp2, delta=1e-9)


class TestOBV(unittest.TestCase):
    def test_hand_example(self):
        bars = [{'c': 10, 'v': 100}, {'c': 11, 'v': 200}, {'c': 11, 'v': 300},
                {'c': 9, 'v': 400}, {'c': 9.5, 'v': 50}]
        o = ta.obv(bars)
        self.assertEqual(o, [0, 200, 200, -200, -150])


class TestPivots(unittest.TestCase):
    def test_classic_floor_pivots(self):
        p = ta.pivots({'h': 120, 'l': 95, 'c': 105})
        pp = (120 + 95 + 105) / 3
        self.assertAlmostEqual(p['pp'], pp, delta=1e-9)
        self.assertAlmostEqual(p['r1'], 2 * pp - 95, delta=1e-9)
        self.assertAlmostEqual(p['s1'], 2 * pp - 120, delta=1e-9)
        self.assertAlmostEqual(p['r2'], pp + 25, delta=1e-9)
        self.assertAlmostEqual(p['s2'], pp - 25, delta=1e-9)


class TestBollingerPopulation(unittest.TestCase):
    def test_population_stdev(self):
        vals = [1.0, 2.0, 3.0, 4.0, 5.0]
        up, mid, lo = ta.bollinger(vals, 5, 2)[4]
        import math
        sd = math.sqrt(2.0)  # population: mean 3, var = 2
        self.assertAlmostEqual(mid, 3, delta=1e-9)
        self.assertAlmostEqual(up, 3 + 2 * sd, delta=1e-9)
        self.assertAlmostEqual(lo, 3 - 2 * sd, delta=1e-9)


if __name__ == '__main__':
    unittest.main()
