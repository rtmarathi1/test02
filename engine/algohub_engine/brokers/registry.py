#!/usr/bin/env python3
"""Broker registry — the SINGLE SOURCE OF TRUTH for broker metadata.

Everything the UI and the Node API need to know about a broker lives here:
  · canonical lowercase slug (zerodha, upstox, fyers, dhan, angelone, groww, indmoney)
  · display name + adapter label
  · auth_mode: 'oauth' (redirect flow) or 'direct' (paste the daily token)
  · mpp_required: MARKET orders are pre-converted to a ±0.5% LIMIT collar in Node
  · the OAuth authorize URL template and the callback query param the broker uses
  · the allowlisted operational fields (privacy contract — never a broker password/PIN)
  · which callback token exchange the adapter implements

The Node API serves GET /api/brokers/meta straight from meta() (via the engine's
GET /gateway/meta) so the frontend and the backend can never drift.
"""
import threading

from . import base
from .base import BrokerError, InvalidBroker, RateBucket
from .zerodha import ZerodhaBroker
from .dhan import DhanBroker
from .angelone import AngelOneBroker
from .fyers import FyersBroker
from .upstox import UpstoxBroker
from .groww import GrowwBroker
from .indmoney import INDmoneyBroker

ADAPTERS = {a.name: a for a in (ZerodhaBroker, DhanBroker, AngelOneBroker, FyersBroker,
                                UpstoxBroker, GrowwBroker, INDmoneyBroker)}

REDIRECT_PATH = '/api/brokers/callback/{slug}'

