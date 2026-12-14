#!/bin/sh
# 責務: VPN なしの root の Linux で段数 3 の網を名前空間で組み、新しい段の規則とホストの規則（chain-rules.ts の生成結果）で、中継の成立、トンネル不在の不通、段を飛ばした通信の不通を実カーネルで検査する。
#
# 使い方: sudo sh e2e/multihop-lab/relay-kernel-check.sh
# 環境変数:
#   RULES_DIR       生成済みの規則の置き場所（省略時は emit-rules.ts で作る）
#   MHLAB_WORK      作業用ディレクトリ（省略時は .cc-sdd-bootstrap/tmp/mhlab52）
#   MHLAB_NEGATIVE  ネガティブコントロール。omit-stage2-relay は段 2 の中継の許可を規則から外す。
#                   open-stage1-forward は段 1 の転送の既定拒否を外す（段を飛ばす検査が失敗することを確かめる）
# 終了コード: 全項目合格 0、検査の失敗 1、準備（規則の生成・網の構築）の失敗 2。
#
# 注意: VPN のトンネルは実物ではなく、ipip の封筒で代用する。封筒の外側は既定の経路で次の段へ運ばれるため、段を飛ばせば届かない。
# ホストの LAN から出口の網への送信元の書き換え（NAT）は chain-rules.ts に無いため、この検査の中で手書きする。

# shellcheck disable=SC1091,SC2086
# （注: SC1091 は生成結果の topology.env を読むため。SC2086 は「ip 行を空白で分けて渡す」意図の単語分割のため）
set -u

if [ "$(id -u)" -ne 0 ]; then
  echo "FAIL: relay-kernel-check.sh must run as root" >&2
  exit 2
fi

ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
WORK=${MHLAB_WORK:-$ROOT/.cc-sdd-bootstrap/tmp/mhlab52}
PREFIX=mhlab52
NS_CLIENT=$PREFIX-client
NS_HOST=$PREFIX-host
NS_S1=$PREFIX-s1
NS_S2=$PREFIX-s2
NS_S3=$PREFIX-s3
NS_X=$PREFIX-x
NS_TGT=$PREFIX-tgt
ALL_NS="$NS_CLIENT $NS_HOST $NS_S1 $NS_S2 $NS_S3 $NS_X $NS_TGT"
PORT=19000
FAILURES=0

cleanup() {
  for ns in $ALL_NS; do ip netns del "$ns" 2>/dev/null || true; done
}
trap cleanup 0 HUP INT TERM
cleanup

for tool in ip nft python3; do
  command -v "$tool" >/dev/null 2>&1 || { echo "FAIL: required command not found: $tool" >&2; exit 2; }
done

rm -rf "$WORK"
mkdir -p "$WORK/rules"
if [ -n "${RULES_DIR:-}" ]; then
  cp -R "$RULES_DIR"/. "$WORK/rules/" || { echo "FAIL: cannot copy RULES_DIR" >&2; exit 2; }
else
  TSX=$ROOT/node_modules/.bin/tsx
  [ -x "$TSX" ] || { echo "FAIL: root tsx binary is unavailable" >&2; exit 2; }
  "$TSX" "$ROOT/e2e/multihop-lab/emit-rules.ts" "$WORK/rules" || { echo "FAIL: emit-rules.ts failed" >&2; exit 2; }
fi
for f in topology.env stage-1.nft stage-1.routes stage-2.nft stage-2.routes stage-3.nft stage-3.routes host.ip; do
  [ -f "$WORK/rules/$f" ] || { echo "FAIL: missing generated file: $f" >&2; exit 2; }
done

case "${MHLAB_NEGATIVE:-}" in
  "") ;;
  omit-stage2-relay) sed -i '/oifname "tun2" accept/d' "$WORK/rules/stage-2.nft" ;;
  open-stage1-forward) sed -i 's/policy drop/policy accept/' "$WORK/rules/stage-1.nft" ;;
  *) echo "FAIL: unknown MHLAB_NEGATIVE: ${MHLAB_NEGATIVE}" >&2; exit 2 ;;
esac

# topology.env（生成器が決めた網の番号）を読む。
. "$WORK/rules/topology.env"

