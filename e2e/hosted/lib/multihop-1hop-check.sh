#!/bin/sh
# 責務: 段数 1 の実機確認（タスク 4.5）を、利用者のログインの前（pre）・後（post）・切断（disconnect）に分けて行い、項目ごとに PASS/FAIL を表示する。検証環境の上で実行する（多段 4.5）。
#
# 使い方（検証環境の上で実行する。LAN 役は事前に LAN_ROLE_DNS=10.220.0.1 で e2e/hosted/lib/lan-role.sh up を実行しておく）:
#   VGW_BASE=http://127.0.0.1:8080/api/v1 VGW_COOKIE_FILE=<運用者の Cookie を書いたファイル> sh e2e/hosted/lib/multihop-1hop-check.sh pre
#   VGW_BASE=http://127.0.0.1:8080/api/v1 VGW_COOKIE_FILE=<同> COUNTRY=jp CITY=tokyo sh e2e/hosted/lib/multihop-1hop-check.sh post
#   VGW_BASE=http://127.0.0.1:8080/api/v1 VGW_COOKIE_FILE=<同> sh e2e/hosted/lib/multihop-1hop-check.sh disconnect
#
# 環境変数:
#   VGW_BASE（API の基底 URL。既定 http://127.0.0.1:8080/api/v1）
#   VGW_COOKIE_FILE（運用者ログイン後の Cookie（vpngwgui_session=...）を 1 行で書いたファイル。API は全ての /v1 でこれを要求する。ファイルの中身は表示しない）
#   COUNTRY（国コード。既定 jp）、CITY（都市名の一部。空なら都市の接続を省く）、LAN_NS（LAN 役の名前空間。既定 vgwlan）
#   WAIT_S（接続・切断の完了を待つ秒数。既定 120）、VGW_WORK（記録の置き場。既定 $HOME/vgw-verify-4-5）
# 終了コード: 全項目が期待どおりなら 0。1 つでも外れた、または照会が失敗したら 1。
# 注意: pre で記録した既定経路を post と disconnect が比べる。post は利用者の VPN ログインが済んでから実行する。

set -u

MODE="${1:?使い方: multihop-1hop-check.sh pre|post|disconnect}"
VGW_BASE="${VGW_BASE:-http://127.0.0.1:8080/api/v1}"
VGW_COOKIE_FILE="${VGW_COOKIE_FILE:-}"
COUNTRY="${COUNTRY:-jp}"
CITY="${CITY:-}"
LAN_NS="${LAN_NS:-vgwlan}"
WAIT_S="${WAIT_S:-120}"
WORK="${VGW_WORK:-$HOME/vgw-verify-4-5}"
FAILS=0

mkdir -p "$WORK"

# Cookie は表示も記録もしない。ファイルが無ければ空のまま（API は 401 を返し、確認は失敗する）。
COOKIE_VAL=""
if [ -n "$VGW_COOKIE_FILE" ] && [ -r "$VGW_COOKIE_FILE" ]; then
  COOKIE_VAL=$(cat "$VGW_COOKIE_FILE")
fi

# 目的: 1 項目の結果を表示し、外れなら失敗数を増やす。引数: 項目名、終了コード（0 が期待どおり）。
check() {
  if [ "$2" -eq 0 ]; then
    printf 'PASS %s\n' "$1"
  else
    printf 'FAIL %s\n' "$1"
    FAILS=$((FAILS + 1))
  fi
}

# 目的: API を GET して本体を標準出力へ出す。HTTP エラー（401 など）は非 0。
api_get() { curl -fsS -m 30 -H "Cookie: $COOKIE_VAL" "$VGW_BASE$1"; }

# 目的: API へ JSON を PUT する。引数: パス、本体。失敗は非 0。
api_put() { curl -fsS -m 60 -X PUT -H "Cookie: $COOKIE_VAL" -H 'Content-Type: application/json' -d "$2" "$VGW_BASE$1"; }

