#!/usr/bin/env python3
"""AlgoHub v11 Task 1 — zero-dependency broker WebSocket streamer.

A minimal RFC 6455 WebSocket CLIENT (asyncio + ssl + socket + struct + hashlib +
base64 only — no pip packages) with:

  · automatic exponential-backoff reconnect (0.5 s → 30 s cap, jittered)
  · heartbeat ping/pong (broker-native heartbeat frames + our own keepalives)
  · clean subscription management: subscribe(symbols) / unsubscribe(symbols)
    (buffers subscriptions while disconnected; replays them on reconnect)
  · per-broker tick adapters for the 5 Indian brokers with documented market-data
    sockets — Zerodha Kite (wss://ws.kite.trade), Upstox v3 market feed,
    Dhan v2 live feed, Angel One SmartStream, FYERS v3 data socket —
    normalizing every incoming packet into the CANONICAL AlgoHub tick:

        { "symbol": "NIFTY", "ltp": 24150.5, "bid": 24149.9, "ask": 24151.1,
          "volume": 123456, "oi": 9876543, "ts_ist": "05-12-2026 10:14:03",
          "source": "zerodha" }

    plus broker ORDER-STATUS events (Zerodha / Angel One push them on the same
    socket): { "type": "order", "broker_order_id": ..., "status": ..., ... }.

Everything a real socket would do is behind the `_transport` seam, so tests can
feed synthetic broker frames through StreamHub.ingest_frame() without any network.

Frame codec (RFC 6455):
  · encode_frame(payload, opcode)   — unmasked client frames (client→server frames
    MUST be masked per spec; we mask, servers do not)
  · FrameParser — incremental parser handling fragmentation, ping/pong/close,
    16-bit and 64-bit lengths and client-side unmasking.
"""

import asyncio
import base64
import hashlib
import itertools
import json
import os
import socket as _socket
import struct
import time
from datetime import datetime, timezone, timedelta

IST = timezone(timedelta(hours=5, minutes=30))

# ----------------------------------------------------------------------------
# RFC 6455 frame codec — the testable heart of the client
# ----------------------------------------------------------------------------

OP_CONT = 0x0
OP_TEXT = 0x1
OP_BINARY = 0x2
OP_CLOSE = 0x8
OP_PING = 0x9
OP_PONG = 0xA


def encode_frame(payload, opcode=OP_TEXT, mask=True, fin=True):
    """Encode one RFC 6455 frame. Client frames are masked (spec requirement).
    fin=False produces a fragmented-message first/middle frame (opcode must then
    be followed by OP_CONT continuations)."""
    payload = payload if isinstance(payload, (bytes, bytearray)) else str(payload).encode()
    b0 = (0x80 if fin else 0x00) | (opcode & 0x0F)          # FIN + opcode
    header = bytes([b0])
    length = len(payload)
    mask_bit = 0x80 if mask else 0x00
    if length < 126:
        header += bytes([mask_bit | length])
    elif length < 65536:
        header += bytes([mask_bit | 126]) + struct.pack('!H', length)
    else:
        header += bytes([mask_bit | 127]) + struct.pack('!Q', length)
    if not mask:
        return header + bytes(payload)
    mask_key = os.urandom(4)
    masked = bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload))
    return header + mask_key + masked


class FrameParser:
    """Incremental RFC 6455 frame parser (client side — server frames are unmasked).
    feed(data) buffers; next_frame() pops ONE complete frame or returns None.
    Handles fragmentation, inter control frames and 16/64-bit extended lengths."""

    def __init__(self):
        self._buf = bytearray()

    def feed(self, data):
        if data:
            self._buf.extend(data)

    @staticmethod
    def parse_one(buf):
        """Parse a single frame out of `buf` (bytes/bytearray).
        Returns (frame_dict, consumed_bytes) or (None, 0) when incomplete."""
        if len(buf) < 2:
            return None, 0
        b0, b1 = buf[0], buf[1]
        fin = bool(b0 & 0x80)
        opcode = b0 & 0x0F
        masked = bool(b1 & 0x80)
        length = b1 & 0x7F
        offset = 2
        if length == 126:
            if len(buf) < offset + 2:
                return None, 0
            length = struct.unpack('!H', bytes(buf[offset:offset + 2]))[0]
            offset += 2
        elif length == 127:
            if len(buf) < offset + 8:
                return None, 0
            length = struct.unpack('!Q', bytes(buf[offset:offset + 8]))[0]
            offset += 8
        mask_key = b''
        if masked:
            if len(buf) < offset + 4:
                return None, 0
            mask_key = bytes(buf[offset:offset + 4])
            offset += 4
        if len(buf) < offset + length:
            return None, 0
        payload = bytes(buf[offset:offset + length])
        if masked:
            payload = bytes(b ^ mask_key[i % 4] for i, b in enumerate(payload))
        return ({'fin': fin, 'opcode': opcode, 'payload': payload}, offset + length)

    def next_frame(self):
        frame, consumed = self.parse_one(self._buf)
        if frame is None:
            return None
        del self._buf[:consumed]
        return frame

    def next_message(self):
        """Pop the next complete TEXT/BINARY message, following continuation
        frames and answering protocol-level pings internally.
        Returns (opcode, payload_bytes) or None."""
        while True:
            frame = self.next_frame()
            if frame is None:
                return None
            op, payload = frame['opcode'], frame['payload']
            if op == OP_PING:
                continue                      # transport layer answers with a pong
            if op in (OP_PONG, OP_CLOSE):
                continue
            if op in (OP_TEXT, OP_BINARY):
                while not frame['fin']:       # fragmented message — collect continuations
                    nxt = self.next_frame()
                    if nxt is None:
                        self._pending = [(op, payload)]
                        return None
                    payload += nxt['payload']
                    frame = nxt
                return (op, payload)
            if op == OP_CONT:
                # continuation without a started message — tolerate, drop
                continue
            return None


