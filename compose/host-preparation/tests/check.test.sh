#!/bin/sh
# 責務: 前提を満たす環境で check が合格することを、隔離した環境で確かめる
set -eu
source_root=$(CDPATH='' cd -- "$(dirname -- "$0")/../../.." && pwd)
temporary=$(mktemp -d)
trap 'rm -rf "$temporary"' EXIT HUP INT TERM
tree=$temporary/tree
base=$temporary/base
mkdir -p "$tree/compose/host-preparation" "$base" "$temporary/repo"
cp "$source_root/compose/host-preparation.sh" "$tree/compose/host-preparation.sh"
cp -R "$source_root/compose/host-preparation/." "$tree/compose/host-preparation/"
printf '%s\n' 'ID=debian' 'VERSION_ID="12"' > "$temporary/os-release"
printf '%s\n' 'LAN_IFACE=eth0' > "$temporary/repo/.env"
cat > "$tree/compose/host-preparation/paths.sh" <<EOF
hp_os_release_path='$temporary/os-release'
hp_repo_root='$temporary/repo'
hp_state_dir='$temporary/state'
hp_docker_daemon_config_path='$temporary/daemon.json'
hp_sysctl_config_path='$temporary/sysctl.conf'
hp_boot_guard_unit_path='$temporary/guard.service'
hp_boot_guard_docker_requires_path='$temporary/guard.requires/link'
hp_boot_guard_rules_path='$temporary/guard.nft'
hp_host_ctl_dir='$temporary/host-ctl'
hp_host_reboot_path_unit_path='$temporary/reboot.path'
hp_host_reboot_service_unit_path='$temporary/reboot.service'
hp_host_reboot_exec_path='$temporary/reboot.exec'
hp_host_reboot_enable_link_path='$temporary/reboot.enabled'
hp_host_reboot_spool_dir='$temporary/spool'
EOF

for command in awk cat chmod chown cmp dirname flock grep head id ip iptables jq ln mkdir mktemp mv nft readlink rm rmdir sed sleep sort stat sysctl systemctl tr sha256sum; do
  command_path=$(command -v "$command")
  ln -s "$command_path" "$base/$command"
done
rm -f "$base/id" "$base/ip" "$base/nft" "$base/getent" "$base/dpkg-query" "$base/iptables"
# DOCKER-USER の確認（Docker が動いているときだけ呼ばれる）は、常に存在する偽の iptables で通す。
cat > "$base/iptables" <<'STUB'
#!/bin/sh
exit 0
STUB
chmod +x "$base/iptables"
cat > "$base/id" <<'STUB'
#!/bin/sh
[ "$1" = -u ] && { printf '%s\n' "${FIX_UID:-0}"; exit 0; }
exec /usr/bin/id "$@"
STUB
cat > "$base/ip" <<'STUB'
#!/bin/sh
case "$*" in
  '-o route show default') printf '%s\n' 'default via 192.0.2.1 dev eth9' ;;
  'link show dev eth0') [ "${FIX_LINK:-yes}" = yes ] ;;
  *) exit 1 ;;
esac
STUB
cat > "$base/nft" <<'STUB'
#!/bin/sh
[ "${FIX_NFT:-yes}" = yes ] && [ "$1" = -c ]
STUB
cat > "$base/getent" <<'STUB'
#!/bin/sh
case "$1:$2" in
  passwd:10001) [ "${FIX_GETENT_ERROR:-no}" = yes ] && exit 3; [ "${FIX_RESERVED_UID:-no}" = yes ] && { printf '%s\n' 'reserved:x:10001:10001:reserved:/nonexistent:/usr/sbin/nologin'; exit 0; }; exit 2 ;;
  group:10001) [ "${FIX_GETENT_ERROR:-no}" = yes ] && exit 3; [ "${FIX_RESERVED_GID:-no}" = yes ] && { printf '%s\n' 'reserved:x:10001:'; exit 0; }; exit 2 ;;
  *) exit 2 ;;
esac
STUB
cat > "$base/dpkg-query" <<'STUB'
#!/bin/sh
exit 1
STUB
chmod +x "$base/id" "$base/ip" "$base/nft" "$base/getent" "$base/dpkg-query"

# 前提を満たす環境で check が合格し、ホストの状態と .env を変えないことを確かめる。
printf '%s\n' 'ID=debian' 'VERSION_ID="12"' > "$temporary/os-release"
printf '%s\n' 'LAN_IFACE=eth0' > "$temporary/repo/.env"
FIX_UID=0 FIX_LINK=yes FIX_NFT=yes FIX_RESERVED_UID=no FIX_RESERVED_GID=no FIX_GETENT_ERROR=no
export FIX_UID FIX_LINK FIX_NFT FIX_RESERVED_UID FIX_RESERVED_GID FIX_GETENT_ERROR
cp "$temporary/repo/.env" "$temporary/env.before"
output=$(PATH="$base" /bin/sh "$tree/compose/host-preparation.sh" check 2>&1) || { printf '%s\n' "$output" >&2; exit 1; }
for line in 'OK: 対応 OS' 'OK: root' 'OK: nftables 構文検査' 'OK: LAN_IFACE=eth0' 'Docker 未導入'; do
  printf '%s\n' "$output" | grep -Fq "$line"
done
[ ! -e "$temporary/state" ]
/usr/bin/cmp "$temporary/env.before" "$temporary/repo/.env"
printf '%s\n' 'host-preparation check: OK'
