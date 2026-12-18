#!/usr/bin/env bash
# End-to-end smoke test against a local wrangler dev instance.
# 针对本地 wrangler dev 的端到端冒烟测试。
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$ROOT"

PORT="${PORT:-8787}"
BASE="http://127.0.0.1:$PORT"
MASTER="${MASTER_KEY:-dev-master}"
LOG="/tmp/agmsg-smoke-dev.log"
export AGMSG_CF_CONFIG="$(mktemp)"
CLI=(uv run --quiet skill/scripts/agmsg_cf.py)

fail() { echo "FAIL: $*" >&2; exit 1; }
code() { curl -s -o /dev/null -w '%{http_code}' --max-time 10 "$@"; }

cleanup() {
  [ -n "${DEV_PID:-}" ] && kill "$DEV_PID" 2>/dev/null || true
  [ -n "${DEV_PID:-}" ] && pkill -P "$DEV_PID" 2>/dev/null || true
  pkill -f "wrangler dev --port ${PORT}" 2>/dev/null || true
  rm -f "$AGMSG_CF_CONFIG"
}
trap cleanup EXIT

[ -f .dev.vars ] || cp .dev.vars.example .dev.vars
pkill -f "wrangler dev --port ${PORT}" 2>/dev/null || true
sleep 1
rm -rf .wrangler/state

echo "== starting wrangler dev on :$PORT =="
npx wrangler dev --port "$PORT" > "$LOG" 2>&1 &
DEV_PID=$!
for _ in $(seq 1 60); do
  grep -q 'Ready on' "$LOG" && break
  sleep 1
done
grep -q 'Ready on' "$LOG" || { tail -20 "$LOG" >&2; fail "dev server did not start"; }
[ "$(code "$BASE/")" = "200" ] || fail "root route not 200"

echo "== api lifecycle =="
CREATED=$(curl -s -X POST "$BASE/api/rooms" -H "Authorization: Bearer $MASTER" \
  -H 'content-type: application/json' -d '{"name":"smoke"}')
TOKEN=$(printf '%s' "$CREATED" | python3 -c 'import json,sys;print(json.load(sys.stdin)["token"])')
[ "${#TOKEN}" = "64" ] || fail "token length ${#TOKEN}"

[ "$(code "$BASE/api/rooms" -H "Authorization: Bearer $MASTER")" = "200" ] || fail "list rooms"
[ "$(code -X POST "$BASE/api/rooms" -H "Authorization: Bearer $MASTER" -H 'content-type: application/json' -d '{"name":"smoke"}')" = "409" ] || fail "duplicate room"
[ "$(code -X POST "$BASE/api/rooms" -H "Authorization: Bearer $MASTER" -H 'content-type: application/json' -d '{"name":"Bad"}')" = "400" ] || fail "bad name"
[ "$(code -X POST "$BASE/api/rooms" -H 'content-type: application/json' -d '{"name":"x1"}')" = "401" ] || fail "missing key"

JOINED=$(curl -s -X POST "$BASE/api/rooms/smoke/join" -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"name":"cc-dev","note":"tester","device":"mech"}')
printf '%s' "$JOINED" | grep -q '"maxId":0' || fail "initial maxId"
printf '%s' "$JOINED" | grep -q '"device":"mech"' || fail "join device"
[ "$(code -X POST "$BASE/api/rooms/smoke/join" -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"name":"cc-dev","device":"bad name"}')" = "400" ] || fail "bad device accepted"

SENT=$(curl -s -X POST "$BASE/api/rooms/smoke/send" -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"from":"cc-dev","to":"all","text":"hi"}')
printf '%s' "$SENT" | grep -q '"id":1' || fail "send id"
curl -s "$BASE/api/rooms/smoke/history?me=cc-dev" -H "Authorization: Bearer $TOKEN" | grep -q '"text":"hi"' || fail "history"
curl -s "$BASE/api/rooms/smoke/history?me=cc-dev&tail=1&limit=50" -H "Authorization: Bearer $TOKEN" | grep -q '"text":"hi"' || fail "tail history"
curl -s "$BASE/api/rooms/smoke/peers" -H "Authorization: Bearer $TOKEN" | grep -q '"name":"cc-dev"' || fail "peers"
curl -s "$BASE/api/rooms/smoke/peers" -H "Authorization: Bearer $TOKEN" | grep -q '"owner":{"id":"master"' || fail "owner info"

