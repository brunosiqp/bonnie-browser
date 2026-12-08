#!/usr/bin/env sh
# Checks a running server-mode container end to end: health, a headless session, a page load.
#   deploy/smoke.sh [container-name] [base-url]
set -eu
container="${1:-bonnie-bonnie-1}"
base="${2:-http://127.0.0.1:4780}"

i=0
until curl -fsS "$base/health" >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -gt 60 ]; then echo "the platform did not become healthy" >&2; exit 1; fi
  sleep 1
done
key="$(docker exec "$container" cat /data/api-key)"
call() { curl -fsS -H "bonnie-api-key: $key" -H "content-type: application/json" "$@"; }

test "$(curl -s -o /dev/null -w '%{http_code}' "$base/v1/sessions")" = "401"
session="$(call -X POST "$base/v1/sessions" -d '{"session":{"recording":{"active":false}}}' | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>console.log(JSON.parse(s).data.id))")"
call -X POST "$base/v1/sessions/$session/goto" -d '{"url":"data:text/html,<title>smoke</title><h1>ok</h1>"}' >/dev/null
call "$base/v1/sessions/$session/pages" | grep -q smoke
call -X DELETE "$base/v1/sessions/$session" >/dev/null
echo "server mode smoke test passed"