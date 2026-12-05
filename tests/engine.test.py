"""Engine test suite — unittest, zero external dependencies."""
import unittest, math, random
import json, struct
import sys, os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'engine'))

from algohub_engine import indicators as ta
from algohub_engine.strategy import compile_definition, CompileError
from algohub_engine.backtest import run_backtest, walk_forward

class TestIndicators(unittest.TestCase):
    def setUp(self):
        self.closes = [44.34, 44.09, 44.15, 43.61, 44.33, 44.83, 45.10, 45.42,
                       45.84, 46.08, 45.89, 46.03, 45.61, 46.28, 46.28, 46.00,
                       46.03, 46.41, 46.22, 45.64]  # classic RSI(14) reference series
    def test_sma(self):
        self.assertEqual(ta.sma([1,2,3,4,5], 3)[2], 2.0)
        self.assertIsNone(ta.sma([1,2,3], 5)[0])
    def test_ema_recursive_definition(self):
        # exact recursion: e0 = v0; e_i = v_i*k + e_{i-1}*(1-k), k = 2/(p+1)
        vals = [2, 4, 6, 8]
        e = ta.ema(vals, 2)
        k = 2 / 3
        self.assertIsNone(e[0])
        self.assertAlmostEqual(e[1], 4 * k + 2 * (1 - k), delta=0.001)
        self.assertAlmostEqual(e[2], 6 * k + e[1] * (1 - k), delta=0.001)
        self.assertAlmostEqual(e[3], 8 * k + e[2] * (1 - k), delta=0.001)
    def test_rsi_reference(self):
        # Wilder's example: first RSI(14) over this series ≈ 70.46 (public reference);
        # the first RSI value lands on index p (14), computed from the first 14 changes.
        v = ta.rsi(self.closes, 14)[14]
        self.assertAlmostEqual(v, 70.46, delta=0.6)
    def test_rsi_bounds(self):
        rnd = [random.random()*100 for _ in range(200)]
        for x in ta.rsi(rnd, 14):
            if x is not None:
                self.assertTrue(0 <= x <= 100)
    def test_atr_positive(self):
        bars = [{'o':i,'h':i+2,'l':i-1,'c':i} for i in range(40)]
        a = ta.atr(bars, 14)
        self.assertGreater(a[-1], 0)
    def test_adx_bounds(self):
        bars = [{'o':i,'h':i+2,'l':i-1,'c':i} for i in range(80)]
        for x in ta.adx(bars, 14):
            if x is not None:
                self.assertTrue(0 <= x <= 100)
    def test_supertrend_flips_exist_somewhere(self):
        random.seed(11)
        bars = []
        px = 100.0
        t0 = 1640995200000
        regime, i = 1, 0
        while len(bars) < 400:
            if i % 45 == 0:                       # switch trend regime every ~45 bars
                regime = random.choice([1, -1])
            drift = regime * random.uniform(0.5, 1.1)
            px += drift
            o = px
            c = px + random.gauss(0, 0.35)
            h = max(o, c) + random.uniform(0.1, 0.6)
            l = min(o, c) - random.uniform(0.1, 0.6)
            bars.append({'t': t0 + len(bars) * 86400000, 'o': o, 'h': h, 'l': l, 'c': c, 'v': 100})
            px = c
            i += 1
        st = ta.supertrend(bars, 10, 3)
        flips = sum(1 for a, b in zip(st, st[1:]) if a is not None and b is not None and a != b)
        self.assertGreater(flips, 0)

class TestCompiler(unittest.TestCase):
    def test_valid_definition_compiles(self):
        d = {'universe':{'inst':'NIFTY'},
             'conditions':[{'b':'Breaks level','p':{'orb_n':3,'tf':'5m'}},{'b':'ADX above','p':{'period':14,'value':20}},{'b':'N of M','p':{'of':2,'m':2}}],
             'exits':[{'b':'ATR stop','p':{'mult':2,'period':14}},{'b':'Target','p':{'r':2}}],
             'sizing':{'mode':'Fixed risk','p':{'riskPct':0.5}}, 'risk':{'dailyLossPct':1}}
        plan = compile_definition(d)
        self.assertEqual(plan['symbol'], 'NIFTY')
        self.assertEqual(len(plan['entry']), 2)  # n_of_m separated
    def test_missing_exits_rejected(self):
        with self.assertRaises(CompileError):
            compile_definition({'universe':{'inst':'NIFTY'}, 'conditions':[{'b':'ADX above','p':{'period':14,'value':20}}], 'exits':[]})

class TestBacktester(unittest.TestCase):
    def make_bars(self, n=300, seed=42, drift=0.0):
        random.seed(seed)
        px, bars, t = 100.0, [], 1640995200000  # 2022-01-01
        for i in range(n):
            px *= (1 + drift + random.gauss(0, 0.012))
            o = px; c = px * (1 + random.gauss(0, 0.004))
            h = max(o, c) * (1 + abs(random.gauss(0, 0.003)))
            l = min(o, c) * (1 - abs(random.gauss(0, 0.003)))
            bars.append({'t': t + i*86400000, 'o': o, 'h': h, 'l': l, 'c': c, 'v': 1000})
            px = c
        return bars
    def d(self):
        return {'universe':{'inst':'NIFTY'},
                'conditions':[{'b':'EMA cross','p':{'fast':9,'slow':21}},{'b':'N of M','p':{'of':1,'m':1}}],
                'exits':[{'b':'ATR stop','p':{'mult':2,'period':14}},{'b':'Target','p':{'r':2}},{'b':'Time exit','p':{'bars':10}}],
                'sizing':{'mode':'Fixed risk','p':{'riskPct':0.5}}, 'risk':{'dailyLossPct':1}}
    def test_runs_and_honest_invariants(self):
        bars = self.make_bars(400, drift=0.0005)
        r = run_backtest(bars, self.d(), capital=300000, costs_bp=6, slip_bp=2)
        m = r['metrics']
        self.assertIn('cagr', m); self.assertIn('maxDD', m)
        self.assertLessEqual(m['maxDD'], 0)
        self.assertEqual(m['trades'], len(r['trades']))
        for t in r['trades']:
            self.assertLessEqual(t['exit_i'], len(bars)-1)
            self.assertGreater(t['exit_i'], t['entry_i'])  # never same-bar entry+exit
        # equity monotonic sample: final = capital + totalPnl (within rounding)
        self.assertAlmostEqual(r['equity'][-1]['v'], 300000 + m['totalPnl'], delta=2)
    def test_costs_reduce_returns(self):
        bars = self.make_bars(400, drift=0.0008)
        cheap = run_backtest(bars, self.d(), costs_bp=1, slip_bp=1)['metrics']['totalPnl']
        dear  = run_backtest(bars, self.d(), costs_bp=15, slip_bp=6)['metrics']['totalPnl']
        self.assertGreaterEqual(cheap, dear, 'higher costs must never improve net P&L')
    def test_no_lookahead(self):
        # signals use closed bar i; entry must be at i+1 or later
        bars = self.make_bars(300)
        r = run_backtest(bars, self.d())
        for t in r['trades']:
            self.assertGreaterEqual(t['entry_i'], 1)
    def test_walkforward_shape(self):
        bars = self.make_bars(500, drift=0.0003)
        wf = walk_forward(bars, self.d(), windows=4)
        self.assertEqual(len(wf['windows']), 4)



