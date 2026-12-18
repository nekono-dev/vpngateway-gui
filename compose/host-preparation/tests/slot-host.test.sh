#!/bin/sh
# 責務: 段コンテナの前提確認（jq・iptables・Docker 28・規則の方式・SLOT_DNS）と、状態表示・削除での段コンテナ・網・固定の規則の扱いを偽の部品で検証する
set -eu
source_root=$(CDPATH='' cd -- "$(dirname -- "$0")/../../.." && pwd)
temporary=$(mktemp -d)
trap 'rm -rf "$temporary"' EXIT HUP INT TERM

fail() { printf 'slot-host: %s\n' "$*" >&2; exit 1; }

# 偽の部品を 1 つ書く。既存の記号リンク（実コマンド）を書き換えないよう、先に消す。引数: 置き場 名前（標準入力: 内容）
stub() {
  rm -f "$1/$2"
  cat > "$1/$2"
  chmod +x "$1/$2"
}

# 偽の部品の一式。状態は FAKE_DIR に置く（docker の容器と網、DOCKER-USER の規則）。
write_stubs() {
  base=$1
  stub "$base" id <<'STUB'
#!/bin/sh
[ "$1" = -u ] && { printf '%s\n' 0; exit 0; }
exec /usr/bin/id "$@"
STUB
  stub "$base" ip <<'STUB'
#!/bin/sh
case "$*" in
  'link show dev eth0') exit 0 ;;
  '-o route show default') exit 0 ;;
  *) exit 1 ;;
esac
STUB
  stub "$base" nft <<'STUB'
#!/bin/sh
exit 0
STUB
  stub "$base" getent <<'STUB'
#!/bin/sh
exit 2
STUB
  stub "$base" systemctl <<'STUB'
#!/bin/sh
exit 1
STUB
  stub "$base" dpkg-query <<'STUB'
#!/bin/sh
case "$*" in
  *docker-ce*) printf 'installed 5:%s-1\n' "${FIX_DOCKER_VERSION:-28.0.0}"; exit 0 ;;
esac
exit 1
STUB
  stub "$base" docker <<'STUB'
#!/bin/sh
state=$FAKE_DIR
case "$*" in
  'version --format {{.Server.Version}}') printf '%s\n' "${FIX_DOCKER_VERSION:-28.0.0}"; exit 0 ;;
  'info --format {{json .SecurityOptions}}') printf '%s\n' '[]'; exit 0 ;;
  'context inspect --format {{.Endpoints.docker.Host}}') printf '%s\n' 'unix:///var/run/docker.sock'; exit 0 ;;
  'compose version') exit 0 ;;
esac
case "$1 $2" in
  'ps -aq') [ -f "$state/containers" ] && awk '{ print $1 }' "$state/containers"; exit 0 ;;
  'ps -a') [ -f "$state/containers" ] && awk '{ print $2 }' "$state/containers"; exit 0 ;;
  'rm -f') awk -v id="$3" '$1 != id' "$state/containers" > "$state/containers.new" && mv "$state/containers.new" "$state/containers"; exit 0 ;;
  'network ls') [ -f "$state/networks" ] && cat "$state/networks"; exit 0 ;;
  'network rm')
    [ "${FAIL_NET_RM:-}" = "$3" ] && exit 1
    awk -v n="$3" '$0 != n' "$state/networks" > "$state/networks.new" && mv "$state/networks.new" "$state/networks"
    exit 0 ;;
esac
printf 'unexpected docker call: %s\n' "$*" >&2
exit 1
STUB
  stub "$base" iptables <<'STUB'
#!/bin/sh
state=$FAKE_DIR
case "$*" in
  '-w -S DOCKER-USER'|'-S DOCKER-USER')
    if [ -f "$state/chain" ]; then cat "$state/chain"; exit 0; fi
    printf '%s\n' 'iptables: No chain/target/match by that name.' >&2
    exit 1 ;;
  '-w -S FORWARD'|'-S FORWARD') printf '%s\n' '-P FORWARD DROP'; exit 0 ;;
esac
printf 'unexpected iptables call: %s\n' "$*" >&2
exit 1
STUB
  # 置き換えは、読み込んだ -A DOCKER-USER の行を新しい連鎖として書く（-F の後の内容が全体になる）。
  stub "$base" iptables-restore <<'STUB'
