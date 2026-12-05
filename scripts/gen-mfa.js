#!/usr/bin/env node
/* Generate a live MFA code for the AlgoHub handover accounts.
   Usage: node scripts/gen-mfa.js [owner|admin]   (no arg = both accounts)
   Uses the same TOTP module as the server, so codes are valid in the login form. */
'use strict';
const path = require('path');
const { totp } = require(path.join(__dirname, '..', 'download', 'algohub', 'server', 'lib', 'totp'));
const { openDb, wrap } = require(path.join(__dirname, '..', 'download', 'algohub', 'server', 'lib', 'db'));

// secrets live in the encrypted user rows — read them fresh so re-provisioning stays valid
const db = wrap(openDb(path.join(__dirname, '..', 'download', 'algohub', 'data')));
const { decSecret } = require(path.join(__dirname, '..', 'download', 'algohub', 'server', 'lib', 'auth'));
const ACCOUNTS = {};
for (const u of db.all("select email, totp_secret from users where mfa_enabled=1 and disabled=0")) {
  const short = u.email.split('@')[0];
  try {
    const raw = u.totp_secret;
    const s = String(raw).split('.').length === 3 ? decSecret(raw).s : raw;
    ACCOUNTS[short] = { email: u.email, secret: s };
  } catch (e) { /* skip unreadable rows */ }
}
const arg = (process.argv[2] || '').toLowerCase();
const targets = arg && ACCOUNTS[arg] ? [arg] : Object.keys(ACCOUNTS);
if (!targets.length) { console.log('no MFA-enabled accounts found'); process.exit(0); }
for (const name of targets) {
  const remain = 30 - Math.floor((Date.now() / 1000) % 30);
  console.log(`${name.padEnd(6)} ${ACCOUNTS[name].email}  code=${totp(ACCOUNTS[name].secret)}  (valid ~${remain}s, ±1 step window)`);
}
console.log('backup codes are one-time alternatives — see the report Table 5 / handover output');