# 網の構築（名前空間、ブリッジ、veth）。途中で失敗したら準備の失敗にする。
build_topology() {
  set -e
  for ns in $ALL_NS; do
    ip netns add "$ns"
    ip -n "$ns" link set lo up
    ip netns exec "$ns" sysctl -qw net.ipv4.ip_forward=1 net.ipv4.conf.all.rp_filter=0 net.ipv4.conf.default.rp_filter=0
  done

  # ホスト: 外の網と段の間の網（ブリッジ）。IP を持つのは外の網とホスト側の出口の網だけ。
  ip -n "$NS_HOST" link add vgw-out type bridge
  ip -n "$NS_HOST" link add vgw-l1 type bridge
  ip -n "$NS_HOST" link add vgw-l2 type bridge
  ip -n "$NS_HOST" addr add "$OUTER_HOST/16" dev vgw-out
  ip -n "$NS_HOST" addr add "$LINK2_HOST/28" dev vgw-l2
  for br in vgw-out vgw-l1 vgw-l2; do ip -n "$NS_HOST" link set "$br" up; done

  # 段 1 の外の網（eth0）と、段 1–2 の網（段 1 の eth1、段 2 の eth0）、段 2–3 の網（段 2 の eth1、段 3 の eth0）。
  ip -n "$NS_HOST" link add hs1o type veth peer name eth0 netns "$NS_S1"
  ip -n "$NS_HOST" link set hs1o master vgw-out
  ip -n "$NS_HOST" link add hl1a type veth peer name eth1 netns "$NS_S1"
  ip -n "$NS_HOST" link set hl1a master vgw-l1
  ip -n "$NS_HOST" link add hl1b type veth peer name eth0 netns "$NS_S2"
  ip -n "$NS_HOST" link set hl1b master vgw-l1
  ip -n "$NS_HOST" link add hl2a type veth peer name eth1 netns "$NS_S2"
  ip -n "$NS_HOST" link set hl2a master vgw-l2
  ip -n "$NS_HOST" link add hl2b type veth peer name eth0 netns "$NS_S3"
  ip -n "$NS_HOST" link set hl2b master vgw-l2
  for p in hs1o hl1a hl1b hl2a hl2b; do ip -n "$NS_HOST" link set "$p" up; done

  ip -n "$NS_S1" addr add "$OUTER_S1/16" dev eth0
  ip -n "$NS_S1" addr add "$LINK1_S1/28" dev eth1
  ip -n "$NS_S2" addr add "$LINK1_S2/28" dev eth0
  ip -n "$NS_S2" addr add "$LINK2_S2/28" dev eth1
  ip -n "$NS_S3" addr add "$LINK2_S3/28" dev eth0
  for ns in "$NS_S1" "$NS_S2" "$NS_S3"; do
    ip -n "$ns" link set eth0 up
    ip -n "$ns" link set eth1 up 2>/dev/null || true
  done

  # LAN 側（クライアント）と、ホストから外の接続先（X）への線。
  ip -n "$NS_HOST" link add lan0 type veth peer name c0 netns "$NS_CLIENT"
  ip -n "$NS_HOST" addr add "$LAN_HOST/24" dev lan0
  ip -n "$NS_HOST" link set lan0 up
  ip -n "$NS_CLIENT" addr add "$CLIENT/24" dev c0
  ip -n "$NS_CLIENT" link set c0 up
  ip -n "$NS_CLIENT" route add default via "$LAN_HOST"

  ip -n "$NS_HOST" link add hw type veth peer name xw netns "$NS_X"
  ip -n "$NS_HOST" addr add "$HOST_WAN/24" dev hw
  ip -n "$NS_HOST" link set hw up
  ip -n "$NS_X" addr add "$X_WAN/24" dev xw
  ip -n "$NS_X" addr add "$REMOTE_1/24" dev xw
  ip -n "$NS_X" addr add "$REMOTE_2/24" dev xw
  ip -n "$NS_X" addr add "$REMOTE_3/24" dev xw
  ip -n "$NS_X" link set xw up

  # X の先に、宛先（TARGET）の網を置く。
  ip -n "$NS_X" link add tx0 type veth peer name tg0 netns "$NS_TGT"
  ip -n "$NS_X" addr add "$X_TGT/24" dev tx0
  ip -n "$NS_X" link set tx0 up
  ip -n "$NS_TGT" addr add "$TARGET/24" dev tg0
  ip -n "$NS_TGT" link set tg0 up

  # X の封筒の受け口。段 k のトンネルの外側の宛先 REMOTE_k で受ける（送信元は問わない）。
  ip -n "$NS_X" link add x1 type ipip local "$REMOTE_1"
  ip -n "$NS_X" link add x2 type ipip local "$REMOTE_2"
  ip -n "$NS_X" link add x3 type ipip local "$REMOTE_3"
  for x in x1 x2 x3; do ip -n "$NS_X" link set "$x" up; done

  # 段のトンネル（ipip）。外側の送信元は段のネットワークの側のアドレス、宛先は X の受け口。
  ip -n "$NS_S1" link add tun1 type ipip local "$OUTER_S1" remote "$REMOTE_1"
  ip -n "$NS_S2" link add tun2 type ipip local "$LINK1_S2" remote "$REMOTE_2"
  ip -n "$NS_S3" link add tun3 type ipip local "$LINK2_S3" remote "$REMOTE_3"
  ip -n "$NS_S1" addr add "$TUNNEL_ADDR_1/32" dev tun1
  ip -n "$NS_S2" addr add "$TUNNEL_ADDR_2/32" dev tun2
  ip -n "$NS_S3" addr add "$TUNNEL_ADDR_3/32" dev tun3
  for pair in "$NS_S1 tun1" "$NS_S2 tun2" "$NS_S3 tun3"; do
    set -- $pair
    ip -n "$1" link set "$2" up
  done

  # ホストの LAN から出口の網への送信元の書き換え（chain-rules.ts に無いため、この検査で手書きする）。
  printf '%s\n' 'table ip mhlab52 {' '  chain post {' '    type nat hook postrouting priority 100 ;' '    oifname "vgw-l2" masquerade' '  }' '}' \
    | ip netns exec "$NS_HOST" nft -f -
}