# 目的: 接続状態が期待どおりになるまで待つ。引数: 期待する status（connected/disconnected）。
wait_status() {
  i=0
  while [ "$i" -lt "$WAIT_S" ]; do
    if api_get /connection 2>/dev/null | jq -e --arg s "$1" '.status == $s' >/dev/null 2>&1; then
      return 0
    fi
    sleep 1
    i=$((i + 1))
  done
  return 1
}

# 目的: LAN 役の名前空間があるか確かめる。無ければ「外へ通らない」の確認は意味が無いので、先に失敗させる。
lan_role_present() { ip netns list 2>/dev/null | awk '{print $1}' | grep -qx "$LAN_NS"; }

# 目的: LAN 役から外へ出た国コードを得る。通信が失敗したら非 0（パイプの後段の終了コードで隠さない）。
lan_country() {
  out=$(sudo ip netns exec "$LAN_NS" curl -fsS -m 30 https://ipinfo.io/country 2>/dev/null) || return 1
  printf '%s' "$out" | tr -d '[:space:]' | tr '[:lower:]' '[:upper:]'
}

# 目的: 既定経路の行を取り出す（比較用）。
default_route() { ip route show default | head -n 1; }

# 目的: 接続先の ID を国または都市の名前で探す。引数: 国コード、都市名（空可）。
find_location_id() {
  api_get /connection/locations | jq -r --arg c "$1" --arg city "$2" '
    [ .[] | select((.country | ascii_downcase) == ($c | ascii_downcase))
          | select($city == "" or ((.city // "") | ascii_downcase | contains($city | ascii_downcase))) ]
    | first | .id // empty'
}

# 目的: DNS 中継の問い合わせが、出口の段のトンネル（tun/vpn/wg）から出て、段の外側の網（eth0）へは出ないことを確かめる。
# 方法: 出口の段コンテナの網の名前空間で、LAN 役からの名前解決の前後に tcpdump で 53 番を取る。
# 失敗の方針: tcpdump や段コンテナが無ければ「未確認」として失敗にする（成功と見なさない）。
dns_exit_check() {
  cid=$(docker ps --filter label=vpngwgui.slot --filter ancestor=vpngwgui-runner-adguardvpn -q | head -n 1)
  [ -n "$cid" ] || return 1
  pid=$(docker inspect -f '{{.State.Pid}}' "$cid") || return 1
  tun=$(sudo nsenter -t "$pid" -n ip -br link | awk '$1 ~ /^(tun|vpn|wg)/ {sub(/@.*/, "", $1); print $1; exit}')
  [ -n "$tun" ] || return 1
  probe="vgw-probe-$(date +%s).example.com"
  # shellcheck disable=SC2024 # 保存先は実行ユーザーが書ける作業場所（sudo の外側でリダイレクトする）
  sudo nsenter -t "$pid" -n timeout 15 tcpdump -i "$tun" -nn -c 5 'port 53' >"$WORK/dns-tunnel.txt" 2>/dev/null &
  p1=$!
  # shellcheck disable=SC2024 # 保存先は実行ユーザーが書ける作業場所（sudo の外側でリダイレクトする）
  sudo nsenter -t "$pid" -n timeout 15 tcpdump -i eth0 -nn -c 5 'port 53' >"$WORK/dns-eth0.txt" 2>/dev/null &
  p2=$!
  sleep 3
  sudo ip netns exec "$LAN_NS" getent hosts "$probe" >/dev/null 2>&1
  wait "$p1" "$p2" 2>/dev/null
  t_n=$(grep -c ' IP ' "$WORK/dns-tunnel.txt" 2>/dev/null || echo 0)
  e_n=$(grep -c ' IP ' "$WORK/dns-eth0.txt" 2>/dev/null || echo 0)
  echo "INFO DNS の取得: トンネル($tun) $t_n 件、段の外側(eth0) $e_n 件"
  [ "$t_n" -gt 0 ] && [ "$e_n" -eq 0 ]
}

case "$MODE" in
pre)
  # ログイン前: 運用者の Cookie、未 VPN ログイン、未接続での接続拒否、既定経路の記録、LAN 役が未接続のとき外へ通らないこと
  api_get /operator/session >/dev/null 2>&1
  check "運用者のログイン（Cookie）が有効（GET /v1/operator/session）" $?

  api_get /session | jq -e '.loggedIn != true' >/dev/null 2>&1
  check "AdGuard VPN に未ログイン（GET /v1/session の loggedIn が true でない）" $?

  api_get /connection | jq -e '.status == "disconnected"' >/dev/null 2>&1
  check "接続していない状態（GET /v1/connection）" $?

  # 未接続の経路は段の計画を持たないため hops は空。未接続の通信は遮断（traffic: blocked）
  api_get /connection/chain | jq -e '.state == "disconnected" and .traffic == "blocked" and (.hops | length) == 0' >/dev/null 2>&1
  check "経路 API は未接続で遮断（GET /v1/connection/chain）" $?

  # 000 は API に届いていない（接続拒否ではない）ので、拒否の確認とは見なさない
  code=$(curl -s -o "$WORK/pre-connect-body.json" -w '%{http_code}' -m 60 -X PUT -H "Cookie: $COOKIE_VAL" \
    -H 'Content-Type: application/json' -d '{"connect":true}' "$VGW_BASE/connection")
  case "$code" in
    000|200) refused=1 ;;
    *) refused=0 ;;
  esac
  check "未ログインでは接続が始まらない（PUT /v1/connection の応答 $code）" "$refused"
  api_get /connection | jq -e '.status == "disconnected"' >/dev/null 2>&1
  check "拒否の後も接続していない" $?

  default_route > "$WORK/default-route-baseline.txt"
  if [ -s "$WORK/default-route-baseline.txt" ]; then
    check "既定経路を記録した（$WORK/default-route-baseline.txt）" 0
  else
    check "既定経路を記録した（$WORK/default-route-baseline.txt）" 1
  fi

  lan_role_present
  check "LAN 役（$LAN_NS）が作られている（lan-role.sh up）" $?
  if lan_country >/dev/null 2>&1; then
    check "未接続のとき LAN 役から外へは通らない" 1
  else
    check "未接続のとき LAN 役から外へは通らない" 0
  fi
  ;;

post)
  # ログイン後: 一覧、国・都市指定の接続、LAN 役の出口、DNS の出口、大きい通信、経路 API、動作検証、既定経路の不変
  api_get /session | jq -e '.loggedIn == true' >/dev/null 2>&1
  check "AdGuard VPN にログイン済み（GET /v1/session）" $?
  [ "$FAILS" -gt 0 ] && { echo "VPN のログインが済んでいないため、ここで止める"; exit 1; }

  n=$(api_get /connection/locations | jq 'length' 2>/dev/null || echo 0)
  [ "${n:-0}" -gt 0 ]
  check "一覧が取れる（件数 $n）" $?
  p=$(api_get /connection/locations | jq '[.[] | select(.pingMs != null)] | length' 2>/dev/null || echo 0)
  [ "${p:-0}" -gt 0 ]
  check "一覧に ping の値がある（件数 $p）" $?

  loc=$(find_location_id "$COUNTRY" "")
  [ -n "$loc" ]
  check "国 $COUNTRY の接続先が一覧にある（$loc）" $?
  api_put /connection "{\"connect\":true,\"locationId\":\"$loc\"}" >/dev/null 2>&1
  wait_status connected
  check "国指定で接続が完了する" $?

  if [ -n "$CITY" ]; then
    cloc=$(find_location_id "$COUNTRY" "$CITY")
    [ -n "$cloc" ]
    check "都市 $CITY の接続先がある（$cloc）" $?
    api_put /connection "{\"connect\":true,\"locationId\":\"$cloc\"}" >/dev/null 2>&1
    wait_status connected
    check "都市指定で接続が完了する" $?
  fi

  api_put /connection '{"connect":true}' >/dev/null 2>&1
  wait_status connected
  check "接続先を指定しない接続（自動）が完了する（locationId 省略）" $?
  api_put /connection "{\"connect\":true,\"locationId\":\"$loc\"}" >/dev/null 2>&1
  wait_status connected
  check "国指定の接続へ戻せる" $?

  api_get /connection/chain | jq -e '.state == "connected" and .traffic == "open" and (.hops | length) == 1 and .hops[0].state == "connected"' >/dev/null 2>&1
  check "経路 API が接続中・通信 open・段数 1（GET /v1/connection/chain）" $?
  mtu=$(api_get /connection/chain | jq -r '.mtu // empty')
  echo "INFO 経路の mtu: ${mtu:-未設定}"

  got=$(lan_country)
  [ "$got" = "$(echo "$COUNTRY" | tr '[:lower:]' '[:upper:]')" ]
  check "LAN 役の通信が出口の国から出る（観測 ${got:-なし}）" $?

  sudo ip netns exec "$LAN_NS" getent hosts example.com >/dev/null 2>&1
  check "LAN 役の名前解決が中継経由で通る（LAN_ROLE_DNS=10.220.0.1 で作ったこと）" $?
  dns_exit_check
  check "DNS 中継の問い合わせが出口のトンネルから出る（段の外側へは出ない）" $?

  bytes=$(sudo ip netns exec "$LAN_NS" curl -fsS -m 120 -o /dev/null -w '%{size_download}' 'https://speed.cloudflare.com/__down?bytes=10000000' 2>/dev/null || echo 0)
  [ "${bytes:-0}" -ge 10000000 ]
  check "10 MB 以上の取得が通る（取得 ${bytes} バイト）" $?

  api_get /connection | jq -e '.status == "connected"' >/dev/null 2>&1
  check "経路 API と接続状態が一致する（connected）" $?

  if [ -s "$WORK/default-route-baseline.txt" ]; then
    [ "$(default_route)" = "$(cat "$WORK/default-route-baseline.txt")" ]
    check "ホスト自身の既定経路が変わらない" $?
  else
    check "既定経路の記録がある（pre を先に実行したか）" 1
  fi

  vid=$(curl -fsS -m 30 -X POST -H "Cookie: $COOKIE_VAL" "$VGW_BASE/verifications" | jq -r '.id // empty')
  [ -n "$vid" ]
  check "動作検証を開始できる" $?
  st=""
  i=0
  while [ "$i" -lt 300 ] && [ -n "$vid" ]; do
    st=$(api_get "/verifications/$vid" | jq -r '.state' 2>/dev/null)
    [ "$st" = completed ] && break
    sleep 2
    i=$((i + 1))
  done
  bad=$(api_get "/verifications/$vid" | jq -r '[.checks[] | select(.status != "pass" and .status != "notApplicable") | "\(.id):\(.status)"] | join(", ")' 2>/dev/null)
  [ -z "$bad" ] && [ "$st" = completed ]
  check "動作検証が全項目合格（外れ: ${bad:-なし}、state=${st:-不明}）" $?
  ;;

disconnect)
  # 切断: 切断後に LAN 役の外への通信が止まり、既定経路が変わらないことを確かめる
  api_put /connection '{"connect":false}' >/dev/null 2>&1
  wait_status disconnected
  check "切断が完了する" $?
  api_get /connection/chain | jq -e '.state == "disconnected"' >/dev/null 2>&1
  check "経路 API が未接続（GET /v1/connection/chain）" $?
  lan_role_present
  check "LAN 役（$LAN_NS）が作られている（lan-role.sh up）" $?
  if lan_country >/dev/null 2>&1; then
    check "切断後は LAN 役から外へ通らない" 1
  else
    check "切断後は LAN 役から外へ通らない" 0
  fi
  if [ -s "$WORK/default-route-baseline.txt" ]; then
    [ "$(default_route)" = "$(cat "$WORK/default-route-baseline.txt")" ]
    check "切断後もホスト自身の既定経路が変わらない" $?
  fi
  ;;

*)
  echo "不明なモード: $MODE（pre|post|disconnect）" >&2
  exit 2
  ;;
esac

if [ "$FAILS" -gt 0 ]; then
  echo "結果: 外れ $FAILS 件"
  exit 1
fi
echo "結果: すべて期待どおり（$MODE）"
exit 0
