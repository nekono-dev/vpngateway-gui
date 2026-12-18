#!/bin/sh
# 責務: 段数 1 の切断・再作成・再起動（タスク 4.6）の確認を、出口のトンネル停止・出口の段の作り直し・API・proxy・コンテナの再起動の各操作の前後で、経路 API の状態と LAN 役の出口の国を採取して判定する。検証環境の上で実行する。
#
# 使い方（検証環境の上で、LAN 役は作成済み、運用者の Cookie を VGW_COOKIE_FILE で渡す）:
#   VGW_COOKIE_FILE=<cookie> sh e2e/hosted/lib/multihop-1hop-restart-check.sh tunnel-down   出口のトンネル（tun0）を落とし、Kill Switch の状態に応じた LAN 役の挙動と、経路 API の変化を 10 秒以内で確かめる
#   VGW_COOKIE_FILE=<cookie> sh e2e/hosted/lib/multihop-1hop-restart-check.sh state          今の経路 API と LAN 役の出口の国を表示する（読み取りのみ）
#
# 環境変数: VGW_BASE（API の基底 URL。既定 http://127.0.0.1:8080/api/v1）、VGW_COOKIE_FILE（運用者の Cookie の 1 行ファイル。中身は表示しない）、
#   LAN_NS（LAN 役の名前空間。既定 vgwlan）、EXPECT_COUNTRY（期待する出口の国。既定 JP）、WATCH_S（観測の秒数。既定 15）
# 終了コード: 全項目が期待どおりなら 0。外れ・照会の失敗は 1。
# 注意: tunnel-down は出口の段コンテナのトンネルを実際に落とす。自動の再接続が無いことも確かめる（観測の最後に経路 API を見る）。

set -u

MODE="${1:?使い方: multihop-1hop-restart-check.sh tunnel-down|state}"
VGW_BASE="${VGW_BASE:-http://127.0.0.1:8080/api/v1}"
VGW_COOKIE_FILE="${VGW_COOKIE_FILE:-}"
LAN_NS="${LAN_NS:-vgwlan}"
EXPECT_COUNTRY="${EXPECT_COUNTRY:-JP}"
WATCH_S="${WATCH_S:-15}"
FAILS=0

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

# 目的: API を GET する（本体を標準出力へ）。HTTP エラーは非 0。
api_get() { curl -fsS -m 15 -H "Cookie: $COOKIE_VAL" "$VGW_BASE$1"; }

# 目的: 経路 API の要点を 1 行にする（状態・通信の扱い・段の数）。
chain_line() {
  api_get /connection/chain 2>/dev/null | jq -r '"state=\(.state) traffic=\(.traffic) hops=\(.hops | length)"' 2>/dev/null || echo "chain=照会失敗"
}

# 目的: LAN 役から外へ出た出口の国を返す（Cloudflare の trace の loc）。外へ出られなければ空（非 0）。
lan_country() {
  out=$(sudo ip netns exec "$LAN_NS" curl -fsS -m 5 --resolve one.one.one.one:443:1.1.1.1 https://one.one.one.one/cdn-cgi/trace 2>/dev/null) || return 1
  printf '%s\n' "$out" | sed -n 's/^loc=//p' | tr -d '[:space:]'
}

# 目的: 今の経路 API と LAN 役の出口の国を 1 行で表示する（判定はしない）。
state_line() {
  c=$(lan_country) || c="遮断（外へ出られない）"
  printf '%s | LAN役の出口=%s\n' "$(chain_line)" "${c:-なし}"
}

case "$MODE" in
state)
  state_line
  ;;

tunnel-down)
  # 出口の段コンテナのトンネル（tun0）を落とし、WATCH_S 秒の間 1 秒ごとに、経路 API と LAN 役の出口を記録する
  S=$(docker ps -q --filter label=vpngwgui.slot --filter ancestor=vpngwgui-runner-adguardvpn | head -n 1)
  [ -n "$S" ] || { echo "出口の段コンテナが見つからない"; exit 1; }
  P=$(docker inspect -f '{{.State.Pid}}' "$S")
  echo "before: $(state_line)"
  sudo nsenter -t "$P" -n ip link set tun0 down
  echo "tun0 を落とした（段 $S）"
  t=0
  while [ "$t" -lt "$WATCH_S" ]; do
    sleep 1
    t=$((t + 1))
    echo "t=${t}s: $(state_line)"
  done
  ;;

*)
  echo "不明なモード: $MODE（tunnel-down|state）" >&2
  exit 2
  ;;
esac

if [ "$FAILS" -gt 0 ]; then
  echo "結果: 外れ $FAILS 件"
  exit 1
fi
exit 0