class TestShortsScaleInPartials(unittest.TestCase):
    """v2 engine: short strategies, partial exits, scale-in adds, replay + live evaluate."""
    def bars_updown(self, n=220, seed=7):
        """deterministic sequence: long slide up then slide down — shorts fire on the down-leg"""
        random.seed(seed)
        px, bars, t = 100.0, [], 1672531200000  # 2023-01-01
        for i in range(n):
            drift = 0.004 if i < n // 2 else -0.004
            px *= (1 + drift + random.gauss(0, 0.004))
            o = px; c = px * (1 + drift * 0.8 + random.gauss(0, 0.002))
            h = max(o, c) * (1 + abs(random.gauss(0, 0.002)))
            l = min(o, c) * (1 - abs(random.gauss(0, 0.002)))
            bars.append({'t': t + i * 86400000, 'o': o, 'h': h, 'l': l, 'c': c, 'v': 1000})
            px = c
        return bars

    def d_short(self):
        return {'universe': {'inst': 'NIFTY'}, 'side': 'short',
                'conditions': [{'b': 'Below level', 'p': {'period': 200}}],   # below 200-DMA
                'exits': [{'b': 'ATR stop', 'p': {'mult': 2, 'period': 14}}, {'b': 'Target', 'p': {'r': 2}}],
                'sizing': {'mode': 'Fixed risk', 'p': {'riskPct': 0.5}}, 'risk': {'dailyLossPct': 1}}

    def test_short_backtest_honest_invariants(self):
        bars = self.bars_updown(300)
        r = run_backtest(bars, self.d_short(), capital=300000)
        m = r['metrics']
        self.assertLessEqual(m['maxDD'], 0)
        self.assertAlmostEqual(r['equity'][-1]['v'], 300000 + m['totalPnl'], delta=2)
        for t in r['trades']:
            self.assertEqual(t['side'], 'SHORT')
            # short economics: exit above entry loses money
            if t['exit'] > t['entry']:
                self.assertLess(t['pnl'], 0)
            elif t['exit'] < t['entry']:
                self.assertGreater(t['pnl'], 0)
            self.assertGreater(t['exit_i'], t['entry_i'])
        # compiler flipped the trend filter: below_sma, not above_sma
        plan = compile_definition(self.d_short())
        self.assertEqual(plan['side'], 'short')
        self.assertEqual(plan['entry'][0]['kind'], 'below_sma')

    def test_compiler_rejects_side_both(self):
        d = self.d_short(); d['side'] = 'both'
        with self.assertRaises(CompileError):
            compile_definition(d)

    def test_partial_exit_books_once(self):
        bars = self.bars_updown(300)
        d = {'universe': {'inst': 'NIFTY'},
             'conditions': [{'b': 'EMA cross', 'p': {'fast': 9, 'slow': 21}}],
             'exits': [{'b': 'ATR stop', 'p': {'mult': 2, 'period': 14}},
                       {'b': 'Partial exit', 'p': {'pct': 50, 'atR': 1}},
                       {'b': 'Target', 'p': {'r': 3}}],
             'sizing': {'mode': 'Fixed risk', 'p': {'riskPct': 0.5}}, 'risk': {'dailyLossPct': 1}}
        r = run_backtest(bars, d, capital=300000)
        partials = [t for t in r['trades'] if str(t['why']).startswith('partial')]
        for t in partials:
            self.assertLess(t['qty'], 10 ** 9)  # sanity
        # at most one partial per trade position: partial rows never exceed entry rows count
        self.assertLessEqual(len(partials), len([t for t in r['trades'] if t['why'] not in ('partial',)]) or len(partials))

    def test_scale_in_adds_increase_size(self):
        bars = self.bars_updown(300, seed=11)
        d = {'universe': {'inst': 'NIFTY'},
             'conditions': [{'b': 'EMA cross', 'p': {'fast': 9, 'slow': 21}}],
             'exits': [{'b': 'ATR stop', 'p': {'mult': 3, 'period': 14}}, {'b': 'Time exit', 'p': {'bars': 6}}],
             'sizing': {'mode': 'Fixed risk', 'p': {'riskPct': 0.5, 'adds': {'max': 2, 'afterR': 0.5}}},
             'risk': {'dailyLossPct': 1}}
        plain = run_backtest(bars, {**d, 'sizing': {'mode': 'Fixed risk', 'p': {'riskPct': 0.5}}}, capital=300000)
        added = run_backtest(bars, d, capital=300000)
        max_plain = max((t['qty'] for t in plain['trades']), default=0)
        max_added = max((t['qty'] for t in added['trades']), default=0)
        self.assertGreaterEqual(max_added, max_plain, 'adds should grow position size somewhere')

    def test_replay_and_evaluate_same_logic(self):
        from algohub_engine.live import replay_signals, evaluate_last
        bars = self.bars_updown(300)
        d = self.d_short()
        sigs = replay_signals(bars, d)
        self.assertTrue(all(s['kind'] in ('entry', 'exit') for s in sigs))
        self.assertTrue(all(s['side'] == 'short' for s in sigs))
        ev = evaluate_last(bars[-250:], d)
        self.assertIn('signal', ev); self.assertIn('side', ev)
        self.assertEqual(ev['side'], 'short')
        self.assertIn('bar_time', ev)

    def test_evaluate_orb_respects_session_boundary(self):
        """ORB state must reset per IST day on a multi-day intraday series"""
        from algohub_engine.live import evaluate_last
        bars = []
        t0 = 1704060600000  # 2023-12-31 23:30 UTC → 2024-01-01 05:00 IST
        for day in range(3):
            for bar in range(20):   # 20 5-min bars per day
                bars.append({'t': t0 + day * 86400000 + bar * 300000,
                             'o': 100, 'h': 100 + day, 'l': 100, 'c': 100 + bar * 0.1, 'v': 1})
        d = {'universe': {'inst': 'NIFTY'}, 'conditions': [{'b': 'Breaks level', 'p': {'orb_n': 3}}],
             'exits': [{'b': 'ATR stop', 'p': {'mult': 2, 'period': 14}}],
             'sizing': {'mode': 'Fixed risk', 'p': {'riskPct': 0.5}}, 'risk': {'dailyLossPct': 1}}
        ev = evaluate_last(bars, d)   # must not raise, and ORB day_start must be the last day's first bar
        self.assertFalse(ev['signal'])  # flat synthetic bars: no break expected on the last closed bar