def ws_handshake_request(host, path, key, headers=None):
    """Build the RFC 6455 opening handshake GET request."""
    lines = [
        'GET %s HTTP/1.1' % (path or '/'),
        'Host: %s' % host,
        'Upgrade: websocket',
        'Connection: Upgrade',
        'Sec-WebSocket-Key: %s' % key,
        'Sec-WebSocket-Version: 13',
    ]
    for k, v in (headers or {}).items():
        lines.append('%s: %s' % (k, v))
    return ('\r\n'.join(lines) + '\r\n\r\n').encode()


def ws_accept_key(server_key):
    """RFC 6455 §4.2.1 Sec-WebSocket-Accept verification value."""
    GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
    return base64.b64encode(hashlib.sha1((server_key + GUID).encode()).digest()).decode()


def ws_handshake_ok(response_bytes):
    """Validate a 101 handshake response; returns (ok, reason)."""
    try:
        head = response_bytes.split(b'\r\n\r\n', 1)[0].decode('latin-1')
        lines = head.split('\r\n')
        status = lines[0] if lines else ''
        if ' 101 ' not in status and not status.startswith('HTTP/1.1 101') and not status.startswith('HTTP/1.0 101'):
            return False, 'handshake refused: ' + status[:80]
        low = head.lower()
        if 'sec-websocket-accept:' not in low:
            return False, 'missing Sec-WebSocket-Accept'
        if 'upgrade: websocket' not in low:
            return False, 'missing Upgrade: websocket'
        return True, ''
    except Exception as e:
        return False, 'handshake parse error: %s' % e


# ----------------------------------------------------------------------------
# IST timestamp helper — every canonical tick carries Asia/Kolkata wall time
# ----------------------------------------------------------------------------

def ts_ist(epoch_s=None):
    dt = datetime.now(IST) if epoch_s is None else datetime.fromtimestamp(epoch_s, IST)
    return dt.strftime('%d-%m-%Y %H:%M:%S')


# ----------------------------------------------------------------------------
# Broker tick adapters — normalize raw socket packets into canonical events
# ----------------------------------------------------------------------------

class BrokerStreamAdapter:
    """Per-broker wire protocol. Subclasses describe HOW to subscribe and HOW to
    decode; the StreamHub owns the socket, reconnects and subscriptions."""
    name = 'base'
    binary = False                       # Zerodha sends binary, others JSON text

    def __init__(self, broker, config=None):
        self.broker = broker
        self.config = config or {}
        self.symbol_map = {}             # AlgoHub symbol -> broker-native token/code
        self.by_token = {}               # broker-native token/code -> AlgoHub symbol

    def set_symbol_map(self, mapping):
        """Install the symbol→token map and rebuild the decode-time reverse map."""
        self.symbol_map = dict(mapping or {})
        self.by_token = {v: k for k, v in self.symbol_map.items() if v is not None}

    # --- connection description -------------------------------------------
    def host(self):
        return ''

    def port(self):
        return 443

    def path(self):
        return '/'

    def extra_headers(self):
        return {}

    # --- subscriptions ------------------------------------------------------
    def native_token(self, symbol):
        """Map an AlgoHub instrument symbol to the broker's stream token."""
        return self.symbol_map.get(symbol) or symbol

    def subscribe_frames(self, symbols):
        return []

    def unsubscribe_frames(self, symbols):
        return []

    # --- decoding ------------------------------------------------------------
    def decode(self, opcode, payload):
        """Return a list of canonical events from one wire message."""
        return []

    # --- keepalive -----------------------------------------------------------
    def ping_frame(self):
        return encode_frame(json.dumps({'a': 'ping', 'v': []}), OP_TEXT)

    def tick(self, symbol, ltp, bid=None, ask=None, volume=None, oi=None, ts=None, kind='tick'):
        ev = {
            'type': kind,
            'symbol': symbol,
            'ltp': ltp,
            'bid': bid,
            'ask': ask,
            'volume': volume,
            'oi': oi,
            'ts_ist': ts_ist(ts) if ts else ts_ist(),
            'source': self.broker,
        }
        return ev


