#!/bin/sh
set -eu

ROLE="${SERVICE_ROLE:-all}"

if [ "$ROLE" != "worker" ] && [ "$ROLE" != "web" ]; then
  ./node_modules/.bin/prisma migrate deploy
fi

if [ "$ROLE" = "api" ]; then
  exec node dist/index.js
fi

if [ "$ROLE" = "worker" ]; then
  exec node dist/worker.js
fi

if [ "$ROLE" = "web" ]; then
  WEB_PORT="${PORT:-3000}"
  exec ./node_modules/.bin/next start -H 0.0.0.0 -p "$WEB_PORT"
fi

WEB_PORT="${PORT:-3000}"
API_PORT="${INTERNAL_API_PORT:-18080}"
if [ "$WEB_PORT" = "$API_PORT" ]; then
  API_PORT=18081
fi
INTERNAL_URL="http://127.0.0.1:${API_PORT}"

echo "[docker-start] Starting Express API on port ${API_PORT}..."
PORT="$API_PORT" INTERNAL_API_URL="$INTERNAL_URL" node dist/index.js &
API_PID=$!

# Wait up to ~20s for Express to accept connections; fail fast if startup validation exits.
i=0
while [ "$i" -lt 25 ]; do
  if ! kill -0 "$API_PID" 2>/dev/null; then
    EXIT_CODE=0
    wait "$API_PID" || EXIT_CODE=$?
    exit "$EXIT_CODE"
  fi
  if node -e "const net=require('net');const tryConn=(n)=>{const s=net.connect(${API_PORT},'127.0.0.1',()=>{s.end();process.exit(0)});s.on('error',()=>n>0?setTimeout(()=>tryConn(n-1),200):process.exit(1))};tryConn(3);" 2>/dev/null; then
    break
  fi
  i=$((i + 1))
  sleep 1
done

if ! kill -0 "$API_PID" 2>/dev/null; then
  EXIT_CODE=0
  wait "$API_PID" || EXIT_CODE=$?
  exit "$EXIT_CODE"
fi

echo "[docker-start] Starting Next.js web UI on 0.0.0.0:${WEB_PORT} (proxying to ${INTERNAL_URL})..."
PORT="$WEB_PORT" INTERNAL_API_URL="$INTERNAL_URL" ./node_modules/.bin/next start -H 0.0.0.0 -p "$WEB_PORT" &
WEB_PID=$!

shutdown() {
  trap - TERM INT
  echo "[docker-start] Shutting down..."
  kill -TERM "$WEB_PID" "$API_PID" 2>/dev/null || true
  wait "$WEB_PID" 2>/dev/null || true
  wait "$API_PID" 2>/dev/null || true
  exit 0
}
trap shutdown TERM INT

while kill -0 "$API_PID" 2>/dev/null && kill -0 "$WEB_PID" 2>/dev/null; do
  sleep 2
done

EXIT_CODE=1
if ! kill -0 "$API_PID" 2>/dev/null; then
  wait "$API_PID" || EXIT_CODE=$?
  echo "[docker-start] Express API exited (${EXIT_CODE}); stopping Next.js..."
  kill -TERM "$WEB_PID" 2>/dev/null || true
  wait "$WEB_PID" 2>/dev/null || true
else
  wait "$WEB_PID" || EXIT_CODE=$?
  echo "[docker-start] Next.js exited (${EXIT_CODE}); stopping Express API..."
  kill -TERM "$API_PID" 2>/dev/null || true
  wait "$API_PID" 2>/dev/null || true
fi

exit "$EXIT_CODE"