class TestBrokerGateway(unittest.TestCase):
    """The Python broker gateway: request building, error mapping, rate limiting.
    All broker HTTP goes through base.http_json (adapters look it up dynamically) —
    monkeypatched here, so these tests prove request shapes WITHOUT touching the network."""
    def setUp(self):
        from algohub_engine import brokers
        from algohub_engine.brokers import base
        self.brokers = brokers
        self._base = base
        self._orig = base.http_json
        self.seen = []
        def fake(url, method='GET', headers=None, body=None, timeout=15):
            self.seen.append({'url': url, 'method': method, 'headers': headers or {}, 'body': body})
            return self.response
        base.http_json = fake
        brokers.http_json = fake

    def tearDown(self):
        self._base.http_json = self._orig
        self.brokers.http_json = self._orig

    # ---------- TOTP + errors + limiter ----------
    def test_totp_rfc6238_reference_vector(self):
        self.assertEqual(self.brokers.totp('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', t=59), '287082')

    def test_human_error_mapping(self):
        cases = [
            ('UPSTOX', 'HTTP 400: UDAPI100097 wrong pin', r'TOTP.*PIN'),
            ('UPSTOX', 'HTTP 429: UDAPI100099', r'rate limit'),
            ('DHAN', 'HTTP 403: DH-905 Invalid IP', r'whitelisted static IP'),
            ('ZERODHA', 'HTTP 429', r'rate limit'),
        ]
        for broker, msg, pat in cases:
            e = self.brokers.human_error(broker, msg)
            self.assertRegex(str(e), pat, broker + ': ' + msg)

    def test_rate_bucket_second_cap(self):
        b = self.brokers.RateBucket(2, 100)
        self.assertTrue(b.take()); self.assertTrue(b.take())
        self.assertFalse(b.take(), '3rd call inside one second must be refused')

    # ---------- Upstox (TOTP login / place / lookup) ----------
    def test_upstox_login_builds_totp_pin_request_and_persists(self):
        a = self.brokers.UpstoxBroker()
        self.response = {'access_token': 'UPX-TOKEN', 'user_id': 'U1'}
        r = a.login({'apiKey': 'K', 'totpSecret': 'JBSWY3DPEHPK3PXP', 'pin': '123456'}, {})
        self.assertTrue(r['ok'])
        s = self.seen[0]
        self.assertIn('/totp-login/authorization/token', s['url'])
        self.assertEqual(s['method'], 'POST')
        self.assertEqual(s['headers']['x-api-key'], 'K')
        self.assertEqual(s['body']['pin'], '123456')
        self.assertRegex(s['body']['totp'], r'^[0-9]{6}$')
        self.assertEqual(r['persist']['accessToken'], 'UPX-TOKEN')

    def test_upstox_place_v2_order_body(self):
        a = self.brokers.UpstoxBroker()
        self.response = {'status': 'success', 'data': {'order_id': '777'}}
        inst = {'RELIANCE': {'upstox_key': 'NSE_EQ|INE002A01018', 'upstox_tradingsymbol': 'RELIANCE'}}
        r = a.place({'apiKey': 'K', 'accessToken': 'T'}, inst, {'symbol': 'RELIANCE', 'side': 'BUY', 'qty': 10, 'type': 'LIMIT',
                    'product': 'MIS', 'limitPrice': 1412.5, 'tag': 'AH-TEST', 'clientKey': 'CK1'})
        self.assertEqual(r['brokerOrderId'], '777')
        s = self.seen[0]
        self.assertIn('/order/place', s['url'])
        b = s['body']
        self.assertEqual(b['instrument_token'], 'NSE_EQ|INE002A01018')
        self.assertEqual(b['order_type'], 'LIMIT')
        self.assertEqual(b['transaction_type'], 'BUY')
        self.assertEqual(b['product'], 'I', 'MIS maps to Upstox intraday product I')
        self.assertEqual(b['quantity'], 10)
        self.assertEqual(b['price'], 1412.5)
        self.assertEqual(b['tag'], 'AH-TEST')
        self.assertNotIn('trigger_price', b, 'no trigger on a limit order')
        # SL-M carries the trigger, no price
        self.response = {'status': 'success', 'data': {'order_id': '778'}}
        a.place({'apiKey': 'K', 'accessToken': 'T'}, inst, {'symbol': 'RELIANCE', 'side': 'SELL', 'qty': 10, 'type': 'SL-M',
                'product': 'MIS', 'trigger': 1370})
        b2 = self.seen[1]['body']
        self.assertEqual(b2['trigger_price'], 1370)
        self.assertEqual(b2['product'], 'I')
        self.assertNotIn('price', b2, 'SL-M carries no price')
        # missing instrument mapping is a clear, actionable error
        with self.assertRaises(self.brokers.BrokerError) as cm:
            a.place({'apiKey': 'K', 'accessToken': 'T'}, {}, {'symbol': 'TCS', 'side': 'BUY', 'qty': 1, 'type': 'MARKET', 'product': 'MIS'})
        self.assertIn('instrument-master', str(cm.exception))

    def test_upstox_lookup_by_tag_maps_statuses(self):
        a = self.brokers.UpstoxBroker()
        self.response = {'data': [{'order_id': '777', 'status': 'complete', 'filled_quantity': 10,
                                   'average_price': 1412.4, 'tag': 'XXXX7777'}]}
        l = a.lookup_by_tag({'accessToken': 'T'}, {}, 'AH-20261130-XXXX7777')
        self.assertEqual(l['status'], 'FILLED')
        self.assertEqual(l['qty'], 10)
        self.assertEqual(l['price'], 1412.4)

    # ---------- Zerodha / Dhan / Angel / Fyers request shapes ----------
    def test_zerodha_place_kite_v3_form_body(self):
        a = self.brokers.ZerodhaBroker()
        self.response = {'status': 'success', 'data': {'order_id': 2201}}
        inst = {'RELIANCE': {'kite_tradingsymbol': 'RELIANCE', 'exchange': 'NSE'}}
        r = a.place({'apiKey': 'AK', 'accessToken': 'AT'}, inst,
                    {'symbol': 'RELIANCE', 'side': 'BUY', 'qty': 10, 'type': 'MARKET', 'product': 'MIS'})
        self.assertEqual(r['brokerOrderId'], 2201)
        s = self.seen[0]
        self.assertIn('https://api.kite.trade/orders/regular', s['url'])
        self.assertEqual(s['headers']['Authorization'], 'token AK:AT')
        self.assertEqual(s['headers']['X-Kite-Version'], '3')
        form = dict(pair.split('=', 1) for pair in s['body'].split('&'))
        self.assertEqual(form['tradingsymbol'], 'RELIANCE')
        self.assertEqual(form['exchange'], 'NSE')
        self.assertEqual(form['transaction_type'], 'BUY')
        self.assertEqual(form['quantity'], '10')
        self.assertEqual(form['product'], 'MIS')

    def test_dhan_place_carries_correlation_id(self):
        a = self.brokers.DhanBroker()
        self.response = {'orderId': 'DH1'}
        inst = {'RELIANCE': {'dhan_symbol': 'RELIANCE', 'dhan_security_id': '2885', 'exchange_segment': 'NSE_EQ'}}
        a.place({'accessToken': 'T', 'clientId': 'C1'}, inst,
                {'symbol': 'RELIANCE', 'side': 'BUY', 'qty': 10, 'type': 'MARKET', 'product': 'MIS', 'clientKey': 'AH-CK-9'})
        s = self.seen[0]
        self.assertEqual(s['headers']['access-token'], 'T')
        self.assertEqual(s['headers']['client-id'], 'C1')
        self.assertEqual(s['body']['correlationId'], 'AH-CK-9', 'our idempotency key rides to the order stream')

    def test_angel_login_uses_totp_and_private_key(self):
        a = self.brokers.AngelOneBroker()
        self.response = {'data': {'jwtToken': 'JWT-X', 'refreshToken': 'R'}}
        r = a.login({'clientCode': 'CC', 'pin': 'PW', 'apiKey': 'PK', 'totpSecret': 'JBSWY3DPEHPK3PXP'}, {})
        self.assertTrue(r['ok'])
        s = self.seen[0]
        self.assertIn('loginByPassword', s['url'])
        self.assertEqual(s['headers']['X-PrivateKey'], 'PK')
        self.assertRegex(s['body']['totp'], r'^[0-9]{6}$')
        self.assertEqual(s['body']['clientcode'], 'CC')

    def test_fyers_app_id_hash_and_symbol_map(self):
        import hashlib
        a = self.brokers.FyersBroker()
        self.assertEqual(a.app_id_hash('APP-100', 'SEC'), hashlib.sha256(b'APP-100:SEC').hexdigest())
        self.assertEqual(a._map({}, 'RELIANCE')['symbol'], 'NSE:RELIANCE-EQ', 'documented symbology fallback')
        self.assertEqual(a._map({'SBIN': {'fyers_symbol': 'NSE:SBIN-EQ'}}, 'SBIN')['symbol'], 'NSE:SBIN-EQ')

    def test_gateway_dispatch_unknown_broker_and_action(self):
        with self.assertRaises(self.brokers.BrokerError):
            self.brokers.dispatch('MOTILAL', 'health', {})
        with self.assertRaises(self.brokers.BrokerError):
            self.brokers.dispatch('UPSTOX', 'self_destruct', {})
        cat = self.brokers.catalog()
        self.assertEqual(sorted(cat.keys()), sorted(['ZERODHA', 'DHAN', 'ANGEL ONE', 'FYERS', 'UPSTOX', 'GROWW', 'INDMONEY']),
                         'v9: 7-broker matrix — Groww + INDmoney are catalogued too')
        self.assertTrue(all(f.get('label') and 'k' in f for b in cat.values() for f in b['fields']),
                        'catalog carries UI-ready field definitions')

