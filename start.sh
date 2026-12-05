#!/usr/bin/env bash
# Start the full AlgoHub stack: Python engine (:8111) + Node server (:3000)
set -e
cd "$(dirname "$0")"
if [ -f .env ]; then set -a; . ./.env; set +a; fi

if curl -s -m 1 http://127.0.0.1:${ENGINE_PORT:-8111}/health >/dev/null 2>&1; then
  echo "engine already running on :${ENGINE_PORT:-8111}"
else
  echo "starting Python engine on :${ENGINE_PORT:-8111} …"
  nohup python3 engine/serve.py > data-engine.log 2>&1 &
fi

if curl -s -m 1 http://127.0.0.1:${PORT:-3000}/api/health >/dev/null 2>&1; then
  echo "server already running on :${PORT:-3000}"
else
  echo "starting Node server on :${PORT:-3000} …"
  nohup node server/index.js > data-server.log 2>&1 &
fi
sleep 2
echo ""
echo "AlgoHub is up:  http://localhost:${PORT:-3000}   (engine health: http://localhost:${ENGINE_PORT:-8111}/health)"
echo "Stop with:      pkill -f 'server/index.js'; pkill -f 'engine/serve.py'"