#!/bin/sh
state=$FAKE_DIR
{ printf '%s\n' '-N DOCKER-USER'; grep '^-A DOCKER-USER ' || :; } > "$state/chain.new" && mv "$state/chain.new" "$state/chain"
STUB
}

# 隔離した木・偽の部品・.env・状態を 1 件分作る。引数: 作業ディレクトリ
make_case() {
  case_dir=$1
  mkdir -p "$case_dir/tree/compose" "$case_dir/base" "$case_dir/repo" "$case_dir/fake" "$case_dir/hp-state"
  chmod 0700 "$case_dir/hp-state"
  cp "$source_root/compose/host-preparation.sh" "$case_dir/tree/compose/host-preparation.sh"
  cp -R "$source_root/compose/host-preparation" "$case_dir/tree/compose/host-preparation"
  printf '%s\n' 'ID=debian' 'VERSION_ID="12"' > "$case_dir/os-release"
  printf '%s\n' 'LAN_IFACE=eth0' > "$case_dir/repo/.env"
  cat > "$case_dir/tree/compose/host-preparation/paths.sh" <<EOF
# 責務: テスト用の隔離パスを定義する
hp_os_release_path='$case_dir/os-release'
hp_repo_root='$case_dir/repo'
hp_state_dir='$case_dir/hp-state'
hp_docker_daemon_config_path='$case_dir/daemon.json'
hp_sysctl_config_path='$case_dir/sysctl.conf'
hp_boot_guard_unit_path='$case_dir/guard.service'
hp_boot_guard_docker_requires_path='$case_dir/guard.requires/link'
hp_boot_guard_rules_path='$case_dir/guard.nft'
hp_host_ctl_dir='$case_dir/host-ctl'
hp_host_reboot_path_unit_path='$case_dir/reboot.path'
hp_host_reboot_service_unit_path='$case_dir/reboot.service'
hp_host_reboot_exec_path='$case_dir/reboot.exec'
hp_host_reboot_enable_link_path='$case_dir/reboot.enabled'
hp_host_reboot_spool_dir='$case_dir/spool'
hp_slot_worker_unit_path='$case_dir/slot-worker.service'
EOF
  for command in awk cat chmod chown cmp cp cut dirname flock getent grep head id ip jq ln ls mkdir mktemp mv nft readlink rm rmdir sed sha256sum sleep sort stat sysctl systemctl tail tr uniq wc; do
    if command_path=$(command -v "$command"); then ln -s "$command_path" "$case_dir/base/$command"; fi
  done
  write_stubs "$case_dir/base"
  printf '%s\n' '-N DOCKER-USER' '-A DOCKER-USER -j RETURN' > "$case_dir/fake/chain"
}

# CLI を偽の部品だけの PATH で実行する。引数: 作業ディレクトリ 操作...
run_cli() {
  case_dir=$1
  shift
  env PATH="$case_dir/base" FAKE_DIR="$case_dir/fake" FIX_DOCKER_VERSION="${FIX_DOCKER_VERSION:-28.0.0}" FAIL_NET_RM="${FAIL_NET_RM:-}" /bin/sh "$case_dir/tree/compose/host-preparation.sh" "$@"
}

# 終了状態と出力の文字列を確かめる。引数: 期待する終了状態 期待する文字列 作業ディレクトリ 操作...
expect_cli() {
  expected_status=$1
  expected_text=$2
  where=$3
  shift 3
  set +e
  last_output=$(run_cli "$where" "$@" 2>&1)
  last_status=$?
  set -e
  if [ "$last_status" -ne "$expected_status" ]; then
    printf '%s\n' "$last_output" >&2
    fail "exit $last_status (expected $expected_status): $*"
  fi
  if [ -n "$expected_text" ] && ! printf '%s\n' "$last_output" | grep -Fq -- "$expected_text"; then
    printf '%s\n' "$last_output" >&2
    fail "output lacks '$expected_text': $*"
  fi
}

# 既定の DOCKER-USER（段コンテナの固定の規則 4 行と利用者の規則）を作る。引数: 作業ディレクトリ
write_full_chain() {
  printf '%s\n' '-N DOCKER-USER' \
    '-A DOCKER-USER -s 10.213.0.0/16 ! -o vgw-l+ -j DROP' \
    '-A DOCKER-USER -i vgw-l+ -o vgw-l+ -j ACCEPT' \
    '-A DOCKER-USER -i eth0 -o vgw-+ -j ACCEPT' \
    '-A DOCKER-USER -i vgw-+ -o eth0 -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT' \
    '-A DOCKER-USER -p tcp --dport 22 -j ACCEPT' \
    '-A DOCKER-USER -j RETURN' > "$1/fake/chain"
}

