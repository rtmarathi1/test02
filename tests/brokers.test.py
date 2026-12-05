#!/usr/bin/env python3
"""Broker HTTP-contract tests (2026 compliance) — the wire layer of the Python gateway.

Every test monkeypatches the gateway's wire layer (base.http_json), captures
(url, method, headers, body) and asserts the EXACT request the gateway must make:
2026 endpoint URLs, auth headers, serialized payloads and the response parsers.
No network access happens.
Run with: python3 tests/brokers.test.py"""
import json, os, sys, unittest, urllib.parse
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'engine'))
from algohub_engine import brokers as B
from algohub_engine.brokers import base as BBase      # adapters call base.http_json dynamically

CAPTURED = []
RESPONSES = {}

def fake_http(url, method='GET', headers=None, body=None, timeout=15):
    CAPTURED.append({'url': url, 'method': method, 'headers': headers or {},
                     'body': body})
    return RESPONSES.get(url.split('?')[0] + '|' + method, {})

class HttpContract(unittest.TestCase):
    def setUp(self):
        self._real = BBase.http_json
        BBase.http_json = fake_http       # the adapters' actual lookup point
        B.http_json = fake_http           # package-level alias (compat)
        CAPTURED.clear(); RESPONSES.clear()

    @staticmethod
    def body_of(c):
        """http_json receives both str (urlencoded/JSON) and dict (adapter-passed) bodies."""
        b = c['body']
        return json.loads(b) if isinstance(b, str) else b

    def tearDown(self):
        BBase.http_json = self._real
        B.http_json = self._real

    # ---------- response stub helpers ----------
    def resp(self, url, method, obj):
        RESPONSES[url.split('?')[0] + '|' + method] = obj

    # ---------------------------------------------------------------- ZERODHA (Kite v3)
    def kite(self):
        return {'apiKey': 'kk', 'accessToken': 'tt'}

    def test_kite_place_exact_url_headers_and_body(self):
        self.resp('https://api.kite.trade/orders/regular', 'POST',
                  {'status': 'success', 'data': {'order_id': '25110201'}})
        r = B.dispatch('ZERODHA', 'place', {'config': self.kite(), 'instruments': {},
                                            'order': {'symbol': 'NIFTY', 'side': 'BUY', 'qty': 75,
                                                      'type': 'LIMIT', 'product': 'NRML', 'limitPrice': 24000.5,
                                                      'tag': 'AH-test'}})
        c = CAPTURED[-1]
        self.assertEqual(c['url'], 'https://api.kite.trade/orders/regular')
        self.assertEqual(c['method'], 'POST')
        self.assertEqual(c['headers']['Authorization'], 'token kk:tt')
        self.assertEqual(c['headers']['X-Kite-Version'], '3')
        body = urllib.parse.parse_qs(c['body'])
        self.assertEqual(body['tradingsymbol'], ['NIFTY'])
        self.assertEqual(body['exchange'], ['NFO'])
        self.assertEqual(body['transaction_type'], ['BUY'])
        self.assertEqual(body['quantity'], ['75'])
        self.assertEqual(body['order_type'], ['LIMIT'])
        self.assertEqual(body['price'], ['24000.5'])
        self.assertEqual(body['validity'], ['DAY'])
        self.assertNotIn('market_protection', body, 'LIMIT orders carry no market_protection')
        self.assertEqual(r['brokerOrderId'], '25110201')
        self.assertEqual(r['status'], 'SUBMITTED')

    def test_kite_market_order_carries_market_protection(self):
        self.resp('https://api.kite.trade/orders/regular', 'POST',
                  {'status': 'success', 'data': {'order_id': 'x1'}})
        B.dispatch('ZERODHA', 'place', {'config': self.kite(), 'instruments': {},
                                        'order': {'symbol': 'RELIANCE', 'side': 'SELL', 'qty': 1, 'type': 'MARKET'}})
        body = urllib.parse.parse_qs(CAPTURED[-1]['body'])
        self.assertEqual(body['order_type'], ['MARKET'])
        self.assertEqual(body['market_protection'], ['0.5'], 'Kite native MPP on naked MARKET')

    def test_kite_modify_put_and_cancel_query_param(self):
        self.resp('https://api.kite.trade/orders/regular', 'PUT', {'status': 'success', 'data': {'order_id': 'o9'}})
        B.dispatch('ZERODHA', 'modify', {'config': self.kite(), 'instruments': {},
                                         'order': {'symbol': 'NIFTY', 'side': 'BUY', 'qty': 75, 'type': 'LIMIT',
                                                   'limitPrice': 24001, 'modifyId': 'o9', 'product': 'NRML'}})
        c = CAPTURED[-1]
        self.assertEqual(c['method'], 'PUT')
        self.assertEqual(urllib.parse.parse_qs(c['body'])['order_id'], ['o9'])
        self.resp('https://api.kite.trade/orders/regular', 'DELETE', {'status': 'success'})
        B.dispatch('ZERODHA', 'cancel', {'config': self.kite(), 'instruments': {}, 'brokerOrderId': '20261'})
        c = CAPTURED[-1]
        self.assertEqual(c['method'], 'DELETE')
        self.assertEqual(c['url'], 'https://api.kite.trade/orders/regular?order_id=20261',
                         'Kite cancel: order_id in the QUERY STRING, not a DELETE body')

    def test_kite_positions_parser(self):
        self.resp('https://api.kite.trade/portfolio/positions', 'GET',
                  {'data': {'net': [{'tradingsymbol': 'NIFTY', 'product': 'NRML', 'quantity': 75, 'average_price': 100.0}]}})
        r = B.dispatch('ZERODHA', 'positions', {'config': self.kite(), 'instruments': {}})
        self.assertEqual(r[0], {'symbol': 'NIFTY', 'product': 'NRML', 'qty': 75, 'avg': 100.0})

    def test_kite_rejection_raises_broker_error(self):
        self.resp('https://api.kite.trade/orders/regular', 'POST', {'status': 'error', 'message': 'bad'})
        with self.assertRaises(B.BrokerError):
            B.dispatch('ZERODHA', 'place', {'config': self.kite(), 'instruments': {},
                                            'order': {'symbol': 'NIFTY', 'side': 'BUY', 'qty': 75}})

    # ---------------------------------------------------------------- UPSTOX (v3 orders)
    def upx(self):
        return {'accessToken': 'upx-tok'}

    def test_upstox_place_v3_hft_url_and_payload(self):
        self.resp('https://api-hft.upstox.com/v3/order/place', 'POST',
                  {'status': 'success', 'data': {'order_ids': ['ORD123']}})
        r = B.dispatch('UPSTOX', 'place', {'config': self.upx(),
                                           'instruments': {'NIFTY': {'upstox_key': 'NSE_INDEX|Nifty 50', 'upstox_tradingsymbol': 'NIFTY'}},
                                           'order': {'symbol': 'NIFTY', 'side': 'BUY', 'qty': 75, 'type': 'LIMIT',
                                                     'product': 'MIS', 'limitPrice': 24000.5, 'tag': 'AH-x'}})
        c = CAPTURED[-1]
        self.assertEqual(c['url'], 'https://api-hft.upstox.com/v3/order/place')
        self.assertEqual(c['method'], 'POST')
        self.assertEqual(c['headers']['Authorization'], 'Bearer upx-tok')
        body = self.body_of(c)
        self.assertEqual(body['instrument_token'], 'NSE_INDEX|Nifty 50', 'v3 instrument key SEGMENT|ISIN')
        self.assertEqual(body['order_type'], 'LIMIT')
        self.assertEqual(body['transaction_type'], 'BUY')
        self.assertEqual(body['quantity'], 75)
        self.assertEqual(body['price'], 24000.5)
        self.assertEqual(body['product'], 'I', 'MIS → intraday product code D/I')
        self.assertEqual(r['brokerOrderId'], 'ORD123', 'v3 order_ids array parsed')

    def test_upstox_modify_put_v3(self):
        self.resp('https://api-hft.upstox.com/v3/order/modify', 'PUT', {'status': 'success', 'data': {'order_ids': ['ORD123']}})
        r = B.dispatch('UPSTOX', 'modify', {'config': self.upx(),
                                            'instruments': {'RELIANCE': {'upstox_key': 'NSE_EQ|INE002A01018'}},
                                            'order': {'symbol': 'RELIANCE', 'side': 'BUY', 'qty': 10, 'type': 'LIMIT',
                                                      'limitPrice': 1400, 'modifyId': 'ORD123', 'product': 'MIS'}})
        c = CAPTURED[-1]
        self.assertEqual(c['url'], 'https://api-hft.upstox.com/v3/order/modify')
        self.assertEqual(c['method'], 'PUT')
        body = self.body_of(c)
        self.assertEqual(body['order_id'], 'ORD123')
        self.assertEqual(body['instrument_token'], 'NSE_EQ|INE002A01018')
        self.assertEqual(r['ok'], True)

    def test_upstox_cancel_v3_query_params(self):
        self.resp('https://api-hft.upstox.com/v3/order/cancel', 'DELETE', {'status': 'success'})
        B.dispatch('UPSTOX', 'cancel', {'config': self.upx(), 'instruments': {}, 'brokerOrderId': 'ORD77'})
        c = CAPTURED[-1]
        self.assertEqual(c['method'], 'DELETE')
        q = urllib.parse.parse_qs(urllib.parse.urlparse(c['url']).query)
        self.assertEqual(q['order_id'], ['ORD77'])
        self.assertIn('segment', q, 'v3 cancel carries the segment query param')

    def test_upstox_historical_candles_v3(self):
        url = 'https://api.upstox.com/v3/historical-candle/NSE_EQ|INE002A01018/1day/2026-01-30/2026-01-01'
        self.resp(url, 'GET', {'status': 'success', 'data': {'candles': []}})
        B.dispatch('UPSTOX', 'historical_candles', {'config': self.upx(),
                                                    'instruments': {'RELIANCE': {'upstox_key': 'NSE_EQ|INE002A01018'}},
                                                    'symbol': 'RELIANCE', 'interval': '1day',
                                                    'range': {'to': '2026-01-30', 'from': '2026-01-01'}})
        self.assertEqual(CAPTURED[-1]['url'], url, 'exact v3 historical-candle URL shape')

    def test_upstox_positions_parser(self):
        self.resp('https://api.upstox.com/v2/portfolio/short-term-positions', 'GET',
                  {'data': [{'tradingsymbol': 'RELIANCE', 'product': 'I', 'quantity': 10, 'average_price': 1400.0}]})
        r = B.dispatch('UPSTOX', 'positions', {'config': self.upx(), 'instruments': {}})
        self.assertEqual(r[0]['symbol'], 'RELIANCE')
        self.assertEqual(r[0]['product'], 'MIS', 'product code I mapped back to MIS')

    def test_upstox_error_humanised(self):
        with self.assertRaises(B.BrokerError):
            B.dispatch('UPSTOX', 'place', {'config': self.upx(), 'instruments': {},
                                           'order': {'symbol': 'NIFTY', 'side': 'BUY', 'qty': 75, 'type': 'LIMIT', 'limitPrice': 1}})
        with self.assertRaises(B.BrokerError) as cm:
            B.dispatch('UPSTOX', 'place', {'config': {'accessToken': 't'}, 'instruments': {},
                                           'order': {'symbol': 'NIFTY', 'side': 'BUY', 'qty': 75}})
        self.assertIn('upstox_key', str(cm.exception), 'missing token mapping is an actionable message')

    # ---------------------------------------------------------------- DHAN (v2)
    def dhan(self):
        return {'accessToken': 'dh-tok', 'clientId': '1104xxxx'}

    def test_dhan_place_exact_url_headers_body(self):
        self.resp('https://api.dhan.co/v2/orders', 'POST', {'orderId': '112111111111', 'orderStatus': 'PENDING'})
        r = B.dispatch('DHAN', 'place', {'config': self.dhan(),
                                         'instruments': {'RELIANCE': {'dhan_symbol': 'RELIANCE', 'exchange_segment': 'NSE_EQ', 'dhan_security_id': '2885'}},
                                         'order': {'symbol': 'RELIANCE', 'side': 'BUY', 'qty': 10, 'type': 'LIMIT',
                                                   'product': 'MIS', 'limitPrice': 1400.5, 'clientKey': 'AH-K1'}})
        c = CAPTURED[-1]
        self.assertEqual(c['url'], 'https://api.dhan.co/v2/orders')
        self.assertEqual(c['method'], 'POST')
        self.assertEqual(c['headers']['access-token'], 'dh-tok')
        self.assertEqual(c['headers']['client-id'], '1104xxxx', 'DhanHQ v2 header is client-id (dhanClientId is the SDK field name)')
        body = self.body_of(c)
        self.assertEqual(body['transactionType'], 'BUY')
        self.assertEqual(body['exchangeSegment'], 'NSE_EQ')
        self.assertEqual(body['securityId'], '2885', 'DhanHQ v2 requires securityId in the order body')
        self.assertEqual(body['dhanClientId'], '1104xxxx', 'dhanClientId also travels as a body field')
        self.assertEqual(body['orderType'], 'LIMIT')
        self.assertEqual(body['correlationId'], 'AH-K1')
        self.assertEqual(r['brokerOrderId'], '112111111111')

    def test_dhan_modify_put_order_id_path(self):
        self.resp('https://api.dhan.co/v2/orders/112111111111', 'PUT', {'orderId': '112111111111'})
        r = B.dispatch('DHAN', 'modify', {'config': self.dhan(),
                                          'instruments': {'RELIANCE': {'dhan_security_id': '2885', 'exchange_segment': 'NSE_EQ'}},
                                          'order': {'symbol': 'RELIANCE', 'side': 'BUY', 'qty': 10, 'type': 'LIMIT',
                                                    'limitPrice': 1400, 'modifyId': '112111111111'}})
        c = CAPTURED[-1]
        self.assertEqual(c['url'], 'https://api.dhan.co/v2/orders/112111111111')
        self.assertEqual(c['method'], 'PUT')
        self.assertEqual(r['ok'], True)

    def test_dhan_cancel_delete(self):
        self.resp('https://api.dhan.co/v2/orders/1121', 'DELETE', {'orderId': '1121'})
        B.dispatch('DHAN', 'cancel', {'config': self.dhan(), 'instruments': {}, 'brokerOrderId': '1121'})
        self.assertEqual(CAPTURED[-1]['method'], 'DELETE')
        self.assertEqual(CAPTURED[-1]['url'], 'https://api.dhan.co/v2/orders/1121')

    def test_dhan_stop_order_requires_trigger(self):
        with self.assertRaises(B.BrokerError):
            B.dispatch('DHAN', 'place', {'config': self.dhan(), 'instruments': {},
                                         'order': {'symbol': 'NIFTY', 'side': 'SELL', 'qty': 75, 'type': 'SL-M'}})

    # ---------------------------------------------------------------- FYERS (v3)
    def fy(self):
        return {'appId': 'XXXXXX0Q', 'accessToken': 'fy-tok'}

    def test_fyers_place_sync_url_orderTag_sanitised(self):
        self.resp('https://api-t1.fyers.in/api/v3/orders/sync', 'POST', {'s': 'ok', 'id': '808054117761'})
        r = B.dispatch('FYERS', 'place', {'config': self.fy(),
                                          'instruments': {'RELIANCE': {'fyers_symbol': 'NSE:RELIANCE-EQ'}},
                                          'order': {'symbol': 'RELIANCE', 'side': 'BUY', 'qty': 1, 'type': 'MARKET',
                                                    'product': 'MIS', 'tag': 'deploy-stop 42!'}})
        c = CAPTURED[-1]
        self.assertEqual(c['url'], 'https://api-t1.fyers.in/api/v3/orders/sync')
        self.assertEqual(c['method'], 'POST')
        self.assertEqual(c['headers']['Authorization'], 'XXXXXX0Q:fy-tok', 'FYERS auth is app_id:access_token')
        body = self.body_of(c)
        self.assertEqual(body['orderTag'], 'deploystop42', 'v3 orderTag: alphanumeric only, ≤30 chars')
        self.assertEqual(body['type'], 2)
        self.assertEqual(body['side'], 1)
        self.assertEqual(r['brokerOrderId'], '808054117761')

    def test_fyers_modify_put_sync_shape(self):
        self.resp('https://api-t1.fyers.in/api/v3/orders/sync', 'PUT', {'s': 'ok', 'id': '808054117761'})
        r = B.dispatch('FYERS', 'modify', {'config': self.fy(), 'instruments': {},
                                           'order': {'symbol': 'NIFTY', 'side': 'BUY', 'qty': 75, 'type': 'SL',
                                                     'limitPrice': 24000, 'trigger': 23950, 'modifyId': '808054117761'}})
        c = CAPTURED[-1]
        self.assertEqual(c['method'], 'PUT')
        body = self.body_of(c)
        # v3 sync modify takes ONLY id/type/limitPrice/stopPrice/qty/disclosedQty
        self.assertEqual(set(body.keys()), {'id', 'type', 'limitPrice', 'stopPrice', 'qty', 'disclosedQty'})
        self.assertEqual(body['id'], '808054117761')
        self.assertEqual(body['type'], 3)
        self.assertEqual(r['ok'], True)

    def test_fyers_cancel_delete_sync(self):
        self.resp('https://api-t1.fyers.in/api/v3/orders/sync', 'DELETE', {'s': 'ok'})
        B.dispatch('FYERS', 'cancel', {'config': self.fy(), 'instruments': {}, 'brokerOrderId': '808054117761'})
        c = CAPTURED[-1]
        self.assertEqual(c['method'], 'DELETE')
        self.assertEqual(self.body_of(c), {'id': '808054117761'})

    def test_fyers_history_data_host(self):
        self.resp('https://api-t1.fyers.in/data/history', 'POST', {'s': 'ok', 'candles': []})
        B.dispatch('FYERS', 'historical_candles', {'config': self.fy(),
                                                   'instruments': {'NIFTY': {'fyers_symbol': 'NSE:NIFTY-I'}},
                                                   'symbol': 'NIFTY', 'interval': '5', 'range': {'from': '2026-01-01', 'to': '2026-01-30'}})
        self.assertEqual(CAPTURED[-1]['url'], 'https://api-t1.fyers.in/data/history', 'data endpoints live on the /data host')

    # ---------------------------------------------------------------- ANGEL ONE (SmartAPI)
    def angel(self):
        return {'jwt': 'ajwt', 'apiKey': 'apriv', 'publicIp': '1.2.3.4'}

    def test_angel_place_2026_domain_headers_body(self):
        self.resp('https://apiconnect.angelone.in/rest/secure/angelbroking/order/v1/placeOrder', 'POST',
                  {'status': True, 'data': {'orderid': '201126000123'}})
        r = B.dispatch('ANGEL ONE', 'place', {'config': self.angel(),
                                              'instruments': {'NIFTY': {'angel_symbol': 'NIFTY', 'angel_token': '9999', 'exchange': 'NFO'}},
                                              'order': {'symbol': 'NIFTY', 'side': 'BUY', 'qty': 75, 'type': 'LIMIT',
                                                        'product': 'MIS', 'limitPrice': 24000.5, 'trigger': None, 'tag': 'AH-t'}})
        c = CAPTURED[-1]
        self.assertEqual(c['url'], 'https://apiconnect.angelone.in/rest/secure/angelbroking/order/v1/placeOrder',
                         '2026 domain: apiconnect.angelone.in (migrated off angelbroking.com)')
        self.assertEqual(c['headers']['Authorization'], 'Bearer ajwt')
        self.assertEqual(c['headers']['X-PrivateKey'], 'apriv')
        self.assertEqual(c['headers']['X-PublicIP'], '1.2.3.4', 'static-IP egress hook travels on every call')
        body = self.body_of(c)
        self.assertEqual(body['symboltoken'], '9999')
        self.assertEqual(body['ordertype'], 'LIMIT')
        self.assertEqual(body['transactiontype'], 'BUY')
        self.assertEqual(r['brokerOrderId'], '201126000123')

    def test_angel_modify_and_ws_url_constant(self):
        self.resp('https://apiconnect.angelone.in/rest/secure/angelbroking/order/v1/modifyOrder', 'POST',
                  {'status': True, 'data': {'orderid': '201126000123'}})
        r = B.dispatch('ANGEL ONE', 'modify', {'config': self.angel(),
                                               'instruments': {'NIFTY': {'angel_symbol': 'NIFTY', 'angel_token': '9999', 'exchange': 'NFO'}},
                                               'order': {'symbol': 'NIFTY', 'side': 'BUY', 'qty': 75, 'type': 'MARKET',
                                                         'product': 'MIS', 'modifyId': '201126000123'}})
        self.assertEqual(CAPTURED[-1]['url'].endswith('/v1/modifyOrder'), True)
        self.assertEqual(r['ok'], True)
        self.assertEqual(B.AngelOneBroker.WS_URL, 'wss://smartapisocket.angelone.in/smart-stream')

    def test_angel_login_totp_payload(self):
        self.resp('https://apiconnect.angelone.in/rest/auth/angelbroking/user/v1/loginByPassword', 'POST',
                  {'status': True, 'data': {'jwtToken': 'j1'}})
        r = B.dispatch('ANGEL ONE', 'login', {'config': {'clientCode': 'cc', 'pin': 'pw', 'apiKey': 'k', 'totpSecret': 'JBSWY3DPEHPK3PXP'},
                                              'instruments': {}})
        body = self.body_of(CAPTURED[-1])
        self.assertEqual(len(body['totp']), 6, 'TOTP of the TRADING account travels in the login body')
        self.assertEqual(r['persist'], {'jwt': 'j1'})

    def test_angel_missing_token_is_actionable(self):
        with self.assertRaises(B.BrokerError) as cm:
            B.dispatch('ANGEL ONE', 'place', {'config': self.angel(), 'instruments': {},
                                              'order': {'symbol': 'NIFTY', 'side': 'BUY', 'qty': 75}})
        self.assertIn('instrument master', str(cm.exception))

    # ---------------------------------------------------------------- shared contracts
    def test_rate_limits_match_published_2026(self):
        self.assertEqual(B.ZerodhaBroker.per_second, 10)
        self.assertEqual(B.UpstoxBroker.per_second, 20)
        self.assertEqual(B.DhanBroker.per_second, 9, 'Dhan order APIs: 10/s — kept under at 9')
        self.assertEqual(B.FyersBroker.per_second, 9, 'FYERS: 10/s shared place/modify/cancel — kept under')
        self.assertEqual(B.AngelOneBroker.per_second, 9)

    def test_dispatch_unknown_action(self):
        with self.assertRaises(B.BrokerError):
            B.dispatch('ZERODHA', 'unknown_action', {'config': {}})

    # ---------------------------------------------------------------- GROWW (Trade API v1)
    def groww(self):
        return {'clientId': 'gcid', 'apiKey': 'gk', 'apiSecret': 'gs', 'accessToken': 'gw-tok'}

    def test_groww_place_exact_url_headers_and_body(self):
        self.resp('https://api.groww.in/v1/order/create', 'POST',
                  {'status': 'SUCCESS', 'payload': {'groww_order_id': 'GOW20261201', 'order_status': 'NEW'}})
        r = B.dispatch('GROWW', 'place', {'config': self.groww(), 'instruments': {},
                                          'order': {'symbol': 'NIFTY', 'side': 'BUY', 'qty': 75, 'type': 'LIMIT',
                                                    'product': 'NRML', 'limitPrice': 24000.5,
                                                    'tag': 'AH-test', 'clientKey': 'AH20261203TEST12'}})
        c = CAPTURED[-1]
        self.assertEqual(c['url'], 'https://api.groww.in/v1/order/create')
        self.assertEqual(c['method'], 'POST')
        self.assertEqual(c['headers']['Authorization'], 'Bearer gw-tok')
        self.assertEqual(c['headers']['X-API-VERSION'], '1.0')
        body = self.body_of(c)
        self.assertEqual(body['trading_symbol'], 'NIFTY')
        self.assertEqual(body['exchange'], 'NSE', 'Groww splits exchange (NSE) from segment (FNO for derivatives)')
        self.assertEqual(body['segment'], 'FNO')
        self.assertEqual(body['transaction_type'], 'BUY')
        self.assertEqual(body['quantity'], 75)
        self.assertEqual(body['order_type'], 'LIMIT')
        self.assertEqual(body['price'], 24000.5)
        self.assertEqual(body['validity'], 'DAY')
        self.assertEqual(body['product'], 'NRML')
        ref = body['order_reference_id']
        self.assertTrue(8 <= len(ref) <= 20 and ref.isalnum(), 'Groww order_reference_id must be 8–20 alphanumeric, got ' + ref)
        self.assertEqual(r['brokerOrderId'], 'GOW20261201')
        self.assertEqual(r['status'], 'SUBMITTED')

    def test_groww_cash_equity_segment_and_market_order(self):
        self.resp('https://api.groww.in/v1/order/create', 'POST',
                  {'status': 'SUCCESS', 'payload': {'groww_order_id': 'GOW2'}})
        B.dispatch('GROWW', 'place', {'config': self.groww(), 'instruments': {},
                                      'order': {'symbol': 'RELIANCE', 'side': 'SELL', 'qty': 10, 'type': 'MARKET', 'product': 'MIS'}})
        body = self.body_of(CAPTURED[-1])
        self.assertEqual(body['segment'], 'CASH', 'equity symbols map to segment CASH')
        self.assertEqual(body['order_type'], 'MARKET')
        self.assertNotIn('price', body, 'MARKET orders carry no price')

    def test_groww_modify_put_and_cancel_post(self):
        self.resp('https://api.groww.in/v1/order/modify', 'PUT', {'status': 'SUCCESS', 'payload': {'groww_order_id': 'GOW1'}})
        B.dispatch('GROWW', 'modify', {'config': self.groww(), 'instruments': {},
                                       'order': {'symbol': 'NIFTY', 'side': 'BUY', 'qty': 75, 'type': 'LIMIT',
                                                 'limitPrice': 24001, 'modifyId': 'GOW1', 'product': 'NRML'}})
        c = CAPTURED[-1]
        self.assertEqual(c['method'], 'PUT')
        self.assertEqual(self.body_of(c)['groww_order_id'], 'GOW1')
        self.resp('https://api.groww.in/v1/order/cancel', 'POST', {'status': 'SUCCESS', 'payload': {'order_status': 'CANCELLED'}})
        B.dispatch('GROWW', 'cancel', {'config': self.groww(), 'instruments': {}, 'brokerOrderId': 'GOW1'})
        c = CAPTURED[-1]
        self.assertEqual(c['url'], 'https://api.groww.in/v1/order/cancel')
        self.assertEqual(self.body_of(c)['groww_order_id'], 'GOW1')

    def test_groww_positions_parser_and_funds_margins(self):
        self.resp('https://api.groww.in/v1/positions/user?segment=FNO', 'GET',
                  {'status': 'SUCCESS', 'payload': {'positions': [{'trading_symbol': 'NIFTY', 'product': 'NRML',
                                                                   'net_carry_forward_quantity': 75, 'net_price': 100.5}]}})
        r = B.dispatch('GROWW', 'positions', {'config': self.groww(), 'instruments': {}})
        self.assertEqual(r[0], {'symbol': 'NIFTY', 'product': 'NRML', 'qty': 75, 'avg': 100.5, 'unrealised': None})
        self.resp('https://api.groww.in/v1/margins/detail/user', 'GET',
                  {'status': 'SUCCESS', 'payload': {'clear_cash': 51234.5}})
        h = B.dispatch('GROWW', 'health', {'config': self.groww(), 'instruments': {}})
        self.assertEqual(h, {'ok': True, 'funds': 51234.5, 'raw_kind': 'margins'})

    def test_groww_oauth_exchange_persists_daily_token(self):
        self.resp('https://api.groww.in/v1/oauth/token', 'POST',
                  {'status': 'SUCCESS', 'payload': {'access_token': 'daily-tok'}})
        r = B.dispatch('GROWW', 'exchange_auth_code', {'config': {'apiKey': 'gk', 'apiSecret': 'gs'}, 'instruments': {},
                                                       'authCode': 'acode', 'redirectUri': 'https://x/cb'})
        self.assertEqual(r['persist']['accessToken'], 'daily-tok', 'daily token delivered by the OAuth approval flow is persisted encrypted by the node layer')

    def test_groww_missing_token_and_rejection_are_actionable(self):
        with self.assertRaises(B.BrokerError) as cm:
            B.dispatch('GROWW', 'place', {'config': {'apiKey': 'gk'}, 'instruments': {},
                                          'order': {'symbol': 'NIFTY', 'side': 'BUY', 'qty': 75}})
        self.assertIn('missing credentials', str(cm.exception))
        self.resp('https://api.groww.in/v1/order/create', 'POST', {'status': 'FAILURE', 'reasonCode': 'SOMETHING'})
        with self.assertRaises(B.BrokerError):
            B.dispatch('GROWW', 'place', {'config': self.groww(), 'instruments': {},
                                          'order': {'symbol': 'NIFTY', 'side': 'BUY', 'qty': 75, 'type': 'LIMIT', 'limitPrice': 1}})

    # ---------------------------------------------------------------- INDMONEY (INDstocks API)
    def indmoney(self):
        return {'clientId': 'indcid', 'accessToken': 'ind-tok'}

    def test_indmoney_place_exact_url_headers_and_body(self):
        self.resp('https://api.indstocks.com/order', 'POST',
                  {'status': 'success', 'data': {'order_id': 'EQ-93586788', 'order_status': 'INITIATED'}})
        inst = {'RELIANCE': {'indmoney_security_id': '2885'}}
        r = B.dispatch('INDMONEY', 'place', {'config': self.indmoney(), 'instruments': inst,
                                             'order': {'symbol': 'RELIANCE', 'side': 'BUY', 'qty': 10, 'type': 'LIMIT',
                                                       'product': 'CNC', 'limitPrice': 1420.5, 'tag': 'AH-test'}})
        c = CAPTURED[-1]
        self.assertEqual(c['url'], 'https://api.indstocks.com/order')
        self.assertEqual(c['method'], 'POST')
        self.assertEqual(c['headers']['Authorization'], 'ind-tok', 'INDstocks: the raw daily token IS the Authorization header — no Bearer prefix')
        self.assertNotIn('x-api-key', c['headers'], 'x-api-key belongs to token generation only — never order calls')
        body = self.body_of(c)
        self.assertEqual(body['txn_type'], 'BUY')
        self.assertEqual(body['exchange'], 'NSE')
        self.assertEqual(body['segment'], 'EQUITY')
        self.assertEqual(body['product'], 'CNC')
        self.assertEqual(body['order_type'], 'LIMIT')
        self.assertEqual(body['limit_price'], 1420.5)
        self.assertEqual(body['validity'], 'DAY', 'INDstocks accepts DAY only — IOC is not accepted')
        self.assertEqual(body['security_id'], '2885')
        self.assertEqual(body['qty'], 10)
        self.assertEqual(r['brokerOrderId'], 'EQ-93586788')
        self.assertEqual(r['status'], 'SUBMITTED')

    def test_indmoney_derivative_segment_and_intraday_product(self):
        self.resp('https://api.indstocks.com/order', 'POST',
                  {'status': 'success', 'data': {'order_id': 'DRV-1', 'order_status': 'INITIATED'}})
        inst = {'NIFTY': {'indmoney_security_id': '9999'}}
        B.dispatch('INDMONEY', 'place', {'config': self.indmoney(), 'instruments': inst,
                                         'order': {'symbol': 'NIFTY', 'side': 'SELL', 'qty': 75, 'type': 'MARKET', 'product': 'NRML'}})
        body = self.body_of(CAPTURED[-1])
        self.assertEqual(body['segment'], 'DERIVATIVE')
        self.assertEqual(body['product'], 'MARGIN', 'NRML maps to INDstocks MARGIN for derivatives')
        self.assertNotIn('limit_price', body, 'MARKET orders carry no limit_price')

    def test_indmoney_missing_security_id_is_actionable(self):
        with self.assertRaises(B.BrokerError) as cm:
            B.dispatch('INDMONEY', 'place', {'config': self.indmoney(), 'instruments': {},
                                             'order': {'symbol': 'RELIANCE', 'side': 'BUY', 'qty': 10, 'type': 'LIMIT', 'limitPrice': 100}})
        self.assertIn('indmoney_security_id', str(cm.exception), 'points the operator at the instrument-master job')

    def test_indmoney_modify_and_cancel_post_shapes(self):
        self.resp('https://api.indstocks.com/order/modify', 'POST',
                  {'status': 'success', 'data': {'order_id': 'EQ-1', 'order_status': 'MODIFIED'}})
        B.dispatch('INDMONEY', 'modify', {'config': self.indmoney(), 'instruments': {},
                                          'order': {'symbol': 'RELIANCE', 'side': 'BUY', 'qty': 10, 'type': 'LIMIT',
                                                    'limitPrice': 1421, 'modifyId': 'EQ-1', 'product': 'CNC'}})
        c = CAPTURED[-1]
        self.assertEqual(c['url'], 'https://api.indstocks.com/order/modify')
        body = self.body_of(c)
        self.assertEqual(body['order_id'], 'EQ-1')
        self.assertEqual(body['segment'], 'EQUITY')
        self.assertEqual(body['limit_price'], 1421)
        self.resp('https://api.indstocks.com/order/cancel', 'POST', {'status': 'success', 'data': {'order_id': 'DRV-1', 'order_status': 'CANCELLED'}})
        B.dispatch('INDMONEY', 'cancel', {'config': self.indmoney(), 'instruments': {}, 'brokerOrderId': 'DRV-1'})
        self.assertEqual(self.body_of(CAPTURED[-1]), {'order_id': 'DRV-1', 'segment': 'DERIVATIVE'})

    def test_indmoney_positions_funds_and_tag_lookup(self):
        self.resp('https://api.indstocks.com/portfolio/positions', 'GET',
                  {'status': 'success', 'data': [{'symbol': 'NIFTY', 'product': 'MARGIN', 'net_qty': 75, 'avg_price': 100.0, 'unrealized_pnl': -12.5}]})
        r = B.dispatch('INDMONEY', 'positions', {'config': self.indmoney(), 'instruments': {}})
        self.assertEqual(r[0], {'symbol': 'NIFTY', 'product': 'MARGIN', 'qty': 75, 'avg': 100.0, 'unrealised': -12.5})
        self.resp('https://api.indstocks.com/funds', 'GET',
                  {'status': 'success', 'data': {'sod_balance': 99000.0, 'detailed_avl_balance': {'eq_mis': 88000.0}}})
        h = B.dispatch('INDMONEY', 'health', {'config': self.indmoney(), 'instruments': {}})
        self.assertEqual(h['ok'], True)
        self.assertEqual(h['funds'], 88000.0, 'health prefers the available MIS balance over SOD')
        self.resp('https://api.indstocks.com/order-book', 'GET',
                  {'status': 'success', 'data': [{'id': 'EQ-42', 'order_status': 'SUCCESS', 'remarks': 'AH20261203TEST12', 'filled_quantity': 10, 'average_price': 1420.0}]})
        t = B.dispatch('INDMONEY', 'lookup_by_tag', {'config': self.indmoney(), 'instruments': {}, 'clientKey': 'AH20261203TEST12'})
        self.assertEqual(t['status'], 'FILLED', 'SUCCESS maps to the engine enum FILLED')
        self.assertEqual(t['brokerOrderId'], 'EQ-42')

    def test_new_adapters_registered_with_2026_limits(self):
        self.assertIn('GROWW', B.ADAPTERS)
        self.assertIn('INDMONEY', B.ADAPTERS)
        self.assertEqual(B.GrowwBroker.per_second, 10)
        self.assertEqual(B.INDmoneyBroker.per_second, 8, 'INDstocks published limits are conservative — kept under')
        self.assertEqual(B.dispatch('INDMONEY', 'required_config', {}) is not None, True)


