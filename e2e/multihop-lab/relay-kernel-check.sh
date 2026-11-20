#!/bin/sh
# 責務: network namespace 上で段ごとの多段転送、NAT、fail-closed、dropHop を検査する。

set -u

if [ "$(id -u)" -ne 0 ]; then
  echo "FAIL: relay-kernel-check.sh must run as root" >&2
  exit 2
fi

ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
IP=${IP:-ip}
NFT=${NFT:-nft}
NODE=${NODE:-node}
BASE=${TMPDIR:-/tmp}/multihop-kernel-$$
PREFIX=mhk$$
N=0
FAILURES=0
SERVER_PID=

cleanup() {
  if [ -n "$SERVER_PID" ]; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
    SERVER_PID=
  fi
  for ns in "${PREFIX}c" "${PREFIX}g" "${PREFIX}x"; do "$IP" netns del "$ns" 2>/dev/null || true; done
  index=1
  while [ "$index" -le "$N" ]; do "$IP" netns del "${PREFIX}s$index" 2>/dev/null || true; index=$((index + 1)); done
  rm -rf "$BASE"
}
trap cleanup 0 HUP INT TERM

passfail() {
  if [ "$2" -eq 0 ]; then printf 'PASS: %s\n' "$1"; else printf 'FAIL: %s\n' "$1"; FAILURES=$((FAILURES + 1)); fi
}

diagnose() {
  ns=$1
  printf '\n--- diagnostics: %s ---\n' "$ns" >&2
  "$IP" netns exec "$ns" "$IP" route show >&2 || true
  "$IP" netns exec "$ns" "$NFT" list ruleset >&2 || true
  "$IP" netns exec "$ns" "$IP" -s link show >&2 || true
}

run_commands() {
  ns=$1 file=$2 prop=$3
  "$NODE" -e 'const x=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));for(const c of x[process.argv[2]])console.log(JSON.stringify(c.split(" ")))' "$file" "$prop" >"$BASE/argv"
  while IFS= read -r encoded; do
    [ -n "$encoded" ] || continue
    # JSON の配列要素を位置引数へ復元し、eval を使わず ip に渡す。
    # shellcheck disable=SC2046
    set -- $("$NODE" -e 'for(const a of JSON.parse(process.argv[1]))console.log(a)' "$encoded")
    [ "$#" -gt 0 ] || continue
    [ "$1" = ip ] && shift
    "$IP" netns exec "$ns" "$IP" "$@" || return 1
  done <"$BASE/argv"
}

apply_rules() {
  ns=$1 name=$2
  "$IP" netns exec "$ns" "$NFT" -f "$BASE/rules/$name.nft"
}

make_ns() {
  "$IP" netns add "$1" && "$IP" -n "$1" link set lo up && "$IP" netns exec "$1" sysctl -qw net.ipv4.ip_forward=1
}

link_pair() {
  left=$1 lif=$2 right=$3 rif=$4 lip=$5 rip=$6
  "$IP" link add "$lif" type veth peer name "$rif" || return 1
  "$IP" link set "$lif" netns "$left" || return 1
  "$IP" link set "$rif" netns "$right" || return 1
  "$IP" -n "$left" addr add "$lip" dev "$lif" && "$IP" -n "$right" addr add "$rip" dev "$rif" || return 1
  "$IP" -n "$left" link set "$lif" up && "$IP" -n "$right" link set "$rif" up
}