BROKERS = {
    'ZERODHA': {
        'slug': 'zerodha', 'name': 'Zerodha', 'label': 'Zerodha Kite Connect v3',
        'authMode': 'oauth', 'mppRequired': True, 'perSecond': 10, 'perMinute': 200,
        'docs': 'https://kite.trade/docs/connect/v3/',
        'authorize': 'https://kite.zerodha.com/connect/login?v=3&api_key={APIKEY}&redirect_params=true',
        'codeParam': 'request_token', 'callbackExchange': 'exchange_request_token',
        'supports': {'login': False, 'exchangeAuthCode': False, 'exchangeRequestToken': True},
        'fields': [
            {'k': 'apiKey', 'label': 'API Key', 'required': True, 'secret': False, 'note': 'from the Kite Connect developer app'},
            {'k': 'apiSecret', 'label': 'API Secret', 'required': True, 'secret': True, 'note': 'Kite app secret — used server-side only, to exchange the daily request_token from the redirect'},
            {'k': 'accessToken', 'label': 'Access Token (daily)', 'required': False, 'secret': True, 'note': 'paste directly — or leave empty and use the redirect; valid for one trading day'},
        ],
        'setupNote': 'Add the Redirect / Callback URL below to your Kite Connect app as the “Postback / Redirect URL”, then Authorize — the daily request_token returns to AlgoHub automatically and is exchanged server-side. AlgoHub never sees your Kite login password or PIN.',
    },
    'UPSTOX': {
        'slug': 'upstox', 'name': 'Upstox', 'label': 'Upstox API v3 (orders) · v2 reads',
        'authMode': 'oauth', 'mppRequired': True, 'perSecond': 20, 'perMinute': 480,
        'docs': 'https://upstox.com/developer/api-documentation/',
        'authorize': 'https://api.upstox.com/v2/login/authorization/dialog?client_id={APIKEY}&redirect_uri={CB}&state={STATE}&response_type=code',
        'codeParam': 'code', 'callbackExchange': 'exchange_auth_code',
        'supports': {'login': True, 'exchangeAuthCode': True, 'exchangeRequestToken': False},
        'fields': [
            {'k': 'apiKey', 'label': 'App ID / Client ID', 'required': True, 'secret': False, 'note': 'Upstox app client id'},
            {'k': 'secret', 'label': 'Client Secret', 'required': True, 'secret': True, 'note': 'used server-side only, to exchange the auth code from the redirect'},
            {'k': 'accessToken', 'label': 'Access Token (alternative)', 'required': False, 'secret': True, 'note': 'paste directly to skip the redirect; valid until 3:30 AM IST'},
        ],
        'setupNote': 'Set the Redirect / Callback URL below as the Redirect URL of your Upstox app, then Authorize. The daily token is exchanged server-side and is valid until 3:30 AM IST — no TOTP/PIN ever reaches AlgoHub.',
    },
    'FYERS': {
        'slug': 'fyers', 'name': 'Fyers', 'label': 'FYERS API v3',
        'authMode': 'oauth', 'mppRequired': True, 'perSecond': 9, 'perMinute': 190,
        'docs': 'https://myapi.fyers.in/docsv3',
        'authorize': 'https://api-t1.fyers.in/api/v3/authorization-link?client_id={APIKEY}&redirect_uri={CB}&state={STATE}',
        'codeParam': 'code', 'callbackExchange': 'exchange_auth_code',
        'supports': {'login': False, 'exchangeAuthCode': True, 'exchangeRequestToken': False},
        'fields': [
            {'k': 'appId', 'label': 'App ID', 'required': True, 'secret': False, 'note': 'e.g. XXXXXXXXXX-100'},
            {'k': 'secret', 'label': 'Secret Key', 'required': True, 'secret': True, 'note': 'app secret — hashed into appIdHash server-side'},
            {'k': 'accessToken', 'label': 'Access Token', 'required': False, 'secret': True, 'note': 'paste directly, or leave empty and use the redirect'},
        ],
        'setupNote': 'Set the Redirect / Callback URL below as the Redirect URL of your FYERS API app (V3), then Authorize — your broker password and PIN stay at the broker.',
    },
    'DHAN': {
        'slug': 'dhan', 'name': 'Dhan', 'label': 'Dhan DhanHQ v2',
        'authMode': 'direct', 'mppRequired': True, 'perSecond': 9, 'perMinute': 250,
        'docs': 'https://dhanhq.com/docs/v2/',
        'authorize': None, 'codeParam': None, 'callbackExchange': 'direct',
        'supports': {'login': False, 'exchangeAuthCode': False, 'exchangeRequestToken': False},
        'fields': [
            {'k': 'clientId', 'label': 'Client ID', 'required': True, 'secret': False, 'note': 'your Dhan client id — sent as the client-id header'},
            {'k': 'accessToken', 'label': 'Access Token (24 h)', 'required': True, 'secret': True, 'note': 'issued by the DhanHQ web console (dhanhq.com → DhanHQ Trading APIs → Access token)'},
        ],
        'setupNote': 'DhanHQ issues a 24 h access token directly from its web console — generate it there and paste it below (direct-token mode). AlgoHub never asks for your Dhan password or OTPs; the token is stored encrypted and never displayed.',
    },
    'ANGEL ONE': {
        'slug': 'angelone', 'name': 'Angel One', 'label': 'Angel One SmartAPI v2',
        'authMode': 'oauth', 'mppRequired': True, 'perSecond': 9, 'perMinute': 500,
        'docs': 'https://smartapi.angelone.in/docs/',
        'authorize': 'https://smartapi.angelone.in/login',
        'codeParam': 'access_token', 'callbackExchange': 'store_token',
        'supports': {'login': True, 'exchangeAuthCode': False, 'exchangeRequestToken': False},
        'fields': [
            {'k': 'clientCode', 'label': 'Client Code', 'required': True, 'secret': False, 'note': 'your Angel One client code'},
            {'k': 'apiKey', 'label': 'API Key (X-PrivateKey)', 'required': True, 'secret': True, 'note': 'SmartAPI app private key'},
            {'k': 'publicIp', 'label': 'Your whitelisted public IP', 'required': False, 'secret': False, 'note': 'sent as X-PublicIP; must match the IP whitelisted at Angel'},
        ],
        'setupNote': 'Sign in at SmartAPI (your PIN/TOTP stay at the broker) and deliver the daily token through the redirect callback — AlgoHub stores it encrypted and never displays it. Broker PIN/TOTP secrets are never collected.',
    },
    'GROWW': {
        'slug': 'groww', 'name': 'Groww', 'label': 'Groww Trade API v1',
        'authMode': 'oauth', 'mppRequired': True, 'perSecond': 10, 'perMinute': 200,
        'docs': 'https://groww.in/trade-api',
        'authorize': 'https://api.groww.in/v1/oauth/authorize?client_id={APIKEY}&redirect_uri={CB}&state={STATE}',
        'codeParam': 'code', 'callbackExchange': 'exchange_auth_code',
        'supports': {'login': False, 'exchangeAuthCode': True, 'exchangeRequestToken': False},
        'fields': [
            {'k': 'clientId', 'label': 'Client ID', 'required': True, 'secret': False, 'note': 'your Groww client id'},
            {'k': 'apiKey', 'label': 'API Key', 'required': True, 'secret': False, 'note': 'from your Groww Trade API app (Settings → Trading APIs)'},
            {'k': 'apiSecret', 'label': 'API Secret', 'required': True, 'secret': True, 'note': 'used server-side only, to exchange the daily token in the OAuth / API-key approval flow'},
            {'k': 'accessToken', 'label': 'Access Token (daily)', 'required': False, 'secret': True, 'note': 'paste directly or deliver via the redirect — valid for the trading day'},
        ],
        'setupNote': 'Set the Redirect / Callback URL below in your Groww Trade API app, then approve access — the daily API token is exchanged server-side. Your Groww password/TOTP never reach AlgoHub.',
    },
    'INDMONEY': {
        'slug': 'indmoney', 'name': 'INDmoney', 'label': 'INDstocks (INDmoney) Trading API',
        'authMode': 'direct', 'mppRequired': True, 'perSecond': 8, 'perMinute': 200,
        'docs': 'https://api-docs.indstocks.com',
        'authorize': None, 'codeParam': None, 'callbackExchange': 'direct',
        'supports': {'login': False, 'exchangeAuthCode': False, 'exchangeRequestToken': False},
        'fields': [
            {'k': 'clientId', 'label': 'Client ID (x-api-key)', 'required': True, 'secret': False, 'note': 'static identifier from the INDstocks API dashboard — token generation itself stays at the broker'},
            {'k': 'accessToken', 'label': 'Access Token (daily)', 'required': True, 'secret': True, 'note': 'from indstocks.com → API trading → access tokens; valid until 07:00 IST tomorrow'},
        ],
        'setupNote': 'INDstocks issues a daily access token (valid until 07:00 IST next day) from the indstocks.com API-trading dashboard — generate it there and paste it below (direct-token mode). MPIN/TOTP never reach AlgoHub; the token travels encrypted.',
    },
}