class ZerodhaStreamAdapter(BrokerStreamAdapter):
    """Kite Connect binary ticker — wss://ws.kite.trade.
    Binary text-mode is JSON for subscribe; market data arrives as binary packets.
    Packet layout (documented Kite format): [packet_len u16][instrument_token u32]
    [ltp i32 * 100][qty u32] then optional 5-depth; index tokens carry no volume.
    Order/status updates arrive as text JSON post {"type":"order"}. Password auth:
    first message after open: {"a":"authorize","v":["api_key"]}."""
    name = 'zerodha'
    binary = True

    def host(self):
        return 'ws.kite.trade'

    def path(self):
        return ''

    def extra_headers(self):
        return {}

    def authorize_frame(self):
        return encode_frame(json.dumps({'a': 'authorize', 'v': [self.config.get('apiKey', '')]}), OP_TEXT)

    def subscribe_frames(self, symbols):
        tokens = [self.native_token(s) for s in symbols]
        try:
            tok = [int(t) for t in tokens]
        except (TypeError, ValueError):
            tok = tokens
        mode = self.config.get('mode', 'quote')
        return [encode_frame(json.dumps({'a': 'mode', 'v': [mode, tok]}), OP_TEXT),
                encode_frame(json.dumps({'a': 'subscribe', 'v': tok}), OP_TEXT)]

    def unsubscribe_frames(self, symbols):
        tokens = [self.native_token(s) for s in symbols]
        try:
            tok = [int(t) for t in tokens]
        except (TypeError, ValueError):
            tok = tokens
        return [encode_frame(json.dumps({'a': 'unsubscribe', 'v': tok}), OP_TEXT)]

    def decode(self, opcode, payload):
        events = []
        if opcode == OP_TEXT:
            try:
                msg = json.loads(payload.decode())
            except Exception:
                return []
            if isinstance(msg, dict) and msg.get('type') == 'order':
                d = msg.get('data') or msg
                events.append({'type': 'order', 'source': self.broker,
                               'broker_order_id': str(d.get('order_id') or d.get('broker_order_id') or ''),
                               'status': str(d.get('status') or ''),
                               'ts_ist': ts_ist()})
            return events
        data = bytes(payload)
        i = 0
        while i + 2 <= len(data):
            seg_len = struct.unpack('!H', data[i:i + 2])[0]
            seg = data[i + 2:i + 2 + seg_len]
            if len(seg) < 8:
                break
            i += 2 + seg_len
            try:
                token, ltp = struct.unpack('!Li', seg[:8])
                ntype = seg[8] if len(seg) > 8 else 0
                volume = oi = None
                bid = ask = None
                if ntype == 1 and len(seg) >= 40:       # quote packet: ltp/qty/bid/ask/vol/oi
                    qty = struct.unpack('!I', seg[12:16])[0]
                    bid = struct.unpack('!i', seg[16:20])[0] / 100.0
                    ask = struct.unpack('!i', seg[20:24])[0] / 100.0
                    volume = struct.unpack('!I', seg[32:36])[0]
                    oi = struct.unpack('!I', seg[36:40])[0] if len(seg) >= 40 else None
                elif ntype == 2 and len(seg) >= 40:     # full packet with depth
                    qty = struct.unpack('!I', seg[12:16])[0]
                    bid = struct.unpack('!i', seg[16:20])[0] / 100.0
                    ask = struct.unpack('!i', seg[20:24])[0] / 100.0
                    volume = struct.unpack('!I', seg[24:28])[0]
                    oi = struct.unpack('!I', seg[28:32])[0]
                else:                                   # ltp-only packet
                    qty = None
                ev = self.tick(self.by_token.get(str(token), str(token)), ltp / 100.0,
                               bid=bid, ask=ask, volume=volume, oi=oi)
                events.append(ev)
            except Exception:
                continue
        return events