check() {
  N=$1
  cleanup
  mkdir -p "$BASE"
  RULE_DIR=$BASE/rules
  if [ -n "${RULES_BASE:-}" ]; then
    [ -d "$RULES_BASE/$N" ] || { echo "FAIL: missing $RULES_BASE/$N" >&2; return 2; }
    cp -R "$RULES_BASE/$N" "$RULE_DIR" || return 2
  else
    [ -x "$ROOT/node_modules/.bin/tsx" ] || { echo "FAIL: root tsx binary is unavailable" >&2; return 2; }
    "$ROOT/node_modules/.bin/tsx" "$ROOT/e2e/multihop-lab/emit-rules.ts" "$N" "$RULE_DIR" || return 2
  fi
  C=${PREFIX}c; G=${PREFIX}g; X=${PREFIX}x
  make_ns "$C" && make_ns "$G" && make_ns "$X" || return 2
  index=1; while [ "$index" -le "$N" ]; do make_ns "${PREFIX}s$index" || return 2; index=$((index + 1)); done
  link_pair "$C" c0 "$G" lan0 10.60.0.2/24 10.60.0.1/24 || return 2
  link_pair "$G" exit0 "${PREFIX}s1" lan0 10.70.0.1/24 10.70.0.2/24 || return 2
  "$IP" -n "$C" route add default via 10.60.0.1 || return 2
  index=1
  while [ "$index" -le "$N" ]; do
    stage=${PREFIX}s$index
    if [ "$index" -eq "$N" ]; then
      link_pair "$stage" "tun$index" "$X" srv0 10.90.0.1/24 10.90.0.2/24 || return 2
    else
      next=$((index + 1)); link_pair "$stage" "tun$index" "${PREFIX}s$next" br0 "10.71.$index.1/24" "10.71.$index.2/24" || return 2
    fi
    index=$((index + 1))
  done
  "$IP" -n "$X" route add 10.60.0.0/24 via 10.90.0.1 || return 2
  # トンネル宛先の ARP を受け側 veth が代理応答する。
  index=1
  while [ "$index" -le "$N" ]; do
    if [ "$index" -eq "$N" ]; then peer=$X; peerif=srv0; else next=$((index + 1)); peer=${PREFIX}s$next; peerif=br0; fi
    "$IP" netns exec "$peer" sysctl -qw "net.ipv4.conf.$peerif.proxy_arp=1" || return 2
    index=$((index + 1))
  done
  apply_rules "$G" gateway || { diagnose "$G"; return 2; }
  run_commands "$G" "$RULE_DIR/gateway.json" ipCommands || { diagnose "$G"; return 2; }
  apply_rules "${PREFIX}s1" exit || { diagnose "${PREFIX}s1"; return 2; }
  "$IP" netns exec "${PREFIX}s1" "$IP" route replace 10.60.0.0/24 via 10.70.0.1 dev lan0 || return 2
  "$IP" netns exec "${PREFIX}s1" "$IP" route replace default dev tun1 || return 2
  index=2
  while [ "$index" -le "$N" ]; do
    stage=${PREFIX}s$index
    run_commands "$stage" "$RULE_DIR/relay-$index.json" teardownCommands || true
    apply_rules "$stage" "relay-$index" || { diagnose "$stage"; return 2; }
    run_commands "$stage" "$RULE_DIR/relay-$index.json" ipCommands || { diagnose "$stage"; return 2; }
    index=$((index + 1))
  done
  "$IP" netns exec "$X" python3 -c 'from http.server import BaseHTTPRequestHandler,HTTPServer; import json
class H(BaseHTTPRequestHandler):
 def do_GET(self):
  b=json.dumps({"source":self.client_address[0]}).encode(); self.send_response(200); self.send_header("Content-Length",str(len(b))); self.end_headers(); self.wfile.write(b)
HTTPServer(("10.90.0.2",18080),H).serve_forever()' >"$BASE/http.log" 2>&1 &
  SERVER_PID=$!
  sleep 1
  "$IP" netns exec "$C" python3 -c 'import urllib.request; print(urllib.request.urlopen("http://10.90.0.2:18080/",timeout=3).read().decode())' >"$BASE/response" 2>"$BASE/request.err"
  result=$?; passfail "N=$N client reaches external HTTP" "$result"
  if [ "$result" -eq 0 ] && grep -q '10.90.0.1' "$BASE/response"; then result=0; else result=1; cat "$BASE/request.err" >&2 2>/dev/null || true; fi
  passfail "N=$N external sees outermost NAT address 10.90.0.1" "$result"
  index=1
  while [ "$index" -le "$N" ]; do
    tx=$("$IP" -s -n "${PREFIX}s$index" link show dev "tun$index" | awk '/TX:/ {getline; print $1; exit}')
    [ "${tx:-0}" -gt 0 ] 2>/dev/null; result=$?; passfail "N=$N stage $index tunnel TX increased" "$result"
    [ "$result" -eq 0 ] || diagnose "${PREFIX}s$index"
    index=$((index + 1))
  done
  "$IP" -n "${PREFIX}s1" link set tun1 down || return 2
  if "$IP" netns exec "$C" python3 -c 'import urllib.request; urllib.request.urlopen("http://10.90.0.2:18080/",timeout=2)' >/dev/null 2>&1; then result=1; else result=0; fi
  passfail "N=$N exit tunnel down blocks traffic" "$result"; [ "$result" -eq 0 ] || diagnose "${PREFIX}s1"
  "$IP" -n "${PREFIX}s1" link set tun1 up || return 2
  "$IP" netns exec "$G" "$NFT" delete table inet vpngw_multihop 2>/dev/null || true
  apply_rules "$G" gateway-blocked || { diagnose "$G"; return 2; }
  if "$IP" netns exec "$C" python3 -c 'import urllib.request; urllib.request.urlopen("http://10.90.0.2:18080/",timeout=2)' >/dev/null 2>&1; then result=1; else result=0; fi
  passfail "N=$N blocked gateway blocks traffic" "$result"; [ "$result" -eq 0 ] || diagnose "$G"
  printf 'SKIP: N=%s dropHop（実カーネル検証は共有 bridge を使う 8.1 で実施）\n' "$N"
  cleanup
  return 0
}

for tool in "$IP" "$NFT" "$NODE" python3; do command -v "$tool" >/dev/null 2>&1 || { echo "FAIL: required command not found: $tool" >&2; exit 2; }; done
if [ "$#" -gt 1 ]; then echo "usage: relay-kernel-check.sh [1|2|3]" >&2; exit 2; fi
if [ "$#" -eq 1 ]; then case "$1" in 1|2|3) counts=$1 ;; *) echo "N must be 1, 2, or 3" >&2; exit 2 ;; esac; else counts="1 2 3"; fi
for count in $counts; do check "$count" || exit $?; done
[ "$FAILURES" -eq 0 ] || { printf 'FAIL: %s checks failed\n' "$FAILURES"; exit 1; }
echo "PASS: all requested namespace checks completed"