# canonical lowercase slugs — the ONLY broker identifiers accepted by the API
SLUGS = [m['slug'] for m in BROKERS.values()]

_BY_SLUG = {m['slug']: name for name, m in BROKERS.items()}
# legacy alias: the pre-registry slug for Angel One (old redirect links keep working)
_BY_SLUG['angel-one'] = 'ANGEL ONE'


def resolve_broker(slug_or_name):
    """slug/display/internal name → the internal broker key ('ZERODHA', 'ANGEL ONE', …).
    Raises InvalidBroker (→ HTTP 400 INVALID_BROKER) for anything outside the registry —
    the gateway NEVER silently defaults an unknown broker to Zerodha."""
    v = str(slug_or_name or '').strip()
    if not v:
        raise InvalidBroker('no broker given — expected one of: ' + ', '.join(SLUGS))
    if v in BROKERS:                                    # internal name ('ANGEL ONE')
        return v
    up = v.upper()
    if up in BROKERS:
        return up
    low = v.lower().replace(' ', '')
    if low in _BY_SLUG:
        return _BY_SLUG[low]
    raise InvalidBroker("unknown broker '%s' — supported brokers: %s"
                        % (v[:40], ', '.join('%s (%s)' % (m['slug'], name) for name, m in BROKERS.items())))


def meta_for(broker, public_url=None):
    """Registry row for ONE broker (+ the exact redirect URL for the given public origin)."""
    name = resolve_broker(broker)
    m = BROKERS[name]
    path = REDIRECT_PATH.format(slug=m['slug'])
    return {'broker': name, 'slug': m['slug'], 'name': m['name'], 'label': m['label'],
            'authMode': m['authMode'], 'mppRequired': m['mppRequired'],
            'perSecond': m['perSecond'], 'perMinute': m['perMinute'], 'docs': m['docs'],
            'authorize': m['authorize'], 'codeParam': m['codeParam'],
            'callbackExchange': m['callbackExchange'], 'supports': dict(m['supports']),
            'fields': [dict(f) for f in m['fields']], 'setupNote': m['setupNote'],
            'redirectPath': path,
            'redirectUrl': ((public_url or '').rstrip('/') + path) if public_url else None}


