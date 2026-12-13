#!/bin/sh
# 責務: 手元から検証サーバ（LAN 役の作成、配布 bundle の送信と配置、片付け）を呼ぶ。実処理は検証サーバ上の lan-role.sh と verify-place-remote.sh が担う（多段 1.3）。
#
# 使い方（手元のリポジトリルートで実行する）:
#   VERIFY_SSH_PASSWORD=... sh e2e/hosted/lib/verify-place.sh lan-up       LAN 役を作り、外への通信を確かめる（失敗なら非 0）
#   VERIFY_SSH_PASSWORD=... sh e2e/hosted/lib/verify-place.sh lan-check    LAN 役から外への通信を確かめる
#   VERIFY_SSH_PASSWORD=... sh e2e/hosted/lib/verify-place.sh lan-down     LAN 役だけを消す（消せなければ非 0）
#   VERIFY_SSH_PASSWORD=... sh e2e/hosted/lib/verify-place.sh place        bundle を送り、検証・退避・停止・配置を行う（サーバ側の終了コードをそのまま返す）
#   VERIFY_SSH_PASSWORD=... sh e2e/hosted/lib/verify-place.sh status       配置と LAN 役の状態を表示する
#   VERIFY_SSH_PASSWORD=... sh e2e/hosted/lib/verify-place.sh teardown     退避してから Compose を止め、ホスト準備を解除し、LAN 役を消し、残留を検査する（残れば非 0）
#
# 環境変数: VERIFY_SSH_PASSWORD（必須。sshpass -e で渡す。ファイルには書かない）、VERIFY_HOST（既定 192.168.3.240）、VERIFY_USER（既定 ubuntu）、
#   VGW_PLACE_FAIL_AT（試験用の強制失敗。backup|stop|up のいずれか。verify-place-remote.sh の説明を参照）、
#   VGW_BUNDLE_FILE（配置に使う bundle を指定する。試験用。未指定なら作る）。
# 転送と順序: 呼び出しごとに手元の作業先（.cc-sdd-bootstrap/tmp/verify-place/run.XXXXXX）へ補助スクリプトと bundle を置き、
#   サーバ上で mktemp -d した作業先（~/vgw-lab/runs/run.XXXXXX）へ scp で送る（ssh の標準入力は使わない）。
#   その後、共有ロック（flock）を取ってから、LAN 役・配置・片付け・残留確認を同じロックの中で直列に行う。
#   サーバ側の作業先は、実行の終了時に消す（転送や実行の途中で失敗した場合は、手元から消しに行く）。手元の作業先も終了時に消す。
#   終了コードは、その処理の終了コードである。
# 注意: SSH のホスト鍵は固定しない（StrictHostKeyChecking=no）。検証専用の使い捨てサーバのための許容であり、本番の鍵管理には使わない。

set -eu

root=$(CDPATH='' cd -- "$(dirname -- "$0")/../../.." && pwd)
host=${VERIFY_HOST:-192.168.3.240}
user=${VERIFY_USER:-ubuntu}
remote_dir=/home/ubuntu/vgw-lab
work=$root/.cc-sdd-bootstrap/tmp/verify-place

die() { printf '%s\n' "$*" >&2; exit 1; }
usage() { die '使い方: verify-place.sh {lan-up|lan-check|lan-down|place|status|teardown}'; }

[ "$#" -eq 1 ] || usage
command_name=$1
[ -n "${VERIFY_SSH_PASSWORD:-}" ] || die 'VERIFY_SSH_PASSWORD を環境変数で指定してください'
command -v sshpass >/dev/null 2>&1 || die 'sshpass が必要です'

ssh_opts='-o StrictHostKeyChecking=no -o ConnectTimeout=10'

# 呼び出しごとの手元の作業先（mktemp -d）。終了時に、サーバ側の作業先の後始末と合わせて消す
mkdir -p "$work"
remote_run=
cleanup() {
  # サーバ側の作業先が決まっていれば消す（成功時は実行の trap が既に消しているため、無害な再実行になる）
  if [ -n "$remote_run" ]; then
    SSHPASS=$VERIFY_SSH_PASSWORD sshpass -e ssh $ssh_opts "$user@$host" "rm -rf $remote_run" >/dev/null 2>&1 || true
  fi
  if [ -n "${run_dir:-}" ]; then rm -rf "$run_dir"; fi
}
# 作業先を作る前から trap を設定しておく（作成の途中で失敗しても run.* を残さない）
trap 'cleanup' EXIT
run_dir=$(mktemp -d "$work/run.XXXXXX")
payload=$run_dir/payload
mkdir -p "$payload"

