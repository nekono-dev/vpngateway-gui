#!/bin/sh
# 責務: Docker 非依存の OS、実行権限、コマンド、nft、LAN interface、SLOT_DNS の前提を検査し、段コンテナの網・固定の規則の共有定義を置く
# shellcheck disable=SC2154

hp_error() {
  printf 'host-preparation: %s\n' "$*" >&2
  exit 1
}

hp_os_supported() {
  [ -r "$hp_os_release_path" ] || return 1
  os_id=
  os_version=
  while IFS='=' read -r key value; do
    case "$key" in
      ID) os_id=$(printf '%s' "$value" | tr -d '"') ;;
      VERSION_ID) os_version=$(printf '%s' "$value" | tr -d '"') ;;
    esac
  done < "$hp_os_release_path"
  case "$os_id:$os_version" in
    debian:*) [ "$(printf '%s\n' "$os_version" 12 | sort -V | head -n 1)" = 12 ] ;;
    ubuntu:*) [ "$(printf '%s\n' "$os_version" 22.04 | sort -V | head -n 1)" = 22.04 ] ;;
    *) return 1 ;;
  esac
}

# LAN_IFACE の名前が、nft・iptables の引数として安全な形か（英数・._-、先頭は - 以外、15 文字以内）。事前検査と常駐処理で共有する。
hp_lan_iface_valid() {
  printf '%s\n' "$1" | grep -Eq '^[A-Za-z0-9._][A-Za-z0-9._-]{0,14}$'
}

# .env（引数 2）から鍵（引数 1）の値を読む。鍵が 1 つだけあるときに値を出し、無い・複数ある場合は失敗する。
hp_read_env_value() {
  env_file=$2
  [ -f "$env_file" ] || return 1
  awk -v key="$1" '
    $0 ~ ("^[[:space:]]*" key "[[:space:]]*=") {
      sub(/^[^=]*=/, "")
      sub(/^[[:space:]]*/, "")
      sub(/[[:space:]]*$/, "")
      if ($0 ~ /^".*"$/ || $0 ~ /^\047.*\047$/) { sub(/^./, ""); sub(/.$/, "") }
      value = $0
      count++
    }
    END { if (count == 1) print value; else exit 1 }
  ' "$env_file"
}

hp_read_lan_iface() {
  hp_read_env_value LAN_IFACE "$1/.env"
}

# 段コンテナが名前解決に使う DNS（引数: リポジトリ root）。.env の SLOT_DNS があればその値、無ければ既定値を出す。
# 同じ鍵が複数ある場合は失敗する。値の形式（IP アドレスの表記）は呼び出し側が検査する。
hp_read_slot_dns() {
  if [ ! -f "$1/.env" ] || ! grep -Eq '^[[:space:]]*SLOT_DNS[[:space:]]*=' "$1/.env"; then
    printf '%s\n' "$hp_slot_dns_default"
    return 0
  fi
  hp_read_env_value SLOT_DNS "$1/.env"
}

# SLOT_DNS の値を検査する（引数: 値）。空、表記の不正、IPv4 の桁が 0〜255 の外は失敗する。
# 数字と点だけの値は IPv4 として 4 桁すべてを検査する。それ以外（IPv6 など）は表記の形式だけを検査する。
hp_slot_dns_valid() {
  [ -n "$1" ] || return 1
  printf '%s\n' "$1" | grep -Eq '^[0-9A-Fa-f.:]{3,45}$' || return 1
  if printf '%s\n' "$1" | grep -Eq '^[0-9.]+$'; then
    printf '%s\n' "$1" | awk -F. 'NF == 4 { for (i = 1; i <= 4; i++) if ($i !~ /^[0-9]+$/ || $i + 0 > 255) exit 1; exit 0 } { exit 1 }'
    return
  fi
  return 0
}

# 段コンテナの網と固定の規則の名前（設計で固定。常駐処理・状態表示・削除が共有する）。
hp_slot_outer_network=vpngwgui-out
hp_slot_dns_default=1.1.1.1
hp_slot_link_bridge_glob='vgw-l+'
hp_slot_link_subnet=10.213.0.0/16
hp_slot_bridge_glob='vgw-+'

