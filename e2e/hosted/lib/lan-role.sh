#!/bin/sh
# 責務: 検証サーバ上に LAN 役（LAN の機器の代わり）の隔離した網を作り、ホストをゲートウェイにして外へ出す。作成・確認・削除を行う（多段 1.3）。
#
# 使い方（検証サーバ上で実行する。内部で sudo を使う）:
#   lan-role.sh up      作成する。既にあれば作り直さない（配置中の仮想ケーブルを壊さないため）。途中で失敗したら作ったものを消す
#   lan-role.sh check   LAN 役からホスト・ゲートウェイ・外への通信を確かめる。1 つでも失敗すれば非 0 で終わる
#   lan-role.sh status  作成状態を表示する（照会が失敗したら非 0）
#   lan-role.sh down    作ったものを消す。消せなければ非 0 で終わる（エラーを握りつぶさない）
#
# 構成:
#   LAN 役 (vgwlan, 10.220.0.2/24) --仮想ケーブル-- ホスト (vgwlan-h, 10.220.0.1/24) --既定経路-- ゲートウェイ (192.168.3.1) --> 外
#   ホストの既定経路・ip_forward・既存の nft テーブル（inet vpngwgui など）には触れない。転送と送信元の書き換えは専用のテーブル ip vgwlan_lan だけで行う。
#
# 環境変数（任意）: LAN_ROLE_DNS（LAN 役が使う DNS の IPv4。既定 1.1.1.1）、LAN_ROLE_WAN（外へ出る IF。既定は既定経路の IF）。
#   どちらも入力全体を検査してから使う（nft の設定へ埋め込む前）。

set -eu

ns=vgwlan
host_if=vgwlan-h
ns_if=eth0
subnet=10.220.0.0/24
host_addr=10.220.0.1/24
ns_addr=10.220.0.2/24
ns_gateway=10.220.0.1
nft_table=vgwlan_lan
netns_dir=/etc/netns/$ns

die() { printf 'LAN 役: %s\n' "$*" >&2; exit 1; }
usage() { printf '%s\n' '使い方: lan-role.sh {up|check|status|down}' >&2; exit 2; }

# IF 名: 入力全体を検査する（改行を含む値を、行単位の grep で通さない）。Linux の IF 名は 15 文字以内
valid_if() {
  case "$1" in
    ''|*[!A-Za-z0-9_.-]*) return 1 ;;
  esac
  [ "${#1}" -le 15 ]
}

# IPv4: 点区切りの 4 つの数字で、各オクテットは 0〜255
valid_ipv4() {
  case "$1" in
    ''|*[!0-9.]*) return 1 ;;
  esac
  oldifs=$IFS
  IFS=.
  set -- $1
  IFS=$oldifs
  [ $# -eq 4 ] || return 1
  for o in "$@"; do
    case "$o" in
      ''|*[!0-9]*) return 1 ;;
    esac
    # 先頭に 0 のある形（01 など）は、8 進と解釈されうるため拒否する（0 だけは許す）
    case "$o" in
      0?*) return 1 ;;
    esac
    [ "${#o}" -le 3 ] || return 1
    [ "$o" -le 255 ] || return 1
  done
  return 0
}

# 照会: 対象があれば 0、無ければ 1。照会自体が失敗したら止める（失敗を「無し」と見なさない）
ns_exists() {
  out=$(ip netns list 2>&1) || die "ip netns list が失敗しました: $out"
  printf '%s\n' "$out" | awk '{print $1}' | grep -qx "$ns"
}
link_exists() {
  out=$(ip link show dev "$1" 2>&1) && return 0
  case "$out" in
    *"does not exist"*|*"Cannot find device"*) return 1 ;;
  esac
  die "ip link の照会が失敗しました（$1）: $out"
}
table_exists() {
  out=$(sudo nft list table ip "$nft_table" 2>&1) && return 0
  case "$out" in
    *"No such file or directory"*) return 1 ;;
  esac
  die "nft の照会が失敗しました（$nft_table）: $out"
}

# 外へ出る IF を決めて検査する（既定経路から取るか、LAN_ROLE_WAN を使う）
wan_iface() {
  if [ -n "${LAN_ROLE_WAN:-}" ]; then
    w=$LAN_ROLE_WAN
  else
    w=$(ip -4 route show default | sed -n 's/.* dev \([^ ]*\).*/\1/p' | head -n 1)
  fi
  valid_if "$w" || die "外へ出る IF の名前が不正か、既定経路から決められません"
  link_exists "$w" || die "外へ出る IF が存在しません: $w"
  printf '%s\n' "$w"
}

# 作ったものを消す（作成の途中の後始末と down に使う）。無いものは何もしない。消せなければ止める
do_down() {
  if table_exists; then
    sudo nft delete table ip "$nft_table" || die "nft テーブル $nft_table を削除できません"
  fi
  if ns_exists; then
    sudo ip netns del "$ns" || die "名前空間 $ns を削除できません"
  fi
  if link_exists "$host_if"; then
    sudo ip link del "$host_if" || die "ホスト側 IF $host_if を削除できません"
  fi
  if [ -e "$netns_dir" ]; then
    sudo rm -rf "$netns_dir" || die "$netns_dir を削除できません"
  fi
  printf '%s\n' 'LAN 役: 削除しました（無かったものは何もしていません）'
}