# ---- 1. check: 段コンテナの前提を満たさないホストでは失敗する ----

case_ok=$temporary/check-ok
make_case "$case_ok"
expect_cli 0 'OK: Docker の規則の方式は iptables' "$case_ok" check
printf '%s\n' "$last_output" | grep -Fq 'OK: SLOT_DNS=1.1.1.1' || fail 'default SLOT_DNS was not reported'

case_nojq=$temporary/check-nojq
make_case "$case_nojq"
rm -f "$case_nojq/base/jq"
expect_cli 1 'NG: 必要コマンドがありません: jq' "$case_nojq" check

case_noiptables=$temporary/check-noiptables
make_case "$case_noiptables"
rm -f "$case_noiptables/base/iptables"
expect_cli 1 'NG: 必要コマンドがありません: iptables' "$case_noiptables" check

case_noflock=$temporary/check-noflock
make_case "$case_noflock"
rm -f "$case_noflock/base/flock"
expect_cli 1 'NG: 必要コマンドがありません: flock' "$case_noflock" check

# SLOT_DNS の IPv4 は各桁 0〜255 だけを受ける。範囲外は拒否し、IPv6 は表記の形式で受ける。
case_dns_range=$temporary/check-dns-range
make_case "$case_dns_range"
printf '%s\n' 'LAN_IFACE=eth0' 'SLOT_DNS=999.999.999.999' > "$case_dns_range/repo/.env"
expect_cli 1 'NG: SLOT_DNS' "$case_dns_range" check

case_dns_v6=$temporary/check-dns-v6
make_case "$case_dns_v6"
printf '%s\n' 'LAN_IFACE=eth0' 'SLOT_DNS=2001:db8::53' > "$case_dns_v6/repo/.env"
expect_cli 0 'OK: SLOT_DNS=2001:db8::53' "$case_dns_v6" check

case_docker27=$temporary/check-docker27
make_case "$case_docker27"
FIX_DOCKER_VERSION=27.5.0
expect_cli 1 'NG: Docker Engine が 28 未満です' "$case_docker27" check
unset FIX_DOCKER_VERSION

case_nftables=$temporary/check-nftables
make_case "$case_nftables"
printf '%s\n' '{"ip-forward-no-drop": true, "firewall-backend": "nftables"}' > "$case_nftables/daemon.json"
expect_cli 1 'NG: Docker の規則の方式は iptables ではありません' "$case_nftables" check

case_daemon_invalid=$temporary/check-daemon-invalid
make_case "$case_daemon_invalid"
printf '%s\n' '{"ip-forward-no-drop": true,' > "$case_daemon_invalid/daemon.json"
expect_cli 1 'NG: daemon.json を読めない' "$case_daemon_invalid" check

case_nochain=$temporary/check-nochain
make_case "$case_nochain"
rm -f "$case_nochain/fake/chain"
expect_cli 1 'NG: DOCKER-USER chain がありません' "$case_nochain" check

case_dns_bad=$temporary/check-dns-bad
make_case "$case_dns_bad"
printf '%s\n' 'LAN_IFACE=eth0' 'SLOT_DNS=bad dns!' > "$case_dns_bad/repo/.env"
expect_cli 1 'NG: SLOT_DNS' "$case_dns_bad" check

case_dns_dup=$temporary/check-dns-dup
make_case "$case_dns_dup"
printf '%s\n' 'LAN_IFACE=eth0' 'SLOT_DNS=1.1.1.1' 'SLOT_DNS=1.1.1.2' > "$case_dns_dup/repo/.env"
expect_cli 1 'NG: SLOT_DNS' "$case_dns_dup" check

case_dns_set=$temporary/check-dns-set
make_case "$case_dns_set"
printf '%s\n' 'LAN_IFACE=eth0' 'SLOT_DNS=192.0.2.53' > "$case_dns_set/repo/.env"
expect_cli 0 'OK: SLOT_DNS=192.0.2.53' "$case_dns_set" check

# ---- 2. remove: 段コンテナ・網・固定の規則を消し、利用者の規則は残す ----