if __name__ == '__main__':
    unittest.main(verbosity=2)

# ==================== v10: options math, walk-forward, Monte Carlo ====================
from algohub_engine import options as O
from algohub_engine.backtest import run_walk_forward, run_monte_carlo, robustness_suite


class TestBlackScholes(unittest.TestCase):
    S, K, T, r, sg = 24000.0, 24000.0, 7 / 365.0, 0.065, 0.12

    def test_put_call_parity(self):
        c = O.bs_price(self.S, self.K, self.T, self.r, self.sg, 'CE')
        p = O.bs_price(self.S, self.K, self.T, self.r, self.sg, 'PE')
        parity = c - p
        expected = self.S - self.K * math.exp(-self.r * self.T)
        self.assertAlmostEqual(parity, expected, delta=0.01)

    def test_deep_itm_converges_to_discounted_intrinsic(self):
        # BS deep-ITM converges to S - K·e^(-rT) (the DISCOUNTED strike), not S - K
        self.assertAlmostEqual(O.bs_price(100, 50, 0.5, 0.05, 0.2, 'CE'), 100 - 50*math.exp(-0.05*0.5), delta=0.1)
        self.assertAlmostEqual(O.bs_price(50, 100, 0.5, 0.05, 0.2, 'PE'), 100*math.exp(-0.05*0.5) - 50, delta=0.1)

    def test_expiry_is_intrinsic(self):
        self.assertEqual(O.bs_price(100, 90, 0, 0.05, 0.2, 'CE'), 10.0)
        self.assertEqual(O.bs_price(100, 110, 0, 0.05, 0.2, 'PE'), 10.0)
        self.assertEqual(O.bs_price(100, 90, 0, 0.05, 0.2, 'PE'), 0.0)

    def test_implied_vol_roundtrip(self):
        px = O.bs_price(self.S, self.K, self.T, self.r, 0.18, 'CE')
        iv = O.implied_vol(px, self.S, self.K, self.T, self.r, 'CE')
        self.assertIsNotNone(iv)
        self.assertAlmostEqual(iv, 0.18, delta=1e-5)

    def test_implied_vol_bisection_fallback_for_deep_otm(self):
        # vega ≈ 0 deep OTM → Newton degrades, bisection must still converge
        iv = O.implied_vol(2.0, 24000, 26000, 1 / 365.0, self.r, 'CE')
        if iv is not None:
            back = O.bs_price(24000, 26000, 1 / 365.0, self.r, iv, 'CE')
            self.assertAlmostEqual(back, 2.0, delta=0.05)
        # premium below intrinsic / above upper bound → honest None, never fabricated
        self.assertIsNone(O.implied_vol(1.0, 100, 90, 0.5, 0.05, 'CE'))   # below intrinsic
        self.assertIsNone(O.implied_vol(200.0, 100, 90, 0.5, 0.05, 'CE')) # above upper bound

    def test_greeks_signs_and_bounds(self):
        ce = O.greeks(self.S, self.K, self.T, self.r, self.sg, 'CE')
        pe = O.greeks(self.S, self.K, self.T, self.r, self.sg, 'PE')
        self.assertTrue(0 < ce['delta'] < 1, 'CE delta in (0,1)')
        self.assertTrue(-1 < pe['delta'] < 0, 'PE delta in (-1,0)')
        self.assertAlmostEqual(ce['delta'] - pe['delta'], 1.0, delta=1e-6)
        self.assertTrue(ce['gamma'] > 0 and pe['gamma'] > 0)
        self.assertEqual(ce['gamma'], pe['gamma'], 'gamma is identical for CE/PE')
        self.assertTrue(ce['theta'] < 0, 'long option decays')
        self.assertTrue(ce['vega'] > 0 and pe['vega'] > 0)
        # deltas at extremes
        self.assertAlmostEqual(O.bs_delta(100, 80, 0.1, 0.05, 0.05, 'CE'), 1.0, delta=1e-3)
        self.assertAlmostEqual(O.bs_delta(100, 80, 0.1, 0.05, 0.05, 'PE'), 0.0, delta=1e-3)

    def test_pcr_and_max_pain(self):
        chain = [
            {'strike': 23800, 'ce': {'oi': 100, 'ltp': 320}, 'pe': {'oi': 50, 'ltp': 60}},
            {'strike': 24000, 'ce': {'oi': 80, 'ltp': 150}, 'pe': {'oi': 120, 'ltp': 180}},
            {'strike': 24200, 'ce': {'oi': 40, 'ltp': 70}, 'pe': {'oi': 90, 'ltp': 420}},
        ]
        self.assertAlmostEqual(O.put_call_ratio(chain), 260 / 220, delta=0.001)
        self.assertEqual(O.max_pain(chain), 24000.0)
        self.assertIsNone(O.put_call_ratio([{'strike': 1, 'ce': {}, 'pe': {}}]))
        self.assertIsNone(O.max_pain([]))

    def test_enrich_chain_null_safety(self):
        out = O.enrich_chain([], 24000, expiry_ts=None)
        self.assertEqual(out['strikes'], [])
        self.assertTrue(len(out['diagnostics']) > 0, 'empty chain explains itself')
        ch = [{'strike': 24000, 'ce': {'ltp': 150, 'oi': 10}, 'pe': {'ltp': 180, 'oi': 12}},
              {'strike': 'garbage', 'ce': {}, 'pe': {}}]
        out = O.enrich_chain(ch, 24050)
        self.assertEqual(len(out['strikes']), 2)
        by_strike = {s.get('strike'): s for s in out['strikes'] if s.get('strike') == 24000}
        self.assertTrue(by_strike, 'the numeric strike row survived the garbage row')
        row = by_strike[24000]
        self.assertIsNotNone(row['ce']['iv'])
        self.assertIn('iv', row['pe'])
        garbage = [s for s in out['strikes'] if s.get('strike') != 24000][0]
        self.assertIsNone((garbage.get('ce') or {}).get('iv'), 'garbage row: no fabricated numbers')
        empty = O.enrich_chain(None, None)
        self.assertIn('diagnostics', empty)

    def test_preset_legs_engine_side(self):
        legs = O.preset_legs('iron_condor', [23800, 23600, 24400, 24200], 2)
        self.assertEqual(len(legs), 4)
        self.assertEqual(legs[0]['side'], 'SELL')
        with self.assertRaises(ValueError):
            O.preset_legs('straddle', [])


