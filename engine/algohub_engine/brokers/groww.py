#!/usr/bin/env python3
"""Groww — Trade API v1 adapter (api.groww.in).
Authorization: Bearer <daily token> + X-API-VERSION: 1.0.
Place POST /v1/order/create · Modify PUT /v1/order/modify · Cancel POST /v1/order/cancel
· Order book GET /v1/order/list · Positions GET /v1/positions/user · Margin GET /v1/margins/detail/user.
The daily token comes from Groww's OAuth / daily API-key approval flow — AlgoHub collects
only clientId + apiKey + apiSecret; broker passwords and TOTP secrets are never accepted.
"""
import json, urllib.parse

from . import base
from .base import BrokerError, need, norm_order, map_instrument, idx_or_eq

BASE = 'https://api.groww.in'


class GrowwBroker(base.BaseBroker):
    name, per_second, per_minute = 'GROWW', 10, 200

    def label(self):
        return 'Groww Trade API v1'

    @staticmethod
    def required_config():
        return [
            {'k': 'clientId', 'label': 'Client ID', 'required': True, 'note': 'your Groww client id'},
            {'k': 'apiKey', 'label': 'API Key', 'required': True, 'note': 'Groww Trade API app key'},
            {'k': 'apiSecret', 'label': 'API Secret', 'required': False, 'secret': True, 'note': 'used server-side only, for the OAuth / daily API-key approval exchange'},
            {'k': 'accessToken', 'label': 'Access Token (daily)', 'required': False, 'secret': True, 'note': 'paste directly or deliver via the OAuth redirect — valid for the trading day'},
        ]

    def headers(self, cfg, body=False):
        need(cfg, 'accessToken')
        h = {'Authorization': 'Bearer ' + cfg['accessToken'], 'Accept': 'application/json', 'X-API-VERSION': '1.0'}
        if body:
            h['Content-Type'] = 'application/json'
        return h

    def exchange_auth_code(self, cfg, instruments, auth_code, redirect_uri=None):
        """OAuth / daily API-key approval exchange: code → daily access token (server-side only)."""
        need(cfg, 'apiKey', 'apiSecret')
        r = base.http_json(BASE + '/v1/oauth/token', method='POST',
                           headers={'Accept': 'application/json', 'Content-Type': 'application/json'},
                           body={'client_id': cfg['apiKey'], 'client_secret': cfg['apiSecret'], 'code': auth_code,
                                 'redirect_uri': redirect_uri or cfg.get('redirectUri') or '', 'grant_type': 'authorization_code'})
        d = r.get('payload') or r
        if not d.get('access_token'):
            raise base.human_error(self.name, 'groww oauth exchange failed: ' + json.dumps(r)[:200])
        return {'ok': True, 'persist': {'accessToken': d['access_token']}}

    def _map(self, instruments, symbol):
        row, ts = map_instrument(instruments, symbol, 'groww_tradingsymbol', symbol)
        exchange = row.get('exchange') or idx_or_eq(symbol)
        segment = 'CASH'
        if exchange == 'NFO':       # Groww splits exchange (NSE/BSE) from segment (CASH/FNO)
            exchange, segment = 'NSE', 'FNO'
        elif exchange == 'BFO':
            exchange, segment = 'BSE', 'FNO'
        return {'tradingSymbol': ts, 'exchange': exchange, 'segment': segment}

    _OT = {'LIMIT': 'LIMIT', 'MARKET': 'MARKET', 'SL': 'STOP_LOSS', 'SL-M': 'STOP_LOSS_MARKET'}
    _STATUS = {'NEW': 'OPEN', 'OPEN': 'OPEN', 'PENDING': 'OPEN', 'EXECUTED': 'FILLED',
               'TRADED': 'FILLED', 'CANCELLED': 'CANCELLED', 'OFFLINE_CANCELLED': 'CANCELLED',
               'REJECTED': 'REJECTED', 'FAILED': 'REJECTED'}

    def quotes(self, cfg, instruments, symbols):
        """GET /v1/live-data/quote?exchange=…&segment=…&trading_symbol=… — payload.ltp / day_close."""
        self.rl.wait()
        out = {}
        for s in (symbols or []):
            try:
                m = self._map(instruments, s)
                r = base.http_json(BASE + '/v1/live-data/quote?' + urllib.parse.urlencode(
                    {'exchange': m['exchange'], 'segment': m['segment'], 'trading_symbol': m['tradingSymbol']}),
                    headers=self.headers(cfg))
                p = (r or {}).get('payload') or {}
                if p.get('ltp') is None:
                    out[s] = {'error': 'no quote returned'}
                else:
                    out[s] = {'ltp': p.get('ltp'), 'prevClose': p.get('day_close') or p.get('previous_close'), 'ts': None}
            except BrokerError as e:
                out[s] = {'error': str(e)[:120]}
        return out

    def _ref_id(self, o):
        """order_reference_id must be 8–20 alphanumeric characters."""
        ref = ''.join(ch for ch in str(o.get('clientKey') or o.get('tag') or '') if ch.isalnum())
        return (ref[-16:] if len(ref) >= 8 else ('AH' + ref + '00000000'[:8 - len(ref)])) if ref else 'AH-CERT-0001'

    def place(self, cfg, instruments, o):
        self.rl.wait()
        o = norm_order(o)
        s = self._map(instruments, o['symbol'])
        if o['type'] in ('LIMIT', 'SL') and not o['limitPrice']:
            raise BrokerError(o['type'] + ' order needs a limit price')
        body = {'trading_symbol': s['tradingSymbol'], 'quantity': o['qty'], 'validity': 'DAY',
                'exchange': s['exchange'], 'segment': s['segment'], 'product': o['product'] if o['product'] in ('CNC', 'MIS', 'NRML') else 'NRML',
                'order_type': self._OT.get(o['type'], 'LIMIT'), 'transaction_type': o['side'],
                'order_reference_id': self._ref_id(o)}
        if o['limitPrice']:
            body['price'] = o['limitPrice']
        if o['trigger']:
            body['trigger_price'] = o['trigger']
        r = base.http_json(BASE + '/v1/order/create', method='POST', headers=self.headers(cfg, body=True), body=body)
        if not r or r.get('status') != 'SUCCESS':
            raise base.human_error(self.name, 'groww rejected: ' + json.dumps(r)[:200])
        d = r.get('payload') or {}
        oid = d.get('groww_order_id') or d.get('order_id')
        if not oid:
            raise BrokerError('groww rejected: ' + json.dumps(r)[:200])
        return {'brokerOrderId': str(oid), 'status': 'SUBMITTED', 'raw': d}

    def modify(self, cfg, instruments, o):
        self.rl.wait()
        o = norm_order(o)
        s = self._map(instruments, o['symbol'])
        body = {'groww_order_id': o.get('modifyId') or '', 'trading_symbol': s['tradingSymbol'],
                'quantity': o['qty'], 'exchange': s['exchange'], 'segment': s['segment'],
                'order_type': self._OT.get(o['type'], 'LIMIT'), 'transaction_type': o['side'], 'validity': 'DAY'}
        if o['limitPrice']:
            body['price'] = o['limitPrice']
        if o['trigger']:
            body['trigger_price'] = o['trigger']
        r = base.http_json(BASE + '/v1/order/modify', method='PUT', headers=self.headers(cfg, body=True), body=body)
        if not r or r.get('status') != 'SUCCESS':
            raise base.human_error(self.name, 'groww modify rejected: ' + json.dumps(r)[:200])
        d = r.get('payload') or {}
        return {'ok': True, 'brokerOrderId': str(d.get('groww_order_id') or o.get('modifyId') or ''), 'raw': d}

    def cancel(self, cfg, instruments, broker_order_id):
        self.rl.wait()
        return base.http_json(BASE + '/v1/order/cancel', method='POST', headers=self.headers(cfg, body=True),
                              body={'groww_order_id': broker_order_id, 'segment': 'CASH'})

    def orders(self, cfg, instruments):
        self.rl.wait()
        return base.http_json(BASE + '/v1/order/list', headers=self.headers(cfg))

    def positions(self, cfg, instruments):
        self.rl.wait()
        r = base.http_json(BASE + '/v1/positions/user?segment=FNO', headers=self.headers(cfg))
        out = []
        for p in ((r or {}).get('payload') or {}).get('positions') or []:
            qty = p.get('net_carry_forward_quantity') or 0
            if not qty and (p.get('credit_quantity') or p.get('debit_quantity')):
                qty = (p.get('credit_quantity') or 0) - (p.get('debit_quantity') or 0)
            out.append({'symbol': p.get('trading_symbol') or p.get('tradingSymbol') or '', 'product': p.get('product') or 'NRML',
                        'qty': qty, 'avg': p.get('net_price') or p.get('net_price_') or 0, 'unrealised': p.get('realised_pnl') if p.get('realised_pnl') is not None else p.get('unrealised_pnl')})
        return out

    def funds(self, cfg, instruments):
        self.rl.wait()
        return base.http_json(BASE + '/v1/margins/detail/user', headers=self.headers(cfg))

    def health(self, cfg, instruments):
        f = self.funds(cfg, instruments)
        eq = (f or {}).get('payload') or {}
        funds = eq.get('clear_cash') if isinstance(eq, dict) else None
        if funds is None and isinstance(f, dict):
            funds = f.get('clear_cash')
        return {'ok': True, 'funds': funds, 'raw_kind': 'margins'}

    def lookup_by_tag(self, cfg, instruments, client_key, symbol=None):
        r = self.orders(cfg, instruments)
        lst = ((r or {}).get('payload') or {}).get('order_list') or (r if isinstance(r, list) else [])
        ref = ''.join(ch for ch in str(client_key or '') if ch.isalnum())[-16:]
        match = next((x for x in lst if x.get('order_reference_id') == ref), None)
        if not match:
            return None
        return {'status': self._STATUS.get(str(match.get('order_status', '')).upper(), match.get('order_status')),
                'brokerOrderId': match.get('groww_order_id'), 'qty': match.get('filled_quantity') or 0,
                'price': match.get('average_fill_price') or 0, 'raw': match}
