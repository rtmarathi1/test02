#!/usr/bin/env python3
"""Angel One — SmartAPI v2 adapter.
Docs: https://smartapi.angelone.in/docs (apiconnect.angelone.in — migrated off
apiconnect.angelbroking.com, SmartAPI 2026). TOTP of the TRADING account — the
broker's authenticator secret, never AlgoHub's own MFA.
"""
import json

from . import base
from .base import BrokerError, need, norm_order, idx_or_eq, totp

BASE = 'https://apiconnect.angelone.in'   # migrated off apiconnect.angelbroking.com (SmartAPI 2026)
WS_URL = 'wss://smartapisocket.angelone.in/smart-stream'   # SmartAPI v2 feed socket (tick streaming)


class AngelOneBroker(base.BaseBroker):
    """SmartAPI v2 — loginByPassword with TOTP of the TRADING account → JWT; symboltoken from the master."""
    name, per_second, per_minute = 'ANGEL ONE', 9, 500
    WS_URL = 'wss://smartapisocket.angelone.in/smart-stream'   # SmartAPI v2 feed socket (tick streaming)

    def label(self):
        return 'Angel One SmartAPI v2'

    @staticmethod
    def required_config():
        return [
            {'k': 'clientCode', 'label': 'Client Code', 'required': True, 'note': 'your Angel One client code'},
            {'k': 'pin', 'label': 'PIN / password', 'required': True, 'secret': True, 'note': 'SmartAPI login password'},
            {'k': 'apiKey', 'label': 'API Key (X-PrivateKey)', 'required': True, 'note': 'SmartAPI app private key'},
            {'k': 'totpSecret', 'label': 'TOTP Secret (trading account)', 'required': True, 'secret': True, 'note': 'the authenticator secret ANGEL issued for your TRADING login — not AlgoHub MFA'},
            {'k': 'publicIp', 'label': 'Your whitelisted public IP', 'required': False, 'note': 'sent as X-PublicIP; must match the IP whitelisted at Angel'},
        ]

    def _static(self, cfg):
        return {'Content-Type': 'application/json', 'Accept': 'application/json', 'X-UserType': 'USER',
                'X-SourceID': 'WEB', 'X-ClientLocalIP': '127.0.0.1', 'X-PublicIP': cfg.get('publicIp') or '',
                'X-MACAddress': '', 'X-PrivateKey': cfg.get('apiKey') or ''}

    def login(self, cfg, instruments):
        need(cfg, 'clientCode', 'pin', 'apiKey', 'totpSecret')
        body = {'clientcode': cfg['clientCode'], 'password': cfg['pin'], 'totp': totp(cfg['totpSecret']),
                'mobilenumber': '', 'motp': ''}
        r = base.http_json(BASE + '/rest/auth/angelbroking/user/v1/loginByPassword', method='POST',
                           headers=self._static(cfg), body=body)
        jwt = (r.get('data') or {}).get('jwtToken')
        if not jwt:
            raise base.human_error(self.name, 'SmartAPI login failed: ' + json.dumps(r)[:200])
        return {'ok': True, 'jwt': jwt, 'persist': {'jwt': jwt}, 'note': 'JWT stored encrypted; re-login daily'}

    def headers(self, cfg):
        need(cfg, 'jwt')
        return {**self._static(cfg), 'Authorization': 'Bearer ' + cfg['jwt']}

    def _map(self, instruments, symbol):
        row = (instruments or {}).get(symbol) or {}
        return {'tradingsymbol': row.get('angel_symbol') or symbol, 'symboltoken': row.get('angel_token') or '',
                'exchange': row.get('exchange') or idx_or_eq(symbol)}

    def health(self, cfg, instruments):
        p = self.positions(cfg, instruments)
        return {'ok': True, 'positions': len(p)}

    def quotes(self, cfg, instruments, symbols):
        """POST /market/v1/quote mode=LTP — exchangeTokens: {exchange: [token]}."""
        self.rl.wait()
        by_ex, meta = {}, {}
        for s in (symbols or []):
            m = self._map(instruments, s)
            if not m['symboltoken']:
                meta[s] = {'error': 'missing angel_token — run the instrument master job'}
                continue
            by_ex.setdefault(m['exchange'], []).append(m['symboltoken'])
            meta[m['exchange'] + '|' + m['symboltoken']] = s
        if not by_ex:
            return {s: v for s, v in meta.items() if 'error' in v}
        r = base.http_json(BASE + '/rest/secure/angelbroking/market/v1/quote', method='POST',
                           headers=self.headers(cfg), body={'mode': 'LTP', 'exchangeTokens': by_ex})
        out = {}
        fetched = ((r.get('data') or {}).get('fetched')) or []
        by_token = {}
        for row in fetched:
            by_token[(row.get('exchange') or '') + '|' + str(row.get('symboltoken') or row.get('symbolToken') or '')] = row
        for ex, tokens in by_ex.items():
            for tok in tokens:
                sym = meta.get(ex + '|' + tok, tok)
                row = by_token.get(ex + '|' + tok) or {}
                ltp = row.get('ltp')
                if ltp is None:
                    out[sym] = {'error': 'no quote returned'}
                else:
                    try:
                        ltp = float(ltp)
                    except (TypeError, ValueError):
                        pass
                    out[sym] = {'ltp': ltp, 'prevClose': None, 'ts': None}
        for s, v in meta.items():
            if 'error' in v:
                out[s] = v
        return out

    def place(self, cfg, instruments, o):
        self.rl.wait()
        o = norm_order(o)
        s = self._map(instruments, o['symbol'])
        if not s['symboltoken']:
            raise BrokerError('missing symboltoken for %s — run the instrument master job for this broker' % o['symbol'])
        body = {'variety': 'NORMAL', 'tradingsymbol': s['tradingsymbol'], 'symboltoken': s['symboltoken'], 'exchange': s['exchange'],
                'transactiontype': o['side'], 'ordertype': 'MARKET' if o['type'] == 'MARKET' else ('STOPLOSS_MARKET' if o['type'] == 'SL-M' else ('STOPLOSS' if o['type'] == 'SL' else 'LIMIT')),
                'producttype': 'DELIVERY' if o['product'] == 'CNC' else ('INTRADAY' if o['product'] == 'MIS' else 'MARGIN'),
                'duration': 'DAY', 'price': str(o['limitPrice']) if o['limitPrice'] else '',
                'triggerprice': str(o['trigger']) if o['trigger'] else '0', 'quantity': str(o['qty']), 'tag': o['tag'][:20]}
        res = base.http_json(BASE + '/rest/secure/angelbroking/order/v1/placeOrder', method='POST',
                             headers=self.headers(cfg), body=body)
        oid = (res.get('data') or {}).get('orderid')
        if not oid:
            raise BrokerError('smartapi rejected: ' + json.dumps(res)[:200])
        return {'brokerOrderId': oid, 'status': 'SUBMITTED', 'raw': res.get('data')}

    def modify(self, cfg, instruments, o):
        """SmartAPI modify: POST .../order/v1/modifyOrder with variety + the order payload."""
        self.rl.wait()
        o = norm_order(o)
        s = self._map(instruments, o['symbol'])
        if not s['symboltoken']:
            raise BrokerError('missing symboltoken for %s — run the instrument master job for this broker' % o['symbol'])
        body = {'variety': 'NORMAL', 'orderid': o.get('modifyId') or '',
                'tradingsymbol': s['tradingsymbol'], 'symboltoken': s['symboltoken'], 'exchange': s['exchange'],
                'transactiontype': o['side'], 'ordertype': 'MARKET' if o['type'] == 'MARKET' else ('STOPLOSS_MARKET' if o['type'] == 'SL-M' else ('STOPLOSS' if o['type'] == 'SL' else 'LIMIT')),
                'producttype': 'DELIVERY' if o['product'] == 'CNC' else ('INTRADAY' if o['product'] == 'MIS' else 'MARGIN'),
                'duration': 'DAY', 'price': str(o['limitPrice']) if o['limitPrice'] else '',
                'triggerprice': str(o['trigger']) if o['trigger'] else '0', 'quantity': str(o['qty']), 'tag': o['tag'][:20]}
        res = base.http_json(BASE + '/rest/secure/angelbroking/order/v1/modifyOrder', method='POST',
                             headers=self.headers(cfg), body=body)
        oid = (res.get('data') or {}).get('orderid')
        if not oid:
            raise BrokerError('smartapi modify rejected: ' + json.dumps(res)[:200])
        return {'ok': True, 'brokerOrderId': oid, 'raw': res.get('data')}

    def cancel(self, cfg, instruments, broker_order_id):
        return base.http_json(BASE + '/rest/secure/angelbroking/order/v1/cancelOrder', method='POST',
                              headers=self.headers(cfg), body={'variety': 'NORMAL', 'orderid': broker_order_id})

    def orders(self, cfg, instruments):
        self.rl.wait()
        return base.http_json(BASE + '/rest/secure/angelbroking/order/v1/getOrderBook', method='POST',
                              headers=self.headers(cfg), body={})

    def positions(self, cfg, instruments):
        self.rl.wait()
        r = base.http_json(BASE + '/rest/secure/angelbroking/order/v1/getPosition', method='POST',
                           headers=self.headers(cfg), body={})
        return [{'symbol': p.get('symbolname') or p.get('tradingsymbol'), 'product': p.get('producttype'),
                 'qty': float(p.get('netqty') or 0), 'avg': float(p.get('averageprice') or 0)} for p in (r.get('data') or [])]

    def funds(self, cfg, instruments):
        self.rl.wait()
        return base.http_json(BASE + '/rest/secure/angelbroking/user/v1/getRMS', method='POST',
                              headers=self.headers(cfg), body={})

    def lookup_by_tag(self, cfg, instruments, client_key, symbol=None):
        r = self.orders(cfg, instruments)
        lst = r.get('data') or []
        match = next((x for x in lst if str(x.get('uniqueorderid') or x.get('orderid')) == client_key), None) \
            or next((x for x in lst if x.get('tag') == client_key[-8:]), None)
        if not match:
            return None
        st = {'OPEN': 'OPEN', 'complete': 'FILLED', 'rejected': 'REJECTED', 'cancelled': 'CANCELLED'}.get(match.get('orderstatus'), match.get('orderstatus'))
        return {'status': st, 'brokerOrderId': match.get('orderid'), 'qty': float(match.get('filledshares') or 0),
                'price': float(match.get('averageprice') or 0), 'raw': match}
