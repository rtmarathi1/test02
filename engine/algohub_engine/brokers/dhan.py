#!/usr/bin/env python3
"""Dhan — DhanHQ v2 adapter.
Docs: https://dhanhq.com/docs/v2/
Order APIs need the whitelisted static IP (DH-905 error mapped in base.human_error).
"""
import json, urllib.parse

from . import base
from .base import BrokerError, need, norm_order, idx_or_eq

BASE = 'https://api.dhan.co/v2'


class DhanBroker(base.BaseBroker):
    """DhanHQ v2 — access-token + client-id; direct-token mode (24 h console token)."""
    name, per_second, per_minute = 'DHAN', 9, 250

    def label(self):
        return 'Dhan DhanHQ v2'

    @staticmethod
    def required_config():
        return [
            {'k': 'accessToken', 'label': 'Access Token', 'required': True, 'note': 'DhanHQ token — 24 h validity; web dashboard or API app'},
            {'k': 'clientId', 'label': 'Client ID', 'required': True, 'note': 'your Dhan client id (goes in the client-id header)'},
        ]

    def headers(self, cfg):
        need(cfg, 'accessToken')
        return {'access-token': cfg['accessToken'], 'client-id': cfg.get('clientId') or '',
                'Content-Type': 'application/json', 'Accept': 'application/json'}

    def _map(self, instruments, symbol):
        row = (instruments or {}).get(symbol) or {}
        return {'tradingSymbol': row.get('dhan_symbol') or symbol,
                'exchangeSegment': row.get('exchange_segment') or ('NSE_FNO' if symbol in ('NIFTY', 'BANKNIFTY') else 'NSE_EQ'),
                'securityId': row.get('dhan_security_id') or ''}

    def health(self, cfg, instruments):
        return {'ok': True, 'funds': base.http_json(BASE + '/fundlimit', headers=self.headers(cfg)), 'raw_kind': 'fundlimit'}

    def quotes(self, cfg, instruments, symbols):
        """POST /marketfeed/ltp — body {exchangeSegment: [securityId]}; data keyed
        segment → securityId → {last_price, ...}. Unmapped symbols carry {'error'}."""
        self.rl.wait()
        by_seg, meta = {}, {}
        for s in (symbols or []):
            m = self._map(instruments, s)
            if not m['securityId']:
                meta[s] = {'error': 'missing dhan_security_id — run the instrument master job'}
                continue
            by_seg.setdefault(m['exchangeSegment'], []).append(m['securityId'])
            meta[m['exchangeSegment'] + '|' + m['securityId']] = s
        if not by_seg:
            return {s: v for s, v in meta.items() if 'error' in v}
        body = {seg: ids for seg, ids in by_seg.items()}
        r = base.http_json(BASE + '/marketfeed/ltp', method='POST', headers=self.headers(cfg), body=body)
        out = {}
        data = r.get('data') if isinstance(r, dict) else None
        for seg, ids in by_seg.items():
            segdata = (data or {}).get(seg) or {}
            for sid in ids:
                sym = meta.get(seg + '|' + sid, sid)
                row = segdata.get(sid) or {}
                if row.get('last_price') is None:
                    out[sym] = {'error': 'no quote returned'}
                else:
                    out[sym] = {'ltp': row.get('last_price'), 'prevClose': row.get('prev_close') or row.get('close'), 'ts': None}
        for s, v in meta.items():
            if 'error' in v:
                out[s] = v
        return out

    def option_chain(self, cfg, instruments, symbol, expiry=None):
        """DhanHQ v2 option chain: POST /v2/optionchain
        {UnderlyingScrip, UnderlyingSeg, Expiry} — data.oc keyed by strike with
        CE/PE legs (oi/ltp) and data.last_price as the underlying spot."""
        self.rl.wait()
        m = self._map(instruments, symbol)
        if not m.get('securityId'):
            raise BrokerError("missing dhan_security_id for %s — run the instrument master job" % symbol)
        seg = m.get('exchangeSegment') or 'IDX_I'
        underlying_seg = 'IDX_I' if str(symbol).upper() in ('NIFTY', 'BANKNIFTY', 'FINNIFTY', 'MIDCPNIFTY') else seg
        if not expiry:
            raise BrokerError("expiry is required — pass ?expiry=YYYY-MM-DD (Dhan chains are expiry-scoped)")
        body = {'UnderlyingScrip': int(m['securityId']), 'UnderlyingSeg': underlying_seg, 'Expiry': str(expiry)}
        r = base.http_json(BASE + '/optionchain', method='POST', headers=self.headers(cfg), body=body)
        data = r.get('data') or {}
        oc = data.get('oc') or {}
        strikes = []
        for k, legs in oc.items():
            ce = legs.get('CE') or {}
            pe = legs.get('PE') or {}
            try:
                strike = float(k)
            except (TypeError, ValueError):
                continue
            strikes.append({'strike': strike,
                            'ce': {'ltp': ce.get('last_price'), 'oi': ce.get('oi'), 'volume': ce.get('volume')},
                            'pe': {'ltp': pe.get('last_price'), 'oi': pe.get('oi'), 'volume': pe.get('volume')}})
        exp = expiry or ((data.get('expiryList') or [None])[0])
        return {'spot': data.get('last_price'), 'expiry': exp, 'expiryTs': base.expiry_to_ms(exp),
                'strikes': strikes, 'raw_kind': 'dhan.optionchain'}

    def place(self, cfg, instruments, o):
        self.rl.wait()
        o = norm_order(o)
        s = self._map(instruments, o['symbol'])
        ot = 'MARKET' if o['type'] == 'MARKET' else ('STOP_LOSS_MARKET' if o['type'] == 'SL-M' else ('STOP_LOSS' if o['type'] == 'SL' else 'LIMIT'))
        if ot.startswith('STOP') and not o['trigger']:
            raise BrokerError('stop orders need triggerPrice')
        if not s['securityId']:
            raise BrokerError('missing dhan_security_id for %s — run the instrument master job for this broker' % o['symbol'])
        body = {'dhanClientId': cfg.get('clientId') or '', 'transactionType': o['side'], 'exchangeSegment': s['exchangeSegment'],
                'productType': 'CNC' if o['product'] == 'CNC' else ('INTRADAY' if o['product'] == 'MIS' else 'MARGIN'),
                'orderType': ot, 'securityId': s['securityId'], 'tradingSymbol': s['tradingSymbol'], 'quantity': o['qty'],
                'price': o['limitPrice'] or 0, 'triggerPrice': o['trigger'] or 0, 'validity': 'DAY',
                'disclosedQuantity': 0, 'afterMarketOrder': False, 'correlationId': o['clientKey']}
        res = base.http_json(BASE + '/orders', method='POST', headers=self.headers(cfg), body=body)
        if not res or not res.get('orderId'):
            raise BrokerError('dhan rejected: ' + json.dumps(res)[:200])
        return {'brokerOrderId': res['orderId'], 'status': 'SUBMITTED', 'correlationId': o['clientKey'], 'raw': res}

    def modify(self, cfg, instruments, o):
        """DhanHQ v2 modify: PUT /v2/orders/{order-id} with the full order body."""
        self.rl.wait()
        o = norm_order(o)
        s = self._map(instruments, o['symbol'])
        ot = 'MARKET' if o['type'] == 'MARKET' else ('STOP_LOSS_MARKET' if o['type'] == 'SL-M' else ('STOP_LOSS' if o['type'] == 'SL' else 'LIMIT'))
        if not s['securityId']:
            raise BrokerError('missing dhan_security_id for %s — run the instrument master job for this broker' % o['symbol'])
        body = {'dhanClientId': cfg.get('clientId') or '', 'transactionType': o['side'], 'exchangeSegment': s['exchangeSegment'],
                'productType': 'CNC' if o['product'] == 'CNC' else ('INTRADAY' if o['product'] == 'MIS' else 'MARGIN'),
                'orderType': ot, 'securityId': s['securityId'], 'tradingSymbol': s['tradingSymbol'], 'quantity': o['qty'],
                'price': o['limitPrice'] or 0, 'triggerPrice': o['trigger'] or 0, 'validity': 'DAY',
                'disclosedQuantity': 0, 'correlationId': o['clientKey']}
        res = base.http_json(BASE + '/orders/' + urllib.parse.quote(o.get('modifyId') or ''), method='PUT',
                             headers=self.headers(cfg), body=body)
        if not res or not (res.get('orderId') or res.get('data', {}).get('orderId')):
            raise BrokerError('dhan modify rejected: ' + json.dumps(res)[:200])
        return {'ok': True, 'brokerOrderId': res.get('orderId') or res.get('data', {}).get('orderId'), 'raw': res}

    def cancel(self, cfg, instruments, broker_order_id):
        self.rl.wait()
        return base.http_json(BASE + '/orders/' + broker_order_id, method='DELETE', headers=self.headers(cfg))

    def orders(self, cfg, instruments):
        self.rl.wait()
        return base.http_json(BASE + '/orders', headers=self.headers(cfg))

    def positions(self, cfg, instruments):
        self.rl.wait()
        r = base.http_json(BASE + '/positions', headers=self.headers(cfg))
        rows = r.get('data') if isinstance(r, dict) else r
        return [{'symbol': p.get('tradingSymbol'), 'product': p.get('productType'), 'qty': p.get('netQty'), 'avg': p.get('averagePrice')}
                for p in (rows or [])]

    def funds(self, cfg, instruments):
        self.rl.wait()
        return base.http_json(BASE + '/fundlimit', headers=self.headers(cfg))

    def lookup_by_tag(self, cfg, instruments, client_key, symbol=None):
        r = self.orders(cfg, instruments)
        match = next((x for x in (r.get('data') or []) if x.get('correlationId') == client_key), None)
        if not match:
            return None
        st = {'OPEN': 'OPEN', 'TRADED': 'FILLED', 'PENDING': 'OPEN', 'CANCELLED': 'CANCELLED', 'REJECTED': 'REJECTED'}.get(match.get('orderStatus'), match.get('orderStatus'))
        return {'status': st, 'brokerOrderId': match.get('orderId'), 'qty': match.get('filledQty'), 'price': match.get('averageTradedPrice'), 'raw': match}