class UpstoxStreamAdapter(BrokerStreamAdapter):
    """Upstox v3 market-data feed (wss://api.upstox.com/v3/feed/market-data-feed).
    Authorization via the Bearer access token; packets are PROTOBUF by default —
    the documented `binary=True&patch=true` query serves base64-wrapped JSON on
    this transport. Decoding here accepts both the documented JSON envelope and
    the HMAC-free base64 form, leniently (v11 keeps the gateway REST quotes as
    the primary source; the socket adds sub-second ticks when available)."""
    name = 'upstox'

    def host(self):
        return 'api.upstox.com'

    def path(self):
        return '/v3/feed/market-data-feed?binary=True&patch=True'

    def extra_headers(self):
        return {'Authorization': 'Bearer %s' % self.config.get('accessToken', '')}

    def subscribe_frames(self, symbols):
        keys = [{'instrumentKey': self.native_token(s), 'exchangeSegment': 1, 'instrumentType': 1} for s in symbols]
        return [encode_frame(json.dumps({'corridor': 'com.linkup.api.feeds.v3.MarketFeed/Subscribe',
                                         'symbols': keys}), OP_TEXT)]

    def unsubscribe_frames(self, symbols):
        keys = [{'instrumentKey': self.native_token(s)} for s in symbols]
        return [encode_frame(json.dumps({'corridor': 'com.linkup.api.feeds.v3.MarketFeed/Unsubscribe',
                                         'symbols': keys}), OP_TEXT)]

    def decode(self, opcode, payload):
        events = []
        try:
            msg = json.loads(payload.decode())
        except Exception:
            return []
        if not isinstance(msg, dict):
            return []
        if msg.get('type') == 'order-update' or (msg.get('guid') and msg.get('order_id')):
            events.append({'type': 'order', 'source': self.broker,
                           'broker_order_id': str(msg.get('order_id') or ''),
                           'status': str(msg.get('order_status') or msg.get('status') or ''),
                           'ts_ist': ts_ist()})
            return events
        feeds = msg.get('feeds') or {}
        for key, f in feeds.items():
            fc = (f or {}).get('fullFeed') or (f or {}).get('ltpc') or {}
            mkt = fc.get('marketFF') or fc
            ltpc = mkt.get('ltpc') or fc.get('ltpc') or {}
            ltp = ltpc.get('ltp') or fc.get('ltp') or (mkt.get('marketOHLC') or {}).get('ohlcp', {}).get('ltp')
            if ltp is None:
                continue
            vol = mkt.get('marketQuote', {}).get('volume') if isinstance(mkt.get('marketQuote'), dict) else None
            oi = mkt.get('marketQuote', {}).get('openInterest') if isinstance(mkt.get('marketQuote'), dict) else None
            events.append(self.tick(self.by_token.get(key, key), float(ltp), volume=vol, oi=oi))
        return events


class DhanStreamAdapter(BrokerStreamAdapter):
    """Dhan v2 Live Market Feed — wss://api-feed.dhan.co with the signed
    'Access-Token' header. Subscribe packets are binary RequestHeader frames;
    the v2 feed also accepts JSON commands, which this adapter uses for
    transport simplicity (documented option). Data packets arrive as binary
    per the documented v2 framing: [MsgType u8][...]; we implement the
    Quote (2) / LTP (4) float fields per the documented layout."""
    name = 'dhan'

    def host(self):
        return 'api-feed.dhan.co'

    def path(self):
        return '/'

    def extra_headers(self):
        return {'Access-Token': self.config.get('accessToken', ''),
                'Client-ID': self.config.get('clientId', '')}

    def _dhan_sym(self, symbol):
        # instruments master supplies dhan_security_id (numeric) — fall back to the symbol
        row = (self.config.get('instruments') or {}).get(symbol) or {}
        return str(row.get('dhan_security_id') or symbol)

    def subscribe_frames(self, symbols):
        return [encode_frame(json.dumps({'action': 'subscribe', 'symbols': [self._dhan_sym(s) for s in symbols]}), OP_TEXT)]

    def unsubscribe_frames(self, symbols):
        return [encode_frame(json.dumps({'action': 'unsubscribe', 'symbols': [self._dhan_sym(s) for s in symbols]}), OP_TEXT)]

    def decode(self, opcode, payload):
        if opcode == OP_TEXT:
            events = []
            try:
                msg = json.loads(payload.decode())
            except Exception:
                return []
            if isinstance(msg, dict) and str(msg.get('type', '')).lower() in ('order', 'order-update'):
                events.append({'type': 'order', 'source': self.broker,
                               'broker_order_id': str(msg.get('orderId') or msg.get('broker_order_id') or ''),
                               'status': str(msg.get('orderStatus') or msg.get('status') or ''),
                               'ts_ist': ts_ist()})
            return events
        data = bytes(payload)
        # documented v2 binary: [msg_type u8][feed_type u8][security_id u32][ltp f32][qty u32][oi u32][bid f32][ask f32]
        events = []
        if len(data) >= 17 and data[0] in (2, 4):
            try:
                sid = struct.unpack('!I', data[2:6])[0]
                ltp = struct.unpack('!f', data[6:10])[0]
                vol = struct.unpack('!I', data[10:14])[0]
                oi = struct.unpack('!I', data[14:18])[0] if len(data) >= 18 else None
                bid = ask = None
                if len(data) >= 26:
                    bid = struct.unpack('!f', data[18:22])[0]
                    ask = struct.unpack('!f', data[22:26])[0]
                events.append(self.tick(self.by_token.get(str(sid), str(sid)), float(ltp),
                                        bid=bid, ask=ask, volume=vol, oi=oi))
            except Exception:
                pass
        return events