class RegistryMeta(unittest.TestCase):
    """registry.py — the single source of truth: slugs, auth modes, OAuth authorize URLs,
    redirect paths, field allowlists and the STRICT INVALID_BROKER contract."""

    def setUp(self):
        self._real = BBase.http_json
        BBase.http_json = fake_http       # quotes-contract tests must not touch the network
        B.http_json = fake_http
        CAPTURED.clear(); RESPONSES.clear()

    def tearDown(self):
        BBase.http_json = self._real
        B.http_json = self._real

    def resp(self, url, method, obj):
        RESPONSES[url.split('?')[0] + '|' + method] = obj

    EXPECTED = {
        'ZERODHA':  {'slug': 'zerodha',  'authMode': 'oauth',  'authorize_host': 'kite.zerodha.com'},
        'UPSTOX':   {'slug': 'upstox',   'authMode': 'oauth',  'authorize_host': 'api.upstox.com'},
        'FYERS':    {'slug': 'fyers',    'authMode': 'oauth',  'authorize_host': 'api-t1.fyers.in'},
        'DHAN':     {'slug': 'dhan',     'authMode': 'direct', 'authorize_host': None},
        'ANGEL ONE': {'slug': 'angelone', 'authMode': 'oauth', 'authorize_host': 'smartapi.angelone.in'},
        'GROWW':    {'slug': 'groww',    'authMode': 'oauth',  'authorize_host': 'api.groww.in'},
        'INDMONEY': {'slug': 'indmoney', 'authMode': 'direct', 'authorize_host': None},
    }

    def test_exactly_seven_brokers_with_canonical_slugs(self):
        self.assertEqual(sorted(B.SLUGS),
                         ['angelone', 'dhan', 'fyers', 'groww', 'indmoney', 'upstox', 'zerodha'])
        self.assertEqual(len(B.BROKERS), 7)
        for name, exp in self.EXPECTED.items():
            self.assertIn(name, B.BROKERS)
            self.assertEqual(B.BROKERS[name]['slug'], exp['slug'], name + ' slug')

    def test_auth_modes_direct_vs_oauth(self):
        for name, exp in self.EXPECTED.items():
            self.assertEqual(B.BROKERS[name]['authMode'], exp['authMode'],
                             name + ' auth_mode must be ' + exp['authMode'])

    def test_authorize_urls_never_cross_wired(self):
        """each OAuth broker's authorize URL belongs to THAT broker's domain — picking
        Upstox in the UI must NEVER produce Zerodha's login URL (the reported bug)."""
        for name, exp in self.EXPECTED.items():
            auth = B.BROKERS[name]['authorize']
            if exp['authorize_host'] is None:
                self.assertIsNone(auth, name + ' is direct-token — no authorize URL')
                continue
            host = urllib.parse.urlparse(auth).hostname
            self.assertEqual(host, exp['authorize_host'],
                             name + ' authorize URL must live on ' + exp['authorize_host'])
        # every authorize host is DISTINCT — no two brokers share a login domain
        hosts = [urllib.parse.urlparse(B.BROKERS[n]['authorize']).hostname
                 for n, e in self.EXPECTED.items() if e['authorize_host']]
        self.assertEqual(len(hosts), len(set(hosts)), 'authorize hosts must be unique')

    def test_redirect_paths_use_the_brokers_own_slug(self):
        m = B.meta('https://public.example')
        for name, exp in self.EXPECTED.items():
            row = m['brokers'][name]
            self.assertEqual(row['redirectPath'], '/api/brokers/callback/' + exp['slug'])
            self.assertEqual(row['redirectUrl'], 'https://public.example/api/brokers/callback/' + exp['slug'])

    def test_resolve_broker_accepts_slugs_names_and_legacy_alias_only(self):
        for slug, name in [('zerodha', 'ZERODHA'), ('upstox', 'UPSTOX'), ('fyers', 'FYERS'),
                           ('dhan', 'DHAN'), ('angelone', 'ANGEL ONE'), ('groww', 'GROWW'),
                           ('indmoney', 'INDMONEY'), ('ANGEL ONE', 'ANGEL ONE'),
                           ('angel-one', 'ANGEL ONE')]:
            self.assertEqual(B.resolve_broker(slug), name, slug + ' → ' + name)

    def test_unknown_or_missing_broker_never_defaults_to_zerodha(self):
        for bad in ['wombat', 'ZERODHA2', 'kite', '', None]:
            with self.assertRaises(B.InvalidBroker) as cm:
                B.resolve_broker(bad)
            self.assertEqual(cm.exception.code, 'INVALID_BROKER', repr(bad))
        with self.assertRaises(B.InvalidBroker) as cm:
            B.dispatch('MOTILAL', 'health', {'config': {}})
        self.assertEqual(cm.exception.code, 'INVALID_BROKER')

    def test_field_allowlists_are_minimal_app_level_only(self):
        for name, m in B.BROKERS.items():
            keys = [f['k'] for f in m['fields']]
            self.assertEqual(len(keys), len(set(keys)), name + ' duplicate field keys')
            for f in m['fields']:
                self.assertNotIn(f['k'].lower(), ('pin', 'totp', 'totpsecret', 'password', 'mpin'),
                                 name + ' must never collect a broker password/PIN/TOTP field')
            self.assertTrue(len(keys) >= 1, name + ' has at least one operational field')

    def test_unsupported_auth_action_is_a_clean_broker_error(self):
        # DHAN is direct-token: no OAuth exchange — a clear error, not a crash
        with self.assertRaises(B.BrokerError) as cm:
            B.dispatch('DHAN', 'exchange_auth_code', {'config': {}, 'instruments': {}, 'authCode': 'x'})
        self.assertNotIsInstance(cm.exception, B.InvalidBroker)
        # ZERODHA has no TOTP login (it uses the request_token redirect)
        with self.assertRaises(B.BrokerError):
            B.dispatch('ZERODHA', 'login', {'config': {'apiKey': 'k'}, 'instruments': {}})

    def test_kite_quotes_contract(self):
        self.resp('https://api.kite.trade/quote', 'GET',
                  {'status': 'success', 'data': {'NSE:RELIANCE': {'last_price': 1412.5, 'ohlc': {'close': 1400.0}, 'timestamp': 1700000000}}})
        r = B.dispatch('ZERODHA', 'quotes', {'config': {'apiKey': 'kk', 'accessToken': 'tt'}, 'instruments': {},
                                             'symbols': ['RELIANCE']})
        self.assertAlmostEqual(r['RELIANCE']['ltp'], 1412.5)
        self.assertAlmostEqual(r['RELIANCE']['prevClose'], 1400.0)

    def test_upstox_quotes_contract(self):
        self.resp('https://api.upstox.com/v2/market-quote/ltp', 'GET',
                  {'status': 'success', 'data': {'NSE_EQ|INE002A01018': {'last_price': 1380.4, 'close': 1370.0}}})
        r = B.dispatch('UPSTOX', 'quotes',
                       {'config': {'accessToken': 't'},
                        'instruments': {'RELIANCE': {'upstox_key': 'NSE_EQ|INE002A01018'}},
                        'symbols': ['RELIANCE']})
        self.assertAlmostEqual(r['RELIANCE']['ltp'], 1380.4)
        self.assertAlmostEqual(r['RELIANCE']['prevClose'], 1370.0)
        # unmapped symbol → per-symbol error (Node falls back to Yahoo for that symbol only)
        r2 = B.dispatch('UPSTOX', 'quotes', {'config': {'accessToken': 't'}, 'instruments': {}, 'symbols': ['M&M']})
        self.assertIn('error', r2['M&M'])


if __name__ == '__main__':
    unittest.main()
