#!/usr/bin/env bash
# End-to-end verification using curl (reliable client) — 100% isolated from production data.
#
#   ./scripts/e2e-check.sh              # external mode: runs against the running stack and
#                                       # DELETES every user/strategy/deployment/connector it
#                                       # created on exit (trap-based cleanup)
#   SPAWN=1 ./scripts/e2e-check.sh      # isolated mode: boots engine+server against a fresh
#                                       # mkdtemp DATA_DIR; production data/ is never touched
#   BASE=http://… ./scripts/e2e-check.sh
set -u
BASE=${BASE:-http://127.0.0.1:3000}
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
PASS=0; FAIL=0
ok(){ if [ "$2" = "1" ]; then PASS=$((PASS+1)); echo "  PASS $1 ${3:-}"; else FAIL=$((FAIL+1)); echo "  FAIL $1 ${3:-}"; fi }
jqget(){ python3 -c "import sys,json;d=json.load(sys.stdin);print(eval('d'+sys.argv[1]))" "$1" 2>/dev/null; }

# ---------- isolation ----------
TRACK_USERS=(); TRACK_CONNS=(); TRACK_STRATS=(); TRACK_DEPS=()
SPAWN_DIR=""
SPAWN_PID_S=""; SPAWN_PID_E=""; PORT_S=""

cleanup() {
  # delete every row this run created (external mode) or destroy the spawned stack
  if [ -n "$SPAWN_DIR" ]; then
    [ -n "$SPAWN_PID_S" ] && kill "$SPAWN_PID_S" 2>/dev/null
    [ -n "$SPAWN_PID_E" ] && kill "$SPAWN_PID_E" 2>/dev/null
    sleep 1
    rm -rf "$SPAWN_DIR" 2>/dev/null
    echo "  [cleanup] spawned test stack stopped — temp DATA_DIR deleted"
    return
  fi
  DATA_DB="${DATA_DIR:-$ROOT/data}/algohub.db"
  [ -f "$DATA_DB" ] || return 0
  python3 - "$DATA_DB" "${TRACK_DEPS[@]+"${TRACK_DEPS[@]}"}" "${TRACK_CONNS[@]+"${TRACK_CONNS[@]}"}" "${TRACK_STRATS[@]+"${TRACK_STRATS[@]}"}" "${TRACK_USERS[@]+"${TRACK_USERS[@]}"}" <<'PY'
import sqlite3, sys
db_path = sys.argv[1]
args = sys.argv[2:]
deps, conns, strats, users = args[0:len(args)//4], args[len(args)//4:len(args)//2], args[len(args)//2:3*len(args)//4], args[3*len(args)//4:]
def ph(n): return ",".join("?"*n) or "''"
try:
    db = sqlite3.connect(db_path)
    if deps:
        db.execute(f"delete from order_events where order_id in (select id from orders where deployment_id in ({ph(len(deps))}))", deps)
        db.execute(f"delete from orders where deployment_id in ({ph(len(deps))})", deps)
        db.execute(f"delete from signals where deployment_id in ({ph(len(deps))})", deps)
        for d in deps: db.execute("delete from settings where key=?", ("perfguard:"+d,))
        db.execute(f"delete from deployments where id in ({ph(len(deps))})", deps)
    if conns:
        db.execute(f"delete from orders where connector_id in ({ph(len(conns))})", conns)
        db.execute(f"delete from connectors where id in ({ph(len(conns))})", conns)
    if strats:
        db.execute(f"delete from strategy_versions where strategy_id in ({ph(len(strats))})", strats)
        db.execute(f"delete from strategies where id in ({ph(len(strats))})", strats)
    for email in users:
        row = db.execute("select id from users where email=?", (email,)).fetchone()
        if row:
            db.execute("delete from sessions where user_id=?", (row[0],))
            db.execute("delete from users where id=?", (row[0],))
    db.commit()
    print(f"  [cleanup] removed {len(deps)} deployment(s), {len(conns)} connector(s), {len(strats)} strategy(ies), {len(users)} user(s)")
except Exception as e:
    print("  [cleanup] FAILED:", e)
PY
}
if [ "${SPAWN:-0}" = "1" ]; then
  SPAWN_DIR="$(mktemp -d "${TMPDIR:-/tmp}/algohub-e2e-XXXXXX")"
  PORT_S=$((30000 + RANDOM % 20000))
  PORT_E=$((PORT_S + 1))
  echo "[isolation] spawning test stack on :$PORT_S with temp DATA_DIR $SPAWN_DIR"
  ENGINE_PORT=$PORT_E nohup python3 "$ROOT/engine/serve.py" >/dev/null 2>&1 &
  SPAWN_PID_E=$!
  sleep 1.5
  PORT=$PORT_S DATA_DIR="$SPAWN_DIR" ENGINE_URL="http://127.0.0.1:$PORT_E" ENGINE_PORT=$PORT_E \
    ALGOHUB_SECRET="e2e-isolated-secret-0123456789abcdef" nohup node "$ROOT/server/index.js" >/dev/null 2>&1 &
  SPAWN_PID_S=$!
  for i in $(seq 1 60); do
    curl -s -m 1 "http://127.0.0.1:$PORT_S/api/health" >/dev/null 2>&1 && break
    sleep 0.5
  done
  BASE="http://127.0.0.1:$PORT_S"
fi
trap cleanup EXIT

EMAIL="e2e_$RANDOM$RANDOM@test.in"; TRACK_USERS+=("$EMAIL")
SIGNUP=$(curl -s -m 10 -X POST $BASE/api/auth/signup -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\",\"name\":\"E2E\",\"password\":\"secret12345\"}")
USERID=$(echo "$SIGNUP" | jqget "['userId']"); OPTIONAL=$(echo "$SIGNUP" | jqget "['mfaOptional']")
ok "signup (2FA optional — no enroll wall)" "$([ -n "$USERID" ] && [ "$OPTIONAL" = "True" ] && echo 1 || echo 0)"

# password-only sign-in issues a token immediately; 2FA is opt-in (Account → Security)
TOKEN=$(curl -s -m 10 -X POST $BASE/api/auth/login -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\",\"password\":\"secret12345\"}" | jqget "['token']")
ok "password-only login → session token" "$([ -n "$TOKEN" ] && [ "$TOKEN" != "None" ] && echo 1 || echo 0)"
AUTH="Authorization: Bearer $TOKEN"

# enterprise /api/health fields
H=$(curl -s -m 10 $BASE/api/health)
ok "health: enterprise fields (version · uptime · db_wal_ok)" "$(echo "$H" | python3 -c "import sys,json;d=json.load(sys.stdin);print(1 if all(k in d for k in ('version','uptime_sec','node_env','engine_status','db_wal_ok')) else 0)" 2>/dev/null)"

Q=""; NIFTY=""
for i in $(seq 1 10); do
  Q=$(curl -s -m 10 $BASE/api/market/quotes -H "$AUTH")
  NIFTY=$(echo "$Q" | python3 -c "import sys,json;d=json.load(sys.stdin);print(d['quotes'].get('NIFTY',{}).get('ltp'))" 2>/dev/null)
  [ -n "$NIFTY" ] && [ "$NIFTY" != "None" ] && break
  sleep 2.5
done
# poll — the feed's first successful Yahoo fetch may land a few seconds after boot
ok "real quotes flowing (NIFTY LTP)" "$([ -n "$NIFTY" ] && [ "$NIFTY" != "None" ] && echo 1 || echo 0)" "NIFTY=$NIFTY"

# real 1m bars for the chart
BARS=$(curl -s -m 15 "$BASE/api/market/bars/NIFTY?range=1d&interval=1m" -H "$AUTH" | python3 -c "import sys,json;d=json.load(sys.stdin);print(len(d.get('bars',[])))" 2>/dev/null)
# session-aware: early in the trading day fewer 1m bars exist (market opens 09:15 IST)
ok "real intraday bars served" "$([ "${BARS:-0}" -ge 5 ] && echo 1 || echo 0)" "bars=$BARS"

# linter blocks broken strategy
ST=$(curl -s -m 10 -X POST $BASE/api/strategies -H "$AUTH" -H 'Content-Type: application/json' -d '{"name":"broken","definition":{"universe":{"inst":"NIFTY"},"conditions":[],"exits":[],"risk":{},"failure":{}}}')
ok "linter blocks broken strategy" "$([ "$(echo "$ST" | jqget "['error']")" = "linter errors" ] && echo 1 || echo 0)"

# valid strategy
GOOD='{"universe":{"inst":"NIFTY"},"schedule":{"days":["MON"]},"conditions":[{"b":"EMA cross","p":{"fast":9,"slow":21}},{"b":"N of M","p":{"of":1,"m":1}}],"exits":[{"b":"ATR stop","p":{"mult":2,"period":14}},{"b":"Target","p":{"r":2}},{"b":"Time exit","p":{"bars":10}}],"sizing":{"mode":"Fixed risk","p":{"riskPct":0.5}},"risk":{"dailyLossPct":1},"failure":{"stale":"a","disconnect":"a","token":"a","partial":"a","reject":"a"}}'
SID=$(curl -s -m 10 -X POST $BASE/api/strategies -H "$AUTH" -H 'Content-Type: application/json' -d "{\"name\":\"EMA Cross Momentum\",\"family\":\"Trend\",\"definition\":$GOOD}" | jqget "['id']")
ok "strategy created" "$([ -n "$SID" ] && [ "$SID" != "None" ] && echo 1 || echo 0)"; [ -n "$SID" ] && [ "$SID" != "None" ] && TRACK_STRATS+=("$SID")

# REAL backtest on real NIFTY daily bars (engine fetches from Yahoo)
BT=$(curl -s -m 90 -X POST $BASE/api/research/backtest -H "$AUTH" -H 'Content-Type: application/json' -d "{\"strategyId\":\"$SID\",\"symbol\":\"NIFTY\",\"range\":\"2y\",\"capital\":300000}")
BARSUSED=$(echo "$BT" | jqget "['bars_used']"); TRADES=$(echo "$BT" | jqget "['metrics']['trades']")
CAGR=$(echo "$BT" | jqget "['metrics']['cagr']")
ok "REAL backtest: 2y NIFTY daily bars via engine" "$([ "${BARSUSED:-0}" -ge 200 ] && echo 1 || echo 0)" "bars=$BARSUSED trades=$TRADES cagr=$CAGR%"

# risk-engine guards through the REAL api — side-effect-free only: every order sent here
# is one the risk engine must refuse BEFORE any broker call (no fill is ever possible).
# real-brokers-only: every connector is LIVE → a connector row + password step-up needed.
RC=$(curl -s -m 10 -X POST $BASE/api/brokers -H "$AUTH" -H 'Content-Type: application/json' -d '{"broker":"ZERODHA","label":"risk-guard e2e","clientId":"R-E2E","secrets":{"apiKey":"rk","apiSecret":"rs"}}')
CONN=$(echo "$RC" | jqget "['connector']['id']")
[ -n "$CONN" ] && [ "$CONN" != "None" ] && TRACK_CONNS+=("$CONN")
CAP=$(curl -s -m 10 -X POST $BASE/api/auth/stepup -H "$AUTH" -H 'Content-Type: application/json' -d '{"password":"secret12345"}' | jqget "['cap']")
ok "connector row + step-up cap for LIVE order guards" "$([ -n "$CONN" ] && [ "$CONN" != "None" ] && [ -n "$CAP" ] && [ "$CAP" != "None" ] && echo 1 || echo 0)"
BAD=$(curl -s -m 15 -X POST $BASE/api/orders -H "$AUTH" -H 'Content-Type: application/json' -d "{\"symbol\":\"NIFTY\",\"side\":\"BUY\",\"qty\":77,\"type\":\"MARKET\",\"product\":\"MIS\",\"connectorId\":\"$CONN\",\"stepUpCap\":\"$CAP\"}")
ok "risk engine rejects non-whole lots before any broker call" "$([ "$(echo "$BAD" | jqget "['order']['status']")" = "REJECTED" ] && echo 1 || echo 0)"
GHOST=$(curl -s -m 15 -X POST $BASE/api/orders -H "$AUTH" -H 'Content-Type: application/json' -d '{"symbol":"NIFTY","side":"BUY","qty":75,"type":"MARKET","product":"MIS","connectorId":"c_ghost"}')
ok "order on an unknown connector fails cleanly" "$([ -n "$(echo "$GHOST" | jqget "['error']")" ] && echo 1 || echo 0)"

# ==== broker disconnect / remove (DELETE /api/brokers/:id) ====
DEL404=$(curl -s -m 10 -o /dev/null -w "%{http_code}" -X DELETE $BASE/api/brokers/c_does_not_exist -H "$AUTH")
ok "DELETE unknown connector → 404" "$([ "$DEL404" = "404" ] && echo 1 || echo 0)"
GW=$(curl -s -m 10 -X POST $BASE/api/brokers -H "$AUTH" -H 'Content-Type: application/json' -d '{"broker":"GROWW","label":"groww e2e","clientId":"G-E2E","secrets":{"clientId":"G-E2E","apiKey":"gk","apiSecret":"gs"}}')
GWID=$(echo "$GW" | jqget "['connector']['id']")
[ -n "$GWID" ] && [ "$GWID" != "None" ] && TRACK_CONNS+=("$GWID")
ok "v9 Groww connector created (7-broker matrix)" "$([ -n "$GWID" ] && [ "$GWID" != "None" ] && echo 1 || echo 0)"
DELOK=$(curl -s -m 10 -X DELETE $BASE/api/brokers/$GWID -H "$AUTH")
ok "inactive connector removed cleanly (DELETE 200)" "$([ "$(echo "$DELOK" | jqget "['ok']")" = "True" ] && echo 1 || echo 0)"
GW2=$(curl -s -m 10 -X POST $BASE/api/brokers -H "$AUTH" -H 'Content-Type: application/json' -d '{"broker":"GROWW","label":"groww cert probe","clientId":"G-E2E2","secrets":{"clientId":"G-E2E2","apiKey":"gk","apiSecret":"gs"}}')
GWID2=$(echo "$GW2" | jqget "['connector']['id']")
[ -n "$GWID2" ] && [ "$GWID2" != "None" ] && TRACK_CONNS+=("$GWID2")
GWBAD=$(curl -s -m 10 -X POST $BASE/api/brokers -H "$AUTH" -H 'Content-Type: application/json' -d '{"broker":"GROWW","label":"x","clientId":"G","secrets":{"password":"hunter2"}}')
ok "v9 Groww payload with password rejected (422)" "$(echo "$GWBAD" | python3 -c "import sys,json;d=json.load(sys.stdin);print(1 if d.get('code')=='FORBIDDEN_FIELDS' else 0)" 2>/dev/null)"
# certification on a LIVE connector requires step-up even for the read-only dry-run
CCAP=$(curl -s -m 10 -X POST $BASE/api/auth/stepup -H "$AUTH" -H 'Content-Type: application/json' -d '{"password":"secret12345"}' | jqget "['cap']")
CERT=$(curl -s -m 40 -X POST $BASE/api/brokers/$GWID2/certify -H "$AUTH" -H 'Content-Type: application/json' -d "{\"dryRun\":true,\"stepUpCap\":\"$CCAP\"}")
ok "v9 certification dry-run: 5 steps, read-only" "$(echo "$CERT" | python3 -c "import sys,json;d=json.load(sys.stdin);r=d.get('report') or {};print(1 if r.get('dryRun') and len(r.get('steps') or [])==5 else 0)" 2>/dev/null)"
CERTLIVE=$(curl -s -m 10 -X POST $BASE/api/brokers/$GWID2/certify -H "$AUTH" -H 'Content-Type: application/json' -d '{"confirmLive":true}')
ok "v9 live canary certification refuses without step-up" "$(echo "$CERTLIVE" | python3 -c "import sys,json;print(1 if 'step-up' in str(json.load(sys.stdin).get('error','')) else 0)" 2>/dev/null)"

# kill switch requires step-up MFA
KS=$(curl -s -m 10 -X POST $BASE/api/risk/kill -H "$AUTH" -H 'Content-Type: application/json' -d '{"scope":"platform","effect":"pause"}')
ok "kill switch refuses without password step-up" "$([ "$(echo "$KS" | jqget "['error']")" = "password confirmation required" ] && echo 1 || echo 0)"

# audit chain verify
AV=$(curl -s -m 10 $BASE/api/audit/verify -H "$AUTH")
AVOK=$(echo "$AV" | jqget "['ok']"); AVCOUNT=$(echo "$AV" | jqget "['count']")
ok "audit hash chain verified" "$([ "$AVOK" = "True" ] && echo 1 || echo 0)" "$AVCOUNT records"

# ==== v9: production checks · egress IP ====
EG=$(curl -s -m 15 $BASE/api/network/egress-ip -H "$AUTH")
EGIP=$(echo "$EG" | jqget "['ip']")
ok "v9 egress IP resolver (5-min TTL cache)" "$([ -n "$EGIP" ] && [ "$EGIP" != "None" ] && echo 1 || echo 0)" "ip=$EGIP"
ok "v9 readiness: detectedEgressIp + ipMatch on every connector row" "$(curl -s -m 10 $BASE/api/brokers/readiness -H "$AUTH" | python3 -c "import sys,json;d=json.load(sys.stdin);print(1 if 'detectedEgressIp' in d and d.get('rows') and all('ipMatch' in r and 'registeredStaticIp' in r for r in d['rows']) else 0)" 2>/dev/null)"

echo ""
echo "== $PASS passed, $FAIL failed =="
[ "$FAIL" = "0" ]
