#!/bin/sh
# 責務: remove が、所有している各設定（sysctl・boot guard・再起動の仕組み）を解除し、state を消すことを確かめる
# shellcheck disable=SC2030,SC2031
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/../../.." && pwd)
temporary=$(mktemp -d)
trap 'rm -rf "$temporary"' EXIT HUP INT TERM
# state の権限確認に使う stat を、隔離した state だけ root 所有に見せる偽物にする。
mkdir -p "$temporary/remove-bin"
cat > "$temporary/remove-bin/stat" <<'EOF'
#!/bin/sh
case "$*" in
  *"$STATE_DIR"*)
    if [ "$1" = -c ] && [ "$2" = '%u:%g %a' ]; then
      case "$3" in "$STATE_PATH") printf '%s\n' '0:0 600' ;; *) printf '%s\n' '0:0 700' ;; esac
      exit 0
    fi
    ;;
esac
exec /usr/bin/stat "$@"
EOF
chmod +x "$temporary/remove-bin/stat"
remove_case() (
tree="$temporary/classification-tree"
state_dir="$temporary/classification-state"
repo="$temporary/classification-repo"
mkdir -p "$tree/compose"
cp "$root/compose/host-preparation.sh" "$tree/compose/host-preparation.sh"
cp -R "$root/compose/host-preparation" "$tree/compose/host-preparation"
mkdir -m 0700 "$state_dir" "$repo"
printf '%s\n' 'LAN_IFACE=eth0' > "$repo/.env"
cat > "$tree/compose/host-preparation/paths.sh" <<EOF
# 責務: テスト用の隔離パスを定義する
hp_os_release_path='$temporary/class-os-release'
hp_repo_root='$repo'
hp_state_dir='$state_dir'
hp_docker_daemon_config_path='$temporary/daemon.json'
hp_sysctl_config_path='$temporary/class-sysctl.conf'
hp_boot_guard_unit_path='$temporary/class-boot-guard.service'
hp_boot_guard_docker_requires_path='$temporary/class-docker.requires/vpngwgui-boot-guard.service'
hp_boot_guard_rules_path='$temporary/class-boot-guard.nft'
hp_host_ctl_dir='$temporary/class-host-ctl'
hp_host_reboot_path_unit_path='$temporary/class-host-reboot.path'
hp_host_reboot_service_unit_path='$temporary/class-host-reboot.service'
hp_host_reboot_exec_path='$temporary/class-host-reboot'
hp_host_reboot_enable_link_path='$temporary/class-host-reboot.enabled'
hp_host_reboot_spool_dir='$temporary/class-host-reboot-spool'
EOF
cat > "$state_dir/state.json" <<'EOF'
{"version":1,"sysctl":[{"key":"net.ipv4.ip_forward","original":"0","applied":"1"}],"boot_guard":{"interface":"eth0","status":"applied"},"host_reboot":{"status":"applied","directory":"/tmp/host-ctl","directory_identity":"missing","helper":"/tmp/host-reboot","path_unit":"/tmp/host-reboot.path","service_unit":"/tmp/host-reboot.service","enable_link":"/tmp/host-reboot.enabled","spool":"/tmp/host-reboot-spool"}}
EOF
chmod 0600 "$state_dir/state.json"
export PATH="$temporary/remove-bin:/usr/bin:/bin" STATE_DIR="$state_dir" STATE_PATH="$state_dir/state.json"
cat > "$temporary/classification-test.sh" <<EOF
#!/bin/sh
set -eu
. '$tree/compose/host-preparation/paths.sh'
. '$tree/compose/host-preparation/common.sh'
. '$tree/compose/host-preparation/state.sh'
. '$tree/compose/host-preparation/sysctl.sh'
. '$tree/compose/host-preparation/boot-guard.sh'
. '$tree/compose/host-preparation/host-reboot.sh'
. '$tree/compose/host-preparation/status.sh'
. '$tree/compose/host-preparation/remove.sh'
hp_sysctl_preflight() { printf '%s\\n' OWNED; }
hp_host_reboot_preflight() { printf '%s\\n' OWNED; }
hp_boot_guard_preflight() { printf '%s\\n' OWNED; }
hp_remove_host_reboot() { printf '%s\\n' 'removed host reboot'; }
hp_remove_sysctl() { printf '%s\\n' 'removed sysctl'; }
hp_remove_boot_guard() { printf '%s\\n' 'removed boot guard'; }
hp_remove
EOF
if /bin/sh "$temporary/classification-test.sh" > "$temporary/classification.out" 2>&1; then
  :
else
  cat "$temporary/classification.out" >&2
  exit 1
fi
grep -Fq '解除済み: host_reboot' "$temporary/classification.out"
grep -Fq '解除済み: sysctl' "$temporary/classification.out"
grep -Fq '解除済み: boot_guard' "$temporary/classification.out"
[ ! -e "$state_dir/state.json" ]
)
remove_case
printf '%s\n' 'host-preparation remove: OK'
