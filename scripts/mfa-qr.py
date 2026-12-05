#!/usr/bin/env python3
"""QR enrollment images for the AlgoHub handover accounts.
Scan one of these with any authenticator app (Google Authenticator, Aegis, 1Password)
and the app will start producing the 6-digit MFA codes for that account.
Secrets are read from the encrypted user rows via the server's own modules,
so the QRs stay correct after re-provisioning."""
import subprocess, json
import qrcode

NODE_EXPR = """
const { openDb, wrap } = require('/home/z/my-project/download/algohub/server/lib/db');
const { decSecret } = require('/home/z/my-project/download/algohub/server/lib/auth');
const db = wrap(openDb('/home/z/my-project/download/algohub/data'));
const out = {};
for (const u of db.all("select email, totp_secret from users where mfa_enabled=1 and disabled=0")) {
  try { const raw = u.totp_secret;
    out[u.email.split('@')[0]] = String(raw).split('.').length === 3 ? decSecret(raw).s : raw;
  } catch (e) {}
}
console.log(JSON.stringify(out));
"""
_r = subprocess.run(["node", "-e", NODE_EXPR], capture_output=True, text=True)
secrets = json.loads(_r.stdout or "{}")
if not secrets:
    raise SystemExit("no MFA-enabled accounts found: " + _r.stderr[:300])

OUT = "/home/z/my-project/download"
for name, secret in secrets.items():
    email = name + "@algohub.local"
    uri = (f"otpauth://totp/AlgoHub:{email.replace('@', '%40')}"
           f"?secret={secret}&issuer=AlgoHub&digits=6&period=30")
    img = qrcode.make(uri, box_size=8, border=2)
    path = f"{OUT}/mfa-qr-{name}.png"
    img.save(path)
    print(f"{path}  ({img.size[0]}x{img.size[1]}, secret={secret})")