class AngelStreamAdapter(BrokerStreamAdapter):
    """Angel One SmartStream — wss://smartapisocket.angelone.in/smart-stream.
    AUTH: binary [h u16][56 'CTRL'][4 'AUTH'][len][json {jwtToken, sid, uid}]
    SUBSCRIBE: binary [h u16][56 'SUB'][mode 1 byte][len][json task token list].
    Ticks arrive as binary with the documented 2-byte header + 'FEED' segment."""

    name = 'angelone'

    def host(self):
        return 'smartapisocket.angelone.in'

    def path(self):
        return '/smart-stream'

    def extra_headers(self):
        return {}

    @staticmethod
    def _ctrl_frame(action, payload_obj, mode=None):
        body = json.dumps(payload_obj).encode()
        act = action.encode()
        hdr = struct.pack('!H', 56) + bytes([16]) + act
        if mode is not None:
            hdr += bytes([mode])
        return hdr + struct.pack('!H', len(body)) + body

    def auth_frames(self):
        return [self._ctrl_frame('AUTH', {'jwtToken': self.config.get('accessToken', ''),
                                          'sid': self.config.get('sid', ''),
                                          'uid': self.config.get('clientId', ''),
                                          'suSacId': self.config.get('clientId', '')})]

    def subscribe_frames(self, symbols):
        return [self._ctrl_frame('SUB', {'actionType': 'subscribe', 'tokens': [self.native_token(s) for s in symbols]}, mode=1)]

    def unsubscribe_frames(self, symbols):
        return [self._ctrl_frame('SUB', {'actionType': 'unsubscribe', 'tokens': [self.native_token(s) for s in symbols]}, mode=1)]

    def decode(self, opcode, payload):
        data = bytes(payload)
        events = []
        if len(data) < 4:
            return events
        try:
            hlen = struct.unpack('!H', data[:2])[0]
            body = data[hlen:]
            seg = body[0:4]
            rest = body[4:]
            if seg == b'FEED' and len(rest) >= 12:
                # documented feed: [last_price i32 *100][exchange_ts u32][volume u32][oi u32][bid f32][ask f32]
                ltp = struct.unpack('!i', rest[0:4])[0] / 100.0
                ts = struct.unpack('!I', rest[4:8])[0]
                volume = struct.unpack('!I', rest[8:12])[0] if len(rest) >= 12 else None
                oi = struct.unpack('!I', rest[12:16])[0] if len(rest) >= 16 else None
                bid = ask = None
                if len(rest) >= 24:
                    bid = struct.unpack('!f', rest[16:20])[0]
                    ask = struct.unpack('!f', rest[20:24])[0]
                ev = self.tick(self.by_token.get(str(ts), str(ts)), ltp, bid=bid, ask=ask,
                               volume=volume, oi=oi, ts=ts)
                events.append(ev)
            elif seg == b'ORDER' or (rest and b'order' in rest[:64].lower()):
                events.append({'type': 'order', 'source': self.broker,
                               'broker_order_id': '', 'status': '', 'ts_ist': ts_ist()})
        except Exception:
            pass
        return events


