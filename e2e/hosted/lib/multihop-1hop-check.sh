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
# 国の判定は Cloudflare の trace（loc=）を使う。IP は 1.1.1.1 に固定し、名前の検証（TLS）は通常どおり行う。
lan_trace() {
  sudo ip netns exec "$LAN_NS" curl -fsS -m 30 --resolve one.one.one.one:443:1.1.1.1 https://one.one.one.one/cdn-cgi/trace 2>/dev/null
}
lan_country() {
  out=$(lan_trace) || return 1
  printf '%s\n' "$out" | sed -n 's/^loc=//p' | tr -d '[:space:]'
}

# 目的: 既定経路の行を取り出す（比較用）。
default_route() { ip route show default | head -n 1; }

# 目的: 接続できる都市単位の接続先 ID を、国（と都市名）から探す。国単位の ID は接続できないため都市の一覧から選ぶ。引数: 国コード、都市名（空なら国の先頭）。
find_location_id() {
  api_get "/connection/locations/$1/cities" | jq -r --arg city "$2" '
    [ .[] | select($city == "" or ((.city // "") | ascii_downcase | contains($city | ascii_downcase))) ]
    | first | .id // empty'
}

# 目的: DNS 中継の問い合わせが、出口の段のトンネル（公開 DNS 1.1.1.1 への経路の出口）を通り、段から直接は出ないことを確かめる。
# 方法: 出口の段コンテナの網の名前空間で、LAN 役からの名前解決の前後に tcpdump で 53 番を取る（-l で行単位に書き出す）。
# 失敗の方針: tcpdump や段コンテナが無ければ「未確認」として失敗にする（成功と見なさない）。
# 目的: 段コンテナの網で、指定の IF の 53 番を取りながら、LAN 役の名前解決を 2 回流す。引数: IF、絞り込み、保存先、試す名前の接頭語。
# 注意: tcpdump は前景で時間制限付きに動かし、名前解決だけを部分シェルで流す（バックグラウンドの sudo は終了コードを失うため使わない）。
dns_capture() {
  (
    sleep 2
    sudo ip netns exec "$LAN_NS" getent hosts "$4-$(date +%s%N).example.com" >/dev/null 2>&1
    sleep 1
    sudo ip netns exec "$LAN_NS" getent hosts "b-$4-$(date +%s%N).example.com" >/dev/null 2>&1
  ) &
  lookup_pid=$!
  # shellcheck disable=SC2024 # 保存先は実行ユーザーが書ける作業場所（sudo の外側でリダイレクトする）
  # tcpdump の出力は、sudo の標準出力を通常のファイルへ直接向けると起動せず（終了コード 14）、取得もできない。
  # そのためパイプで tee に渡す。tcpdump は取得した行を標準エラーに出すので、両方をパイプに通す
  sudo nsenter -t "$pid" -n timeout 9 tcpdump -l -i "$1" -nn -c 10 "$2" 2>&1 | tee "$3" >/dev/null
  wait "$lookup_pid" 2>/dev/null
}

dns_exit_check() {
  cid=$(docker ps --filter label=vpngwgui.slot --filter ancestor=vpngwgui-runner-adguardvpn -q | head -n 1)
  [ -n "$cid" ] || return 1
  pid=$(docker inspect -f '{{.State.Pid}}' "$cid") || return 1
  # トンネルの名前は推測しない。段コンテナの中で公開の DNS（1.1.1.1）へ向かう経路の出口（dev）を、トンネルとして使う
  tun=$(sudo nsenter -t "$pid" -n ip route get 1.1.1.1 | awk '{for (i = 1; i < NF; i++) if ($i == "dev") { print $(i + 1); exit }}')
  [ -n "$tun" ] && [ "$tun" != eth0 ] || return 1
  # 段の eth0 の IP。中継の問い合わせは proxy から eth0 に入り tun へ出るので、eth0 に DNS が見えるのは正常。漏れは「段の IP を送信元に eth0 から出る DNS」で判定する
  own_ip=$(sudo nsenter -t "$pid" -n ip -4 -o addr show dev eth0 | awk '{split($4, a, "/"); print a[1]; exit}')
  [ -n "$own_ip" ] || return 1
  probe="vgw-probe-$(date +%s).example.com"
  # 取得は 2 回（トンネル、段の eth0）。名前解決は別の部分シェルで流し、tcpdump は前景で時間制限付きに動かす
  dns_capture "$tun" 'port 53' "$WORK/dns-tunnel.txt" "$probe"
  dns_capture eth0 "port 53 and src host $own_ip" "$WORK/dns-eth0.txt" "second-$probe"
  t_n=$(grep -c ' IP ' "$WORK/dns-tunnel.txt" 2>/dev/null)
  e_n=$(grep -c ' IP ' "$WORK/dns-eth0.txt" 2>/dev/null)
  t_n=${t_n:-0}
  e_n=${e_n:-0}
  echo "INFO DNS の取得: トンネル($tun) $t_n 件、段の IP($own_ip) を送信元に eth0 から出た DNS $e_n 件"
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
  # DNS 中継は利用者設定（既定は無効）。この確認の前提なので、無効なら失敗にする
  api_get /connection/config | jq -e '.dnsRelayEnabled == true' >/dev/null 2>&1
  check "DNS 中継が有効（GET /v1/connection/config）" $?

  n=$(api_get /connection/locations | jq 'length' 2>/dev/null || echo 0)
  [ "${n:-0}" -gt 0 ]
  check "国の一覧が取れる（件数 $n）" $?
  # 接続できるのは都市単位の接続先（例: jp-tokyo）。国単位の ID は接続を拒否される
  cn=$(api_get "/connection/locations/$COUNTRY/cities" | jq 'length' 2>/dev/null || echo 0)
  [ "${cn:-0}" -gt 0 ]
  check "国 $COUNTRY の都市の一覧が取れる（件数 $cn）" $?
  p=$(api_get "/connection/locations/$COUNTRY/cities" | jq '[.[] | select(.pingMs != null)] | length' 2>/dev/null || echo 0)
  [ "${p:-0}" -gt 0 ]
  check "都市の一覧に ping の値がある（件数 $p）" $?
  auto_ok=$(api_get /connection/capabilities | jq -r '.capabilities.connectAuto.available' 2>/dev/null)

  # 国指定: 国の最初の都市へ接続する。接続中なら先に切断する（接続中に同じ接続先へつなぎ直すと経路の適用が失敗するため）
  loc=$(find_location_id "$COUNTRY" "")
  [ -n "$loc" ]
  check "国 $COUNTRY の接続先（都市）がある（$loc）" $?
  api_put /connection '{"connect":false}' >/dev/null 2>&1
  wait_status disconnected
  check "国指定の前に切断している" $?
  code=$(curl -s -o /dev/null -w '%{http_code}' -m 120 -X PUT -H "Cookie: $COOKIE_VAL" -H 'Content-Type: application/json' \
    -d "{\"connect\":true,\"locationId\":\"$loc\"}" "$VGW_BASE/connection")
  echo "INFO 国指定の接続の応答: $code"
  wait_status connected
  check "国指定で接続が完了する（$loc）" $?

  # 都市指定: 名前で都市を選び、未接続から接続する。
  # 注記: 接続中に接続先を付け替えると経路の適用が失敗することがある（502 chain-apply-failed）。これは製品の既知の限界（3.4 の記録の限界④）として別に扱う
  if [ -n "$CITY" ]; then
    cloc=$(find_location_id "$COUNTRY" "$CITY")
    [ -n "$cloc" ]
    check "都市 $CITY の接続先がある（$cloc）" $?
    # 未接続から都市を指定して接続する（接続中の付け替えは別に記録する。下の注記を参照）
    api_put /connection '{"connect":false}' >/dev/null 2>&1
    wait_status disconnected
    check "都市指定の前に切断している" $?
    code=$(curl -s -o "$WORK/city-put.json" -w '%{http_code}' -m 120 -X PUT -H "Cookie: $COOKIE_VAL" -H 'Content-Type: application/json' \
      -d "{\"connect\":true,\"locationId\":\"$cloc\"}" "$VGW_BASE/connection")
    echo "INFO 都市指定の接続の応答: $code $(head -c 200 "$WORK/city-put.json" 2>/dev/null)"
    wait_status connected
    check "都市指定で接続が完了する（$cloc）" $?
    loc=$cloc
  fi

  # 自動接続（locationId 省略）: 提供元が対応するときだけ接続し、非対応のときは拒否されることを確かめる
  if [ "$auto_ok" = true ]; then
    api_put /connection '{"connect":true}' >/dev/null 2>&1
    wait_status connected
    check "自動接続が完了する（locationId 省略）" $?
  else
    code=$(curl -s -o /dev/null -w '%{http_code}' -m 60 -X PUT -H "Cookie: $COOKIE_VAL" -H 'Content-Type: application/json' \
      -d '{"connect":true}' "$VGW_BASE/connection")
    case "$code" in 4??) ac=0 ;; *) ac=1 ;; esac
    check "自動接続は非対応の提供元として拒否される（応答 $code）" "$ac"
  fi
  # 最後に指定の都市へ戻す（以降の確認は、この接続先で行う）。既に同じ接続先に接続中なら、つなぎ直さずに確認だけする
  if api_get /connection | jq -e --arg l "$loc" '.status == "connected" and .locationId == $l' >/dev/null 2>&1; then
    check "指定の接続先（$loc）に接続している（つなぎ直さない）" 0
  else
    code=$(curl -s -o /dev/null -w '%{http_code}' -m 120 -X PUT -H "Cookie: $COOKIE_VAL" -H 'Content-Type: application/json' \
      -d "{\"connect\":true,\"locationId\":\"$loc\"}" "$VGW_BASE/connection")
    wait_status connected
    check "指定の接続先（$loc）へ戻して接続している（応答 $code）" $?
  fi

  api_get /connection/chain | jq -e '.state == "connected" and .traffic == "open" and (.hops | length) == 1 and .hops[0].state == "connected"' >/dev/null 2>&1
  check "経路 API が接続中・通信 open・段数 1（GET /v1/connection/chain）" $?
  mtu=$(api_get /connection/chain | jq -r '.mtu // empty')
  echo "INFO 経路の mtu: ${mtu:-未設定}"

  got=$(lan_country)
  echo "INFO LAN 役から見た出口（Cloudflare trace）: $(lan_trace | grep -E '^(ip|loc)=' | tr '\n' ' ')"
  [ "$got" = "$(echo "$COUNTRY" | tr '[:lower:]' '[:upper:]')" ]
  check "LAN 役の通信が出口の国から出る（観測 ${got:-なし}）" $?

  sudo ip netns exec "$LAN_NS" getent hosts example.com >/dev/null 2>&1
  check "LAN 役の名前解決が中継経由で通る（LAN_ROLE_DNS=10.220.0.1 で作ったこと）" $?
  dns_exit_check
  check "DNS 中継の問い合わせが出口のトンネルを通り、段から直接は出ない" $?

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
  # 端末側の観測: ブラウザの代わりに、LAN 役（ゲートウェイの内側の端末）が検証用の URL を開き、見えた IP を送る
  seen=$(sudo ip netns exec "$LAN_NS" curl -fsS -m 30 https://api.ipify.org 2>/dev/null)
  if [ -n "$vid" ] && [ -n "$seen" ]; then
    curl -fsS -m 30 -X PUT -H "Cookie: $COOKIE_VAL" -H 'Content-Type: application/json' \
      -d "{\"ip\":\"$seen\"}" "$VGW_BASE/verifications/$vid/client-observations/egress-ip" >/dev/null 2>&1
    echo "INFO 端末側の観測（LAN 役が見た IP）を送った: $seen"
  fi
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
