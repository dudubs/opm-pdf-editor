#!/usr/bin/env bash
# Makes sure the one dev server (`bun run dev`: live reload, http://localhost:3000) is running for this
# checkout, in the background (log: dist/dev.log). Does nothing when it already is. Safe to run often.
set -euo pipefail
cd "$(dirname "$0")/.."
export PATH="$HOME/.bun/bin:$PATH"
PORT="${PORT:-3000}"
ROOT="$(pwd -P)"

health="$(curl -fsS --max-time 2 "http://127.0.0.1:$PORT/health" 2>/dev/null || true)"
if [[ -n "$health" ]]; then
  if [[ "$health" == *'"dev":true'* && "$health" == *"\"root\":\"$ROOT\""* ]]; then
    echo "Dev server already running: http://localhost:$PORT"
    exit 0
  fi
  echo "Port $PORT is taken by another server (not this checkout's dev server):" >&2
  echo "  $health" >&2
  ss -ltnp "sport = :$PORT" >&2 || true
  exit 1
fi

mkdir -p dist
setsid nohup bun run scripts/dev.ts >dist/dev.log 2>&1 </dev/null &
for _ in $(seq 1 120); do
  if curl -fsS --max-time 1 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
    echo "Dev server started: http://localhost:$PORT  (log: dist/dev.log)"
    exit 0
  fi
  sleep 0.5
done
echo "Dev server did not come up; see dist/dev.log" >&2
tail -20 dist/dev.log >&2
exit 1