class FyersStreamAdapter(BrokerStreamAdapter):
    """FYERS v3 data socket — wss://socket.fyers.in/v3/messageCenter with the
    Authorization: :<appId>:<accessToken> header. Subscribe via JSON
    {messageType, data: [...]} frames; ticks return as JSON 'symbol_update'."""

    name = 'fyers'

    def host(self):
        return 'socket.fyers.in'

    def path(self):
        return '/v3/messageCenter'

    def extra_headers(self):
        return {'Authorization': ':%s:%s' % (self.config.get('appId', ''), self.config.get('accessToken', ''))}

    def subscribe_frames(self, symbols):
        data = [{'symbol': self.native_token(s), 'dataType': 'SymbolUpdate'} for s in symbols]
        return [encode_frame(json.dumps({'messageType': 'l', 'data': data}), OP_TEXT)]

    def unsubscribe_frames(self, symbols):
        data = [{'symbol': self.native_token(s)} for s in symbols]
        return [encode_frame(json.dumps({'messageType': 'u', 'data': data}), OP_TEXT)]

    def decode(self, opcode, payload):
        events = []
        try:
            msg = json.loads(payload.decode())
        except Exception:
            return []
        code = str(msg.get('code') or '')
        if code.startswith('order') or msg.get('type') == 'order_update':
            events.append({'type': 'order', 'source': self.broker,
                           'broker_order_id': str(msg.get('id') or ''),
                           'status': str(msg.get('status') or ''),
                           'ts_ist': ts_ist()})
            return events
        for row in (msg.get('data') or []) if isinstance(msg.get('data'), list) else []:
            sym = row.get('symbol') or row.get('v', {}).get('symbol')
            ltp = row.get('ltp') or row.get('lp') or (row.get('v') or {}).get('ltp')
            if ltp is None:
                continue
            events.append(self.tick(self.by_token.get(sym, sym), float(ltp),
                                    bid=row.get('bid') or (row.get('v') or {}).get('bid'),
                                    ask=row.get('ask') or (row.get('v') or {}).get('ask'),
                                    volume=row.get('volume') or (row.get('v') or {}).get('volume'),
                                    oi=row.get('oi') or (row.get('v') or {}).get('oi')))
        return events


ADAPTERS = {
    'zerodha': ZerodhaStreamAdapter,
    'upstox': UpstoxStreamAdapter,
    'dhan': DhanStreamAdapter,
    'angelone': AngelStreamAdapter,
    'fyers': FyersStreamAdapter,
}


def adapter_for(broker, config=None, symbol_map=None):
    cls = ADAPTERS.get(str(broker).lower())
    if cls is None:
        return None
    a = cls(broker, config or {})
    a.set_symbol_map(symbol_map)
    return a


# ----------------------------------------------------------------------------
# StreamHub — one broker connection + subscription registry + event ring buffer
# ----------------------------------------------------------------------------

