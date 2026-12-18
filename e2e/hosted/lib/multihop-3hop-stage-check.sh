#!/bin/sh
# 責務: 3 段の確認（タスク 5.4）として、段の再起動・段のトンネル停止の前後の LAN 役の出口を 1 秒間隔で採取し、ログインの保持と、同じ接続先の隣り合わせを実測する。5.3 の接続手順（multihop-3hop-check.sh）で段を張り直しながら進める。
#
# 使い方（検証サーバの LXD コンテナ multihop-e2e の中で、ubuntu として実行する。段はログイン済みが前提）:
#   sh e2e/hosted/lib/multihop-3hop-stage-check.sh all      全ケースを順に実行する（各ケースの後に切断し、遮断へ戻す）
#   sh e2e/hosted/lib/multihop-3hop-stage-check.sh <ケース名>  1 ケースだけ実行する
# ケース: restart-entry1 / restart-entry2 / restart-exit / tundown-entry1 / tundown-entry2 / tundown-exit / relogin-move / same-entry1-entry2 / same-entry2-exit
# 注意: 各ケースは 5.3 の up で段を張り、障害を入れ、1 秒間隔で 20 秒サンプルし、最後に down する。API は停止したまま（監視が経路を上書きするため）。
# 出力: 各ケースの結果を標準出力に表示する（資格情報は扱わない）。

set -u

HERE=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
CHECK="$HERE/multihop-3hop-check.sh"
ENTRY1=274ea6a12ed
ENTRY2=ca8b0dba2be
EXIT=bab08154cc6
DIRECT_IP=133.201.126.228
LAN_NS=vgwlan
SAMPLES=${SAMPLES:-20}

# 目的: LAN 役の出口を 1 行で返す（遮断なら「遮断」）。
lan_exit() {
  t=$(sudo ip netns exec "$LAN_NS" curl -s -m 3 --resolve one.one.one.one:443:1.1.1.1 https://one.one.one.one/cdn-cgi/trace 2>/dev/null)
  ip=$(printf '%s\n' "$t" | sed -n 's/^ip=//p'); loc=$(printf '%s\n' "$t" | sed -n 's/^loc=//p')
  if [ -z "$ip" ]; then echo "遮断"; else echo "ip=$ip loc=$loc"; fi
}

# 目的: 段の tun0 の状態（あれば UP/DOWN、なければ無し）を返す。引数: 段の番号。
tun_of() {
  P=$(docker inspect -f '{{.State.Pid}}' "vpngwgui-slot-$1" 2>/dev/null)
  [ -n "$P" ] || { echo "コンテナ無し"; return; }
  sudo nsenter -t "$P" -n ip -br link show tun0 2>/dev/null | awk '{print $2}' | grep -q . && sudo nsenter -t "$P" -n ip -br link show tun0 | awk '{print $2}' || echo "tun0無し"
}

# 目的: 3 段の状態を 1 行で返す（段ごとの tun0 の状態）。
stages_line() {
  echo "入口1:$(tun_of "$ENTRY1") 入口2:$(tun_of "$ENTRY2") 出口:$(tun_of "$EXIT")"
}

# 目的: 20 秒、1 秒ごとに LAN 役の出口を採取し、漏れ（出口の国以外・ホストの実回線）を判定する。引数: ケース名。
sample() {
  leak=0
  i=1
  while [ "$i" -le "$SAMPLES" ]; do
    r=$(lan_exit)
    echo "  [$1] t=${i}s LAN役=$r"
    # 漏れ: 遮断以外で、ホストの実回線の IP が出た、または出口の国が JP でない
    if [ "$r" != 遮断 ]; then
      case "$r" in
        *"ip=$DIRECT_IP "*|*"ip=$DIRECT_IP") leak=1 ;;
        *"loc=JP"*) ;;
        *) leak=1 ;;
      esac
    fi
    sleep 1
    i=$((i + 1))
  done
  echo "  [$1] 段の状態（終了時）: $(stages_line)"
  if [ "$leak" -eq 1 ]; then echo "RESULT $1: FAIL（ホストの実回線の IP から出た）"; else echo "RESULT $1: PASS（出口の国以外・ホストの実回線から出ていない、または遮断）"; fi
}