# 作成の途中で失敗したときに、作ったものを消す（引数は失敗時の終了コード）。消せなければ警告する
cleanup_partial() {
  if [ "$1" -ne 0 ]; then
    printf '%s\n' 'LAN 役: 作成に失敗したため、作ったものを消します' >&2
    do_down >&2 || printf '%s\n' 'LAN 役: 後始末も失敗しました。down で残りを確認してください' >&2
  fi
  exit "$1"
}

do_up() {
  dns=${LAN_ROLE_DNS:-1.1.1.1}
  valid_ipv4 "$dns" || die "LAN_ROLE_DNS の形式が不正です"
  wan=$(wan_iface)
  # ホストの ip_forward は変更しない。0 のままなら転送できないため失敗させる
  [ "$(cat /proc/sys/net/ipv4/ip_forward)" = 1 ] || die "ホストの net.ipv4.ip_forward が 1 ではありません（変更せず中止）"

  if ns_exists && link_exists "$host_if" && table_exists; then
    printf '%s\n' 'LAN 役: 既にあるため作り直しません（名前空間・ホスト側 IF・nft テーブルが揃っています）'
    return 0
  fi
  if ns_exists || link_exists "$host_if" || table_exists; then
    die "一部だけ残っています（名前空間・ホスト側 IF・nft テーブルの組が揃いません）。down で消してから作り直してください"
  fi

  # 途中で失敗したら、作ったものを消して終了する
  trap 'cleanup_partial $?' EXIT

  sudo ip netns add "$ns"
  sudo ip link add "$host_if" type veth peer name "$ns_if" netns "$ns"
  sudo ip addr add "$host_addr" dev "$host_if"
  sudo ip link set "$host_if" up
  sudo ip -n "$ns" addr add "$ns_addr" dev "$ns_if"
  sudo ip -n "$ns" link set "$ns_if" up
  sudo ip -n "$ns" link set lo up
  sudo ip -n "$ns" route add default via "$ns_gateway"

  # LAN 役の名前解決は外の DNS へ向ける（ホストの 127.0.0.53 は名前空間から届かない）
  sudo mkdir -p "$netns_dir"
  printf 'nameserver %s\n' "$dns" | sudo tee "$netns_dir/resolv.conf" >/dev/null

  # 転送と送信元の書き換えを専用のテーブルで入れる（検査済みの IF 名と固定のサブネットだけを埋め込む）
  sudo nft -f - <<EOF
table ip $nft_table {
  chain forward {
    type filter hook forward priority 0; policy accept;
    iifname "$host_if" accept
    oifname "$host_if" ct state established,related accept
  }
  chain postrouting {
    type nat hook postrouting priority 100; policy accept;
    ip saddr $subnet oifname "$wan" masquerade
  }
}
EOF
  trap - EXIT
  printf 'LAN 役: 作成しました（名前空間 %s、ホスト側 %s、外への IF %s、DNS %s）\n' "$ns" "$host_if" "$wan" "$dns"
}

do_status() {
  if ns_exists; then printf 'LAN 役: 名前空間 %s あり\n' "$ns"; sudo ip -n "$ns" -br addr show dev "$ns_if"
  else printf 'LAN 役: 名前空間 %s なし\n' "$ns"; fi
  if link_exists "$host_if"; then printf 'ホスト側 IF %s あり\n' "$host_if"; else printf 'ホスト側 IF %s なし\n' "$host_if"; fi
  if table_exists; then printf 'nft テーブル %s あり\n' "$nft_table"; else printf 'nft テーブル %s なし\n' "$nft_table"; fi
}

# 個別の検査を並べ、最後に総合判定する。1 つでも失敗すれば非 0 で終わる
do_check() {
  ok=0
  ng=0
  pass() { printf 'PASS %s\n' "$1"; ok=$((ok + 1)); }
  fail() { printf 'FAIL %s\n' "$1" >&2; ng=$((ng + 1)); }

  if sudo ip netns exec "$ns" ping -c 2 -W 3 "${host_addr%/*}" >/dev/null 2>&1; then pass "LAN 役 -> ホスト（${host_addr%/*}）"; else fail "LAN 役 -> ホスト"; fi
  if sudo ip netns exec "$ns" ping -c 2 -W 3 192.168.3.1 >/dev/null 2>&1; then pass "LAN 役 -> ゲートウェイ（192.168.3.1）"; else fail "LAN 役 -> ゲートウェイ（192.168.3.1）"; fi
  # 外への HTTPS。取得サイズを確かめる（途中終了を成功と数えない）
  if out=$(sudo ip netns exec "$ns" curl -sS -m 30 -o /dev/null -w '%{http_code} %{size_download}' 'https://speed.cloudflare.com/__down?bytes=1000000' 2>&1) && [ "$out" = '200 1000000' ]; then
    pass 'LAN 役 -> 外（HTTPS、1000000 バイトを全量取得）'
  else
    fail "LAN 役 -> 外（結果: $out）"
  fi
  printf '個別: %s 件 PASS、%s 件 FAIL\n' "$ok" "$ng"
  if [ "$ng" -eq 0 ]; then printf '%s\n' '総合判定: PASS（LAN 役からホスト経由で外へ通信できた）'; return 0; fi
  printf '%s\n' '総合判定: FAIL' >&2
  return 1
}

[ "$#" -eq 1 ] || usage
case "$1" in
  up) do_up ;;
  down) do_down ;;
  status) do_status ;;
  check) do_check ;;
  *) usage ;;
esac
