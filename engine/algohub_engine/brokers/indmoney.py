#!/usr/bin/env python3
"""INDmoney — INDstocks trading API adapter (api.indstocks.com).
The daily access token is the RAW Authorization header value (no Bearer prefix).
x-api-key (the Client ID) is only used at the broker's token console — AlgoHub never
touches the TOTP/MPIN step (zero-secret policy).
Place POST /order · Modify POST /order/modify · Cancel POST /order/cancel ·
Order book GET /order-book · Positions GET /portfolio/positions · Funds GET /funds.
Static-IP whitelisting is REQUIRED for order endpoints (2 slots, max 1 change/week).
"""
import json, urllib.parse

from . import base
from .base import BrokerError, need, norm_order, map_instrument, idx_or_eq

BASE = 'https://api.indstocks.com'


class INDmoneyBroker(base.BaseBroker):
    name, per_second, per_minute = 'INDMONEY', 8, 200

    def label(self):
        return 'INDstocks (INDmoney) Trading API'

    @staticmethod
    def required_config():
        return [
            {'k': 'clientId', 'label': 'Client ID (x-api-key)', 'required': True, 'note': 'static identifier from the INDstocks API dashboard — token generation itself stays at the broker'},
            {'k': 'accessToken', 'label': 'Access Token (daily)', 'required': False, 'secret': True, 'note': 'paste the token from indstocks.com → API trading → access tokens; valid until 07:00 IST tomorrow'},
        ]

    def headers(self, cfg, body=False):
        need(cfg, 'accessToken')
        h = {'Authorization': cfg['accessToken'], 'Accept': 'application/json'}
        if body:
            h['Content-Type'] = 'application/json'
        return h

    def _map(self, instruments, symbol):
        row, sid = map_instrument(instruments, symbol, 'indmoney_security_id')
        return {'securityId': sid, 'exchange': 'NSE',
                'segment': 'DERIVATIVE' if idx_or_eq(symbol) == 'NFO' else 'EQUITY'}

    _PRODUCT = {'CNC': 'CNC', 'MIS': 'INTRADAY', 'NRML': 'MARGIN'}
    _STATUS = {'QUEUED': 'OPEN', 'O-PENDING': 'OPEN', 'SL-PENDING': 'OPEN', 'PENDING': 'OPEN',
               'PROCESSING': 'OPEN', 'INITIATED': 'OPEN', 'SUCCESS': 'FILLED', 'MODIFIED': 'OPEN',
               'CANCELLED': 'CANCELLED', 'ABORTED': 'CANCELLED', 'EXPIRED': 'CANCELLED',
               'FAILED': 'REJECTED', 'PARTIALLY FILLED': 'PARTIALLY_FILLED',
               'PARTIALLY FILLED - CANCELLED': 'CANCELLED', 'PARTIALLY FILLED - EXPIRED': 'CANCELLED'}

    def quotes(self, cfg, instruments, symbols):
        """GET /quote?exchange=…&segment=…&security_id=… — data.ltp / close (best effort)."""
        self.rl.wait()
        out = {}
        for s in (symbols or []):
            m = self._map(instruments, s)
            if not m['securityId']:
                out[s] = {'error': 'missing indmoney_security_id — run the instrument-master job'}
                continue
            try:
                r = base.http_json(BASE + '/quote?' + urllib.parse.urlencode(
                    {'exchange': m['exchange'], 'segment': m['segment'], 'security_id': m['securityId']}),
                    headers=self.headers(cfg))
                d = (r or {}).get('data') or (r or {})
                ltp = d.get('ltp') or d.get('last_price') or d.get('lastPrice')
                if ltp is None:
                    out[s] = {'error': 'no quote returned'}
                else:
                    out[s] = {'ltp': ltp, 'prevClose': d.get('close') or d.get('prev_close') or d.get('previous_close'), 'ts': None}
            except BrokerError as e:
                out[s] = {'error': str(e)[:120]}
        return out

    def place(self, cfg, instruments, o):
        self.rl.wait()
        o = norm_order(o)
        s = self._map(instruments, o['symbol'])
        if not s['securityId']:
            raise BrokerError('missing indmoney_security_id for %s — run the instrument-master job for this broker' % o['symbol'])
        if o['type'] == 'LIMIT' and not o['limitPrice']:
            raise BrokerError('LIMIT order needs a limit price')
        body = {'txn_type': o['side'], 'exchange': s['exchange'], 'segment': s['segment'],
                'product': self._PRODUCT.get(o['product'], 'MARGIN'),
                'order_type': o['type'] if o['type'] in ('LIMIT', 'MARKET') else 'LIMIT',
                'validity': 'DAY', 'security_id': s['securityId'], 'qty': o['qty'],
                'is_amo': False, 'remarks': str(o.get('tag') or '')[:100]}
        if o['limitPrice']:
            body['limit_price'] = o['limitPrice']
        r = base.http_json(BASE + '/order', method='POST', headers=self.headers(cfg, body=True), body=body)
        if not r or str(r.get('status', '')).lower() != 'success':
            raise base.human_error(self.name, 'indmoney rejected: ' + json.dumps(r)[:200])
        d = r.get('data') or {}
        if not d.get('order_id'):
            raise BrokerError('indmoney rejected: ' + json.dumps(r)[:200])
        return {'brokerOrderId': str(d['order_id']), 'status': 'SUBMITTED', 'raw': d}

    def modify(self, cfg, instruments, o):
        """INDstocks modify: POST /order/modify with order_id + segment + qty + limit_price."""
        self.rl.wait()
        o = norm_order(o)
        s = self._map(instruments, o['symbol'])
        body = {'order_id': o.get('modifyId') or '', 'segment': s['segment'],
                'qty': o['qty'], 'limit_price': o['limitPrice'] or 0}
        r = base.http_json(BASE + '/order/modify', method='POST', headers=self.headers(cfg, body=True), body=body)
        if not r or str(r.get('status', '')).lower() != 'success':
            raise base.human_error(self.name, 'indmoney modify rejected: ' + json.dumps(r)[:200])
        d = r.get('data') or {}
        return {'ok': True, 'brokerOrderId': str(d.get('order_id') or o.get('modifyId') or ''), 'raw': d}

    def cancel(self, cfg, instruments, broker_order_id):
        self.rl.wait()
        seg = 'DERIVATIVE' if str(broker_order_id).startswith('DRV-') else 'EQUITY'
        return base.http_json(BASE + '/order/cancel', method='POST', headers=self.headers(cfg, body=True),
                              body={'order_id': broker_order_id, 'segment': seg})

    def orders(self, cfg, instruments):
        self.rl.wait()
        return base.http_json(BASE + '/order-book', headers=self.headers(cfg))

    def positions(self, cfg, instruments):
        self.rl.wait()
        r = base.http_json(BASE + '/portfolio/positions', headers=self.headers(cfg))
        out = []
        for p in (r or {}).get('data') or []:
            out.append({'symbol': p.get('symbol') or p.get('trading_symbol') or '', 'product': p.get('product') or 'MARGIN',
                        'qty': p.get('net_qty') or p.get('quantity') or 0,
                        'avg': p.get('avg_price') or p.get('buy_avg') or 0,
                        'unrealised': p.get('unrealized_pnl') if p.get('unrealized_pnl') is not None else p.get('mtm')})
        return out

    def funds(self, cfg, instruments):
        self.rl.wait()
        return base.http_json(BASE + '/funds', headers=self.headers(cfg))

    def health(self, cfg, instruments):
        f = self.funds(cfg, instruments)
        d = (f or {}).get('data') or {}
        avail = d.get('detailed_avl_balance') or {}
        funds = (avail.get('eq_mis') if isinstance(avail, dict) else None) or d.get('sod_balance')
        return {'ok': True, 'funds': funds, 'raw_kind': 'funds'}

    def lookup_by_tag(self, cfg, instruments, client_key, symbol=None):
        r = self.orders(cfg, instruments)
        lst = (r or {}).get('data') or (r if isinstance(r, list) else [])
        match = next((x for x in lst if x.get('remarks') == str(client_key or '')[-100:]), None) \
            or next((x for x in lst if str(x.get('remarks') or '').endswith(str(client_key or '')[-8:])), None)
        if not match:
            return None
        return {'status': self._STATUS.get(str(match.get('order_status', '')).upper(), match.get('order_status')),
                'brokerOrderId': match.get('id') or match.get('order_id'),
                'qty': match.get('filled_quantity') or match.get('fill_quantity') or 0,
                'price': match.get('average_price') or match.get('avg_price') or 0, 'raw': match}