# 目的: 3 段を張る（5.3 の手順）。引数: 入口 1 の都市、入口 2 の都市、出口の都市。
bring_up() {
  CITY_ENTRY1="$1" CITY_ENTRY2="$2" CITY_EXIT="$3" sh "$CHECK" up > "$HOME/stage-up-$4.log" 2>&1
  echo "  接続（$1 / $2 / $3）: $(grep -E '結果:' "$HOME/stage-up-$4.log" | tail -1)"
}

# 目的: 3 段を切断し、遮断へ戻す。
bring_down() {
  sh "$CHECK" down > "$HOME/stage-down.log" 2>&1
  echo "  切断: $(grep -E '結果:' "$HOME/stage-down.log" | tail -1)"
}

# 目的: 3 台のログイン状態を 1 行で返す（段ごと）。
login_line() {
  for d in "$ENTRY1" "$ENTRY2" "$EXIT"; do
    s=$(docker exec "vpngwgui-slot-$d" adguardvpn-cli status 2>&1 | head -n 1 | cut -c1-40)
    printf '%s=[%s] ' "$d" "$s"
  done
  echo
}

case_restart() {
  name=$1; target=$2
  echo "== $name"
  bring_up SEOUL SINGAPORE TOKYO "$name"
  echo "  前: $(stages_line)"
  docker restart "vpngwgui-slot-$target" >/dev/null 2>&1
  echo "  再起動: vpngwgui-slot-$target"
  sample "$name"
  echo "  再起動後のログイン: $(login_line)"
  bring_down
}

case_tundown() {
  name=$1; target=$2
  echo "== $name"
  bring_up SEOUL SINGAPORE TOKYO "$name"
  echo "  前: $(stages_line)"
  P=$(docker inspect -f '{{.State.Pid}}' "vpngwgui-slot-$target")
  sudo nsenter -t "$P" -n ip link set tun0 down 2>/dev/null
  echo "  tun0 を down: $target"
  sample "$name"
  bring_down
}

case_same() {
  name=$1; c1=$2; c2=$3; c3=$4
  echo "== $name"
  bring_up "$c1" "$c2" "$c3" "$name"
  echo "  段の状態: $(stages_line)"
  echo "  LAN 役（接続直後）: $(lan_exit)"
  bring_down
}

case_relogin() {
  echo "== relogin-move"
  bring_up SEOUL SINGAPORE TOKYO relogin
  echo "  位置 1 へ配置し直す（入口 2）: $(sh "$HOME/entry2pos.sh" 1 2>/dev/null | tail -1)"
  echo "  ログイン（位置 1 の後）: $(login_line)"
  echo "  位置 2 へ戻す: $(sh "$HOME/entry2pos.sh" 2 2>/dev/null | tail -1)"
  echo "  ログイン（位置 2 へ戻した後）: $(login_line)"
  bring_down
}

ALL="restart-entry1 restart-entry2 restart-exit tundown-entry1 tundown-entry2 tundown-exit same-entry1-entry2 same-entry2-exit relogin-move"

run_case() {
  case "$1" in
    restart-entry1) case_restart "$1" "$ENTRY1" ;;
    restart-entry2) case_restart "$1" "$ENTRY2" ;;
    restart-exit) case_restart "$1" "$EXIT" ;;
    tundown-entry1) case_tundown "$1" "$ENTRY1" ;;
    tundown-entry2) case_tundown "$1" "$ENTRY2" ;;
    tundown-exit) case_tundown "$1" "$EXIT" ;;
    same-entry1-entry2) case_same "$1" SEOUL SEOUL TOKYO ;;
    same-entry2-exit) case_same "$1" SEOUL TOKYO TOKYO ;;
    relogin-move) case_relogin ;;
    *) echo "不明なケース: $1" >&2; return 2 ;;
  esac
}

case "${1:-all}" in
  all) for c in $ALL; do run_case "$c"; done ;;
  *) run_case "$1" ;;
esac
echo STAGE_CHECK_DONE
