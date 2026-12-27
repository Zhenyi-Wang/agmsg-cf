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
  rm -rf /tmp/agmsg-file-cachedir
  rm -f "$AGMSG_CF_CONFIG" /tmp/agmsg-img-* /tmp/agmsg-file-* /tmp/agmsg-cap.json /tmp/agmsg-smoke.tar.gz /tmp/agmsg-smoke-tar-list.txt
}
trap cleanup EXIT

[ -f .dev.vars ] || cp .dev.vars.example .dev.vars
pkill -f "wrangler dev --port ${PORT}" 2>/dev/null || true
sleep 1
rm -rf .wrangler/state

echo "== starting wrangler dev on :$PORT =="
npx wrangler dev --port "$PORT" \
  --var MASTER_KEY:"$MASTER" \
  --var ATTACHMENT_ROOM_CAP_BYTES:600000 \
  --var ATTACHMENT_GLOBAL_CAP_BYTES:900000 \
  --var NOTIFY_ALLOW_LOCAL_WEBHOOKS:1 \
  --var NOTIFY_BACKOFF_MS:1000 > "$LOG" 2>&1 &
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

echo "== image messages =="
create_room_token() {
  curl -s -X POST "$BASE/api/rooms" -H "Authorization: Bearer $MASTER" \
    -H 'content-type: application/json' -d "{\"name\":\"$1\"}" \
    | python3 -c 'import json,sys;print(json.load(sys.stdin)["token"])'
}
b64meta() {
  python3 -c 'import base64,sys;print(base64.urlsafe_b64encode(sys.argv[1].encode()).decode().rstrip("="))' "$1"
}
make_jpeg() {
  python3 -c 'import sys;n=int(sys.argv[2]);open(sys.argv[1],"wb").write(b"\xff\xd8\xff\xe0"+b"x"*(n-4))' "$1" "$2"
}
send_img_code() {
  local room="$1" tok="$2" meta="$3" file="$4"
  curl -s -o /dev/null -w '%{http_code}' --max-time 15 \
    -X POST "$BASE/api/rooms/$room/send-image" \
    -H "Authorization: Bearer $tok" \
    -H "X-Agmsg-Meta: $meta" \
    --data-binary "@$file"
}

# 1. Basic upload (300 KB)
IMGROOM_TOK=$(create_room_token "imgroom")
make_jpeg /tmp/agmsg-img-300k.jpg 307200
META1=$(b64meta '{"from":"alice","to":"all","name":"a.jpg","width":100,"height":100,"caption":"pic1"}')
RESP1=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/rooms/imgroom/send-image" \
  -H "Authorization: Bearer $IMGROOM_TOK" -H "X-Agmsg-Meta: $META1" \
  --data-binary @/tmp/agmsg-img-300k.jpg)
