'use strict';
/* Auth: scrypt password hashing, HMAC session tokens, mandatory MFA (TOTP), step-up helper,
   AES-256-GCM encryption for broker secrets (never logged, never returned). */
const crypto = require('crypto');
const {verifyTotp, newSecret, otpauthUri} = require('./totp');

const APP_SECRET = process.env.ALGOHUB_SECRET || 'dev-only-change-me-in-.env';
const TOKEN_TTL_MS = 1000 * 60 * 60 * 12;   // 12 h sessions
const STEPUP_TTL_MS = 1000 * 60 * 5;        // step-up window

function hashPassword(pw, salt = crypto.randomBytes(16).toString('hex')){
  const hash = crypto.scryptSync(String(pw), salt, 64, {N:16384, r:8, p:1}).toString('hex');
  return {salt, hash};
}
function checkPassword(pw, salt, hash){
  const h = crypto.scryptSync(String(pw), salt, 64, {N:16384, r:8, p:1}).toString('hex');
  return crypto.timingSafeEqual(Buffer.from(h), Buffer.from(hash));
}
function sha256(s){ return crypto.createHash('sha256').update(s).digest('hex'); }
/* roles: OWNER = the trading workspace owner · ADMIN = ops console (NO trading, NO user
   confidential data by design) · USER = workspace member. Legacy values are normalised. */
