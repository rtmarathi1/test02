#!/usr/bin/env python3
"""Zerodha — Kite Connect v3 adapter.
Docs: https://kite.trade/docs/connect/v3/
Wire plumbing (http_json) and error humanisation live in base.py; registry metadata
(slug, auth mode, OAuth authorize URL, allowlisted fields) lives in registry.py.
"""
import json, urllib.parse

from . import base
from .base import BrokerError, need, norm_order, map_instrument, idx_or_eq, totp

API = 'https://api.kite.trade'


class ZerodhaBroker(base.BaseBroker):
    """Kite Connect v3 — api_key + daily access_token; 10 req/s, 200/min published."""
    name, per_second, per_minute = 'ZERODHA', 10, 200

    def label(self):
        return 'Zerodha Kite Connect v3'

    @staticmethod
    def required_config():
        return [
            {'k': 'apiKey', 'label': 'API Key', 'required': True, 'note': 'from the Kite Connect developer app'},
            {'k': 'apiSecret', 'label': 'API Secret', 'required': False, 'secret': True, 'note': 'Kite app secret — needed only to exchange the daily request_token automatically'},
            {'k': 'accessToken', 'label': 'Access Token (daily)', 'required': False, 'secret': True, 'note': 'paste directly — or leave empty and use “Exchange request token” on the card; valid for one trading day'},
        ]

    def exchange_request_token(self, cfg, instruments, request_token):
        """Kite Connect session exchange: POST /session/token with checksum
        = sha256(api_key + request_token + api_secret) → daily access_token."""
        need(cfg, 'apiKey', 'apiSecret')
        import hashlib as _h
        checksum = _h.sha256((cfg['apiKey'] + request_token + cfg['apiSecret']).encode()).hexdigest()
        r = base.http_json(API + '/session/token', method='POST',
                           body=urllib.parse.urlencode({'api_key': cfg['apiKey'], 'request_token': request_token,
                                                        'checksum': checksum}))
        data = r.get('data') or {}
        if not data.get('access_token'):
            raise base.human_error(self.name, 'kite session exchange failed: ' + json.dumps(r)[:200])
        return {'ok': True, 'accessToken': data['access_token'], 'userId': data.get('user_id') or '',
                'persist': {'accessToken': data['access_token']},
                'note': 'access token valid until ~6 AM IST next day — exchange a fresh request_token daily'}

    def headers(self, cfg):
        need(cfg, 'apiKey', 'accessToken')
        return {'Authorization': 'token %s:%s' % (cfg['apiKey'], cfg['accessToken']), 'X-Kite-Version': '3'}

    def _map(self, instruments, symbol):
        row, ts = map_instrument(instruments, symbol, 'kite_tradingsymbol', symbol)
        return {'tradingsymbol': ts, 'exchange': row.get('exchange') or idx_or_eq(symbol)}

    def health(self, cfg, instruments):
        m = base.http_json(API + '/user/margins', headers=self.headers(cfg))
        eq = (m.get('data') or {}).get('equity') or {}
        return {'ok': True, 'funds': eq.get('net'), 'raw_kind': 'margins'}

    def quotes(self, cfg, instruments, symbols):
        """GET /quote?i=NSE:SYM — data keyed 'NSE:SYM' → {last_price, ohlc:{close}}."""
        self.rl.wait()
        mapped = {}
        for s in (symbols or []):
            try:
                m = self._map(instruments, s)
                mapped['%s:%s' % (m['exchange'], m['tradingsymbol'])] = s
            except BrokerError:
                mapped[s] = s
        if not mapped:
            return {}
        q = base.http_json(API + '/quote?' + urllib.parse.urlencode([('i', k) for k in mapped]),
                           headers=self.headers(cfg))
        out = {}
        for key, sym in mapped.items():
            row = (q.get('data') or {}).get(key)
            if not row:
                out[sym] = {'error': 'no quote returned'}
                continue
            out[sym] = {'ltp': row.get('last_price'),
                        'prevClose': ((row.get('ohlc') or {}).get('close') or None),
                        'ts': int((row.get('timestamp') or 0) * 1000) or None}
        return out

    def place(self, cfg, instruments, o):
        self.rl.wait()
        o = norm_order(o)
        s = self._map(instruments, o['symbol'])
        body = {'tradingsymbol': s['tradingsymbol'], 'exchange': s['exchange'],
                'transaction_type': o['side'], 'quantity': str(o['qty']),
                'order_type': 'SL-M' if o['type'] == 'SL-M' else ('MARKET' if o['type'] == 'MARKET' else 'LIMIT'),
                'product': o['product'] if o['product'] in ('MIS', 'CNC', 'NRML') else 'NRML',
                'validity': 'DAY', 'tag': o['tag'][:20]}
        if o['type'] == 'MARKET':
            # Kite native Market Price Protection: cap the worst fill 0.5% away from LTP.
            # (Node's order manager normally pre-converts MARKET → ±0.5% LIMIT collar; this
            # protects the direct-MARKET path too.)
            body['market_protection'] = '0.5'
        if o['limitPrice']:
            body['price'] = str(o['limitPrice'])
        if o['trigger']:
            body['trigger_price'] = str(o['trigger'])
        res = base.http_json(API + '/orders/regular', method='POST',
                             headers={**self.headers(cfg), 'Content-Type': 'application/x-www-form-urlencoded'},
                             body=urllib.parse.urlencode(body))
        if not res or res.get('status') != 'success':
            raise BrokerError('kite rejected: ' + json.dumps(res)[:200])
        return {'brokerOrderId': res['data']['order_id'], 'status': 'SUBMITTED', 'raw': res.get('data')}

    def modify(self, cfg, instruments, o):
        """Kite modify: PUT /orders/regular with order_id + the changed fields."""
        self.rl.wait()
        o = norm_order(o)
        s = self._map(instruments, o['symbol'])
        body = {'order_id': o.get('modifyId') or '', 'tradingsymbol': s['tradingsymbol'], 'exchange': s['exchange'],
                'transaction_type': o['side'], 'quantity': str(o['qty']),
                'order_type': 'SL-M' if o['type'] == 'SL-M' else ('MARKET' if o['type'] == 'MARKET' else 'LIMIT'),
                'product': o['product'] if o['product'] in ('MIS', 'CNC', 'NRML') else 'NRML',
                'validity': 'DAY'}
        if o['limitPrice']:
            body['price'] = str(o['limitPrice'])
        if o['trigger']:
            body['trigger_price'] = str(o['trigger'])
        res = base.http_json(API + '/orders/regular', method='PUT',
                             headers={**self.headers(cfg), 'Content-Type': 'application/x-www-form-urlencoded'},
                             body=urllib.parse.urlencode(body))
        if not res or res.get('status') != 'success':
            raise BrokerError('kite modify rejected: ' + json.dumps(res)[:200])
        return {'ok': True, 'brokerOrderId': (res.get('data') or {}).get('order_id'), 'raw': res.get('data')}

    def cancel(self, cfg, instruments, broker_order_id):
        self.rl.wait()
        # Kite cancel: order_id travels in the QUERY STRING — DELETE bodies are not read
        return base.http_json(API + '/orders/regular?order_id=' + urllib.parse.quote(broker_order_id),
                              method='DELETE', headers=self.headers(cfg))

    def orders(self, cfg, instruments):
        self.rl.wait()
        return base.http_json(API + '/orders', headers=self.headers(cfg))

    def positions(self, cfg, instruments):
        self.rl.wait()
        r = base.http_json(API + '/portfolio/positions', headers=self.headers(cfg))
        return [{'symbol': p.get('tradingsymbol'), 'product': p.get('product'), 'qty': p.get('quantity'), 'avg': p.get('average_price')}
                for p in ((r.get('data') or {}).get('net') or [])]

    def funds(self, cfg, instruments):
        self.rl.wait()
        return base.http_json(API + '/user/margins', headers=self.headers(cfg))

    def option_chain(self, cfg, instruments, symbol, expiry=None):
        """Kite Connect v3 option chain: GET /optionchain?name=…&expiry=…
        (data.items[i]: strike + call/put legs with oi/ltp). Normalised to the
        gateway chain shape — engine options.py attaches Greeks/PCR/Max Pain."""
        self.rl.wait()
        name = self._map(instruments, symbol)['tradingsymbol']
        name = name.split('-')[0].split(' ')[0].upper()   # NIFTY28JANFUT → NIFTY
        q = {'name': name}
        if expiry:
            q['expiry'] = str(expiry)
        r = base.http_json(API + '/optionchain?' + urllib.parse.urlencode(q), headers=self.headers(cfg))
        data = r.get('data') or {}
        strikes = []
        for it in (data.get('items') or []):
            ce = it.get('call') or it.get('ce') or {}
            pe = it.get('put') or it.get('pe') or {}
            strikes.append({'strike': it.get('strike'),
                            'ce': {'ltp': ce.get('ltp') or ce.get('last_price'), 'oi': ce.get('oi'),
                                   'volume': ce.get('volume'), 'iv': ce.get('iv')},
                            'pe': {'ltp': pe.get('ltp') or pe.get('last_price'), 'oi': pe.get('oi'),
                                   'volume': pe.get('volume'), 'iv': pe.get('iv')}})
        exp = expiry or data.get('expiry') or data.get('expiry_date')
        return {'spot': data.get('atm') or (data.get('spot_price') if isinstance(data.get('spot_price'), (int, float)) else None),
                'expiry': exp, 'expiryTs': base.expiry_to_ms(exp), 'strikes': strikes, 'raw_kind': 'kite.optionchain'}

    def lookup_by_tag(self, cfg, instruments, client_key, symbol=None):
        r = self.orders(cfg, instruments)
        tag = client_key[-8:]
        match = next((x for x in (r.get('data') or []) if x.get('tag') == tag and (not symbol or x.get('tradingsymbol') == symbol)), None)
        if not match:
            return None
        st = {'OPEN': 'OPEN', 'COMPLETE': 'FILLED', 'CANCELLED': 'CANCELLED', 'REJECTED': 'REJECTED'}.get(match.get('status'), match.get('status'))
        return {'status': st, 'brokerOrderId': match.get('order_id'), 'qty': match.get('filled_quantity'), 'price': match.get('average_price'), 'raw': match}
