#!/bin/sh
# 責務: apply が各段階を正しい順に実行することを確かめる
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/../../.." && pwd)
temporary=$(mktemp -d)
trap 'rm -rf "$temporary"' EXIT HUP INT TERM
tree="$temporary/tree"
mkdir -p "$tree/host/prepare"
cp "$root/host/prepare.sh" "$tree/host/prepare.sh"
cli="$tree/host/prepare.sh"
record="$temporary/calls"
export record
cat > "$tree/host/prepare/paths.sh" <<'PATHS'
hp_os_release_path=/dev/null
hp_repo_root=/tmp
hp_state_dir="$record.state"
hp_docker_daemon_config_path="$record.daemon.json"
hp_sysctl_config_path="$record.sysctl"
hp_boot_guard_unit_path="$record.guard"
hp_boot_guard_docker_requires_path="$record.requires"
hp_boot_guard_rules_path="$record.rules"
PATHS
cat > "$tree/host/prepare/common.sh" <<'COMMON'
hp_error() { printf 'ERROR:%s\n' "$*" >&2; exit 1; }
hp_check_prerequisites() { printf 'static\n' >> "$record"; [ "${FAIL-}" != static ]; }
COMMON
cat > "$tree/host/prepare/docker-install.sh" <<'DOCKER'
hp_docker_prepare() { printf 'docker-prepare\n' >> "$record"; [ "${FAIL-}" != docker ] && [ "${CONSENT-yes}" = yes ] && [ "${TTY-yes}" = yes ]; }
hp_docker_assess() { printf 'docker-assess\n' >> "$record"; printf '%s\n' "${ASSESS-ready}"; }
hp_docker_engine_version() { printf '%s\n' 28.0.0; }
DOCKER
cat > "$tree/host/prepare/host-reboot.sh" <<'HOST'
hp_check_host_reboot_accounts() { printf 'accounts\n' >> "$record"; [ "${FAIL-}" != accounts ]; }
hp_apply_host_reboot() { printf 'host-reboot\n' >> "$record"; [ "${FAIL-}" != host ]; }
HOST
cat > "$tree/host/prepare/slot-worker-service.sh" <<'SLOT'
hp_apply_slot_worker() { printf 'slot-worker\n' >> "$record"; [ "${FAIL-}" != slot-worker ]; }
hp_remove_slot_worker() { :; }
SLOT
cat > "$tree/host/prepare/web-tls.sh" <<'TLS'
hp_check_web_tls() { printf 'web-tls-check\n' >> "$record"; }
hp_apply_web_tls() { printf 'web-tls\n' >> "$record"; }
TLS
cat > "$tree/host/prepare/state.sh" <<'STATE'
hp_state_initialize() { printf 'state\n' >> "$record"; mkdir -p "$hp_state_dir"; }
STATE
cat > "$tree/host/prepare/sysctl.sh" <<'SYSCTL'
hp_apply_sysctl() { printf 'sysctl\n' >> "$record"; [ "${FAIL-}" != sysctl ]; }
SYSCTL
cat > "$tree/host/prepare/docker-forward.sh" <<'FORWARD'
hp_apply_docker_forward() { printf 'docker-forward\n' >> "$record"; [ "${FAIL-}" != docker-forward ]; }
hp_check_firewall_backend() { printf 'firewall-backend\n' >> "$record"; [ "${FAIL-}" != firewall ]; }
FORWARD
cat > "$tree/host/prepare/boot-guard.sh" <<'GUARD'
hp_apply_boot_guard() { printf 'boot-guard\n' >> "$record"; [ "${FAIL-}" != guard ]; }
GUARD
run_case() {
  expected=$1; shift
  : > "$record"
  rm -rf "$record.state" "$record.daemon.json"
  if env record="$record" "$@" sh "$cli" apply >"$temporary/output" 2>&1; then result=ok; else result=fail; fi
  [ "$result" = "$expected" ] || { cat "$temporary/output" >&2; printf 'unexpected result: %s\n' "$result" >&2; exit 1; }
}
expect_calls() {
  expected=$1
  actual=$(cat "$record")
  [ "$actual" = "$expected" ] || { printf 'calls mismatch\nexpected:\n%s\nactual:\n%s\n' "$expected" "$actual" >&2; exit 1; }
}
run_case ok
[ "$(grep -Fc 'Docker Engine 28.0.0 と Compose plugin を確認しました。' "$temporary/output")" -eq 1 ]
expect_calls 'static
web-tls-check
docker-prepare
docker-assess
firewall-backend
accounts
state
sysctl
boot-guard
host-reboot
docker-forward
slot-worker
web-tls'
printf '%s\n' 'apply-order: OK'
