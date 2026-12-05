#!/usr/bin/env python3
"""Fyers — API v3 adapter.
Docs: https://myapi.fyers.in/docsv3
appIdHash = sha256(appId:secret); auth_code → daily access token; NSE:SYM-EQ symbols.
orderTag rule (v3): 1-30 chars, alphanumeric only — spaces/symbols are stripped here.
"""
import json, re

from . import base
from .base import BrokerError, need, norm_order, map_instrument

BASE = 'https://api-t1.fyers.in/api/v3'
DATA = 'https://api-t1.fyers.in/data'


class FyersBroker(base.BaseBroker):
    name, per_second, per_minute = 'FYERS', 9, 190

    def label(self):
        return 'FYERS API v3'

    @staticmethod
    def required_config():
        return [
            {'k': 'appId', 'label': 'App ID', 'required': True, 'note': 'e.g. XXXXXXXXXX-100'},
            {'k': 'secret', 'label': 'Secret Key', 'required': True, 'secret': True, 'note': 'app secret — hashed into appIdHash'},
            {'k': 'pin', 'label': 'PIN', 'required': False, 'secret': True, 'note': 'needed only when exchanging an auth code'},
            {'k': 'accessToken', 'label': 'Access Token', 'required': False, 'note': 'paste directly, or leave empty and use “Exchange auth code” below'},
        ]

    @staticmethod
    def app_id_hash(app_id, secret):
        import hashlib
        return hashlib.sha256((app_id + ':' + secret).encode()).hexdigest()

    def exchange_auth_code(self, cfg, instruments, auth_code):
        need(cfg, 'appId', 'secret')
        body = {'grant_type': 'authorization_code', 'appIdHash': self.app_id_hash(cfg['appId'], cfg['secret']),
                'code': auth_code, 'pin': cfg.get('pin') or ''}
        r = base.http_json(BASE + '/validate-authcode', method='POST',
                           headers={'Content-Type': 'application/json'}, body=body)
        if not r.get('access_token'):
            raise base.human_error(self.name, 'fyers auth failed: ' + json.dumps(r)[:200])
        return {'ok': True, 'accessToken': r['access_token'], 'persist': {'accessToken': r['access_token']}}

    def headers(self, cfg):
        need(cfg, 'appId', 'accessToken')
        return {'Authorization': '%s:%s' % (cfg['appId'], cfg['accessToken']), 'Content-Type': 'application/json'}

    def _map(self, instruments, symbol):
        row, sym = map_instrument(instruments, symbol, 'fyers_symbol', 'NSE:' + symbol + '-EQ')
        return {'symbol': sym}

    def health(self, cfg, instruments):
        p = self.positions(cfg, instruments)
        return {'ok': True, 'positions': len(p)}

    def quotes(self, cfg, instruments, symbols):
        """GET {DATA}/quotes?symbols=NSE:SYM-EQ,… — quotes[n].v: lp (last price), ch (change)."""
        self.rl.wait()
        mapped = {}
        for s in (symbols or []):
            try:
                mapped[self._map(instruments, s)['symbol']] = s
            except BrokerError:
                mapped[s] = s
        if not mapped:
            return {}
        r = base.http_json(DATA + '/quotes?symbols=' + ','.join(mapped), headers=self.headers(cfg))
        out = {}
        for row in (r.get('quotes') or []):
            sym = mapped.get(row.get('n'), row.get('n'))
            v = row.get('v') or {}
            if row.get('s') != 'ok' or v.get('lp') is None:
                out[sym] = {'error': 'no quote returned'}
                continue
            lp, ch = v.get('lp'), (v.get('ch') or 0)
            out[sym] = {'ltp': lp, 'prevClose': (lp - ch) if isinstance(lp, (int, float)) and isinstance(ch, (int, float)) else None,
                        'ts': None}
        for n, sym in mapped.items():
            if sym not in out:
                out[sym] = {'error': 'no quote returned'}
        return out

    def option_chain(self, cfg, instruments, symbol, expiry=None):
        """FYERS Data API option chain: POST /data/options-chain-v3
        {symbol: 'NSE:NIFTY50-INDEX'|'NSE:NIFTY-YYYY-MM-DD'} — data.optionChainPreview[]
        rows carry strike_price + call_/put_ price and OI; data.callOi/putOi give the
        chain totals. Normalised to the gateway chain shape."""
        self.rl.wait()
        underlying = self._map(instruments, symbol)['symbol'].split('-')[0]   # NSE:RELIANCE-EQ → NSE:RELIANCE
        if str(symbol).upper() in ('NIFTY', 'BANKNIFTY'):
            underlying = {'NIFTY': 'NSE:NIFTY50-INDEX', 'BANKNIFTY': 'NSE:NIFTY_BANK-INDEX'}[str(symbol).upper()]
        if expiry:
            underlying += '-' + str(expiry)
        r = base.http_json(DATA + '/options-chain-v3', method='POST', headers=self.headers(cfg),
                           body={'symbol': underlying})
        d = r.get('data') or {}
        strikes = []
        for row in (d.get('optionChainPreview') or []):
            strike = row.get('strike_price')
            if strike is None:
                continue
            strikes.append({'strike': strike,
                            'ce': {'ltp': row.get('call_price'), 'oi': row.get('call_oi'),
                                   'volume': row.get('call_volume')},
                            'pe': {'ltp': row.get('put_price'), 'oi': row.get('put_oi'),
                                   'volume': row.get('put_volume')}})
        exp = expiry or d.get('expiryDate')
        return {'spot': d.get('spot_price'), 'expiry': exp, 'expiryTs': base.expiry_to_ms(exp),
                'strikes': strikes, 'raw_kind': 'fyers.optionchain'}

    @staticmethod
    def _tag(tag):
        """v3 orderTag: 1-30 chars, alphanumeric only (spaces/symbols stripped)."""
        return re.sub(r'[^A-Za-z0-9]', '', str(tag or ''))[:30] or 'ALGO'

    def place(self, cfg, instruments, o):
        self.rl.wait()
        o = norm_order(o)
        s = self._map(instruments, o['symbol'])
        body = {'symbol': s['symbol'], 'qty': o['qty'], 'type': 2 if o['type'] == 'MARKET' else (4 if o['type'] == 'SL-M' else (3 if o['type'] == 'SL' else 1)),
                'side': 1 if o['side'] == 'BUY' else -1, 'productType': 'CNC' if o['product'] == 'CNC' else ('INTRADAY' if o['product'] == 'MIS' else 'MARGIN'),
                'limitPrice': o['limitPrice'] or 0, 'stopPrice': o['trigger'] or 0, 'validity': 'DAY',
                'disclosedQty': 0, 'offlineOrder': False, 'orderTag': self._tag(o['tag'])}
        res = base.http_json(BASE + '/orders/sync', method='POST', headers=self.headers(cfg), body=body)
        if not res or res.get('s') != 'ok':
            raise BrokerError('fyers rejected: ' + json.dumps(res)[:200])
        return {'brokerOrderId': res.get('id'), 'status': 'SUBMITTED', 'raw': res}

    def modify(self, cfg, instruments, o):
        """v3 sync modify: PUT /orders/sync — only {id, type, limitPrice, stopPrice, qty, disclosedQty}."""
        self.rl.wait()
        o = norm_order(o)
        body = {'id': o.get('modifyId') or '',
                'type': 2 if o['type'] == 'MARKET' else (4 if o['type'] == 'SL-M' else (3 if o['type'] == 'SL' else 1)),
                'limitPrice': o['limitPrice'] or 0, 'stopPrice': o['trigger'] or 0, 'qty': o['qty'], 'disclosedQty': 0}
        res = base.http_json(BASE + '/orders/sync', method='PUT', headers=self.headers(cfg), body=body)
        if not res or res.get('s') != 'ok':
            raise BrokerError('fyers modify rejected: ' + json.dumps(res)[:200])
        return {'ok': True, 'brokerOrderId': res.get('id'), 'raw': res}

    def historical_candles(self, cfg, instruments, symbol, interval='5', rng=None):
        """v3 data host: POST {DATA}/history — symbol NSE:SYM-EQ, resolution 1/2/3/5/15/60/1D."""
        self.rl.wait()
        s = self._map(instruments, symbol)
        rng = rng or {}
        body = {'symbol': s['symbol'], 'resolution': str(interval),
                'date_format': '1', 'range_from': rng.get('from') or '', 'range_to': rng.get('to') or '',
                'cont_flag': '1'}
        return base.http_json(DATA + '/history', method='POST', headers=self.headers(cfg), body=body)

    def cancel(self, cfg, instruments, broker_order_id):
        self.rl.wait()
        return base.http_json(BASE + '/orders/sync', method='DELETE', headers=self.headers(cfg), body={'id': broker_order_id})

    def orders(self, cfg, instruments):
        self.rl.wait()
        return base.http_json(BASE + '/orders', headers=self.headers(cfg))

    def positions(self, cfg, instruments):
        self.rl.wait()
        r = base.http_json(BASE + '/positions', headers=self.headers(cfg))
        out = []
        for p in (r.get('netPositions') or []):
            sym = str(p.get('symbol') or '')
            base_sym = (sym.split(':')[-1]).split('-')[0]
            out.append({'symbol': base_sym, 'product': p.get('productType'), 'qty': p.get('netQty'), 'avg': p.get('avgPrice')})
        return out

    def funds(self, cfg, instruments):
        self.rl.wait()
        return base.http_json(BASE + '/funds', headers=self.headers(cfg))

    def lookup_by_tag(self, cfg, instruments, client_key, symbol=None):
        r = self.orders(cfg, instruments)
        match = next((x for x in (r.get('orderBook') or []) if x.get('tag') == client_key[-8:]), None)
        if not match:
            return None
        st = {2: 'FILLED', 1: 'OPEN', 5: 'CANCELLED', 6: 'REJECTED'}.get(match.get('orderStatus'), str(match.get('orderStatus')))
        return {'status': st, 'brokerOrderId': match.get('id'), 'qty': match.get('filledQty'), 'price': match.get('tradedPrice'), 'raw': match}
