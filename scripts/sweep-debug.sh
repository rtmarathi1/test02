#!/usr/bin/env bash
# Debug the research sweep pipeline end-to-end
set -e
cd /home/z/my-project/download/algohub
TOKEN=$(agent-browser eval "localStorage.getItem('ah-token')" | tr -d '"')
SID=$(node -e "
const {openDb, wrap} = require('./server/lib/db');
const db = wrap(openDb('data'));
console.log(db.get('select id from strategies limit 1').id);")
echo "strategy: $SID"
curl -s -X POST http://localhost:3000/api/research/sweep \
  -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d "{\"strategyId\":\"$SID\",\"symbol\":\"NIFTY\",\"range\":\"1y\",\"interval\":\"1d\",\"path\":[\"sizing\",\"p\",\"riskPct\"],\"values\":[0.25,0.5],\"capital\":300000}" | head -c 500
echo
echo "--- engine direct ---"
curl -s -X POST http://localhost:8111/sweep \
  -H 'Content-Type: application/json' \
  -d "{\"symbol\":\"NIFTY\",\"range\":\"1y\",\"definition\":{\"universe\":{\"inst\":\"NIFTY\"},\"conditions\":[{\"b\":\"EMA cross\",\"p\":{\"fast\":9,\"slow\":21}}],\"exits\":[{\"b\":\"ATR stop\",\"p\":{\"mult\":2,\"period\":14}}],\"sizing\":{\"mode\":\"Fixed risk\",\"p\":{\"riskPct\":0.5}}},\"path\":[\"sizing\",\"p\",\"riskPct\"],\"values\":[0.25,0.5]}" | head -c 500
