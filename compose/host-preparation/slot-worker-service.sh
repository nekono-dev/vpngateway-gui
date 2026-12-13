#!/bin/sh
# 責務: slot worker の systemd unit を安全に配置・撤去する。
hp_slot_worker_unit_path=${hp_slot_worker_unit_path:-${hp_boot_guard_unit_path%/*}/vpngwgui-slot-worker.service}
hp_slot_worker_unit_name=${hp_slot_worker_unit_name:-vpngwgui-slot-worker.service}
# shellcheck disable=SC2154

hp_slot_worker_unit_content() {
  # 準備（ExecStartPre、--prepare）は Docker の起動後に、起動のたびに一度だけ走る。ExecStart（--run）は巡回だけ行う。
  printf '[Unit]\nDescription=VPN Gateway GUI slot request worker\nAfter=docker.service\nRequires=docker.service\n\n[Service]\nType=simple\nExecStartPre=/bin/sh %s/host-preparation/slot-worker.sh --prepare\nExecStart=/bin/sh %s/host-preparation/slot-worker.sh --run\nRestart=always\nRestartSec=2\n\n[Install]\nWantedBy=multi-user.target\n' "$script_dir" "$script_dir"
}

hp_apply_slot_worker() {
  # 規則と依頼の置き場の準備は、この関数では直接行わない。unit の ExecStartPre が、Docker の起動後に行う。
  temporary="${hp_slot_worker_unit_path}.tmp.$$"
  mkdir -p "${hp_slot_worker_unit_path%/*}" || return 1
  (umask 022; hp_slot_worker_unit_content > "$temporary") || return 1
  if ! chmod 0644 "$temporary" || ! chown root:root "$temporary" || ! mv -f "$temporary" "$hp_slot_worker_unit_path"; then
    rm -f "$temporary"
    return 1
  fi
  # restart は、停止中なら起動、稼働中なら作り直しになり、どちらでも ExecStartPre（準備）が必ず一度走る。
  systemctl daemon-reload && systemctl enable "$hp_slot_worker_unit_name" && systemctl restart "$hp_slot_worker_unit_name"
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
