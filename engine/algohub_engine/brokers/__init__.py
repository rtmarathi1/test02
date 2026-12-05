#!/usr/bin/env python3
"""AlgoHub broker gateway package — ALL broker HTTP traffic originates here.

Layout (modular):
  base.py       shared plumbing: errors, HTTP, TOTP, rate limiter, order helpers
  zerodha.py    Zerodha Kite Connect v3
  upstox.py     Upstox API v3 (orders) · v2 reads
  fyers.py      FYERS API v3
  dhan.py       DhanHQ v2
  angelone.py   Angel One SmartAPI v2
  groww.py      Groww Trade API v1
  indmoney.py   INDstocks (INDmoney) Trading API
  registry.py   single source of truth: slugs, auth modes, OAuth URLs, fields, facade

The Node API server keeps authentication, encryption at rest, the risk engine and
the audit trail; the actual connections to the broker APIs are made by this package
(backend for brokers, strategies and the algo bot). The gateway is stateless:
Node passes the decrypted connection config per request over localhost, and any
token a login produces is persisted by Node in its encrypted store.

Back-compat: `from algohub_engine.brokers import BrokerError, dispatch, catalog,
ADAPTERS` keeps working exactly like the pre-split monolith. Tests that stub the
wire layer patch `algohub_engine.brokers.base.http_json`.
"""
from .base import (BrokerError, InvalidBroker, human_error, http_json, base32_decode,
                   totp, RateBucket, idx_or_eq, need, map_instrument, norm_order, BaseBroker)
from .registry import (ADAPTERS, BROKERS, SLUGS, REDIRECT_PATH, resolve_broker,
                       meta_for, meta, catalog, get_adapter, dispatch)
from .zerodha import ZerodhaBroker
from .dhan import DhanBroker
from .angelone import AngelOneBroker
from .fyers import FyersBroker
from .upstox import UpstoxBroker
from .groww import GrowwBroker
from .indmoney import INDmoneyBroker

__all__ = ['BrokerError', 'InvalidBroker', 'human_error', 'http_json', 'base32_decode', 'totp',
           'RateBucket', 'idx_or_eq', 'need', 'map_instrument', 'norm_order', 'BaseBroker',
           'ADAPTERS', 'BROKERS', 'SLUGS', 'REDIRECT_PATH', 'resolve_broker',
           'meta_for', 'meta', 'catalog', 'get_adapter', 'dispatch',
           'ZerodhaBroker', 'DhanBroker', 'AngelOneBroker', 'FyersBroker', 'UpstoxBroker',
           'GrowwBroker', 'INDmoneyBroker']
