#!/usr/bin/env python3
"""Upstox — API v3 adapter (orders) · v2 reads.
Docs: https://upstox.com/developer/api-documentation/v3/place-order
place/modify/cancel run on api-hft.upstox.com/v3/order/*; login + portfolio/funds
stay on the v2 paths (api.upstox.com). Instrument keys are NSE_EQ|ISIN.
"""
import json, urllib.parse

from . import base
from .base import BrokerError, need, norm_order, totp

BASE = 'https://api.upstox.com/v2'
ORDER_BASE = 'https://api-hft.upstox.com/v3/order'
HIST = 'https://api.upstox.com/v3/historical-candle'


class UpstoxBroker(base.BaseBroker):
    """API v3 — TOTP+PIN programmatic daily login (x-api-key) or OAuth exchange."""
    name, per_second, per_minute = 'UPSTOX', 20, 480

    def label(self):
        return 'Upstox API v3 (orders) · v2 reads'

    @staticmethod
    def required_config():
        return [
            {'k': 'apiKey', 'label': 'API Key', 'required': True, 'note': 'Upstox app client id (x-api-key for TOTP login)'},
            {'k': 'totpSecret', 'label': 'TOTP Secret (trading account)', 'required': True, 'secret': True, 'note': 'Upstox issue for programmatic login — not AlgoHub MFA'},
            {'k': 'pin', 'label': '6-digit Trading PIN', 'required': True, 'secret': True, 'note': 'your Upstox PIN'},
            {'k': 'secret', 'label': 'Client Secret', 'required': False, 'secret': True, 'note': 'Upstox app secret — needed only for the OAuth “Exchange auth code” path'},
            {'k': 'accessToken', 'label': 'Access Token (alternative)', 'required': False, 'note': 'paste directly to skip the daily TOTP login; valid until 3:30 AM IST'},
        ]

    def login(self, cfg, instruments):
        need(cfg, 'apiKey', 'totpSecret', 'pin')
        r = base.http_json(BASE + '/totp-login/authorization/token', method='POST',
                           headers={'Content-Type': 'application/json', 'Accept': 'application/json', 'x-api-key': cfg['apiKey']},
                           body={'totp': totp(cfg['totpSecret']), 'pin': str(cfg['pin'])})
        if not r.get('access_token'):
            raise base.human_error(self.name, 'upstox login failed: ' + json.dumps(r)[:200])
        persist = {'accessToken': r['access_token']}
        if r.get('extended_token'):
            persist['extendedToken'] = r['extended_token']
        return {'ok': True, 'validUntil': '3:30 AM IST tomorrow', 'userId': r.get('user_id') or '', 'persist': persist}

    def exchange_auth_code(self, cfg, instruments, auth_code, redirect_uri=None):
        body = urllib.parse.urlencode({'code': auth_code, 'client_id': cfg.get('apiKey') or cfg.get('clientId') or '',
                                       'client_secret': cfg.get('secret') or '', 'redirect_uri': redirect_uri or cfg.get('redirectUri') or '',
                                       'grant_type': 'authorization_code'})
        r = base.http_json(BASE + '/login/authorization/token', method='POST',
                           headers={'Content-Type': 'application/x-www-form-urlencoded', 'Accept': 'application/json'}, body=body)
        if not r.get('access_token'):
            raise base.human_error(self.name, 'upstox auth failed: ' + json.dumps(r)[:200])
        persist = {'accessToken': r['access_token']}
        if r.get('extended_token'):
            persist['extendedToken'] = r['extended_token']
        return {'ok': True, 'persist': persist}

    def headers(self, cfg):
        need(cfg, 'accessToken')
        return {'Authorization': 'Bearer ' + cfg['accessToken'], 'Content-Type': 'application/json', 'Accept': 'application/json'}

    def _map(self, instruments, symbol):
        row = (instruments or {}).get(symbol) or {}
        key = row.get('upstox_key') or ('NSE_INDEX|India VIX' if symbol == 'INDIA VIX' else '')
        return {'instrumentKey': key, 'tradingSymbol': row.get('upstox_tradingsymbol') or symbol}

    def health(self, cfg, instruments):
        f = base.http_json(BASE + '/user/get-funds-and-margin', headers=self.headers(cfg))
        eq = ((f.get('data') or {}).get('equity') or {})
        return {'ok': True, 'funds': eq.get('net'), 'raw_kind': 'funds'}

    def quotes(self, cfg, instruments, symbols):
        """GET /market-quote/ltp?instrument_key=… — data keyed by the instrument key
        ('NSE_EQ|ISIN' as requested; the broker may answer with the ':' variant)."""
        self.rl.wait()
        key_for, out = {}, {}
        for s in (symbols or []):
            m = self._map(instruments, s)
            if not m['instrumentKey']:
                out[s] = {'error': 'missing upstox_key — run the instrument-master job'}
            else:
                key_for[m['instrumentKey']] = s
        if not key_for:
            return out
        r = base.http_json(BASE + '/market-quote/ltp?instrument_key=' + urllib.parse.quote(','.join(key_for), safe='|,'),
                           headers=self.headers(cfg))
        data = (r or {}).get('data') or {}
        for key, sym in key_for.items():
            row = data.get(key) or data.get(key.replace('|', ':'))
            if not row:
                out[sym] = {'error': 'no quote returned'}
                continue
            out[sym] = {'ltp': row.get('last_price'), 'prevClose': row.get('close') or row.get('prev_close'), 'ts': None}
        return out

    def option_chain(self, cfg, instruments, symbol, expiry=None):
        """Upstox API v2 option chain: GET /v2/option/chain?instrument_key=…
        data.data[] rows carry strike_price + call_/put_ ltp, oi, iv, volume and
        data.spot_price is the underlying level."""
        self.rl.wait()
        key = self._map(instruments, symbol).get('instrumentKey')
        if not key:
            raise BrokerError("missing upstox_key for %s — run the instrument master job" % symbol)
        r = base.http_json(BASE + '/option/chain?instrument_key=' + urllib.parse.quote(key, safe='|,'),
                           headers=self.headers(cfg))
        d = r.get('data') or {}
        strikes = []
        for row in (d.get('data') or []):
            strike = row.get('strike_price')
            if strike is None:
                continue
            strikes.append({'strike': strike,
                            'ce': {'ltp': row.get('call_ltp'), 'oi': row.get('call_oi'),
                                   'volume': row.get('call_volume'), 'iv': (float(row['call_iv']) / 100.0 if row.get('call_iv') else None)},
                            'pe': {'ltp': row.get('put_ltp'), 'oi': row.get('put_oi'),
                                   'volume': row.get('put_volume'), 'iv': (float(row['put_iv']) / 100.0 if row.get('put_iv') else None)}})
        exp = expiry or d.get('expiry') or ((d.get('data') or [{}])[0].get('expiry'))
        return {'spot': d.get('spot_price'), 'expiry': exp, 'expiryTs': base.expiry_to_ms(exp),
                'strikes': strikes, 'raw_kind': 'upstox.optionchain'}

    def place(self, cfg, instruments, o):
        self.rl.wait()
        o = norm_order(o)
        s = self._map(instruments, o['symbol'])
        if not s['instrumentKey']:
            raise BrokerError('missing upstox_key for %s — run the instrument-master job for this broker' % o['symbol'])
        ot = 'MARKET' if o['type'] == 'MARKET' else ('SL-M' if o['type'] == 'SL-M' else ('SL' if o['type'] == 'SL' else 'LIMIT'))
        body = {'quantity': o['qty'], 'product': 'D' if o['product'] == 'CNC' else 'I', 'validity': 'DAY', 'tag': o['tag'][:20],
                'instrument_token': s['instrumentKey'], 'order_type': ot, 'transaction_type': o['side'],
                'disclosed_quantity': 0, 'is_amo': False}
        if ot in ('LIMIT', 'SL'):
            if not o['limitPrice']:
                raise BrokerError(o['type'] + ' order needs a limit price')
            body['price'] = o['limitPrice']
        if ot in ('SL', 'SL-M'):
            if not o['trigger']:
                raise BrokerError('stop orders need a trigger price')
            body['trigger_price'] = o['trigger']
        res = base.http_json(ORDER_BASE + '/place', method='POST', headers=self.headers(cfg), body=body)
        if not res or res.get('status') != 'success':
            raise BrokerError('upstox rejected: ' + json.dumps(res)[:200])
        d = res.get('data') or {}
        # v3 answers {order_ids: [...]}; legacy v2 answered {order_id} — accept both
        oid = (d.get('order_ids') or [None])[0] or d.get('order_id')
        if not oid:
            raise BrokerError('upstox rejected: ' + json.dumps(res)[:200])
        return {'brokerOrderId': str(oid), 'status': 'SUBMITTED', 'raw': d}

    def modify(self, cfg, instruments, o):
        """Upstox v3 modify: PUT /v3/order/modify with order_id + the changed fields."""
        self.rl.wait()
        o = norm_order(o)
        s = self._map(instruments, o['symbol'])
        ot = 'MARKET' if o['type'] == 'MARKET' else ('SL-M' if o['type'] == 'SL-M' else ('SL' if o['type'] == 'SL' else 'LIMIT'))
        body = {'order_id': o.get('modifyId') or '', 'instrument_token': s['instrumentKey'],
                'quantity': o['qty'], 'product': 'D' if o['product'] == 'CNC' else 'I', 'validity': 'DAY',
                'order_type': ot, 'transaction_type': o['side'], 'disclosed_quantity': 0}
        if ot in ('LIMIT', 'SL'):
            body['price'] = o['limitPrice'] or 0
        if ot in ('SL', 'SL-M'):
            body['trigger_price'] = o['trigger'] or 0
        res = base.http_json(ORDER_BASE + '/modify', method='PUT', headers=self.headers(cfg), body=body)
        if not res or res.get('status') != 'success':
            raise BrokerError('upstox modify rejected: ' + json.dumps(res)[:200])
        d = res.get('data') or {}
        oid = (d.get('order_ids') or [None])[0] or d.get('order_id') or o.get('modifyId')
        return {'ok': True, 'brokerOrderId': str(oid), 'raw': d}

    def historical_candles(self, cfg, instruments, symbol, interval='1day', rng=None):
        """v3 historical: GET /v3/historical-candle/{instrument_key}/{interval}/{to}/{from}."""
        self.rl.wait()
        s = self._map(instruments, symbol)
        rng = rng or {}
        return base.http_json('%s/%s/%s/%s/%s' % (HIST, urllib.parse.quote(s['instrumentKey'], safe='|'),
            urllib.parse.quote(interval), urllib.parse.quote(rng.get('to') or ''), urllib.parse.quote(rng.get('from') or '')),
            headers=self.headers(cfg))

    def cancel(self, cfg, instruments, broker_order_id):
        self.rl.wait()
        # v3 cancel: DELETE with order_id + segment query params
        seg = 'NSE_FO' if broker_order_id and broker_order_id.startswith('2') else 'NSE_EQ'
        return base.http_json(ORDER_BASE + '/cancel?order_id=' + urllib.parse.quote(broker_order_id) + '&segment=' + seg,
                              method='DELETE', headers=self.headers(cfg))

    def orders(self, cfg, instruments):
        self.rl.wait()
        return base.http_json(BASE + '/order/retrieve-all', headers=self.headers(cfg))

    def positions(self, cfg, instruments):
        self.rl.wait()
        r = base.http_json(BASE + '/portfolio/short-term-positions', headers=self.headers(cfg))
        return [{'symbol': p.get('tradingsymbol') or p.get('trading_symbol'), 'product': 'CNC' if p.get('product') == 'D' else 'MIS',
                 'qty': p.get('quantity') or 0, 'avg': p.get('average_price') or 0, 'unrealised': p.get('unrealised')}
                for p in ((r or {}).get('data') or [])]

    def funds(self, cfg, instruments):
        self.rl.wait()
        return base.http_json(BASE + '/user/get-funds-and-margin', headers=self.headers(cfg))

    def lookup_by_tag(self, cfg, instruments, client_key, symbol=None):
        r = self.orders(cfg, instruments)
        lst = r if isinstance(r, list) else ((r or {}).get('data') or [])
        match = next((x for x in lst if x.get('tag') == client_key[-8:]), None)
        if not match:
            return None
        st = {'open': 'OPEN', 'trigger pending': 'OPEN', 'complete': 'FILLED', 'rejected': 'REJECTED', 'cancelled': 'CANCELLED'}.get(str(match.get('status')).lower(), match.get('status'))
        return {'status': st, 'brokerOrderId': match.get('order_id'), 'qty': match.get('filled_quantity') or 0,
                'price': match.get('average_price') or 0, 'raw': match}