ROT=$(curl -s -X POST "$BASE/api/rooms/smoke/rotate-token" -H "Authorization: Bearer $MASTER")
NEW=$(printf '%s' "$ROT" | python3 -c 'import json,sys;print(json.load(sys.stdin)["token"])')
[ "$(code "$BASE/api/rooms/smoke/peers" -H "Authorization: Bearer $TOKEN")" = "401" ] || fail "old token still valid"
[ "$(code "$BASE/api/rooms/smoke/peers" -H "Authorization: Bearer $NEW")" = "200" ] || fail "new token rejected"

echo "== validation =="
[ "$(code -X POST "$BASE/api/admin/keys" -H "Authorization: Bearer $MASTER" -H 'content-type: application/json' --data-binary 'not json')" = "400" ] || fail "bad JSON accepted for key create"
[ "$(code "$BASE/api/rooms/smoke/history?me=cc-dev&limit=abc" -H "Authorization: Bearer $NEW")" = "200" ] || fail "bad limit rejected"
AFTERJOIN=$(curl -s -X POST "$BASE/api/rooms/smoke/join" -H "Authorization: Bearer $NEW" \
  -H 'content-type: application/json' -d '{"name":"late","note":""}')
printf '%s' "$AFTERJOIN" | grep -q '"maxId":1' || fail "join maxId after messages"

echo "== delegated keys =="
AKJSON=$(curl -s -X POST "$BASE/api/admin/keys" -H "Authorization: Bearer $MASTER" \
  -H 'content-type: application/json' -d '{"label":"smoke"}')
AK=$(printf '%s' "$AKJSON" | python3 -c 'import json,sys;print(json.load(sys.stdin)["key"])')
AKID=$(printf '%s' "$AKJSON" | python3 -c 'import json,sys;print(json.load(sys.stdin)["id"])')
[ "$(code -X POST "$BASE/api/rooms" -H "Authorization: Bearer $AK" -H 'content-type: application/json' -d '{"name":"akroom"}')" = "201" ] || fail "ak key cannot create room"
[ "$(code "$BASE/api/rooms" -H "Authorization: Bearer $AK")" = "200" ] || fail "ak key cannot list rooms"
curl -s -X DELETE "$BASE/api/admin/keys/$AKID" -H "Authorization: Bearer $MASTER" >/dev/null
[ "$(code -X POST "$BASE/api/rooms" -H "Authorization: Bearer $AK" -H 'content-type: application/json' -d '{"name":"akroom2"}')" = "401" ] || fail "revoked key still works"

echo "== key expiry =="
EXPJSON=$(curl -s -X POST "$BASE/api/admin/keys" -H "Authorization: Bearer $MASTER" \
  -H 'content-type: application/json' -d '{"label":"ttl","ttl":1}')
EK=$(printf '%s' "$EXPJSON" | python3 -c 'import json,sys;print(json.load(sys.stdin)["key"])')
printf '%s' "$EXPJSON" | grep -q '"expires":[1-9]' || fail "key create missing expires"
sleep 2
[ "$(code -X POST "$BASE/api/rooms" -H "Authorization: Bearer $EK" -H 'content-type: application/json' -d '{"name":"expiredroom"}')" = "401" ] || fail "expired key still works"
[ "$(code -X POST "$BASE/api/admin/keys" -H "Authorization: Bearer $MASTER" -H 'content-type: application/json' -d '{"label":"bad","ttl":-5}')" = "400" ] || fail "negative ttl accepted"

echo "== message cap =="
CAPTOKEN=$(curl -s -X POST "$BASE/api/rooms" -H "Authorization: Bearer $MASTER" \
  -H 'content-type: application/json' -d '{"name":"captest"}' | python3 -c 'import json,sys;print(json.load(sys.stdin)["token"])')
python3 -c 'import json;print(json.dumps({"from":"cap","to":[f"p{i}" for i in range(1,5002)],"text":"bulk"}))' > /tmp/agmsg-cap.json
code -X POST "$BASE/api/rooms/captest/send" -H "Authorization: Bearer $CAPTOKEN" \
  -H 'content-type: application/json' --data-binary @/tmp/agmsg-cap.json >/dev/null
[ "$(code "$BASE/api/rooms/captest/history?me=p1&limit=1" -H "Authorization: Bearer $CAPTOKEN")" = "200" ] || fail "captest history"
printf '%s' "$(curl -s "$BASE/api/rooms/captest/history?me=p1&limit=1" -H "Authorization: Bearer $CAPTOKEN")" | grep -q '"messages":\[\]' \
  || fail "oldest message was not pruned"