def meta(public_url=None):
    """The full registry for GET /api/brokers/meta — keyed by internal broker name."""
    return {'brokers': {name: meta_for(name, public_url) for name in BROKERS},
            'slugs': list(SLUGS), 'redirectPathTemplate': REDIRECT_PATH,
            'source': 'python-registry'}


def catalog():
    """Legacy /gateway/catalog shape — required fields, login paths, published limits."""
    out = {}
    for name, m in BROKERS.items():
        out[name] = {'label': m['label'], 'slug': m['slug'], 'authMode': m['authMode'],
                     'mppRequired': m['mppRequired'], 'perSecond': m['perSecond'], 'perMinute': m['perMinute'],
                     'fields': m['fields'], 'login': m['supports']['login'], 'oauth': m['authMode'] == 'oauth'}
    return out

# ---------------------------------------------------------------- gateway facade
_BUCKETS = {}
_BUCKET_LOCK = threading.Lock()


def get_adapter(broker):
    cls = ADAPTERS.get(resolve_broker(broker))
    if not cls:
        raise InvalidBroker('unknown broker: %s' % broker)
    return cls()   # stateless instance per call — no shared mutable adapter state


def _bucket_for(broker, conn_id):
    a = get_adapter(broker)
    key = (resolve_broker(broker), conn_id or '*')
    with _BUCKET_LOCK:
        if key not in _BUCKETS:
            _BUCKETS[key] = RateBucket(a.per_second, a.per_minute)
        return _BUCKETS[key]


def dispatch(broker, action, payload):
    """One gateway call. payload: {config, instruments, connectionId, order?, brokerOrderId?,
    clientKey?, symbol?, symbols?, authCode?, redirectUri?, requestToken?, interval?, range?}"""
    name = resolve_broker(broker)
    a = get_adapter(name)
    a.rl = _bucket_for(name, (payload or {}).get('connectionId'))
    cfg = dict((payload or {}).get('config') or {})
    inst = (payload or {}).get('instruments') or {}
    # legacy alias: stored Node configs may carry 'apiSecret' where an adapter reads 'secret'
    if 'secret' not in cfg and cfg.get('apiSecret') and name in ('FYERS', 'UPSTOX'):
        cfg['secret'] = cfg['apiSecret']
    unsupported = ('this broker does not support the %s flow — check the auth_mode in /api/brokers/meta' % action)
    fn = {
        'health': lambda: a.health(cfg, inst),
        'quotes': lambda: a.quotes(cfg, inst, payload.get('symbols') or []),
        'place': lambda: a.place(cfg, inst, payload.get('order') or {}),
        'modify': lambda: a.modify(cfg, inst, payload.get('order') or {}),
        'cancel': lambda: a.cancel(cfg, inst, payload.get('brokerOrderId') or ''),
        'historical_candles': lambda: a.historical_candles(cfg, inst, payload.get('symbol') or '',
            payload.get('interval') or '1day', payload.get('range') or {}),
        'option_chain': lambda: a.option_chain(cfg, inst, payload.get('symbol') or 'NIFTY',
            payload.get('expiry')),
        'orders': lambda: a.orders(cfg, inst),
        'positions': lambda: a.positions(cfg, inst),
        'funds': lambda: a.funds(cfg, inst),
        'login': lambda: (a.login(cfg, inst) if getattr(a, 'login', None) and BROKERS[name]['supports']['login']
                          else (_ for _ in ()).throw(BrokerError(unsupported))),
        'exchange_auth_code': lambda: (a.exchange_auth_code(cfg, inst, payload.get('authCode') or '', payload.get('redirectUri'))
                                       if BROKERS[name]['supports']['exchangeAuthCode']
                                       else (_ for _ in ()).throw(BrokerError(unsupported))),
        'exchange_request_token': lambda: (a.exchange_request_token(cfg, inst, payload.get('requestToken') or '')
                                           if BROKERS[name]['supports']['exchangeRequestToken']
                                           else (_ for _ in ()).throw(BrokerError(unsupported))),
        'lookup_by_tag': lambda: a.lookup_by_tag(cfg, inst, payload.get('clientKey') or '', payload.get('symbol')),
        'required_config': lambda: a.required_config(),
    }.get(action)
    if not fn:
        raise BrokerError('unknown gateway action: %s' % action)
    return fn()
