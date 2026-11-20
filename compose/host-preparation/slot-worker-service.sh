#!/bin/sh
# 責務: slot worker の systemd unit を安全に配置・撤去する。
hp_slot_worker_unit_path=${hp_slot_worker_unit_path:-${hp_boot_guard_unit_path%/*}/vpngwgui-slot-worker.service}
hp_slot_worker_unit_name=${hp_slot_worker_unit_name:-vpngwgui-slot-worker.service}
# shellcheck disable=SC2154

hp_slot_worker_unit_content() {
  printf '[Unit]\nDescription=VPN Gateway GUI slot request worker\nAfter=docker.service\nRequires=docker.service\n\n[Service]\nType=simple\nExecStart=/bin/sh %s/host-preparation/slot-worker.sh\nRestart=always\nRestartSec=2\n\n[Install]\nWantedBy=multi-user.target\n' "$script_dir"
}

hp_apply_slot_worker() {
  temporary="${hp_slot_worker_unit_path}.tmp.$$"
  mkdir -p "${hp_slot_worker_unit_path%/*}" || return 1
  (umask 022; hp_slot_worker_unit_content > "$temporary") || return 1
  if ! chmod 0644 "$temporary" || ! chown root:root "$temporary" || ! mv -f "$temporary" "$hp_slot_worker_unit_path"; then
    rm -f "$temporary"
    return 1
  fi
  systemctl daemon-reload && systemctl enable --now "$hp_slot_worker_unit_name"
}

hp_remove_slot_worker() {
  if [ -e "$hp_slot_worker_unit_path" ]; then
    if ! grep -Fq 'ExecStart=/bin/sh ' "$hp_slot_worker_unit_path"; then
      printf '%s\n' 'host-preparation: slot worker unit が製品内容と異なります' >&2
      return 1
    fi
    systemctl disable --now "$hp_slot_worker_unit_name" || return 1
    rm -f "$hp_slot_worker_unit_path" || return 1
    systemctl daemon-reload || return 1
  fi
}