# 段コンテナの固定の規則 5 行を、適用する順に出す。引数: LAN_IFACE（検査済み）。規則 2・3 は LAN 名に依らない。
# 規則 1 は、出口の段コンテナが送信元へ返す「パケットが大きすぎる」という通知だけを LAN へ通す。規則 2 で捨てると、
# 送信元が大きさを下げられず、2 段以上の経路で大きいパケットが届かなくなる。
hp_slot_fixed_rule_lines() {
  printf '%s\n' \
    "-A DOCKER-USER -s $hp_slot_link_subnet -o $1 -p icmp -m icmp --icmp-type 3/4 -m conntrack --ctstate RELATED -j ACCEPT" \
    "-A DOCKER-USER -s $hp_slot_link_subnet ! -o $hp_slot_link_bridge_glob -j DROP" \
    "-A DOCKER-USER -i $hp_slot_link_bridge_glob -o $hp_slot_link_bridge_glob -j ACCEPT" \
    "-A DOCKER-USER -i $1 -o $hp_slot_bridge_glob -j ACCEPT" \
    "-A DOCKER-USER -i $hp_slot_bridge_glob -o $1 -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT"
}

# DOCKER-USER の一覧（iptables -S）から、利用者の規則の行だけを取り出す。
# 自前の固定の規則の形（規則 2・3 は完全一致、規則 1・4・5 は LAN 名によらない形）は外す。引数: 規則 2 の行 規則 3 の行。標準入力: 一覧。
hp_slot_user_rules_from_listing() {
  awk -v r2="$1" -v r3="$2" '
    /^-A DOCKER-USER / {
      if ($0 == r2 || $0 == r3) next
      if ($0 ~ /^-A DOCKER-USER -s 10\.213\.0\.0\/16 -o [^ ]+ -p icmp -m icmp --icmp-type 3\/4 -m conntrack --ctstate RELATED -j ACCEPT$/) next
      if ($0 ~ /^-A DOCKER-USER -i [^ ]+ -o vgw-\+ -j ACCEPT$/) next
      if ($0 ~ /^-A DOCKER-USER -i vgw-\+ -o [^ ]+ -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT$/) next
      print
    }'
}

# 段コンテナの網の名前（外の網と段の間の網）だけを、標準入力の網の一覧から選ぶ。
hp_slot_product_network_names() {
  grep -E "^($hp_slot_outer_network|vpngwgui-link-[0-9]+)\$" || :
}

hp_default_route_candidate() {
  candidate=$(ip -o route show default 2>/dev/null | awk 'NR == 1 { for (i = 1; i <= NF; i++) if ($i == "dev") { print $(i + 1); exit } }')
  if [ -n "$candidate" ]; then
    printf 'host-preparation: LAN_IFACE が未設定です。既定ルートの候補: %s（.env は変更していません）\n' "$candidate" >&2
  fi
}

hp_check_prerequisites() {
  failed=0
  if hp_os_supported; then printf '%s\n' 'OK: 対応 OS'; else printf '%s\n' 'NG: Debian 12+ または Ubuntu 22.04+ が必要です' >&2; failed=1; fi
  if [ "$(id -u)" -eq 0 ]; then printf '%s\n' 'OK: root'; else printf '%s\n' 'NG: root で実行してください' >&2; failed=1; fi
  for command in awk cat chmod chown cmp dirname flock getent grep head id ip iptables jq ln mkdir mktemp mv nft readlink rm rmdir sed sleep sort stat sysctl systemctl tr ; do
    if command -v "$command" >/dev/null 2>&1; then :; else printf 'NG: 必要コマンドがありません: %s\n' "$command" >&2; failed=1; fi
  done
  if command -v nft >/dev/null 2>&1; then
    if printf 'add table inet vpngwgui_host_preparation_check_%s\n' "$$" | nft -c -f - >/dev/null 2>&1; then
      printf '%s\n' 'OK: nftables 構文検査'
    else
      printf '%s\n' 'NG: nft -c による構文検査ができません' >&2
      failed=1
    fi
  fi
  iface=$(hp_read_lan_iface "$hp_repo_root" 2>/dev/null || true)
  if [ -z "$iface" ]; then
    hp_default_route_candidate
    printf '%s\n' 'NG: repository root の .env に LAN_IFACE を一つ設定してください' >&2
    failed=1
  elif ! hp_lan_iface_valid "$iface"; then
    printf '%s\n' 'NG: LAN_IFACE に使用できない文字が含まれています' >&2
    failed=1
  elif ! ip link show dev "$iface" >/dev/null 2>&1; then
    printf 'NG: LAN_IFACE がホストにありません: %s\n' "$iface" >&2
    failed=1
  else
    printf 'OK: LAN_IFACE=%s\n' "$iface"
  fi
  slot_dns=$(hp_read_slot_dns "$hp_repo_root" 2>/dev/null) || slot_dns=
  if ! hp_slot_dns_valid "$slot_dns"; then
    printf '%s\n' 'NG: SLOT_DNS は IP アドレスの表記を 1 つだけ指定してください（未設定なら 1.1.1.1）' >&2
    failed=1
  else
    printf 'OK: SLOT_DNS=%s\n' "$slot_dns"
  fi
  [ "$failed" -eq 0 ]
}