# ip で始まる 1 行 1 コマンドの列を、名前空間で実行する（生成結果の経路表・ホストの規則）。
apply_lines() {
  _ns=$1
  _file=$2
  while IFS= read -r _line; do
    [ -n "$_line" ] || continue
    set -- $_line
    [ "$1" = ip ] && shift
    ip -n "$_ns" "$@"
  done <"$_file"
}

# 規則の適用。段の規則（nft）と経路表を入れ、続けて段のトンネルの既定の経路（VPN の役）を向ける。
apply_rules() {
  set -e
  ip netns exec "$NS_S1" nft -f "$WORK/rules/stage-1.nft"
  apply_lines "$NS_S1" "$WORK/rules/stage-1.routes"
  ip netns exec "$NS_S2" nft -f "$WORK/rules/stage-2.nft"
  apply_lines "$NS_S2" "$WORK/rules/stage-2.routes"
  ip netns exec "$NS_S3" nft -f "$WORK/rules/stage-3.nft"
  apply_lines "$NS_S3" "$WORK/rules/stage-3.routes"
  apply_lines "$NS_HOST" "$WORK/rules/host.ip"
  apply_vpn_roles
}

# VPN の役の経路。外側の宛先（REMOTE_k）だけは下の網へ、それ以外の既定の経路はトンネルへ向ける。
# トンネルを落とすと既定の経路は消えるため、落として戻した後はこの関数で入れ直す。
apply_vpn_roles() {
  ip -n "$NS_S1" route replace "$REMOTE_1/32" via "$OUTER_HOST" dev eth0
  ip -n "$NS_S1" route replace default dev tun1
  ip -n "$NS_S2" route replace "$REMOTE_2/32" via "$LINK1_S1" dev eth0
  ip -n "$NS_S2" route replace default dev tun2
  ip -n "$NS_S3" route replace "$REMOTE_3/32" via "$LINK2_S2" dev eth0
  ip -n "$NS_S3" route replace default dev tun3
}

# 1 回の送信。TARGET の受信側が見た送信元を出す（届かなければ空）。
LISTENER='import socket
s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM)
s.bind(("'"$TARGET"'",'"$PORT"'))
s.settimeout(3)
try:
    d,a=s.recvfrom(64)
    print(a[0])
except socket.timeout:
    pass'
SENDER='import socket
s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM)
for _ in range(3):
    try:
        s.sendto(b"probe",("'"$TARGET"'",'"$PORT"'))
    except OSError:
        pass'