CODE1=$(printf '%s' "$RESP1" | tail -n1)
BODY1=$(printf '%s' "$RESP1" | sed '$d')
[ "$CODE1" = "201" ] || fail "image upload expected 201 got $CODE1: $BODY1"
ATT1=$(printf '%s' "$BODY1" | python3 -c '
import json, re, sys
d = json.load(sys.stdin)
m = d["messages"][0]
assert m["kind"] == "image", m
assert m["text"] == "pic1", m
att = m["attachment"]
assert re.match(r"^[0-9a-f]{32}$", att["id"]), att
assert att["mime"] == "image/jpeg" and att["size"] == 307200 and att["expired"] is False, att
assert att["name"] == "a.jpg" and att["width"] == 100 and att["height"] == 100, att
assert "data" not in m and "data" not in att
print(att["id"])
') || fail "image upload response check failed: $BODY1"

# 2. History metadata check (no base64/data)
HIST1=$(curl -s "$BASE/api/rooms/imgroom/history?me=bob" -H "Authorization: Bearer $IMGROOM_TOK")
printf '%s' "$HIST1" | grep -q '"kind":"image"' || fail "history missing kind:image"
printf '%s' "$HIST1" | grep -q '"attachment"' || fail "history missing attachment"
printf '%s' "$HIST1" | grep -q '"data"' && fail "history leaked data field"

# 3. Download + auth + headers + error codes
curl -s -D /tmp/agmsg-img-hdrs.txt -o /tmp/agmsg-img-dl.jpg \
  -H "Authorization: Bearer $IMGROOM_TOK" "$BASE/api/rooms/imgroom/attachments/$ATT1"
grep -qi '^content-type: image/jpeg' /tmp/agmsg-img-hdrs.txt || fail "missing Content-Type header"
grep -qi '^content-length: 307200' /tmp/agmsg-img-hdrs.txt || fail "missing Content-Length header"
grep -qi '^x-content-type-options: nosniff' /tmp/agmsg-img-hdrs.txt || fail "missing nosniff header"
grep -qi "^content-security-policy: default-src 'none'" /tmp/agmsg-img-hdrs.txt || fail "missing CSP header"
grep -qi '^cache-control: private, max-age=3600' /tmp/agmsg-img-hdrs.txt || fail "missing Cache-Control header"
SHA_UP=$(sha256sum /tmp/agmsg-img-300k.jpg | awk '{print $1}')
SHA_DL=$(sha256sum /tmp/agmsg-img-dl.jpg | awk '{print $1}')
[ "$SHA_UP" = "$SHA_DL" ] || fail "downloaded sha256 mismatch"
[ "$(code "$BASE/api/rooms/imgroom/attachments/$ATT1")" = "401" ] || fail "download without token not 401"
[ "$(code -H "Authorization: Bearer $IMGROOM_TOK" "$BASE/api/rooms/imgroom/attachments/bad-id")" = "400" ] || fail "malformed id not 400"
[ "$(code -H "Authorization: Bearer $IMGROOM_TOK" "$BASE/api/rooms/imgroom/attachments/00000000000000000000000000000000")" = "404" ] || fail "unknown id not 404"

# 4. Invalid uploads
printf '<svg xmlns="http://www.w3.org/2000/svg"></svg>' > /tmp/agmsg-img-svg.svg
[ "$(send_img_code imgroom "$IMGROOM_TOK" "$META1" /tmp/agmsg-img-svg.svg)" = "415" ] || fail "svg not 415"
make_jpeg /tmp/agmsg-img-over.jpg 1048577
[ "$(send_img_code imgroom "$IMGROOM_TOK" "$META1" /tmp/agmsg-img-over.jpg)" = "413" ] || fail "oversize not 413"
[ "$(send_img_code imgroom "$IMGROOM_TOK" "not-valid-meta!!!" /tmp/agmsg-img-300k.jpg)" = "400" ] || fail "bad meta not 400"
printf 'x' > /tmp/agmsg-img-1b.bin
[ "$(send_img_code imgroom "$IMGROOM_TOK" "$META1" /tmp/agmsg-img-1b.bin)" = "415" ] || fail "1-byte body not 415"

# 5. Multi-target shares one attachment id
make_jpeg /tmp/agmsg-img-500.jpg 500
META_MULTI=$(b64meta '{"from":"alice","to":"a,b","name":"m.jpg","width":10,"height":10,"caption":"multi"}')
RESP_MULTI=$(curl -s -X POST "$BASE/api/rooms/imgroom/send-image" \
  -H "Authorization: Bearer $IMGROOM_TOK" -H "X-Agmsg-Meta: $META_MULTI" \
  --data-binary @/tmp/agmsg-img-500.jpg)
ATT_MULTI=$(printf '%s' "$RESP_MULTI" | python3 -c '
import json, sys
msgs = json.load(sys.stdin)["messages"]
assert len(msgs) == 2 and msgs[0]["to"] == "a" and msgs[1]["to"] == "b", msgs
assert msgs[0]["attachment"]["id"] == msgs[1]["attachment"]["id"], msgs
print(msgs[0]["attachment"]["id"])
') || fail "multi-target response check failed: $RESP_MULTI"
curl -s "$BASE/api/rooms/imgroom/history?me=a" -H "Authorization: Bearer $IMGROOM_TOK" | grep -q "$ATT_MULTI" || fail "multi-target history me=a missing"
curl -s "$BASE/api/rooms/imgroom/history?me=b" -H "Authorization: Bearer $IMGROOM_TOK" | grep -q "$ATT_MULTI" || fail "multi-target history me=b missing"
[ "$(code -H "Authorization: Bearer $IMGROOM_TOK" "$BASE/api/rooms/imgroom/attachments/$ATT_MULTI")" = "200" ] || fail "multi-target attachment download failed"

# 5b. Empty caption falls back to "[image]"
make_jpeg /tmp/agmsg-img-100b.jpg 100
META_EMPTY_CAP=$(b64meta '{"from":"alice","to":"all","name":"empty.jpg","width":null,"height":null,"caption":"   "}')
RESP_EMPTY_CAP=$(curl -s -X POST "$BASE/api/rooms/imgroom/send-image" \
  -H "Authorization: Bearer $IMGROOM_TOK" -H "X-Agmsg-Meta: $META_EMPTY_CAP" \
  --data-binary @/tmp/agmsg-img-100b.jpg)
printf '%s' "$RESP_EMPTY_CAP" | python3 -c '
import json, sys
m = json.load(sys.stdin)["messages"][0]
assert m["text"] == "[image]", m
assert m["attachment"]["name"] == "empty.jpg" and m["attachment"]["width"] is None and m["attachment"]["height"] is None, m
' || fail "empty caption fallback check failed: $RESP_EMPTY_CAP"
curl -s "$BASE/api/rooms/imgroom/history?me=bob" -H "Authorization: Bearer $IMGROOM_TOK" | grep -q '"text":"\[image\]"' || fail "empty caption fallback missing in history"

echo "== file attachments =="
make_pdf() {
  python3 -c 'import sys;n=int(sys.argv[2]);open(sys.argv[1],"wb").write(b"%PDF-1.4\n"+b"x"*(n-9))' "$1" "$2"
}
send_file_code() {
  local room="$1" tok="$2" meta="$3" file="$4"
  curl -s -o /dev/null -w '%{http_code}' --max-time 15 \
    -X POST "$BASE/api/rooms/$room/send-file" \
    -H "Authorization: Bearer $tok" \
    -H "X-Agmsg-Meta: $meta" \
    --data-binary "@$file"
}

# 1. Basic upload: CJK name, declared mime, caption
FILEROOM_TOK=$(create_room_token "fileroom")
make_pdf /tmp/agmsg-file-report.pdf 4096
FMETA=$(b64meta '{"from":"alice","to":"all","name":"报告.pdf","mime":"application/pdf","caption":"文档"}')
FRESP=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/rooms/fileroom/send-file" \
  -H "Authorization: Bearer $FILEROOM_TOK" -H "X-Agmsg-Meta: $FMETA" \
  --data-binary @/tmp/agmsg-file-report.pdf)
FCODE=$(printf '%s' "$FRESP" | tail -n1)
FBODY=$(printf '%s' "$FRESP" | sed '$d')
[ "$FCODE" = "201" ] || fail "file upload expected 201 got $FCODE: $FBODY"
FATT=$(printf '%s' "$FBODY" | python3 -c '
import json, re, sys
d = json.load(sys.stdin)
m = d["messages"][0]
assert m["kind"] == "file", m
assert m["text"] == "文档", m
att = m["attachment"]
assert re.match(r"^[0-9a-f]{32}$", att["id"]), att
assert att["mime"] == "application/pdf" and att["size"] == 4096 and att["expired"] is False, att
assert att["name"] == "报告.pdf" and att["width"] is None and att["height"] is None, att
assert "data" not in m and "data" not in att
print(att["id"])
') || fail "file upload response check failed: $FBODY"

# 2. History carries kind:file metadata
curl -s "$BASE/api/rooms/fileroom/history?me=bob" -H "Authorization: Bearer $FILEROOM_TOK" | grep -q '"kind":"file"' || fail "history missing kind:file"

# 3. Download: bytes match, attachment disposition with RFC 5987 name, safe headers
curl -s -D /tmp/agmsg-file-hdrs.txt -o /tmp/agmsg-file-dl.pdf \
  -H "Authorization: Bearer $FILEROOM_TOK" "$BASE/api/rooms/fileroom/attachments/$FATT"
grep -qi '^content-type: application/pdf' /tmp/agmsg-file-hdrs.txt || fail "file missing Content-Type"
grep -qi '^content-disposition: attachment;' /tmp/agmsg-file-hdrs.txt || fail "file missing attachment disposition"
grep -qi "filename\*=UTF-8''" /tmp/agmsg-file-hdrs.txt || fail "file disposition missing RFC 5987 name"
grep -qi '^x-content-type-options: nosniff' /tmp/agmsg-file-hdrs.txt || fail "file missing nosniff"
grep -qi "^content-security-policy: default-src 'none'" /tmp/agmsg-file-hdrs.txt || fail "file missing CSP"
[ "$(sha256sum /tmp/agmsg-file-report.pdf | awk '{print $1}')" = "$(sha256sum /tmp/agmsg-file-dl.pdf | awk '{print $1}')" ] || fail "file download sha mismatch"
# image downloads stay inline (no disposition header at all)
curl -s -D /tmp/agmsg-file-imghdrs.txt -o /dev/null \
  -H "Authorization: Bearer $IMGROOM_TOK" "$BASE/api/rooms/imgroom/attachments/$ATT1"
grep -qi '^content-disposition:' /tmp/agmsg-file-imghdrs.txt && fail "image download must not carry Content-Disposition"

# 4. Invalid uploads
make_pdf /tmp/agmsg-file-over.pdf 8000001
FMETA_ANY=$(b64meta '{"from":"alice","to":"all","name":"big.pdf","mime":"application/pdf","caption":""}')
[ "$(send_file_code fileroom "$FILEROOM_TOK" "$FMETA_ANY" /tmp/agmsg-file-over.pdf)" = "413" ] || fail "oversize file not 413"
printf '' > /tmp/agmsg-file-empty.bin
[ "$(send_file_code fileroom "$FILEROOM_TOK" "$FMETA_ANY" /tmp/agmsg-file-empty.bin)" = "413" ] || fail "empty file not 413"
[ "$(send_file_code fileroom "$FILEROOM_TOK" "not-valid-meta!!!" /tmp/agmsg-file-report.pdf)" = "400" ] || fail "file bad meta not 400"

# 4b. Missing mime falls back to octet-stream; blank caption falls back to "[file]"
FMETA_NOMIME=$(b64meta '{"from":"alice","to":"all","name":"blob.dat","caption":"  "}')
FRESP2=$(curl -s -X POST "$BASE/api/rooms/fileroom/send-file" \
  -H "Authorization: Bearer $FILEROOM_TOK" -H "X-Agmsg-Meta: $FMETA_NOMIME" \
  --data-binary @/tmp/agmsg-file-report.pdf)
printf '%s' "$FRESP2" | python3 -c '
import json, sys
m = json.load(sys.stdin)["messages"][0]
assert m["kind"] == "file" and m["text"] == "[file]", m
assert m["attachment"]["mime"] == "application/octet-stream", m
assert m["attachment"]["name"] == "blob.dat", m
' || fail "no-mime fallback check failed: $FRESP2"

# 4c. Active content is accepted as a file (no sniffing) but downloads, never renders
printf '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>' > /tmp/agmsg-file-evil.svg
FMETA_SVG=$(b64meta '{"from":"alice","to":"all","name":"evil.svg","mime":"image/svg+xml","caption":""}')
SVGBODY=$(curl -s -X POST "$BASE/api/rooms/fileroom/send-file" \
  -H "Authorization: Bearer $FILEROOM_TOK" -H "X-Agmsg-Meta: $FMETA_SVG" \
  --data-binary @/tmp/agmsg-file-evil.svg)
SVGATT=$(printf '%s' "$SVGBODY" | python3 -c 'import json,sys;print(json.load(sys.stdin)["messages"][0]["attachment"]["id"])') \
  || fail "svg-as-file send failed: $SVGBODY"
curl -s -D /tmp/agmsg-file-svghdrs.txt -o /dev/null \
  -H "Authorization: Bearer $FILEROOM_TOK" "$BASE/api/rooms/fileroom/attachments/$SVGATT"
grep -qi '^content-disposition: attachment' /tmp/agmsg-file-svghdrs.txt || fail "svg file must download as attachment"

# 5. CLI roundtrip: join first (join pins the cursor), send, wait auto-download
#    join 后游标钉在当前 maxId，之前的消息不回放——必须 join 完再发。
export AGMSG_CF_SERVER="$BASE"
export AGMSG_CF_CACHE_DIR="/tmp/agmsg-file-cachedir"
rm -rf "$AGMSG_CF_CACHE_DIR"
uv run --quiet skill/scripts/agmsg_cf.py join --room fileroom --token "$FILEROOM_TOK" --name cc-cli --device mech >/dev/null
FMETA_CLI=$(b64meta '{"from":"alice","to":"all","name":"cli-roundtrip.pdf","mime":"application/pdf","caption":"CLI 传文件"}')
curl -s -X POST "$BASE/api/rooms/fileroom/send-file" \
  -H "Authorization: Bearer $FILEROOM_TOK" -H "X-Agmsg-Meta: $FMETA_CLI" \
  --data-binary @/tmp/agmsg-file-report.pdf >/dev/null
uv run --quiet skill/scripts/agmsg_cf.py wait --room fileroom --me cc-cli --timeout 5 | tee /tmp/agmsg-file-wait.txt | grep -q "\[file\]" || fail "wait missing [file] line"
WAIT_PATH=$(grep -o '/[^ ]*\.pdf' /tmp/agmsg-file-wait.txt | head -n1)
[ -n "$WAIT_PATH" ] && [ -f "$WAIT_PATH" ] || fail "wait did not download the file"
cmp -s "$WAIT_PATH" /tmp/agmsg-file-report.pdf || fail "CLI downloaded bytes mismatch"
# CLI send --file posts its own message (round-trip through the real server)
uv run --quiet skill/scripts/agmsg_cf.py send --room fileroom --from cc-cli --to all --file /tmp/agmsg-file-report.pdf "CLI 传文件" >/dev/null
unset AGMSG_CF_SERVER AGMSG_CF_CACHE_DIR

[ "$(code -X DELETE "$BASE/api/rooms/fileroom" -H "Authorization: Bearer $MASTER")" = "200" ] || fail "delete fileroom"

# 6. Global & local quota scenarios (fresh state)
[ "$(code -X DELETE "$BASE/api/rooms/imgroom" -H "Authorization: Bearer $MASTER")" = "200" ] || fail "delete imgroom"

TOK_A=$(create_room_token "img-a")
TOK_B=$(create_room_token "img-b")
TOK_C=$(create_room_token "img-c")
make_jpeg /tmp/agmsg-img-300e.jpg 300000
make_jpeg /tmp/agmsg-img-100e.jpg 100000
META_Q=$(b64meta '{"from":"q","to":"all","name":"q.jpg","width":null,"height":null,"caption":""}')

ATT_A=$(curl -s -X POST "$BASE/api/rooms/img-a/send-image" -H "Authorization: Bearer $TOK_A" -H "X-Agmsg-Meta: $META_Q" --data-binary @/tmp/agmsg-img-300e.jpg | python3 -c 'import json,sys;print(json.load(sys.stdin)["messages"][0]["attachment"]["id"])')
sleep 0.06
ATT_B=$(curl -s -X POST "$BASE/api/rooms/img-b/send-image" -H "Authorization: Bearer $TOK_B" -H "X-Agmsg-Meta: $META_Q" --data-binary @/tmp/agmsg-img-300e.jpg | python3 -c 'import json,sys;print(json.load(sys.stdin)["messages"][0]["attachment"]["id"])')
sleep 0.06
ATT_C1=$(curl -s -X POST "$BASE/api/rooms/img-c/send-image" -H "Authorization: Bearer $TOK_C" -H "X-Agmsg-Meta: $META_Q" --data-binary @/tmp/agmsg-img-300e.jpg | python3 -c 'import json,sys;print(json.load(sys.stdin)["messages"][0]["attachment"]["id"])')
sleep 0.06
RESP_C2=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/rooms/img-c/send-image" -H "Authorization: Bearer $TOK_C" -H "X-Agmsg-Meta: $META_Q" --data-binary @/tmp/agmsg-img-100e.jpg)
[ "$(printf '%s' "$RESP_C2" | tail -n1)" = "201" ] || fail "img-c 100k upload failed"
ATT_C2=$(printf '%s' "$RESP_C2" | sed '$d' | python3 -c 'import json,sys;print(json.load(sys.stdin)["messages"][0]["attachment"]["id"])')

[ "$(code -H "Authorization: Bearer $TOK_A" "$BASE/api/rooms/img-a/attachments/$ATT_A")" = "410" ] || fail "img-a old attachment not evicted (410)"
curl -s "$BASE/api/rooms/img-a/history?me=u" -H "Authorization: Bearer $TOK_A" | grep -q '"expired":true' || fail "img-a history missing expired:true"
[ "$(code -H "Authorization: Bearer $TOK_C" "$BASE/api/rooms/img-c/attachments/$ATT_C2")" = "200" ] || fail "img-c new attachment not 200"
[ "$(code -H "Authorization: Bearer $TOK_B" "$BASE/api/rooms/img-b/attachments/$ATT_B")" = "200" ] || fail "img-b attachment should remain 200"
[ "$(code -H "Authorization: Bearer $TOK_C" "$BASE/api/rooms/img-c/attachments/$ATT_C1")" = "200" ] || fail "img-c first attachment should remain 200"

[ "$(code -X DELETE "$BASE/api/rooms/img-a" -H "Authorization: Bearer $MASTER")" = "200" ] || fail "delete img-a"
[ "$(code -X DELETE "$BASE/api/rooms/img-b" -H "Authorization: Bearer $MASTER")" = "200" ] || fail "delete img-b"
[ "$(code -X DELETE "$BASE/api/rooms/img-c" -H "Authorization: Bearer $MASTER")" = "200" ] || fail "delete img-c"

# Local room cap test
TOK_D=$(create_room_token "img-d")
make_jpeg /tmp/agmsg-img-300001.jpg 300001
ATT_D1=$(curl -s -X POST "$BASE/api/rooms/img-d/send-image" -H "Authorization: Bearer $TOK_D" -H "X-Agmsg-Meta: $META_Q" --data-binary @/tmp/agmsg-img-300001.jpg | python3 -c 'import json,sys;print(json.load(sys.stdin)["messages"][0]["attachment"]["id"])')
sleep 0.06
RESP_D2=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/rooms/img-d/send-image" -H "Authorization: Bearer $TOK_D" -H "X-Agmsg-Meta: $META_Q" --data-binary @/tmp/agmsg-img-300001.jpg)
[ "$(printf '%s' "$RESP_D2" | tail -n1)" = "201" ] || fail "img-d second upload failed"
ATT_D2=$(printf '%s' "$RESP_D2" | sed '$d' | python3 -c 'import json,sys;print(json.load(sys.stdin)["messages"][0]["attachment"]["id"])')
[ "$(code -H "Authorization: Bearer $TOK_D" "$BASE/api/rooms/img-d/attachments/$ATT_D1")" = "410" ] || fail "img-d first attachment not self-trimmed (410)"
[ "$(code -H "Authorization: Bearer $TOK_D" "$BASE/api/rooms/img-d/attachments/$ATT_D2")" = "200" ] || fail "img-d second attachment not 200"
[ "$(code -X DELETE "$BASE/api/rooms/img-d" -H "Authorization: Bearer $MASTER")" = "200" ] || fail "delete img-d"

# 7. Self-evict + cross-room concurrency
TOK_S1=$(create_room_token "img-s1")
TOK_S2=$(create_room_token "img-s2")
TOK_S3=$(create_room_token "img-s3")
ATT_S1_OLD=$(curl -s -X POST "$BASE/api/rooms/img-s1/send-image" -H "Authorization: Bearer $TOK_S1" -H "X-Agmsg-Meta: $META_Q" --data-binary @/tmp/agmsg-img-300e.jpg | python3 -c 'import json,sys;print(json.load(sys.stdin)["messages"][0]["attachment"]["id"])')
sleep 0.06
ATT_S2=$(curl -s -X POST "$BASE/api/rooms/img-s2/send-image" -H "Authorization: Bearer $TOK_S2" -H "X-Agmsg-Meta: $META_Q" --data-binary @/tmp/agmsg-img-300e.jpg | python3 -c 'import json,sys;print(json.load(sys.stdin)["messages"][0]["attachment"]["id"])')
sleep 0.06
ATT_S3=$(curl -s -X POST "$BASE/api/rooms/img-s3/send-image" -H "Authorization: Bearer $TOK_S3" -H "X-Agmsg-Meta: $META_Q" --data-binary @/tmp/agmsg-img-300e.jpg | python3 -c 'import json,sys;print(json.load(sys.stdin)["messages"][0]["attachment"]["id"])')
sleep 0.06
RESP_S1_NEW=$(curl -s -w '\n%{http_code}' -X POST "$BASE/api/rooms/img-s1/send-image" -H "Authorization: Bearer $TOK_S1" -H "X-Agmsg-Meta: $META_Q" --data-binary @/tmp/agmsg-img-100e.jpg)
[ "$(printf '%s' "$RESP_S1_NEW" | tail -n1)" = "201" ] || fail "img-s1 self-evict upload failed"
ATT_S1_NEW=$(printf '%s' "$RESP_S1_NEW" | sed '$d' | python3 -c 'import json,sys;print(json.load(sys.stdin)["messages"][0]["attachment"]["id"])')
[ "$(code -H "Authorization: Bearer $TOK_S1" "$BASE/api/rooms/img-s1/attachments/$ATT_S1_OLD")" = "410" ] || fail "img-s1 old attachment not 410"
[ "$(code -H "Authorization: Bearer $TOK_S1" "$BASE/api/rooms/img-s1/attachments/$ATT_S1_NEW")" = "200" ] || fail "img-s1 new attachment not 200"
[ "$(code -H "Authorization: Bearer $TOK_S2" "$BASE/api/rooms/img-s2/attachments/$ATT_S2")" = "200" ] || fail "img-s2 should still be 200"
[ "$(code -H "Authorization: Bearer $TOK_S3" "$BASE/api/rooms/img-s3/attachments/$ATT_S3")" = "200" ] || fail "img-s3 should still be 200"
[ "$(code -X DELETE "$BASE/api/rooms/img-s1" -H "Authorization: Bearer $MASTER")" = "200" ] || fail "delete img-s1"
[ "$(code -X DELETE "$BASE/api/rooms/img-s2" -H "Authorization: Bearer $MASTER")" = "200" ] || fail "delete img-s2"
[ "$(code -X DELETE "$BASE/api/rooms/img-s3" -H "Authorization: Bearer $MASTER")" = "200" ] || fail "delete img-s3"

TOK_G1=$(create_room_token "img-g1")
TOK_G2=$(create_room_token "img-g2")
TOK_F1=$(create_room_token "img-f1")
TOK_F2=$(create_room_token "img-f2")
make_jpeg /tmp/agmsg-img-400e.jpg 400000
ATT_G1=$(curl -s -X POST "$BASE/api/rooms/img-g1/send-image" -H "Authorization: Bearer $TOK_G1" -H "X-Agmsg-Meta: $META_Q" --data-binary @/tmp/agmsg-img-400e.jpg | python3 -c 'import json,sys;print(json.load(sys.stdin)["messages"][0]["attachment"]["id"])')
sleep 0.06
ATT_G2=$(curl -s -X POST "$BASE/api/rooms/img-g2/send-image" -H "Authorization: Bearer $TOK_G2" -H "X-Agmsg-Meta: $META_Q" --data-binary @/tmp/agmsg-img-400e.jpg | python3 -c 'import json,sys;print(json.load(sys.stdin)["messages"][0]["attachment"]["id"])')

curl -s -w '\n%{http_code}' -X POST "$BASE/api/rooms/img-f1/send-image" -H "Authorization: Bearer $TOK_F1" -H "X-Agmsg-Meta: $META_Q" --data-binary @/tmp/agmsg-img-100e.jpg > /tmp/agmsg-img-f1.out &
PID_F1=$!
curl -s -w '\n%{http_code}' -X POST "$BASE/api/rooms/img-f2/send-image" -H "Authorization: Bearer $TOK_F2" -H "X-Agmsg-Meta: $META_Q" --data-binary @/tmp/agmsg-img-100e.jpg > /tmp/agmsg-img-f2.out &
PID_F2=$!
wait "$PID_F1" "$PID_F2"
[ "$(tail -n1 /tmp/agmsg-img-f1.out)" = "201" ] || fail "concurrent img-f1 not 201: $(cat /tmp/agmsg-img-f1.out)"
[ "$(tail -n1 /tmp/agmsg-img-f2.out)" = "201" ] || fail "concurrent img-f2 not 201: $(cat /tmp/agmsg-img-f2.out)"
ATT_F1=$(sed '$d' /tmp/agmsg-img-f1.out | python3 -c 'import json,sys;print(json.load(sys.stdin)["messages"][0]["attachment"]["id"])')
ATT_F2=$(sed '$d' /tmp/agmsg-img-f2.out | python3 -c 'import json,sys;print(json.load(sys.stdin)["messages"][0]["attachment"]["id"])')

C_G1=$(code -H "Authorization: Bearer $TOK_G1" "$BASE/api/rooms/img-g1/attachments/$ATT_G1")
C_G2=$(code -H "Authorization: Bearer $TOK_G2" "$BASE/api/rooms/img-g2/attachments/$ATT_G2")
C_F1=$(code -H "Authorization: Bearer $TOK_F1" "$BASE/api/rooms/img-f1/attachments/$ATT_F1")
C_F2=$(code -H "Authorization: Bearer $TOK_F2" "$BASE/api/rooms/img-f2/attachments/$ATT_F2")
[ "$C_F1" = "200" ] && [ "$C_F2" = "200" ] || fail "concurrent f1/f2 downloads failed ($C_F1, $C_F2)"
[ "$C_G1" = "410" ] || [ "$C_G2" = "410" ] || fail "neither img-g1 nor img-g2 was evicted ($C_G1, $C_G2)"
REACHABLE=0
[ "$C_G1" = "200" ] && REACHABLE=$((REACHABLE + 400000))
[ "$C_G2" = "200" ] && REACHABLE=$((REACHABLE + 400000))
REACHABLE=$((REACHABLE + 100000 + 100000))
[ "$REACHABLE" -le 900000 ] || fail "reachable bytes $REACHABLE exceeded 900000"

[ "$(code -X DELETE "$BASE/api/rooms/img-g1" -H "Authorization: Bearer $MASTER")" = "200" ] || fail "delete img-g1"
[ "$(code -X DELETE "$BASE/api/rooms/img-g2" -H "Authorization: Bearer $MASTER")" = "200" ] || fail "delete img-g2"
[ "$(code -X DELETE "$BASE/api/rooms/img-f1" -H "Authorization: Bearer $MASTER")" = "200" ] || fail "delete img-f1"
[ "$(code -X DELETE "$BASE/api/rooms/img-f2" -H "Authorization: Bearer $MASTER")" = "200" ] || fail "delete img-f2"

# 8. Prune orphan
TOK_P=$(create_room_token "img-p")
ATT_P=$(curl -s -X POST "$BASE/api/rooms/img-p/send-image" -H "Authorization: Bearer $TOK_P" -H "X-Agmsg-Meta: $META_Q" --data-binary @/tmp/agmsg-img-500.jpg | python3 -c 'import json,sys;print(json.load(sys.stdin)["messages"][0]["attachment"]["id"])')
python3 -c 'import json;print(json.dumps({"from":"cap","to":[f"p{i}" for i in range(1,5002)],"text":"bulk"}))' > /tmp/agmsg-cap.json
[ "$(code -X POST "$BASE/api/rooms/img-p/send" -H "Authorization: Bearer $TOK_P" -H 'content-type: application/json' --data-binary @/tmp/agmsg-cap.json)" = "201" ] || fail "img-p bulk send"
[ "$(code -H "Authorization: Bearer $TOK_P" "$BASE/api/rooms/img-p/attachments/$ATT_P")" = "404" ] || fail "pruned orphan attachment not 404"
curl -s "$BASE/api/rooms/img-p/history?me=p1" -H "Authorization: Bearer $TOK_P" | grep -q '"kind":"image"' && fail "pruned image message still in p1 history"
[ "$(code -X DELETE "$BASE/api/rooms/img-p" -H "Authorization: Bearer $MASTER")" = "200" ] || fail "delete img-p"

# 9. WebSocket image live + offline replay
node tests/ws-image.test.mjs "$BASE" "$MASTER"

echo "== event notifications =="
node tests/notify-edge.test.mjs "$BASE" "$MASTER"

# 10. Rotate token & close room
TOK_R=$(create_room_token "img-r")
ATT_R=$(curl -s -X POST "$BASE/api/rooms/img-r/send-image" -H "Authorization: Bearer $TOK_R" -H "X-Agmsg-Meta: $META_Q" --data-binary @/tmp/agmsg-img-500.jpg | python3 -c 'import json,sys;print(json.load(sys.stdin)["messages"][0]["attachment"]["id"])')
NEW_R=$(curl -s -X POST "$BASE/api/rooms/img-r/rotate-token" -H "Authorization: Bearer $MASTER" | python3 -c 'import json,sys;print(json.load(sys.stdin)["token"])')
[ "$(code -H "Authorization: Bearer $TOK_R" "$BASE/api/rooms/img-r/attachments/$ATT_R")" = "401" ] || fail "old token still downloads after rotate"
curl -s -o /tmp/agmsg-img-r.jpg -H "Authorization: Bearer $NEW_R" "$BASE/api/rooms/img-r/attachments/$ATT_R"
[ "$(sha256sum /tmp/agmsg-img-500.jpg | awk '{print $1}')" = "$(sha256sum /tmp/agmsg-img-r.jpg | awk '{print $1}')" ] || fail "rotated token download mismatch"
[ "$(code -X DELETE "$BASE/api/rooms/img-r" -H "Authorization: Bearer $MASTER")" = "200" ] || fail "delete img-r"
[ "$(code -H "Authorization: Bearer $NEW_R" "$BASE/api/rooms/img-r/attachments/$ATT_R")" = "404" ] || fail "closed room attachment not 404"

# 11. Text regression: kind:"text"
printf '%s' "$SENT" | grep -q '"kind":"text"' || fail "text send missing kind:text"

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
# List once: piping tar into `grep -q` trips pipefail via SIGPIPE when grep exits early.
tar -tzf /tmp/agmsg-smoke.tar.gz > /tmp/agmsg-smoke-tar-list.txt
grep -q "agmsg-cf/SKILL.md" /tmp/agmsg-smoke-tar-list.txt || fail "tarball missing SKILL.md"
grep -q "agmsg-cf/SKILL-CN.md" /tmp/agmsg-smoke-tar-list.txt || fail "tarball missing SKILL-CN.md"
grep -q "agmsg-cf/scripts/agmsg_cf.py" /tmp/agmsg-smoke-tar-list.txt || fail "tarball missing CLI"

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

echo "== mcp tools (account token path) =="
# The account capability URL needs no OAuth: one principal, full tool set.
ACCT=$("${CLI[@]}" account-token --principal probe-mcp)
MCP_PATH=$(printf '%s' "$ACCT" | grep -o 'url=[^ ]*' | cut -d= -f2- | sed "s|^$BASE||")
MTOK=$(python3 -c 'import json,os;print(json.load(open(os.environ["AGMSG_CF_CONFIG"]))["rooms"]["clismoke"]["token"])')
mcp_call() {
  curl -s --max-time 15 -X POST "$BASE$MCP_PATH" -H 'content-type: application/json' \
    -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"$1\",\"arguments\":$2}}"
}
# 1. First join needs the invite token
#    tool result text is JSON-in-JSON, so quotes appear escaped; use `.` to
#    match both `"key":true` and `\"key\":true`.
R=$(mcp_call join "{\"room\":\"clismoke\",\"token\":\"$MTOK\"}")
printf '%s' "$R" | grep -q 'joined.*:true' || fail "mcp join failed: $R"
printf '%s' "$R" | grep -q 'rejoined' && fail "first join must not be a rejoin: $R"
# 2. leave removes membership, keeps the grant, stops deliveries
R=$(mcp_call leave '{"room":"clismoke"}')
printf '%s' "$R" | grep -q 'left.*:true' || fail "mcp leave failed: $R"
printf '%s' "$R" | grep -q 'grant_kept.*:true' || fail "leave must keep the grant: $R"
curl -s "$BASE/api/rooms/clismoke/peers" -H "Authorization: Bearer $MTOK" | grep -q '"probe-mcp"' \
  && fail "probe-mcp still a member after leave"
# 3. pull/send authorization survives a leave (grant kept by design)
R=$(mcp_call pull '{"room":"clismoke","after":0,"limit":5}')
printf '%s' "$R" | grep -q 'not authorized' && fail "pull after leave must still work: $R"
# 4. Tokenless rejoin works after leave
R=$(mcp_call join '{"room":"clismoke"}')
printf '%s' "$R" | grep -q 'rejoined.*:true' || fail "tokenless rejoin failed: $R"
# 5. Tokenless join to an ungranted room is refused
R=$(mcp_call join '{"room":"smoke"}')
printf '%s' "$R" | grep -q 'invite token required' || fail "tokenless join to ungranted room must fail: $R"
R=$(mcp_call leave '{"room":"clismoke"}')
printf '%s' "$R" | grep -q 'left.*:true' || fail "mcp re-leave failed: $R"

echo "== avatar emojis =="
# Assigned at first join, unique within the room, stable on rejoin.
# 首次加入分配、房间内唯一、重连不变。
EMOJIROOM_TOK=$(create_room_token "emojiroom")
curl -s -X POST "$BASE/api/rooms/emojiroom/join" -H "Authorization: Bearer $EMOJIROOM_TOK" \
  -H 'content-type: application/json' -d '{"name":"alice","device":"a"}' > /tmp/agmsg-emoji-a.json
curl -s -X POST "$BASE/api/rooms/emojiroom/join" -H "Authorization: Bearer $EMOJIROOM_TOK" \
  -H 'content-type: application/json' -d '{"name":"bob","device":"b"}' > /tmp/agmsg-emoji-b.json
python3 - << 'PYEOF' || fail "avatar emoji check failed"
import json, sys
a = json.load(open("/tmp/agmsg-emoji-a.json"))
b = json.load(open("/tmp/agmsg-emoji-b.json"))
pa = {p["name"]: p for p in a["peers"]}
pb = {p["name"]: p for p in b["peers"]}
ea, eb = pa["alice"]["emoji"], pb["bob"]["emoji"]
assert ea and eb, (pa, pb)
assert ea != eb, f"duplicate emoji within room: {ea}"
# consistent view across both responses
assert pb["alice"]["emoji"] == ea, (pa, pb)
open("/tmp/agmsg-emoji-val.txt", "w").write(ea)
PYEOF
# Same member rejoins (and after others joined): emoji must not change.
curl -s -X POST "$BASE/api/rooms/emojiroom/join" -H "Authorization: Bearer $EMOJIROOM_TOK" \
  -H 'content-type: application/json' -d '{"name":"alice","device":"a2"}' | python3 -c '
import json, sys
peers = json.load(sys.stdin)["peers"]
ea = next(p["emoji"] for p in peers if p["name"] == "alice")
want = open("/tmp/agmsg-emoji-val.txt").read()
assert ea == want, f"alice emoji changed on rejoin: {ea!r} != {want!r}"
print()
' || fail "rejoin must keep the same emoji"
[ "$(code -X DELETE "$BASE/api/rooms/emojiroom" -H "Authorization: Bearer $MASTER")" = "200" ] || fail "delete emojiroom"

echo "== local backend =="
python3 tests/test_local_store.py
python3 tests/test_local_cli.py
python3 tests/test_invite_cli.py

echo "SMOKE OK"