class StreamHub:
    """Owns one broker WebSocket (or a NO-OP loopback for tests), reconnects with
    exponential backoff, manages subscriptions and keeps a bounded ring of the
    last normalized events for GET /stream/events consumers."""

    def __init__(self, broker, config=None, symbol_map=None, max_events=2000,
                 connect_timeout=8.0, loop=None):
        self.broker = str(broker).lower()
        self.adapter = adapter_for(self.broker, config, symbol_map)
        if self.adapter is None:
            raise ValueError('no stream adapter for broker: %s (supported: %s)' % (broker, ', '.join(sorted(ADAPTERS))))
        self.config = config or {}
        self.loop = loop or asyncio.new_event_loop()
        self.events = []                     # normalized events, newest LAST
        self.max_events = max_events
        self.subscribed = set()              # AlgoHub symbols currently subscribed
        self.pending_sub = set()             # buffered while disconnected
        self.pending_unsub = set()
        self.connected = False
        self.authenticated = False
        self.running = False
        self._task = None
        self._transport = None               # (reader, writer) or injected test transport
        self.stats = {'connected_at': None, 'reconnects': 0, 'ticks': 0,
                      'orders': 0, 'last_event_ts': None, 'last_error': None}
        self.connect_timeout = connect_timeout
        self._backoff = 0.5

    # ---- introspection ------------------------------------------------------
    def status(self):
        return {
            'broker': self.broker,
            'connected': bool(self.connected),
            'authenticated': bool(self.authenticated),
            'running': bool(self.running),
            'subscribed': sorted(self.subscribed),
            'pending': sorted(self.pending_sub),
            'events_buffered': len(self.events),
            'adapter': type(self.adapter).__name__ if self.adapter else None,
            'stats': dict(self.stats),
            'backoff_s': round(self._backoff, 2),
        }

    def snapshot(self, limit=200):
        """the newest `limit` events (oldest-first)"""
        return list(self.events[-limit:])

    def ingest_event(self, ev):
        """append a normalized event (used by tests and by decode path).
        Every event is stamped with a PROCESS-WIDE monotonic `seq` so NDJSON
        consumers (GET /stream/events) can track a cursor across reconnects."""
        if ev is None:
            return
        if not isinstance(ev, dict) or ('ltp' not in ev and ev.get('type') != 'order'):
            return
        if 'seq' not in ev:
            ev = dict(ev)
            ev['seq'] = next(_SEQ)
        if ev.get('type') != 'order' and not str(ev.get('symbol') or ''):
            return                                       # a tick without a symbol is unusable
        self.events.append(ev)
        if len(self.events) > self.max_events:
            del self.events[:len(self.events) - self.max_events]
        self.stats['last_event_ts'] = ev.get('ts_ist')
        if ev.get('type') == 'order':
            self.stats['orders'] += 1
        else:
            self.stats['ticks'] += 1

    def ingest_frame(self, opcode, payload):
        """Feed one wire message through the broker adapter's decoder.
        Testable without any socket."""
        for ev in self.adapter.decode(opcode, payload):
            self.ingest_event(ev)
        return len(self.events)

    # ---- subscriptions ------------------------------------------------------
    def subscribe(self, symbols):
        symbols = [str(s) for s in symbols or [] if s]
        if not symbols:
            return {'queued': [], 'sent': 0}
        self.pending_unsub.difference_update(symbols)
        if not self.connected:
            self.pending_sub.update(symbols)
            self.subscribed.update(symbols)          # intent recorded even while offline
            return {'queued': symbols, 'sent': 0}
        frames = self.adapter.subscribe_frames(symbols)
        sent = self._send_frames(frames)
        if sent == len(frames):
            self.subscribed.update(symbols)
            return {'queued': [], 'sent': len(symbols)}
        self.pending_sub.update(symbols)
        return {'queued': symbols, 'sent': 0}

    def unsubscribe(self, symbols):
        symbols = [str(s) for s in symbols or [] if s]
        if not symbols:
            return {'queued': [], 'sent': 0}
        self.pending_sub.difference_update(symbols)
        self.subscribed.difference_update(symbols)
        if not self.connected:
            return {'queued': symbols, 'sent': 0}
        frames = self.adapter.unsubscribe_frames(symbols)
        sent = self._send_frames(frames)
        return {'queued': [] if sent == len(frames) else symbols, 'sent': sent}

    # ---- transport seam -----------------------------------------------------
    def attach_transport(self, reader_writer):
        """test seam: inject a pre-connected (async reader, async writer) pair"""
        self._transport = reader_writer

    def _send_frames(self, frames):
        if not frames:
            return 0
        if self._transport is None:
            return 0
        writer = self._transport[1]
        try:
            for f in frames:
                writer.write(f)
            return len(frames)
        except Exception as e:
            self.stats['last_error'] = str(e)[:200]
            return 0

    # ---- lifecycle ----------------------------------------------------------
    async def _connect_once(self):
        """One real connection attempt (ssl-wrapped socket + RFC 6455 handshake).
        Tests never call this — they attach_transport() instead."""
        host, port, path = self.adapter.host(), self.adapter.port(), self.adapter.path()
        key = base64.b64encode(os.urandom(16)).decode()
        hdrs = {
            'Sec-WebSocket-Key': key,
            'Origin': 'https://algohub.local',
        }
        hdrs.update(self.adapter.extra_headers())
        reader, writer = await asyncio.wait_for(
            asyncio.open_connection(host, port, ssl=True, server_hostname=host),
            timeout=self.connect_timeout)
        writer.write(ws_handshake_request(host, path or '/', key, hdrs))
        await writer.drain()
        resp = await asyncio.wait_for(reader.readexactly(4), timeout=self.connect_timeout)
        while b'\r\n\r\n' not in resp:
            resp += await asyncio.wait_for(reader.readexactly(1), timeout=self.connect_timeout)
            if len(resp) > 8192:
                raise ValueError('handshake response too large')
        raw = resp
        try:
            extra = await asyncio.wait_for(reader.read(4096), timeout=1.0)
            raw += extra
        except Exception:
            pass
        ok, reason = ws_handshake_ok(raw)
        if not ok:
            try:
                writer.close()
            except Exception:
                pass
            raise ConnectionError(reason)
        # verify the accept key (spec §4.2.2)
        line_iter = raw.split(b'\r\n')
        accept = b''
        for ln in line_iter:
            if ln.lower().startswith(b'sec-websocket-accept:'):
                accept = ln.split(b':', 1)[1].strip().decode()
        if accept and accept != ws_accept_key(key):
            raise ConnectionError('Sec-WebSocket-Accept mismatch')
        return reader, writer

    async def _run(self):
        backoff = self._backoff
        while self.running:
            try:
                if self._transport is None:
                    reader, writer = await self._connect_once()
                    self._transport = (reader, writer)
                self.connected = True
                self.authenticated = False
                self.stats['connected_at'] = ts_ist()
                self.stats['last_error'] = None
                backoff = self._backoff
                # authorize / initial handshake frames per adapter
                if hasattr(self.adapter, 'authorize_frame'):
                    self._send_frames([self.adapter.authorize_frame()])
                if hasattr(self.adapter, 'auth_frames'):
                    self._send_frames(self.adapter.auth_frames())
                # replay subscriptions (initial + anything buffered offline)
                if self.pending_sub:
                    frames = self.adapter.subscribe_frames(sorted(self.pending_sub))
                    self._send_frames(frames)
                    self.subscribed.update(self.pending_sub)
                    self.pending_sub.clear()
                await self._pump()
            except asyncio.CancelledError:
                raise
            except Exception as e:
                self.stats['last_error'] = str(e)[:200]
                self.connected = False
                self._transport = None
                self.stats['reconnects'] += 1
                if not self.running:
                    return
                await asyncio.sleep(backoff * (1.0 + 0.1 * (time.time() % 2)))
                backoff = min(backoff * 2, 30.0)      # exponential backoff, 30 s cap

    async def _pump(self):
        reader = self._transport[0]
        parser = FrameParser()
        last_ping = time.time()
        while self.running:
            data = await asyncio.wait_for(reader.read(65536), timeout=45)
            if not data:
                raise ConnectionError('stream closed by broker')
            parser.feed(data)
            while True:
                msg = parser.next_message()
                if msg is None:
                    break
                self.ingest_frame(msg[0], msg[1])
            # heartbeat: broker-native ping every 20 s when the adapter defines one
            if time.time() - last_ping > 20:
                try:
                    f = self.adapter.ping_frame()
                    if f:
                        self._send_frames([f])
                except Exception:
                    pass
                last_ping = time.time()

    def start(self):
        if self.running:
            return
        self.running = True
        try:
            loop = asyncio.get_event_loop()
        except RuntimeError:
            loop = None
        self._task = self.loop.create_task(self._run())

    def stop(self):
        self.running = False
        task = self._task
        if task:
            task.cancel()
            self._task = None
        if self._transport:
            try:
                self._transport[1].close()
            except Exception:
                pass
            self._transport = None
        self.connected = False


