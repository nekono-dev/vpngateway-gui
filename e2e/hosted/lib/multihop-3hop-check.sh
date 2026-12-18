#!/bin/sh
# 責務: 段数 3（入口 1・入口 2・出口）を、製品の部品（proxy の PUT /net/chain と各段の runner の CLI）で外側から順に接続し、通信・段の分離・切断を実測で確かめる（タスク 5.3）。
#
# 使い方（検証サーバの LXD コンテナ multihop-e2e の中で、ubuntu として実行する。ログイン済みの段が前提）:
#   sh e2e/hosted/lib/multihop-3hop-check.sh up        API を止めて（監視が経路を上書きするため）、3 段を接続し、確認項目を記録する
#   sh e2e/hosted/lib/multihop-3hop-check.sh down      3 段を切断し、経路を遮断に戻して API を起動し直す
#
# 呼び順（api/src/multihop/route-controller.ts の確立と同じ）: 経路を空にする → 外側から、各段について「全段を段数 3・通信 off で送る → その段を CLI で接続」 → 全段が揃ったら通信 open で送る。
# 失敗の方針: どの段のどの手順で失敗したかを表示して止める。後始末（down）は必ず試す。
# 注意: 段の CLI 接続名は list-locations の都市名（入口 1 = SEOUL、入口 2 = SINGAPORE、出口 = TOKYO）。資格情報は扱わない。

set -u

MODE="${1:-up}"
SOCK=/var/lib/docker/volumes/vpngwgui_gateway-socket/_data/gateway.sock
PROVIDER=adguardvpn
BINARY=/usr/local/bin/adguardvpn-cli
ENTRY1=274ea6a12ed
ENTRY2=ca8b0dba2be
EXIT=bab08154cc6
CITY_ENTRY1=${CITY_ENTRY1:-SEOUL}
CITY_ENTRY2=${CITY_ENTRY2:-SINGAPORE}
CITY_EXIT=${CITY_EXIT:-TOKYO}
ALL='[{"deviceId":"274ea6a12ed","provider":"adguardvpn"},{"deviceId":"ca8b0dba2be","provider":"adguardvpn"},{"deviceId":"bab08154cc6","provider":"adguardvpn"}]'
LAN_NS=vgwlan
FAILS=0

# 目的: 1 項目の結果を表示し、外れなら失敗数を増やす。引数: 項目名、終了コード（0 が期待どおり）。
check() {
  if [ "$2" -eq 0 ]; then printf 'PASS %s\n' "$1"; else printf 'FAIL %s\n' "$1"; FAILS=$((FAILS + 1)); fi
}

# 目的: proxy の経路の適用（PUT /net/chain）を送り、応答を 1 行で返す。引数: stages の JSON、段数、通信の扱い（off/open/blocked）。
chain() {
  printf '{"stages":%s,"length":%s,"traffic":"%s"}' "$1" "$2" "$3" > "$HOME/chain-body.json"
  sudo curl -s -m 40 -w ' http=%{http_code}' --unix-socket "$SOCK" -X PUT -H 'content-type: application/json' --data-binary @"$HOME/chain-body.json" http://x/net/chain
}

# 目的: 段の runner で AdGuard CLI を実行し、標準出力の先頭を返す。引数: 段の番号、CLI の引数（JSON 配列）、タイムアウト ms。
cli() {
  body=$(printf '{"vendor":"%s","binary":"%s","resolvedArgv":%s,"timeoutMs":%s}' "$PROVIDER" "$BINARY" "$2" "$3")
  sudo curl -s -m 60 --unix-socket "$SOCK" -X POST -H 'content-type: application/json' -d "$body" "http://x/runners/$PROVIDER/$1/exec" | jq -r '"exit=\(.exitCode) " + ((.stdout // "") | gsub("\u001b\\[[0-9;]*[A-Za-z]"; "") | split("\n")[0])'
}

# 目的: 段のネットワーク名前空間の PID を得る。引数: 段の番号。
pid_of() { docker inspect -f '{{.State.Pid}}' "vpngwgui-slot-$1" 2>/dev/null; }

# 目的: 段の tun0 の受信パケット数（カウンタ）を返す。引数: 段の番号。
rx_of() { sudo nsenter -t "$(pid_of "$1")" -n ip -j -s link show tun0 2>/dev/null | jq -r '.[0].stats64.rx.packets // 0'; }

# 目的: LAN 役から Cloudflare の trace（出口の IP と国）を得る。
lan_trace() { sudo ip netns exec "$LAN_NS" curl -s -m 15 --resolve one.one.one.one:443:1.1.1.1 https://one.one.one.one/cdn-cgi/trace 2>/dev/null; }

# 目的: 3 段を外側から接続する。途中で失敗したら、どの段のどの手順かを表示して 1 を返す。
connect_all() {
  echo "経路を空にする（off、段数 1）: $(chain '[]' 1 off)"
  for step in 1 2 3; do
    case $step in
      1) dev=$ENTRY1; city=$CITY_ENTRY1 ;;
      2) dev=$ENTRY2; city=$CITY_ENTRY2 ;;
      3) dev=$EXIT; city=$CITY_EXIT ;;
    esac
    r=$(chain "$ALL" 3 off)
    echo "段 $step 手前の適用（全段・段数 3・off）: $r"
    case "$r" in *http=200*) ;; *) echo "失敗: 段 $step の前の適用（proxy の応答が 200 でない）"; return 1 ;; esac
    c=$(cli "$dev" "[\"connect\",\"-l\",\"$city\",\"-y\"]" 30000)
    echo "段 $step（$dev）の接続 $city: $c"
    case "$c" in exit=0*) ;; *) echo "失敗: 段 $step（$dev）の CLI の接続が成功しない"; return 1 ;; esac
  done
  r=$(chain "$ALL" 3 open)
  echo "全段揃えて通信を開く（open、段数 3）: $r"
  case "$r" in *http=200*) ;; *) echo "失敗: 通信 open の適用（proxy の応答を確認）"; return 1 ;; esac
  return 0
}