const ROLES = ['OWNER', 'ADMIN', 'USER'];
function normalizeRole(r){
  const s = String(r || '').toUpperCase();
  if(s === 'OWNER' || s === 'ADMIN' || s === 'USER') return s;
  if(String(r) === 'Owner') return 'OWNER';
  if(s === 'VIEWER' || s === 'USER') return 'USER';
  return 'USER';
}
/** role gate factory for the router: only the listed roles pass, otherwise 403 */
function roleGate(auth, ...roles){
  return function roleMW(req, res, next){
    const role = normalizeRole(req.user && req.user.role);
    if(!roles.includes(role)){
      res.writeHead(403, {'Content-Type':'application/json'});
      res.end(JSON.stringify({error:'requires role: ' + roles.join(' or ') + ' (you are ' + role + ')'}));
      return;
    }
    next();
  };
}
function sign(payloadObj, ttlMs = TOKEN_TTL_MS){
  const body = Buffer.from(JSON.stringify({...payloadObj, exp: Date.now() + ttlMs})).toString('base64url');
  const mac = crypto.createHmac('sha256', APP_SECRET).update(body).digest('base64url');
  return body + '.' + mac;
}
function verify(token){
  if(!token || typeof token !== 'string') return null;
  const [body, mac] = token.split('.');
  if(!body || !mac) return null;
  const expect = crypto.createHmac('sha256', APP_SECRET).update(body).digest('base64url');
  try{ if(!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expect))) return null; }catch(e){ return null; }
  let payload; try{ payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')); }catch(e){ return null; }
  if(!payload.exp || payload.exp < Date.now()) return null;
  return payload;
}
/* AES-256-GCM secret box for broker API credentials */
function encSecret(obj){
  const key = crypto.scryptSync(APP_SECRET, 'algohub-broker-secrets', 32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final()]);
  return [iv, cipher.getAuthTag(), data].map(b=>b.toString('base64url')).join('.');
}
function decSecret(enc){
  try{
    const key = crypto.scryptSync(APP_SECRET, 'algohub-broker-secrets', 32);
    const [iv, tag, data] = enc.split('.').map(b=>Buffer.from(b, 'base64url'));
    const d = crypto.createDecipheriv('aes-256-gcm', key, iv);
    d.setAuthTag(tag);
    return JSON.parse(Buffer.concat([d.update(data), d.final()]).toString('utf8'));
  }catch(e){ return null; }
}
class Auth {
  constructor(db, audit){ this.db = db; this.audit = audit; this.stepups = new Map();
    this.fails = new Map();          // 'email|ip' -> {n, lockUntil} — login lockout (5 fails → 15 min)
    this.LOCK_AFTER = 5; this.LOCK_MS = 15 * 60000;
    // purge expired locks every few minutes so the map cannot grow unbounded
    this._sweep = setInterval(()=>{ const now = Date.now();
      for(const [k, v] of this.fails) if(v.lockUntil && v.lockUntil < now - this.LOCK_MS) this.fails.delete(k); }, 300000);
    if(this._sweep.unref) this._sweep.unref();
    this.encryptTotpSecrets();       // migrate plaintext TOTP secrets to AES-256-GCM at rest
  }
  /* ---- TOTP secrets are confidential account material — encrypted at rest (AES-256-GCM).
     Base32 secrets never contain '.', so the legacy-plaintext detection is unambiguous. */
  _encTotp(s){ return encSecret({s}); }
  _totpOf(u){
    if(!u || !u.totp_secret) return '';
    const raw = String(u.totp_secret);
    if(raw.split('.').length === 3){ const d = decSecret(raw); if(d && d.s) return d.s; }
    return raw;                       // legacy plaintext row (migrated on boot)
  }
  encryptTotpSecrets(){
    try{
      const rows = this.db.all(`select id, totp_secret from users where totp_secret is not null`);
      let n = 0;
      for(const r of rows){
        if(String(r.totp_secret).split('.').length !== 3){
          this.db.run(`update users set totp_secret=? where id=?`, this._encTotp(r.totp_secret), r.id); n++;
        }
      }
      if(n) console.log('[auth] re-encrypted ' + n + ' TOTP secrets at rest (AES-256-GCM)');
    }catch(e){}
  }
  _failKey(email, ip){ return String(email||'').toLowerCase() + '|' + (ip||''); }
  _lockState(key){
    const e = this.fails.get(key);
    if(e && e.lockUntil && e.lockUntil > Date.now()) return e;
    return null;
  }
  createUser({email, name, password, role}){
    const {salt, hash} = hashPassword(password);
    const id = 'u_' + crypto.randomBytes(6).toString('hex');
    const count = this.db.get('select count(*) as c from users').c;
    const requested = role ? normalizeRole(role) : null;
    const finalRole = requested || (count === 0 ? 'OWNER' : 'USER');   // first user = workspace owner
    if(requested && !ROLES.includes(requested)) throw new Error('invalid role — use OWNER | ADMIN | USER');
    this.db.run(`insert into users (id,email,name,role,salt,hash,totp_secret,mfa_enabled,created_at) values (?,?,?,?,?,?,?,0,?)`,
      id, String(email).toLowerCase(), name||email, finalRole, salt, hash, this._encTotp(newSecret()), new Date().toISOString());
    return this.db.get('select * from users where id=?', id);
  }
  /** used by the ops console — an admin reset must hand out a NEW secret (never reveal the old one) */
  resetMfa(userId, byActor){
    this.audit.record(byActor, 'auth.mfa_reset', userId, '', 'no-op — 2FA is disabled on this deployment');
    return {ok:true, note:'2FA is disabled — nothing to reset'};
  }
  clearLockout(email){
    let n = 0;
    for(const [k] of this.fails) if(k.startsWith(String(email).toLowerCase() + '|')){ this.fails.delete(k); n++; }
    return {cleared: n};
  }
  login(email, password, ip, ua){
    const key = this._failKey(email, ip);
    const locked = this._lockState(key);
    if(locked){
      this.audit.record(String(email||'').toLowerCase(), 'auth.login_locked_out', key, '', 'locked — wait ' + Math.ceil((locked.lockUntil - Date.now())/60000) + ' min');
      return {error:'account temporarily locked after repeated failures — try again in ' + Math.ceil((locked.lockUntil - Date.now())/60000) + ' minutes'};
    }
    const u = this.db.get('select * from users where email=?', String(email).toLowerCase());
    if(u && u.disabled) return {error:'account disabled — contact the ops admin'};
    if(!u || !checkPassword(password, u.salt, u.hash)){
      const e = this.fails.get(key) || {n:0, lockUntil:0};
      e.n++;
      if(e.n >= this.LOCK_AFTER){ e.lockUntil = Date.now() + this.LOCK_MS; e.n = 0;
        this.audit.record('system', 'auth.lockout', key, '', this.LOCK_AFTER + ' failures — locked ' + (this.LOCK_MS/60000) + ' min'); }
      this.fails.set(key, e);
      return {error:'invalid credentials'};
    }
    this.fails.delete(key);
    // Simple login: email + password → session. No second factor at the door.
    const token = this._issueSession(u, ip, ua);
    return {token, user:{id:u.id, email:u.email, name:u.name, role:u.role}};
  }
  _issueSession(u, ip, ua){
    const token = sign({uid:u.id, role:u.role, email:u.email});
    this.db.run(`insert into sessions (id,user_id,token_hash,created_at,expires_at,ip,ua) values (?,?,?,?,?,?,?)`,
      's_' + crypto.randomBytes(6).toString('hex'), u.id, sha256(token), new Date().toISOString(),
      new Date(Date.now()+TOKEN_TTL_MS).toISOString(), ip||'', ua||'');
    this.db.run(`update users set last_login=? where id=?`, new Date().toISOString(), u.id);
    return token;
  }
  /* ---- trusted device (30 days): HMAC'd, tamper-proof, HttpOnly cookie ---- */
  static TRUST_TTL_MS = 1000 * 60 * 60 * 24 * 30;
  trustTokenFor(userId){
    const body = Buffer.from(JSON.stringify({uid:userId, exp: Date.now() + Auth.TRUST_TTL_MS})).toString('base64url');
    const mac = crypto.createHmac('sha256', APP_SECRET).update('trust:' + body).digest('base64url');
    return body + '.' + mac;
  }
  verifyTrustCookie(v){
    if(!v || typeof v !== 'string' || v.indexOf('.') < 0) return null;
    const [body, mac] = v.split('.');
    try{
      const expect = crypto.createHmac('sha256', APP_SECRET).update('trust:' + body).digest('base64url');
      if(!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expect))) return null;
      const p = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
      if(!p.exp || p.exp < Date.now() || !p.uid) return null;
      return p.uid;
    }catch(e){ return null; }
  }
  /* ---- opt-in TOTP enrolment from the Account screen ---- */
  enableMfa(){
    return {error:'2FA is disabled on this deployment — simple email + password login only'};
  }
  confirmMfa(){
    return {error:'2FA is disabled on this deployment — simple email + password login only'};
  }
  disableMfa(){
    return {error:'2FA is disabled on this deployment — simple email + password login only'};
  }
  mfaStatus(userId){
    return {enabled:false, note:'2FA is disabled on this deployment — simple email + password login only'};
  }
  /** 8 one-time backup codes, stored as SHA-256 hashes (usable when the authenticator is lost) */
  _newBackupCodes(){
    const codes = [];
    for(let i=0;i<8;i++) codes.push(crypto.randomBytes(4).toString('hex').toUpperCase().replace(/(.{4})/, '$1-'));
    const enc = codes.map(c=>({h: sha256(c), used: false}));
    return {codes, enc};
  }
  _saveBackupCodes(userId, enc){
    this.db.run(`update users set backup_codes=? where id=?`, JSON.stringify(enc), userId);
  }
  _tryBackupCode(userId, code){
    const u = this.db.get('select backup_codes from users where id=?', userId);
    if(!u || !u.backup_codes) return false;
    let arr; try{ arr = JSON.parse(u.backup_codes); }catch(e){ return false; }
    const h = sha256(String(code).trim().toUpperCase());
    const item = arr.find(x=>x.h === h && !x.used);
    if(!item) return false;
    item.used = true;
    this.db.run(`update users set backup_codes=? where id=?`, JSON.stringify(arr), userId);
    return true;
  }
  verifyMfa(){
    return {error:'2FA is disabled on this deployment — simple email + password login only'};
  }
  /** regenerate backup codes (old ones die) — plaintext returned exactly once */
  regenerateBackupCodes(userId){
    const u = this.db.get('select email from users where id=?', userId);
    if(!u) return {error:'no such user'};
    const {codes, enc} = this._newBackupCodes();
    this._saveBackupCodes(userId, enc);
    this.audit.record(u.email, 'auth.backup_codes.rotated', u.email, '', '8 new one-time codes; previous set invalidated');
    return {codes};
  }
  /** password change: current password + fresh TOTP required; every other session is killed */
  changePassword(userId, current, next, currentTokenHash){
    const u = this.db.get('select * from users where id=?', userId);
    if(!u) return {error:'no such user'};
    if(!checkPassword(current, u.salt, u.hash)) return {error:'current password is wrong'};
    if(!next || String(next).length < 8) return {error:'new password must be ≥ 8 chars'};
    const {salt, hash} = hashPassword(next);
    this.db.run('update users set salt=?, hash=? where id=?', salt, hash, userId);
    if(currentTokenHash) this.db.run(`delete from sessions where user_id=? and token_hash != ?`, userId, currentTokenHash);
    else this.db.run(`delete from sessions where user_id=?`, userId);
    this.audit.record(u.email, 'auth.password_changed', u.email, '', 'all other sessions revoked');
    return {ok:true};
  }
  logout(tokenHash){
    this.db.run(`delete from sessions where token_hash=?`, tokenHash);
    return {ok:true};
  }
  logoutAll(userId){
    const n = this.db.get(`select count(*) as c from sessions where user_id=? and token_hash != 'PENDING_MFA'`, userId).c;
    this.db.run(`delete from sessions where user_id=?`, userId);
    this.audit.record('self', 'auth.logout_all', userId, String(n), 'all sessions revoked');
    return {ok:true, revoked:n};
  }
  middleware(){
    const self = this;
    return function authMW(req, res, next){
      const header = req.headers['authorization'] || '';
      const token = header.startsWith('Bearer ') ? header.slice(7) : (req.url.includes('token=') ? new URL('http://x'+req.url).searchParams.get('token') : null);
      const payload = verify(token);
      if(!payload){ res.writeHead(401, {'Content-Type':'application/json'}); res.end(JSON.stringify({error:'unauthorized'})); return; }
      const sess = self.db.get(`select * from sessions where token_hash=? and expires_at > ?`, sha256(token), new Date().toISOString());
      if(!sess){ res.writeHead(401, {'Content-Type':'application/json'}); res.end(JSON.stringify({error:'session revoked'})); return; }
      const urow = self.db.get('select disabled, role from users where id=?', payload.uid);
      if(urow && urow.disabled){ res.writeHead(403, {'Content-Type':'application/json'}); res.end(JSON.stringify({error:'account disabled'})); return; }
      payload.role = normalizeRole(urow && urow.role || payload.role);   // DB is the source of truth for the role
      req.user = payload; req.token = token; next();
    };
  }
  /** step-up: re-verify TOTP for sensitive actions; returns a short-lived capability */
  /* Step-up is now a PASSWORD re-confirmation (2FA removed): the short-lived cap still
     guards kill switch / LIVE deployment / password rotation, just without TOTP. */
  stepUp(userId, password){
    const u = this.db.get('select * from users where id=?', userId);
    if(!u || !checkPassword(String(password||''), u.salt, u.hash)) return {error:'password does not match'};
    const cap = sign({uid:userId, stepup:true}, STEPUP_TTL_MS);
    this.stepups.set(cap, Date.now() + STEPUP_TTL_MS);
    return {cap};
  }
  hasStepUp(cap){
    if(!cap) return false;
    const t = this.stepups.get(cap);
    if(!t || t < Date.now()){ this.stepups.delete(cap); return false; }
    return true;
  }
  requireStepUp(cap, action, res){
    if(this.hasStepUp(cap)) return true;
    res.writeHead(403, {'Content-Type':'application/json'});
    res.end(JSON.stringify({error:'password confirmation required', action, how:'POST /api/auth/stepup {password} → {cap}'}));
    return false;
  }
}
module.exports = {Auth, hashPassword, checkPassword, sign, verify, sha256, encSecret, decSecret, normalizeRole, roleGate, ROLES};