probe() {
  rm -f "$WORK/probe.out"
  ip netns exec "$NS_TGT" python3 -I -c "$LISTENER" >"$WORK/probe.out" 2>"$WORK/probe.err" &
  _pid=$!
  sleep 1
  ip netns exec "$NS_CLIENT" python3 -I -c "$SENDER" 2>/dev/null || true
  wait "$_pid" || true
  cat "$WORK/probe.out"
}

# 段の TX のパケット数（送信した数）。
tx_packets() {
  ip -s -n "$1" link show dev "$2" | awk '/TX:/ {getline; print $2; exit}'
}

report() {
  if [ "$1" -eq 0 ]; then
    printf 'PASS: %s\n' "$2"
  else
    printf 'FAIL: %s\n' "$2"
    FAILURES=$((FAILURES + 1))
  fi
}

(build_topology) || { echo "FAIL: topology build failed" >&2; exit 2; }
(apply_rules) || { echo "FAIL: applying generated rules failed" >&2; exit 2; }

# 1. 中継の成立: クライアントの通信が 3 段を経て届き、受信側は段 3 のトンネルの送信元を見る。
seen=$(probe)
[ "$seen" = "$TUNNEL_ADDR_3" ]
report $? "中継: クライアントの通信が 3 段を経て届き、受信側は段 3 のトンネルの送信元（$TUNNEL_ADDR_3）を見る"

# 2. 中継の成立: 3 本のトンネルすべてが送信している。
[ "$(tx_packets "$NS_S1" tun1)" -gt 0 ] && [ "$(tx_packets "$NS_S2" tun2)" -gt 0 ] && [ "$(tx_packets "$NS_S3" tun3)" -gt 0 ]
report $? "中継: 段 1・段 2・段 3 のトンネルがすべて送信した"

# 3. トンネル不在: どの段のトンネルが落ちていても届かない（段 1・2・3 それぞれ）。
for pair in "$NS_S1 tun1" "$NS_S2 tun2" "$NS_S3 tun3"; do
  set -- $pair
  ip -n "$1" link set "$2" down
  seen=$(probe)
  ip -n "$1" link set "$2" up
  apply_vpn_roles
  [ -z "$seen" ]
  report $? "トンネル不在: $2 が落ちていると届かない"
done

# 3 の後の前提: トンネルを戻した後は中継が再び成立する（以後の「届かない」の検査が、経路の壊れで空振りしていないことの確認）。
seen=$(probe)
[ "$seen" = "$TUNNEL_ADDR_3" ]
report $? "前提: トンネルを戻した後、中継が再び成立する"

# 4. 段を飛ばす: 出口の既定の経路を段 2 へ直接向けても、出口の転送の規則が外へ出すのを拒む。
ip -n "$NS_S3" route replace default via "$LINK2_S2" dev eth0
seen=$(probe)
ip -n "$NS_S3" route replace default dev tun3
[ -z "$seen" ]
report $? "段を飛ばす: 出口が段 2 へ直接向いても届かない"

# 5. 段を飛ばす: 段 2 が、出口からの封筒を段 1 へ直接送っても、段 2 の転送の規則が拒む。
ip -n "$NS_S2" route replace "$REMOTE_3/32" via "$LINK1_S1" dev eth0
seen=$(probe)
ip -n "$NS_S2" route del "$REMOTE_3/32"
[ -z "$seen" ]
report $? "段を飛ばす: 段 2 がトンネルを通さず段 1 へ送っても届かない"

# 6. 段を飛ばす: 段 1 が、段 2 からの封筒を外の網へ直接出しても、段 1 の転送の規則が拒む。
ip -n "$NS_S1" route replace "$REMOTE_2/32" via "$OUTER_HOST" dev eth0
seen=$(probe)
ip -n "$NS_S1" route del "$REMOTE_2/32" via "$OUTER_HOST" dev eth0
[ -z "$seen" ]
report $? "段を飛ばす: 段 1 が段 2 の封筒を外の網へ直接出しても届かない"

# 6 の後の前提: 段を飛ばす検査で経路を戻した後も中継が成立する。
seen=$(probe)
[ "$seen" = "$TUNNEL_ADDR_3" ]
report $? "前提: 段を飛ばす検査の後も、中継が成立する"

if [ "$FAILURES" -eq 0 ]; then
  echo "PASS: all kernel checks passed"
  exit 0
fi
printf 'FAIL: %s checks failed\n' "$FAILURES"
exit 1