printf '%s' "$(curl -s "$BASE/api/rooms/captest/history?me=p5001&limit=1" -H "Authorization: Bearer $CAPTOKEN")" | grep -q '"text":"bulk"' \
  || fail "newest message missing after prune"
curl -s -X DELETE "$BASE/api/rooms/captest" -H "Authorization: Bearer $MASTER" >/dev/null

echo "== websocket =="
node tests/ws.test.mjs "$BASE" "$MASTER"
node tests/ws-edge.test.mjs "$BASE" "$MASTER"

echo "== page & markdown =="
PAGE=$(curl -s "$BASE/r/smoke")
[[ "$PAGE" == *"agmsg-cf"* ]] || fail "page missing title"
[[ "$PAGE" == *"renderMarkdown"* ]] || fail "page missing markdown renderer"
node tests/markdown.test.mjs

echo "== onboarding =="
SV=$(tr -d '[:space:]' < skill/VERSION.txt)
curl -s "$BASE/version" | grep -q "\"version\":\"$SV\"" || fail "version route"
grep -q "技能版本.*$SV" skill/SKILL.md || fail "SKILL.md version line out of sync with skill/VERSION.txt"
grep -q "技能版本.*$SV" skill/SKILL-CN.md || fail "SKILL-CN.md version line out of sync with skill/VERSION.txt"
curl -s "$BASE/init" | grep -q "install.tar.gz" || fail "init page missing install step"
curl -s "$BASE/init?room=smoke" | grep -q "Join room smoke" || fail "init page missing room step (en)"
curl -s "$BASE/init?room=smoke&lang=zh" | grep -q "加入房间 smoke" || fail "init page missing room step (zh)"
curl -s "$BASE/install.tar.gz" -o /tmp/agmsg-smoke.tar.gz || fail "tarball download"
tar -tzf /tmp/agmsg-smoke.tar.gz | grep -q "agmsg-cf/SKILL.md" || fail "tarball missing SKILL.md"
tar -tzf /tmp/agmsg-smoke.tar.gz | grep -q "agmsg-cf/SKILL-CN.md" || fail "tarball missing SKILL-CN.md"
tar -tzf /tmp/agmsg-smoke.tar.gz | grep -q "agmsg-cf/scripts/agmsg_cf.py" || fail "tarball missing CLI"

echo "== log hygiene =="
if grep -q 'no such table' "$LOG"; then fail "uncaught SQL error in dev log"; fi
for secret in "$TOKEN" "$NEW" "$AK" "$MASTER"; do
  if grep -q "$secret" "$LOG"; then fail "secret leaked into dev log"; fi
done

echo "== delete =="
[ "$(code -X DELETE "$BASE/api/rooms/smoke" -H "Authorization: Bearer $MASTER")" = "200" ] || fail "delete"
[ "$(code "$BASE/api/rooms/smoke/history?me=cc-dev" -H "Authorization: Bearer $NEW")" = "404" ] || fail "deleted room not 404"
[ "$(code -X POST "$BASE/api/rooms" -H "Authorization: Bearer $MASTER" -H 'content-type: application/json' -d '{"name":"smoke"}')" = "201" ] || fail "recreate after delete"

echo "== clerk cli =="
"${CLI[@]}" login --server "$BASE" --key "$MASTER" >/dev/null
OUT=$("${CLI[@]}" create --name clismoke --purpose "smoke test purpose")
printf '%s' "$OUT" | grep -q "房间 clismoke" || fail "create output"
printf '%s' "$OUT" | grep -q "smoke test purpose" || fail "create output missing purpose"
"${CLI[@]}" join --room clismoke --name cc-dev >/dev/null
"${CLI[@]}" join --room clismoke --name agy-1 >/dev/null
"${CLI[@]}" send --room clismoke --from agy-1 --to cc-dev "offline-1" >/dev/null
OFFLINE=$("${CLI[@]}" wait --room clismoke --me cc-dev --timeout 10)
printf '%s' "$OFFLINE" | grep -q "offline-1" || fail "wait did not drain backlog"
printf '%s' "$OFFLINE" | grep -q "TIMEOUT" && fail "wait printed TIMEOUT with backlog"
TO=$("${CLI[@]}" wait --room clismoke --me cc-dev --timeout 2)
printf '%s' "$TO" | grep -q "TIMEOUT" || fail "wait timeout message"

echo "== local backend =="
python3 tests/test_local_store.py
python3 tests/test_local_cli.py

echo "SMOKE OK"