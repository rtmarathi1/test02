'use strict';
/* Minimal RFC 6455 WebSocket server + pub/sub hub (zero dependencies) */
const crypto = require('crypto');
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function encodeFrame(payload, opcode=0x1){
  const len = payload.length;
  let header;
  if(len < 126){ header = Buffer.from([0x80|opcode, len]); }
  else if(len < 65536){ header = Buffer.alloc(4); header[0]=0x80|opcode; header[1]=126; header.writeUInt16BE(len,2); }
  else { header = Buffer.alloc(10); header[0]=0x80|opcode; header[1]=127; header.writeUInt32BE(0,2); header.writeUInt32BE(len,6); }
  return Buffer.concat([header, payload]);
}
class WSConn {
  constructor(socket, hub){
    this.socket = socket; this.hub = hub; this.alive = true; this.buffer = Buffer.alloc(0); this.channels = new Set(); this.meta = {};
    socket.on('data', d => this._onData(d));
    socket.on('close', ()=>{ this.alive=false; hub._drop(this); });
    socket.on('error', ()=>{ this.alive=false; hub._drop(this); });
  }
  _onData(buf){
    this.buffer = Buffer.concat([this.buffer, buf]);
    while(true){
      const b = this.buffer;
      if(b.length < 2) return;
      const opcode = b[0] & 0x0f;
      const masked = (b[1] & 0x80) !== 0;
      let len = b[1] & 0x7f, offset = 2;
      if(len === 126){ if(b.length < 4) return; len = b.readUInt16BE(2); offset = 4; }
      else if(len === 127){ if(b.length < 10) return; len = Number(b.readBigUInt64BE(2)); offset = 10; }
      const maskLen = masked ? 4 : 0;
      if(b.length < offset + maskLen + len) return;
      let payload = b.subarray(offset + maskLen, offset + maskLen + len);
      if(masked){ const mask = b.subarray(offset, offset+4); payload = Buffer.from(payload); for(let i=0;i<payload.length;i++) payload[i] ^= mask[i%4]; }
      this.buffer = b.subarray(offset + maskLen + len);
      if(opcode === 0x8){ this.send('', 0x8); this.socket.end(); return; }
      if(opcode === 0x9){ this.send(payload, 0xA); continue; } // ping -> pong
      if(opcode === 0x1){ try{ this.hub._onMessage(this, JSON.parse(payload.toString('utf8'))); }catch(e){} }
    }
  }
  send(data, opcode=0x1){
    if(!this.alive) return;
    const payload = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
    try{ this.socket.write(encodeFrame(payload, opcode)); }catch(e){ this.alive=false; }
  }
  json(obj){ this.send(JSON.stringify(obj)); }
}
class Hub {
  constructor(){ this.conns = new Set(); }
  handleUpgrade(req, socket){
    const key = req.headers['sec-websocket-key'];
    if(!key){ socket.destroy(); return null; }
    const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    socket.setNoDelay(true);
    const conn = new WSConn(socket, this);
    this.conns.add(conn);
    return conn;
  }
  _drop(conn){ this.conns.delete(conn); }
  _onMessage(conn, msg){
    if(msg.type === 'subscribe' && Array.isArray(msg.channels)){ msg.channels.forEach(c=>conn.channels.add(c)); conn.json({type:'subscribed', channels:[...conn.channels]}); }
    if(msg.type === 'unsubscribe' && Array.isArray(msg.channels)){ msg.channels.forEach(c=>conn.channels.delete(c)); }
    if(msg.type === 'ping') conn.json({type:'pong', t:Date.now()});
  }
  /** broadcast to all connections subscribed to a channel */
  publish(channel, obj){
    const data = JSON.stringify({...obj, channel});
    for(const c of this.conns) if(c.channels.has(channel) || c.channels.has('*')) c.send(data);
  }
  /** v11: connection/channel stats — surfaced on GET /api/stream/status */
  stats(){
    const channels = new Set();
    for(const c of this.conns) for(const ch of c.channels) channels.add(ch);
    return {clients: this.conns.size, channels: [...channels]};
  }
  count(){ return this.conns.size; }
}
module.exports = {Hub};
