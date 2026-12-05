#!/usr/bin/env node
/* Provision handover accounts: OWNER (trading workspace) + ADMIN (ops console at /admin).
   - Explicit roles (signup can never self-assign privileged roles — this is the audited path)
   - Fresh TOTP secret + MFA enrolled; the secret is printed ONCE for the authenticator setup
   - Fresh backup codes (8, hashed at rest) — printed once
   - Pre-existing accounts are DISABLED so only known-good credentials remain active
   Usage: node scripts/provision-accounts.js [--owner-email X --owner-password Y --admin-email A --admin-password B] [--data DIR] */
const {openDb, wrap} = require('../server/lib/db');
const {Auth} = require('../server/lib/auth');
const {Audit} = require('../server/lib/audit');
const {otpauthUri} = require('../server/lib/totp');

const arg = (name, def)=>{ const i = process.argv.indexOf(name); return i>0 && process.argv[i+1] ? process.argv[i+1] : def; };
const OWNER_EMAIL  = arg('--owner-email',  'owner@algohub.local');
const OWNER_PASS   = arg('--owner-password','Trade!Owner-2026#AH');
const ADMIN_EMAIL  = arg('--admin-email',  'admin@algohub.local');
const ADMIN_PASS   = arg('--admin-password','Ops!Admin-2026#AH');
const DATA_DIR     = arg('--data', process.env.DATA_DIR || 'data');

if(OWNER_PASS.length < 12 || ADMIN_PASS.length < 12){ console.error('passwords must be ≥ 12 chars'); process.exit(1); }

const db = wrap(openDb(DATA_DIR));
const audit = new Audit(db);
const auth = new Auth(db, audit);

function upsert(email, password, role, name){
  const ex = db.get('select id from users where email=?', String(email).toLowerCase());
  if(ex){ db.run(`delete from sessions where user_id=?`, ex.id); db.run('delete from users where id=?', ex.id); }
  const u = auth.createUser({email, name, password, role});
  db.run('update users set mfa_enabled=1 where id=?', u.id);
  const {codes, enc} = auth._newBackupCodes();
  auth._saveBackupCodes(u.id, enc);
  const fresh = db.get('select * from users where id=?', u.id);
  const secret = fresh.totp_secret.split('.').length === 3 ? require('../server/lib/auth').decSecret(fresh.totp_secret).s : fresh.totp_secret;
  audit.record('provision', 'user.provisioned', email + ' (' + role + ')', '', 'handover account — old credentials invalidated');
  return {email, role, secret, uri: otpauthUri(email, secret), codes};
}
const owner = upsert(OWNER_EMAIL, OWNER_PASS, 'OWNER', 'Workspace Owner');
const admin = upsert(ADMIN_EMAIL, ADMIN_PASS, 'ADMIN', 'Ops Admin');

// retire every legacy/test account so the deployment hands over with known-good credentials only
const old = db.all(`select email from users where email not in (?, ?)`, OWNER_EMAIL.toLowerCase(), ADMIN_EMAIL.toLowerCase());
for(const o of old){ db.run('update users set disabled=1 where email=?', o.email); audit.record('provision', 'user.disabled', o.email, 'active', 'legacy account disabled at handover'); }

console.log('=== AlgoHub handover credentials (shown once — store them now) ===\n');
for(const a of [owner, admin]){
  console.log(a.role + ' account');
  console.log('  login:   ' + a.email);
  console.log('  TOTP secret (add to your authenticator): ' + a.secret);
  console.log('  otpauth URI: ' + a.uri);
  console.log('  backup codes (each works once): ' + a.codes.join(', '));
  console.log('');
}
console.log('disabled legacy accounts: ' + old.map(o=>o.email).join(', ') || '(none)');
console.log('\nOWNER → trading workspace at /   ·   ADMIN → ops console at /admin');