case_remove=$temporary/remove
make_case "$case_remove"
printf '%s\n' 'aaa111 vpngwgui-slot-aaa111' 'bbb222 vpngwgui-slot-bbb222' > "$case_remove/fake/containers"
printf '%s\n' 'bridge' 'vpngwgui-out' 'vpngwgui-link-1' 'other-net' > "$case_remove/fake/networks"
write_full_chain "$case_remove"
expect_cli 0 '' "$case_remove" remove
[ ! -s "$case_remove/fake/containers" ] || fail 'slot containers remain after remove'
if grep -Eq '^(vpngwgui-out|vpngwgui-link-[0-9]+)$' "$case_remove/fake/networks"; then fail 'slot networks remain after remove'; fi
grep -Fxq 'bridge' "$case_remove/fake/networks" || fail 'remove deleted a network it does not own'
grep -Fxq 'other-net' "$case_remove/fake/networks" || fail 'remove deleted a foreign network'
if grep -Fq -- '-s 10.213.0.0/16' "$case_remove/fake/chain"; then fail 'fixed rule 1 remains after remove'; fi
if grep -Fq -- '-o vgw-l+ -j ACCEPT' "$case_remove/fake/chain"; then fail 'fixed rule 2 remains after remove'; fi
if grep -Fq -- '-i eth0 -o vgw-+ -j ACCEPT' "$case_remove/fake/chain"; then fail 'fixed rule 3 remains after remove'; fi
if grep -Fq -- '--ctstate RELATED,ESTABLISHED -j ACCEPT' "$case_remove/fake/chain" && grep -Fq -- '-i vgw-+ -o eth0' "$case_remove/fake/chain"; then fail 'fixed rule 4 remains after remove'; fi
grep -Fq -- '-A DOCKER-USER -p tcp --dport 22 -j ACCEPT' "$case_remove/fake/chain" || fail 'remove deleted a user rule'
grep -Fq -- '-A DOCKER-USER -j RETURN' "$case_remove/fake/chain" || fail 'remove deleted the Docker RETURN rule'

# 削除の途中の失敗は、失敗として報告する（網が消せないときは終了状態 1）。
case_remove_fail=$temporary/remove-fail
make_case "$case_remove_fail"
printf '%s\n' 'bbb222 vpngwgui-slot-bbb222' > "$case_remove_fail/fake/containers"
printf '%s\n' 'vpngwgui-out' > "$case_remove_fail/fake/networks"
FAIL_NET_RM=vpngwgui-out
expect_cli 1 '段の網を削除できません' "$case_remove_fail" remove
unset FAIL_NET_RM

# 削除の後の状態表示は、段コンテナ・網・固定の規則が残っていないことを示す。
expect_cli 0 'absent: fixed rules' "$case_remove" status
if printf '%s\n' "$last_output" | grep -Eq '^(present|residual):'; then fail 'status shows slot objects after remove'; fi

# ---- 3. status: 段コンテナ・網・固定の規則を読み取り専用で表示する ----

case_status=$temporary/status-ok
make_case "$case_status"
printf '%s\n' 'aaa111 vpngwgui-slot-aaa111' > "$case_status/fake/containers"
printf '%s\n' 'vpngwgui-out' > "$case_status/fake/networks"
write_full_chain "$case_status"
: > "$case_status/slot-worker.service"
expect_cli 0 'active: fixed rules (4/4)' "$case_status" status
printf '%s\n' "$last_output" | grep -Fq 'present: slot container vpngwgui-slot-aaa111' || fail 'status did not show the slot container'
printf '%s\n' "$last_output" | grep -Fq 'present: slot network vpngwgui-out' || fail 'status did not show the slot network'

# 常駐処理の unit があるのに固定の規則が無い場合は失敗する。
case_status_missing=$temporary/status-missing
make_case "$case_status_missing"
: > "$case_status_missing/slot-worker.service"
expect_cli 1 'missing: fixed rules' "$case_status_missing" status

# 常駐処理の unit が無いのに段の残骸がある場合は失敗する。
case_status_residual=$temporary/status-residual
make_case "$case_status_residual"
printf '%s\n' 'aaa111 vpngwgui-slot-aaa111' > "$case_status_residual/fake/containers"
expect_cli 1 'residual: slot container vpngwgui-slot-aaa111' "$case_status_residual" status

printf '%s\n' 'host-preparation slot-host cases passed'