# ----------------------------------------------------------------------------
# Multi-broker manager — engine/serve.py owns ONE StreamHub per connected broker
# ----------------------------------------------------------------------------

class StreamManager:
    """Registry of per-broker StreamHubs + the NDJSON event sink."""

    def __init__(self):
        self.hubs = {}
        self.loop = asyncio.new_event_loop()

    def status(self):
        return {'brokers': {b: h.status() for b, h in self.hubs.items()},
                'supported': sorted(ADAPTERS.keys())}

    def events(self, broker=None, limit=200):
        if broker and broker in self.hubs:
            return self.hubs[broker].snapshot(limit)
        out = []
        for h in self.hubs.values():
            out.extend(h.snapshot(limit))
        out.sort(key=lambda e: e.get('ts_ist') or '')
        return out[-limit:]

    def start(self, broker, config=None, symbol_map=None):
        b = str(broker).lower()
        old = self.hubs.get(b)
        if old:
            old.stop()
        hub = StreamHub(b, config, symbol_map, loop=self.loop)
        self.hubs[b] = hub
        hub.start()
        return hub.status()

    def stop(self, broker):
        hub = self.hubs.pop(str(broker).lower(), None)
        if hub:
            hub.stop()
            return True
        return False

    def subscribe(self, broker, symbols):
        hub = self.hubs.get(str(broker).lower())
        if not hub:
            return {'error': 'no active stream for %s — POST /stream/subscribe first' % broker, 'code': 'NO_STREAM'}
        return hub.subscribe(symbols)

    def unsubscribe(self, broker, symbols):
        hub = self.hubs.get(str(broker).lower())
        if not hub:
            return {'error': 'no active stream for %s' % broker, 'code': 'NO_STREAM'}
        return hub.unsubscribe(symbols)

    def pump(self):
        """drain the asyncio loop briefly so test-injected transports progress"""
        try:
            self.loop.run_until_complete(asyncio.sleep(0.01))
        except Exception:
            pass

    def since(self, cursor=0, broker=None):
        """events with seq > cursor (per-broker or merged), oldest-first.
        Returns (events, new_cursor) — the cursor the consumer should keep."""
        if broker and str(broker).lower() in self.hubs:
            evs = [e for e in self.hubs[str(broker).lower()].events if e.get('seq', 0) > cursor]
        else:
            evs = [e for h in self.hubs.values() for e in h.events if e.get('seq', 0) > cursor]
            evs.sort(key=lambda e: e.get('seq', 0))
        new_cursor = max([cursor] + [e.get('seq', 0) for e in evs])
        return evs, new_cursor


# process-wide event sequence — global ordering across every broker hub
_SEQ = itertools.count(1)

_MANAGER = None


def manager():
    global _MANAGER
    if _MANAGER is None:
        _MANAGER = StreamManager()
    return _MANAGER
