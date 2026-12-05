'use strict';
/* TOTP (RFC 6238) + base32 — implemented on node:crypto, no dependencies */
const crypto = require('crypto');
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function base32Encode(buf){
  let bits = 0, value = 0, out = '';
  for(const byte of buf){ value = (value << 8) | byte; bits += 8;
    while(bits >= 5){ out += B32[(value >>> (bits-5)) & 31]; bits -= 5; } }
  if(bits > 0) out += B32[(value << (5-bits)) & 31];
  return out;
}
function base32Decode(str){
  let bits = 0, value = 0; const out = [];
  for(const ch of str.toUpperCase().replace(/=+$/,'').replace(/\s/g,'')){
    const idx = B32.indexOf(ch); if(idx < 0) continue;
    value = (value << 5) | idx; bits += 5;
    if(bits >= 8){ out.push((value >>> (bits-8)) & 255); bits -= 8; } }
  return Buffer.from(out);
}
function hotp(secretBuf, counter, digits=6){
  const buf = Buffer.alloc(8); buf.writeUInt32BE(Math.floor(counter / 2**32), 0);
  buf.writeUInt32BE(counter >>> 0, 4);
  const hmac = crypto.createHmac('sha1', secretBuf).update(buf).digest();
  const offset = hmac[hmac.length-1] & 0x0f;
  const code = ((hmac[offset] & 0x7f) << 24) | (hmac[offset+1] << 16) | (hmac[offset+2] << 8) | hmac[offset+3];
  return String(code % 10**digits).padStart(digits, '0');
}
function totp(secretB32, timeStepMs=30000, digits=6, t = Date.now()){
  return hotp(base32Decode(secretB32), Math.floor(t / timeStepMs), digits);
}
/** verify with ±1 time-step window; constant-time compare */
function verifyTotp(secretB32, code, t = Date.now()){
  if(!/^\d{6}$/.test(String(code||''))) return false;
  const step = Math.floor(t / 30000);
  const ok = [-1, 0, 1].some(d => crypto.timingSafeEqual(Buffer.from(totp(secretB32, 30000, 6, (step+d)*30000)), Buffer.from(code)));
  return ok;
}
function newSecret(){ return base32Encode(crypto.randomBytes(20)); }
function otpauthUri(email, secret){ return `otpauth://totp/AlgoHub:${encodeURIComponent(email)}?secret=${secret}&issuer=AlgoHub&digits=6&period=30`; }
module.exports = {base32Encode, base32Decode, hotp, totp, verifyTotp, newSecret, otpauthUri};