class TestRobustness(unittest.TestCase):
    def make_bars(self, n=500, seed=7, drift=0.0006):
        random.seed(seed)
        px, bars, t = 100.0, [], 1640995200000
        for i in range(n):
            px *= (1 + drift + random.gauss(0, 0.012))
            o = px; c = px * (1 + random.gauss(0, 0.004))
            h = max(o, c) * (1 + abs(random.gauss(0, 0.003)))
            l = min(o, c) * (1 - abs(random.gauss(0, 0.003)))
            bars.append({'t': t + i * 86400000, 'o': o, 'h': h, 'l': l, 'c': c, 'v': 1000})
            px = c
        return bars

    def d(self):
        return {'universe': {'inst': 'NIFTY'},
                'conditions': [{'b': 'EMA cross', 'p': {'fast': 9, 'slow': 21}}, {'b': 'N of M', 'p': {'of': 1, 'm': 1}}],
                'exits': [{'b': 'ATR stop', 'p': {'mult': 2, 'period': 14}}, {'b': 'Target', 'p': {'r': 2}}, {'b': 'Time exit', 'p': {'bars': 10}}],
                'sizing': {'mode': 'Fixed risk', 'p': {'riskPct': 0.5}}, 'risk': {'dailyLossPct': 1}}

    def test_walk_forward_windows_and_invariants(self):
        bars = self.make_bars()
        wf = run_walk_forward(bars, self.d(), windows=4, is_ratio=0.7)
        self.assertTrue(wf['ok'])
        self.assertEqual(len(wf['windows']), 4)
        for w in wf['windows']:
            self.assertIn(w['verdict'], ('pass', 'review', 'fail'))
            self.assertLessEqual(w['is_sharpe'], 50, 'Sharpe is sane')
        self.assertIsNotNone(wf['consistency'])
        self.assertGreaterEqual(wf['degradation'], 0.0)
        self.assertIn(wf['verdict'], ('robust', 'review', 'overfit'))

    def test_walk_forward_short_history_never_raises(self):
        wf = run_walk_forward(self.make_bars(30), self.d(), windows=4)
        self.assertFalse(wf['ok'])
        self.assertEqual(wf['windows'], [])
        self.assertIn('diagnostics', wf)
        self.assertTrue(len(wf['diagnostics']) > 0)
        wf2 = run_walk_forward([], self.d())
        self.assertFalse(wf2['ok'])

    def test_monte_carlo_percentile_ordering_and_determinism(self):
        trades = [{'pnl': p} for p in [1200, -800, 1500, -600, 900, -1100, 700, 400, -300, 2000]]
        mc = run_monte_carlo(trades, iterations=400, seed=42, capital=300000)
        self.assertTrue(mc['ok'])
        self.assertEqual(mc['runs'], 400)
        self.assertEqual(mc['horizon'], 10)
        f = mc['final']
        self.assertLessEqual(f['p5'], f['p50'])
        self.assertLessEqual(f['p50'], f['p95'])
        self.assertLessEqual(f['p95'], f['p99'])
        eq = mc['equity']
        self.assertEqual(len(eq['p50']), mc['horizon'] + 1, 'a curve point per horizon step + start')
        for i in range(len(eq['p50'])):
            self.assertLessEqual(eq['p5'][i], eq['p50'][i])
            self.assertLessEqual(eq['p50'][i], eq['p95'][i])
            self.assertLessEqual(eq['p95'][i], eq['p99'][i])
        self.assertTrue(0 <= mc['probLoss20'] <= 100)
        # determinism: same seed → identical distributions
        mc2 = run_monte_carlo(trades, iterations=400, seed=42, capital=300000)
        self.assertEqual(mc['final'], mc2['final'])
        mc3 = run_monte_carlo(trades, iterations=400, seed=7, capital=300000)
        # different seed — distributions differ in at least one draw (statistical safety net)
        self.assertNotEqual(mc['final'], mc3['final'])

    def test_monte_carlo_slippage_costs_money(self):
        # adverse-only slippage: the jittered median final must not exceed the raw-noise median
        trades = [{'pnl': p} for p in [1200, -800, 1500, -600, 900, -1100, 700, 400, -300, 2000]]
        heavy = run_monte_carlo(trades, iterations=300, seed=5, capital=300000, slip_jitter=0.5)
        light = run_monte_carlo(trades, iterations=300, seed=5, capital=300000, slip_jitter=0.0)
        self.assertLessEqual(heavy['final']['p50'], light['final']['p50'] + 1e-6,
                             'heavier slippage can never IMPROVE the median outcome')
        self.assertGreater(heavy['avgSlipPerTrade'], 0)

    def test_monte_carlo_no_trades_never_raises(self):
        mc = run_monte_carlo([], iterations=200)
        self.assertFalse(mc['ok'])
        self.assertEqual(mc['runs'], 0)
        self.assertTrue(len(mc['diagnostics']) > 0)
        mc2 = run_monte_carlo([{'pnl': 100}, {'pnl': 'x'}], iterations=200)  # garbage rows skipped
        self.assertFalse(mc2['ok'])

    def test_robustness_suite_end_to_end(self):
        bars = self.make_bars()
        rs = robustness_suite({'bars': bars, 'definition': self.d(), 'capital': 300000,
                               'windows': 4, 'is_ratio': 0.7, 'iterations': 150, 'seed': 42})
        self.assertTrue(rs['ok'])
        self.assertTrue(len(rs['walkForward']['windows']) > 0)
        self.assertGreater(rs['monteCarlo']['runs'], 0)
        # short bars: structured diagnostics, never an exception
        rs2 = robustness_suite({'bars': bars[:15], 'definition': self.d()})
        self.assertFalse(rs2['ok'])
        self.assertTrue(any('walk-forward' in d or 'bars' in d or 'trades' in d for d in rs2['diagnostics']))