# 補助スクリプト（と、必要なら bundle）を手元の作業先へ置く
stage_payload() {
  cp "$root/e2e/hosted/lib/lan-role.sh" "$payload/lan-role.sh"
  cp "$root/e2e/hosted/lib/verify-place-remote.sh" "$payload/verify-place-remote.sh"
  if [ -n "${1:-}" ]; then cp "$1" "$payload/bundle.tar.gz"; fi
}

# サーバ上に、この呼び出し専用の作業先を作る（mktemp -d）。返ったパスは形式を検査してから使う
make_remote_run() {
  got=$(SSHPASS=$VERIFY_SSH_PASSWORD sshpass -e ssh $ssh_opts "$user@$host" "mkdir -p $remote_dir/runs && mktemp -d $remote_dir/runs/run.XXXXXX") \
    || die "サーバ上に作業先を作れません"
  case "$got" in
    "$remote_dir"/runs/run.??????) remote_run=$got ;;
    *) die "作業先のパスが想定と違います: $got" ;;
  esac
}

# payload を scp で作業先へ送る（ssh の標準入力は使わない）
send_payload() {
  SSHPASS=$VERIFY_SSH_PASSWORD sshpass -e scp $ssh_opts "$payload"/* "$user@$host:$remote_run/" \
    || die "scp で payload を送れません"
}

# 共有ロックを取ってから、作業先の中で $1（sh のコマンド列。$RUN を参照できる）を実行する。実行の終了時に作業先を消す
run_locked() {
  SSHPASS=$VERIFY_SSH_PASSWORD sshpass -e ssh $ssh_opts "$user@$host" \
    "flock -n $remote_dir/run.lock sh -c 'set -eu; RUN=$remote_run; trap \"rm -rf $remote_run\" EXIT; cd \"\$RUN\"; $1'"
}

# 作業先を作る → payload を送る → ロックを取って実行する
send_and_run() {
  make_remote_run
  send_payload
  run_locked "$1"
}

lan_up() { stage_payload; send_and_run "sh \"\$RUN/lan-role.sh\" up && sh \"\$RUN/lan-role.sh\" check"; }
lan_check() { stage_payload; send_and_run "sh \"\$RUN/lan-role.sh\" check"; }
lan_down() { stage_payload; send_and_run "sh \"\$RUN/lan-role.sh\" down"; }

# 配置: bundle を作り（または指定を使い）、LAN 役・検証・退避・停止・配置をサーバ側で直列に行う
place() {
  if [ -n "${VGW_BUNDLE_FILE:-}" ]; then
    bundle=$VGW_BUNDLE_FILE
  else
    version=multihop-1.3-$(git -C "$root" rev-parse --short HEAD)
    sh "$root/scripts/build-compose-bundle.sh" "$version" "$run_dir/bundle.tar.gz"
    bundle=$run_dir/bundle.tar.gz
  fi
  fail_at=${VGW_PLACE_FAIL_AT:-}
  # 試験用の値は既知の段の名前だけを許す（リモートの命令へそのまま埋め込むため）
  case "$fail_at" in
    ''|backup|stop|up) ;;
    *) die "VGW_PLACE_FAIL_AT は backup・stop・up のいずれかです: $fail_at" ;;
  esac
  stage_payload "$bundle"
  send_and_run "sh \"\$RUN/lan-role.sh\" up && sudo env VGW_PLACE_FAIL_AT=$fail_at sh \"\$RUN/verify-place-remote.sh\" place \"\$RUN/bundle.tar.gz\""
}

status() {
  stage_payload
  send_and_run "sudo sh \"\$RUN/verify-place-remote.sh\" status; sh \"\$RUN/lan-role.sh\" status"
}

# 片付け: 退避 → Compose の停止 → ホスト準備の解除 → LAN 役の削除 → 残留の検査。どこかで失敗すれば非 0
teardown() {
  stage_payload
  send_and_run "sudo sh \"\$RUN/verify-place-remote.sh\" teardown && sh \"\$RUN/lan-role.sh\" down && sudo sh \"\$RUN/verify-place-remote.sh\" residue"
}

case "$command_name" in
  lan-up) lan_up ;;
  lan-check) lan_check ;;
  lan-down) lan_down ;;
  place) place ;;
  status) status ;;
  teardown) teardown ;;
  *) usage ;;
esac