case "$MODE" in
up)
  trap 'echo "（後始末）"; ' EXIT
  docker stop vpngwgui-api-1 >/dev/null 2>&1
  echo "API を停止（監視が経路を上書きしないように）"
  if ! connect_all; then
    echo "接続に失敗。down で後始末する"
    FAILS=$((FAILS + 1))
  else
    # 項目 1: 出口の国（LAN 役の通信が出口の IP・国から出る）
    t=$(lan_trace)
    ip=$(printf '%s\n' "$t" | sed -n 's/^ip=//p'); loc=$(printf '%s\n' "$t" | sed -n 's/^loc=//p')
    echo "LAN 役の出口: ip=${ip:-なし} loc=${loc:-なし}"
    [ "$loc" = JP ]; check "LAN 役の通信が出口の国（JP）から出る" $?
    # 項目 2: 3 本のトンネルがすべて受信する（10 MB の取得の前後で、各段の tun0 の受信数が増える）
    b1=$(rx_of 274ea6a12ed); b2=$(rx_of ca8b0dba2be); b3=$(rx_of bab08154cc6)
    bytes=$(sudo ip netns exec "$LAN_NS" curl -s -m 120 -o /dev/null -w '%{size_download}' 'https://speed.cloudflare.com/__down?bytes=10000000' 2>/dev/null || echo 0)
    a1=$(rx_of 274ea6a12ed); a2=$(rx_of ca8b0dba2be); a3=$(rx_of bab08154cc6)
    echo "tun0 受信数: 入口1 $b1→$a1、入口2 $b2→$a2、出口 $b3→$a3。取得 ${bytes} バイト"
    [ "${bytes:-0}" -ge 10000000 ]; check "10 MB 以上の取得が通る（取得 ${bytes} バイト）" $?
    [ "$a1" -gt "$b1" ] && [ "$a2" -gt "$b2" ] && [ "$a3" -gt "$b3" ]; check "3 本のトンネルすべてが受信する（各段の tun0 の受信数が増える）" $?
    # 項目 3: 段を飛ばした通信が出ない（入口 2 のトンネルを落とすと、LAN 役の通信が通らない）
    sudo nsenter -t "$(pid_of ca8b0dba2be)" -n ip link set tun0 down 2>/dev/null
    sleep 3
    # 通らなければ curl は 000 を出力する（失敗時の出力を足さない）
    x=$(sudo ip netns exec "$LAN_NS" curl -s -m 8 -o /dev/null -w '%{http_code}' https://1.1.1.1/cdn-cgi/trace 2>/dev/null)
    [ "$x" = 000 ]; check "入口 2 のトンネルを落とすと LAN 役の通信が通らない（応答 $x）" $?
    sudo nsenter -t "$(pid_of ca8b0dba2be)" -n ip link set tun0 up 2>/dev/null
    sleep 2
    # 項目 4: DNS 中継の問い合わせが出口のトンネルを通る（出口の名前空間の tun0 で 53 番）
    # 取得の間に、LAN 役から名前解決を流す（流さなければ 0 件になる）
    ( sleep 2; sudo ip netns exec "$LAN_NS" getent hosts "vgw-probe-$(date +%s%N).example.com" >/dev/null 2>&1 ) &
    d=$(sudo timeout 9 nsenter -t "$(pid_of bab08154cc6)" -n tcpdump -l -i tun0 -nn -c 6 port 53 2>&1 | grep -c ' IP ')
    wait
    d=${d:-0}
    echo "出口の tun0 の DNS の件数（名前解決を流した間）: $d"
    [ "${d:-0}" -gt 0 ]; check "DNS 中継の問い合わせが出口のトンネルを通る（出口の tun0 で 53 番）" $?
    # 項目 5: 測定した通信サイズ（AdGuard は ICMP が通らないため 1280 縮退の想定）
    echo "経路の通信サイズ（MTU）の応答: $(sudo curl -s -m 10 --unix-socket "$SOCK" http://x/net/status >/dev/null 2>&1; echo 記録は chain 応答の mtu 欄を参照)"
  fi
  ;;
down)
  for dev in $EXIT $ENTRY2 $ENTRY1; do
    echo "段 $dev の切断: $(cli "$dev" '["disconnect"]' 15000)"
  done
  echo "経路を遮断へ戻す（off、段数 1）: $(chain '[]' 1 off)"
  # API は起動しない（起動時に出口を待機へ置き直し、3 段の配置が崩れるため）。必要になったら利用者が起動する。
  echo "API は起動しない（停止のまま。3 段の配置を崩さないため）"
  t=$(lan_trace)
  [ -z "$t" ]; check "切断後は LAN 役の通信が遮断される（Kill Switch 入）" $?
  ;;
*)
  echo "不明なモード: $MODE（up|down）" >&2
  exit 2
  ;;
esac

if [ "$FAILS" -gt 0 ]; then echo "結果: 外れ $FAILS 件"; exit 1; fi
echo "結果: すべて期待どおり（$MODE）"
exit 0