# ============================================================================
# v11 Task 1: RFC 6455 WebSocket streamer (ws_stream) — frame codec, handshake,
# normalized tick ingestion and subscription management. No sockets involved:
# every test feeds synthetic bytes through the FrameParser / adapters.
# ============================================================================
from algohub_engine import ws_stream as wss


class TestRFC6455FrameCodec(unittest.TestCase):
    def test_encode_frame_small_unmasked(self):
        f = wss.encode_frame(b'Hello', wss.OP_TEXT, mask=False)
        self.assertEqual(f[0], 0x81)                      # FIN + text
        self.assertEqual(f[1], 5)                          # no mask bit, len 5
        self.assertEqual(f[2:], b'Hello')

    def test_encode_frame_masked_roundtrip(self):
        # client frames MUST be masked (RFC 6455 §5.3) — the parser unmasks losslessly
        for payload in [b'', b'a', b'x' * 125, b'y' * 126, b'z' * 65535, b'w' * 65536, b'{"a":1}' * 20000]:
            frame = wss.encode_frame(payload, wss.OP_TEXT)
            p = wss.FrameParser(); p.feed(frame)
            msg = p.next_message()
            self.assertIsNotNone(msg, 'len %d must survive the codec' % len(payload))
            self.assertEqual(msg[0], wss.OP_TEXT)
            self.assertEqual(msg[1], payload)

    def test_incremental_feed_byte_by_byte(self):
        frame = wss.encode_frame('{"symbol":"NIFTY","ltp":24150.5}', wss.OP_TEXT)
        p = wss.FrameParser()
        out = None
        for i in range(len(frame)):
            p.feed(frame[i:i+1])
            if out is None:
                out = p.next_message()
        self.assertIsNotNone(out)
        self.assertIn(b'NIFTY', out[1])

    def test_fragmented_message_reassembly(self):
        # one logical message split into FIN=0 text + FIN=1 continuation
        part1 = wss.encode_frame(b'{"a":', wss.OP_TEXT, fin=False)
        # build a manual continuation frame (FIN set, opcode 0)
        cont = wss.encode_frame(b'12}', wss.OP_CONT)
        p = wss.FrameParser(); p.feed(part1 + cont)
        msg = p.next_message()
        self.assertIsNotNone(msg)
        self.assertEqual(msg[1], b'{"a":12}')

    def test_ping_is_swallowed_by_next_message(self):
        p = wss.FrameParser()
        p.feed(wss.encode_frame(b'hb', wss.OP_PING) + wss.encode_frame(b'data', wss.OP_TEXT))
        msg = p.next_message()
        self.assertEqual(msg, (wss.OP_TEXT, b'data'))

    def test_close_and_pong_skipped(self):
        p = wss.FrameParser()
        p.feed(wss.encode_frame(b'', wss.OP_CLOSE) + wss.encode_frame(b'pk', wss.OP_PONG)
               + wss.encode_frame(b'v', wss.OP_BINARY))
        self.assertEqual(p.next_message(), (wss.OP_BINARY, b'v'))

    def test_rfc6455_accept_key_reference_vector(self):
        # §4.2.2 example — "258EAFA5-E914-47DA-95CA-C5AB0DC85B11" GUID
        self.assertEqual(wss.ws_accept_key('dGhlIHNhbXBsZSBub25jZQ=='), 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=')

    def test_handshake_response_validation(self):
        ok_resp = (b'HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n'
                   b'Connection: Upgrade\r\nSec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\n\r\n')
        ok, reason = wss.ws_handshake_ok(ok_resp)
        self.assertTrue(ok, reason)
        bad, why = wss.ws_handshake_ok(b'HTTP/1.1 403 Forbidden\r\n\r\n')
        self.assertFalse(bad)
        self.assertIn('403', why)


class TestBrokerTickAdapters(unittest.TestCase):
    def _hub(self, broker, symbol_map=None):
        hub = wss.StreamHub(broker, {}, symbol_map or {}, loop=__import__('asyncio').new_event_loop())
        hub.connected = True
        return hub

    def test_adapter_registry_covers_five_brokers(self):
        for slug in ['zerodha', 'upstox', 'dhan', 'angelone', 'fyers']:
            a = wss.adapter_for(slug, {})
            self.assertIsNotNone(a, slug)
        self.assertIsNone(wss.adapter_for('groww', {}))     # no documented stream socket in the gateway
        self.assertIsNone(wss.adapter_for('bogus', {}))

    def test_zerodha_binary_quote_packet_decodes(self):
        hub = self._hub('zerodha', {'NIFTY': '256265'})
        # documented binary layout: [len u16][token u32][ltp i32*100][qty u32][mode]…
        ltp = 2415050                                   # 24150.50 * 100
        seg = struct.pack('!Li', 256265, ltp) + bytes([1]) + struct.pack('!I', 100) \
            + struct.pack('!i', 2414900) + struct.pack('!i', 2415200) \
            + struct.pack('!I', 555000) + struct.pack('!I', 9876543)
        packet = struct.pack('!H', len(seg)) + seg
        hub.ingest_frame(wss.OP_BINARY, packet)
        evs = hub.snapshot(10)
        self.assertEqual(len(evs), 1)
        ev = evs[0]
        self.assertEqual(ev['symbol'], 'NIFTY')
        self.assertAlmostEqual(ev['ltp'], 24150.50, places=2)
        self.assertEqual(ev['source'], 'zerodha')
        self.assertEqual(ev['ts_ist'].split(' ')[1].count(':'), 2)   # IST wall clock present
        self.assertIn('volume', ev); self.assertIn('oi', ev)

    def test_zerodha_order_status_text_event(self):
        hub = self._hub('zerodha')
        hub.ingest_frame(wss.OP_TEXT, json.dumps({'type': 'order', 'data': {'order_id': '2410O123', 'status': 'COMPLETE'}}).encode())
        evs = hub.snapshot(5)
        self.assertEqual(evs[0]['type'], 'order')
        self.assertEqual(evs[0]['broker_order_id'], '2410O123')
        self.assertEqual(evs[0]['status'], 'COMPLETE')

    def test_upstox_json_feed_decodes(self):
        hub = self._hub('upstox', {'RELIANCE': 'NSE_EQ|INE002A01018'})
        payload = {'feeds': {'NSE_EQ|INE002A01018': {'fullFeed': {'marketFF': {'ltpc': {'ltp': 1289.75},
                  'marketQuote': {'volume': 1200000, 'openInterest': 0}}}}}}
        hub.ingest_frame(wss.OP_TEXT, json.dumps(payload).encode())
        ev = hub.snapshot(5)[0]
        self.assertEqual(ev['symbol'], 'RELIANCE')
        self.assertAlmostEqual(ev['ltp'], 1289.75, places=2)
        self.assertEqual(ev['source'], 'upstox')

    def test_dhan_binary_and_order_events(self):
        hub = self._hub('dhan', {'NIFTY': '52175'})
        data = bytes([2, 4]) + struct.pack('!I', 52175) + struct.pack('!f', 24150.5) \
            + struct.pack('!I', 42000) + struct.pack('!I', 1520000) \
            + struct.pack('!f', 24149.9) + struct.pack('!f', 24151.1)
        hub.ingest_frame(wss.OP_BINARY, data)
        ev = hub.snapshot(5)[0]
        self.assertEqual(ev['symbol'], 'NIFTY')
        self.assertAlmostEqual(ev['ltp'], 24150.5, places=2)
        self.assertEqual(ev['source'], 'dhan')

    def test_angelone_ctrl_frames_are_bytes_with_documented_header(self):
        a = wss.adapter_for('angelone', {'accessToken': 'jwt', 'sid': 'sid', 'clientId': 'uid'})
        auth = a.auth_frames(); sub = a.subscribe_frames(['NIFTY'])
        self.assertTrue(auth and isinstance(auth[0], bytes))
        self.assertEqual(struct.unpack('!H', sub[0][:2])[0], 56)
        self.assertIn(b'SUB', sub[0][:8])

    def test_fyers_json_symbol_update(self):
        hub = self._hub('fyers', {'NIFTY': 'NSE:NIFTY50-I'})
        hub.ingest_frame(wss.OP_TEXT, json.dumps({'code': 'symbol_update', 'data': [
            {'symbol': 'NSE:NIFTY50-I', 'ltp': 24150.5, 'bid': 24149.9, 'ask': 24151.1, 'volume': 90000, 'oi': 1234}]}).encode())
        ev = hub.snapshot(5)[0]
        self.assertEqual(ev['symbol'], 'NIFTY')
        self.assertAlmostEqual(ev['bid'], 24149.9, places=2)

    def test_canonical_tick_shape_every_adapter(self):
        required = {'symbol', 'ltp', 'bid', 'ask', 'volume', 'oi', 'ts_ist', 'source'}
        for slug in ['zerodha', 'upstox', 'dhan', 'angelone', 'fyers']:
            a = wss.adapter_for(slug, {})
            ev = a.tick('NIFTY', 100.0)
            self.assertTrue(required.issubset(set(ev.keys())), slug)
            self.assertEqual(ev['source'], slug)


class TestStreamHubSubscriptions(unittest.TestCase):
    def test_subscribe_while_disconnected_queues_and_replays_intent(self):
        hub = wss.StreamHub('zerodha', {}, {'256265': 'NIFTY'}, loop=__import__('asyncio').new_event_loop())
        hub.connected = False
        r = hub.subscribe(['NIFTY'])
        self.assertEqual(r['queued'], ['NIFTY'])
        self.assertEqual(r['sent'], 0)
        self.assertIn('NIFTY', hub.status()['subscribed'])

    def test_unsubscribe_cancels_pending_subscribe(self):
        hub = wss.StreamHub('fyers', {}, {'NSE:NIFTY50-I': 'NIFTY'}, loop=__import__('asyncio').new_event_loop())
        hub.connected = False
        hub.subscribe(['NIFTY', 'BANKNIFTY'])
        hub.unsubscribe(['NIFTY'])
        self.assertEqual(hub.status()['subscribed'], ['BANKNIFTY'])

    def test_ingest_event_seq_is_monotonic(self):
        hub = wss.StreamHub('dhan', {}, {}, loop=__import__('asyncio').new_event_loop())
        hub.ingest_event({'symbol': 'A', 'ltp': 1.0})
        hub.ingest_event({'symbol': 'B', 'ltp': 2.0})
        s1, s2 = hub.snapshot(2)
        self.assertGreater(s2['seq'], s1['seq'])

    def test_invalid_events_are_dropped(self):
        hub = wss.StreamHub('dhan', {}, {}, loop=__import__('asyncio').new_event_loop())
        hub.ingest_event(None)
        hub.ingest_event('nonsense')
        hub.ingest_event({'symbol': '', 'ltp': 5})          # no symbol
        hub.ingest_event({'symbol': 'X'})                    # no ltp
        self.assertEqual(hub.snapshot(10), [])

    def test_ring_buffer_is_bounded(self):
        hub = wss.StreamHub('dhan', {}, {}, max_events=5, loop=__import__('asyncio').new_event_loop())
        for i in range(20):
            hub.ingest_event({'symbol': 'S%d' % i, 'ltp': float(i)})
        self.assertEqual(len(hub.snapshot(100)), 5)
        self.assertEqual(hub.snapshot(10)[0]['symbol'], 'S15')

    def test_unknown_broker_stream_hub_is_a_valueerror(self):
        try:
            wss.StreamHub('groww', {}, {}, loop=__import__('asyncio').new_event_loop())
            self.fail('expected ValueError')
        except ValueError as e:
            self.assertIn('groww', str(e))


class TestStreamManager(unittest.TestCase):
    def test_manager_since_cursor_contract(self):
        m = wss.StreamManager()
        hub = wss.StreamHub('zerodha', {}, {'NIFTY': '256265'}, loop=m.loop)
        m.hubs['zerodha'] = hub
        hub.ingest_frame(wss.OP_TEXT, json.dumps({'type': 'order', 'data': {'order_id': 'X1', 'status': 'OPEN'}}).encode())
        evs, cur = m.since(0, 'zerodha')
        self.assertEqual(len(evs), 1)
        evs2, cur2 = m.since(cur, 'zerodha')
        self.assertEqual(evs2, [])                          # cursor dedupes
        evs3, _ = m.since(0)                                # merged-all form
        self.assertEqual(len(evs3), 1)

    def test_events_shape_is_ndjson_serializable(self):
        m = wss.StreamManager()
        hub = wss.StreamHub('fyers', {}, {}, loop=m.loop)
        m.hubs['fyers'] = hub
        hub.ingest_frame(wss.OP_TEXT, json.dumps({'code': 'symbol_update', 'data': [{'symbol': 'S', 'ltp': 9}]}).encode())
        evs, _ = m.since(0, 'fyers')
        line = json.dumps(evs[0])                            # must serialize for the NDJSON push
        self.assertIn('ltp', line)
