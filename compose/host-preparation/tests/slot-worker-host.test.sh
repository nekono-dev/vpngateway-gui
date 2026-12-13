#!/bin/sh
# 責務: slot worker の固定の転送規則（DOCKER-USER の 4 行）、ロック、依頼の置き場の所有者、LAN 名の検査、配置と Docker の起動順を偽のコマンドで検証する。
# shellcheck disable=SC2031 # 副シェルは temporary を書き換えず、参照するだけ
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/../../.." && pwd)
temporary=$(mktemp -d)
worker_pid=
# 終了時は起動した worker を SIGKILL で止め、一時ファイルを消す。
cleanup() {
  if [ -n "$worker_pid" ]; then
    kill -KILL "$worker_pid" 2>/dev/null || :
  fi
  rm -rf "$temporary"
}
trap cleanup EXIT HUP INT TERM

fail() {
  printf '%s\n' "slot-worker-host test failed: $*" >&2
  exit 1
}

state="$temporary/state"
log="$temporary/order.log"
unit="$temporary/unit/vpngwgui-slot-worker.service"
rules="$state/docker-user"
requests="$temporary/requests"
noenv_root="$temporary/noenv"
mkdir -p "$temporary/bin" "$state" "$requests" "$temporary/responses" "$temporary/processed" "$temporary/resolv" "$temporary/env" "$temporary/unit"
: > "$log"
printf 'LAN_IFACE=lan0\n' > "$temporary/env/.env"
printf '[]\n' > "$temporary/registry.json"

# 偽の iptables。DOCKER-USER の規則を state の行（接頭辞 -A DOCKER-USER を除いた規則の並び）として持つ。読み取り（-S）は状態を変えない。
cat > "$temporary/bin/iptables" <<'MOCK'
#!/bin/sh
printf 'iptables %s\n' "$*" >> "$ORDER_LOG"
[ "${1-}" = -w ] && shift
if [ -f "$FAKE_STATE/no-chain" ]; then printf '%s\n' 'iptables: No chain/target/match by that name.' >&2; exit 1; fi
[ -f "$FAKE_STATE/docker-user" ] || : > "$FAKE_STATE/docker-user"
case "${1-}" in
  -S)
    if [ "${2-}" != DOCKER-USER ]; then exit 1; fi
    printf '%s\n' '-N DOCKER-USER'
    awk '{ print "-A DOCKER-USER " $0 }' "$FAKE_STATE/docker-user" ;;
  *) printf '%s\n' "unexpected iptables call: $*" >&2; exit 1 ;;
esac
MOCK

# 偽の iptables-restore。--noflush の後の -F DOCKER-USER で空にし、-A 行を積む。COMMIT が無い入力は反映しない。
# 規則を変えるたびに、反映後の状態を snapshots に記録する（途中状態の検査に使う）。
cat > "$temporary/bin/iptables-restore" <<'MOCK'
#!/bin/sh
printf 'iptables-restore %s\n' "$*" >> "$ORDER_LOG"
[ "${1-}" = -w ] && shift
if [ -f "$FAKE_STATE/no-chain" ]; then exit 1; fi
new="$FAKE_STATE/docker-user.new"
cp "$FAKE_STATE/docker-user" "$new"
committed=0
seen_filter=0
while IFS= read -r line; do
  case "$line" in
    '*filter') seen_filter=1 ;;
    '-F DOCKER-USER') : > "$new" ;;
    '-A DOCKER-USER '*) printf '%s\n' "${line#-A DOCKER-USER }" >> "$new" ;;
    COMMIT) committed=1 ;;
    ':DOCKER-USER - [0:0]') : ;;
    *) printf '%s\n' "unexpected restore line: $line" >&2; exit 1 ;;
  esac
done
if [ "$seen_filter" -ne 1 ] || [ "$committed" -ne 1 ]; then rm -f "$new"; exit 1; fi
mv "$new" "$FAKE_STATE/docker-user"
{ printf '%s\n' '--'; cat "$FAKE_STATE/docker-user"; } >> "$FAKE_STATE/snapshots"
MOCK

# 偽の chown。所有者の指定と対象を擬似的な所有者として state に記録する（実際の所有者は変えない）。
cat > "$temporary/bin/chown" <<'MOCK'
#!/bin/sh
printf 'chown %s\n' "$*" >> "$ORDER_LOG"
printf '%s %s\n' "$1" "$2" > "$FAKE_STATE/owner"
MOCK

# 偽の systemctl。unit の定義（ExecStartPre・ExecStart）を読んで systemd の動きを模擬する。
# restart は、稼働中なら止めてから、Docker が止まっていれば先に起動し、ExecStartPre を実行し、ExecStart を記録する（実行はしない）。
cat > "$temporary/bin/systemctl" <<'MOCK'
#!/bin/sh
printf 'systemctl %s\n' "$*" >> "$ORDER_LOG"
case "$*" in
  daemon-reload|'enable '*) exit 0 ;;
  'restart '*)
    if [ -f "$FAKE_STATE/service-running" ]; then
      printf '%s\n' 'service stop' >> "$ORDER_LOG"
      rm -f "$FAKE_STATE/service-running"
    fi
    if [ ! -f "$FAKE_STATE/docker-active" ]; then
      if [ -f "$FAKE_STATE/docker-fails" ]; then printf '%s\n' 'Job for docker.service failed' >&2; exit 1; fi
      printf '%s\n' 'docker start' >> "$ORDER_LOG"
      : > "$FAKE_STATE/docker-active"
      rm -f "$FAKE_STATE/no-chain"
    fi
    pre=$(sed -n 's/^ExecStartPre=//p' "$UNIT_PATH")
    if ! sh -c "$pre"; then printf '%s\n' 'ExecStartPre failed' >&2; exit 1; fi
    start=$(sed -n 's/^ExecStart=//p' "$UNIT_PATH")
    printf 'service start %s\n' "$start" >> "$ORDER_LOG"
    : > "$FAKE_STATE/service-running"
    exit 0 ;;
  *) printf '%s\n' "unexpected systemctl call: $*" >&2; exit 1 ;;
esac
MOCK
chmod +x "$temporary/bin/iptables" "$temporary/bin/iptables-restore" "$temporary/bin/chown" "$temporary/bin/systemctl"

export ORDER_LOG="$log" FAKE_STATE="$state" UNIT_PATH="$unit"
export SLOT_REQUEST_DIR="$requests" SLOT_RESPONSE_DIR="$temporary/responses" SLOT_PROCESSED_DIR="$temporary/processed" SLOT_RESOLV_DIR="$temporary/resolv" SLOT_ENV_ROOT="$temporary/env" SLOT_VENDORS_DIR="$temporary/vendors" DEVICE_REGISTRY_FILE="$temporary/registry.json" SLOT_DNS=1.1.1.1
SLOT_LOCK_FILE="$temporary/slot-worker.lock"
SLOT_LOCK_WAIT=5
export SLOT_LOCK_FILE SLOT_LOCK_WAIT
export PATH="$temporary/bin:$PATH"

# 利用者の規則（固定の規則の後ろに残ること）。接頭辞を除いた形で持つ。
user_rule='-p tcp -m tcp --dport 9 -j ACCEPT'
# 期待する固定の規則 4 行（LAN 名を引数に取る）。接頭辞を除いた形。
expected_fixed() {
  printf '%s\n' \
    '-s 10.213.0.0/16 ! -o vgw-l+ -j DROP' \
    '-i vgw-l+ -o vgw-l+ -j ACCEPT' \
    "-i $1 -o vgw-+ -j ACCEPT" \
    "-i vgw-+ -o $1 -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT"
}
# 古い複製・順序の乱れ・旧 LAN 名の規則を含む初期状態（利用者の規則が先頭）。
reset_state() {
  rm -f "$rules" "$state/owner" "$state/no-chain" "$state/snapshots" "$state/docker-active" "$state/docker-fails" "$state/service-running"
  {
    printf '%s\n' "$user_rule"
    printf '%s\n' '-i vgw-l+ -o vgw-l+ -j ACCEPT'
    printf '%s\n' '-s 10.213.0.0/16 ! -o vgw-l+ -j DROP'
    printf '%s\n' '-i lan0 -o vgw-+ -j ACCEPT'
    printf '%s\n' '-i vgw-l+ -o vgw-l+ -j ACCEPT'
  } > "$rules"
  : > "$log"
  : > "$state/snapshots"
  touch "$state/docker-active"
}
# 規則が「固定の 4 行（決めた順）、その後ろに利用者の規則 1 行」だけであることを比べる。引数: LAN 名 説明
expect_rules() {
  { expected_fixed "$1"; printf '%s\n' "$user_rule"; } > "$temporary/expected.txt"
  if ! cmp -s "$temporary/expected.txt" "$rules"; then
    printf 'rules mismatch (%s)\nexpected:\n%s\nactual:\n%s\n' "$2" "$(cat "$temporary/expected.txt")" "$(cat "$rules")" >&2
    fail "$2"
  fi
}
# 依頼の置き場の所有者は擬似の uid 10001 にし、対象は実パスで記号リンクではないこと。
expect_owner() {
  [ -f "$state/owner" ] || fail "$1: chown was not called"
  [ "$(cat "$state/owner")" = "10001:10001 $requests" ] || fail "$1: owner record is $(cat "$state/owner")"
  [ ! -L "$requests" ] || fail "$1: request dir is a symlink"
  mode=$(stat -c %a "$requests")
  [ "$mode" = 700 ] || fail "$1: request dir mode is $mode, expected 700"
}
# 擬似の uid 10001 の主体が依頼の置き場に書けるか。所有者が 10001 で、所有者の書き込みビットがあること。
can_write_requests_as_api() {
  owner_uid=$(cut -d' ' -f1 "$state/owner" | cut -d: -f1)
  [ "$owner_uid" = 10001 ] || return 1
  mode=$(stat -c %a "$requests")
  owner_digit=${mode%??}
  [ $((owner_digit & 2)) -ne 0 ]
}
# worker を --prepare で 1 回実行する。
prepare() {
  timeout 10 sh "$root/compose/host-preparation/slot-worker.sh" --prepare
}
# LAN_IFACE の値を .env に書いて、準備を実行する。
prepare_with_lan() {
  printf 'LAN_IFACE=%s\n' "$1" > "$temporary/env/.env"
  prepare
}
# 配置（hp_apply_slot_worker）を、偽の systemctl の上で実行する。
place() {
  (
    script_dir="$root/compose"
    hp_slot_worker_unit_path="$unit"
    . "$root/compose/host-preparation/slot-worker-service.sh"
    hp_apply_slot_worker
  )
}
# 途中状態の検査: 規則を変えた各時点で、規則 1 が存在し、自前の ACCEPT 系（規則 2〜4）より前にあること。
expect_invariant_in_snapshots() {
  awk '
    /^--$/ { if (n) check(); n = 0; idx1 = 0; first_accept = 0; next }
    {
      n++
      if ($0 == "-s 10.213.0.0/16 ! -o vgw-l+ -j DROP" && !idx1) idx1 = n
      if (($0 ~ /^-i vgw-l\+ -o vgw-l\+ -j ACCEPT$/ || $0 ~ /^-i [^ ]+ -o vgw-\+ -j ACCEPT$/ || $0 ~ /^-i vgw-\+ -o [^ ]+ -m conntrack/) && !first_accept) first_accept = n
    }
    END { if (n) check(); exit bad }
    function check() {
      if (!idx1) { print "snapshot without rule 1"; bad = 1 }
      else if (first_accept && first_accept < idx1) { print "snapshot with an accept rule before rule 1"; bad = 1 }
    }
  ' "$state/snapshots" || fail 'rule 1 was not in front of the accept rules at every step'
}
# ログ中の指定の行の数。
count_log() {
  grep -c -- "$1" "$log" || :
}

# 1. 初期状態から 1 回実行すると、4 行が決めた順で先頭に 1 組だけ入り、利用者の規則が後ろに残る。
reset_state
prepare || fail 'prepare failed on the initial state'
expect_rules lan0 'first run'
expect_owner 'first run'
can_write_requests_as_api || fail 'API uid 10001 cannot write the request directory'

# 2. 何度実行しても、同じ状態のまま（重複しない）。
prepare || fail 'prepare failed on the second run'
expect_rules lan0 'second run'
prepare || fail 'prepare failed on the third run'
expect_rules lan0 'third run'
expect_owner 'repeat run'

# 3. 同じ規則が 2 件ある初期状態（実際の重複）からも、1 組だけになる。
reset_state
printf '%s\n' '-i vgw-l+ -o vgw-l+ -j ACCEPT' '-i vgw-l+ -o vgw-l+ -j ACCEPT' >> "$rules"
prepare || fail 'prepare failed on duplicated rules'
expect_rules lan0 'duplicated initial state'

# 4. LAN_IFACE を lan0 から lan1 に変えて再適用すると、旧 LAN 名の許可は残らず、4 行が 1 組になる。
prepare_with_lan lan1 || fail 'prepare failed after LAN_IFACE change'
expect_rules lan1 'LAN_IFACE changed to lan1'
if grep -q 'lan0' "$rules"; then fail 'a rule for the old LAN interface remained'; fi
printf 'LAN_IFACE=lan0\n' > "$temporary/env/.env"

# 5. 途中状態の不変条件: 規則を変えた全ての時点で、規則 1 は自前の ACCEPT 系より前に存在する。
reset_state
printf '%s\n' '-i vgw-l+ -o vgw-l+ -j ACCEPT' >> "$rules"
printf '%s\n' '-i lan0 -o vgw-+ -j ACCEPT' >> "$rules"
prepare || fail 'prepare failed for the invariant check'
expect_invariant_in_snapshots
expect_rules lan0 'invariant check'

# 6. DOCKER-USER が無い（Docker 停止中）なら失敗し、規則も所有者も変えない。
reset_state
prepare || fail 'setup prepare failed'
: > "$log"
rm -f "$state/owner"
cp "$rules" "$temporary/before-missing.txt"
: > "$state/no-chain"
if prepare; then fail 'prepare succeeded without DOCKER-USER'; fi
rm -f "$state/no-chain"
cmp -s "$temporary/before-missing.txt" "$rules" || fail 'rules changed although DOCKER-USER is missing'
[ ! -f "$state/owner" ] || fail 'owner changed although DOCKER-USER is missing'

# 7. 依頼の置き場が記号リンクなら、所有者を変えずに失敗する。
reset_state
rm -f "$state/owner"
mkdir -p "$temporary/real-requests"
ln -s "$temporary/real-requests" "$temporary/link-requests"
if env SLOT_REQUEST_DIR="$temporary/link-requests" timeout 10 sh "$root/compose/host-preparation/slot-worker.sh" --prepare; then
  fail 'prepare accepted a symlinked request directory'
fi
[ ! -f "$state/owner" ] || fail 'owner changed for a symlinked request directory'
rm -f "$temporary/link-requests"

# 8. LAN_IFACE が .env に無ければ、規則に触れる前に失敗する。
reset_state
mkdir -p "$noenv_root"
if env SLOT_ENV_ROOT="$noenv_root" timeout 10 sh "$root/compose/host-preparation/slot-worker.sh" --prepare; then
  fail 'prepare succeeded without LAN_IFACE'
fi
if grep -q '^iptables' "$log"; then fail 'iptables was called without LAN_IFACE'; fi

# 9. 排他とロック前の副作用: ロックを別の処理が持つ間は、ディレクトリも規則も所有者も作らず失敗する。
reset_state
new_requests="$temporary/new-requests"
new_responses="$temporary/new-responses"
new_processed="$temporary/new-processed"
new_resolv="$temporary/new-resolv"
flock -x "$SLOT_LOCK_FILE" -c '/bin/sleep 3' &
lock_holder=$!
/bin/sleep 0.5
if env SLOT_LOCK_WAIT=1 SLOT_REQUEST_DIR="$new_requests" SLOT_RESPONSE_DIR="$new_responses" SLOT_PROCESSED_DIR="$new_processed" SLOT_RESOLV_DIR="$new_resolv" \
  timeout 10 sh "$root/compose/host-preparation/slot-worker.sh" --prepare; then
  fail 'prepare ran while another holder had the lock'
fi
if env SLOT_LOCK_WAIT=1 SLOT_REQUEST_DIR="$new_requests" SLOT_RESPONSE_DIR="$new_responses" SLOT_PROCESSED_DIR="$new_processed" SLOT_RESOLV_DIR="$new_resolv" \
  timeout 10 sh "$root/compose/host-preparation/slot-worker.sh" --run; then
  fail 'run mode ran while another holder had the lock'
fi
wait "$lock_holder" 2>/dev/null || :
if [ -e "$new_requests" ] || [ -e "$new_responses" ] || [ -e "$new_processed" ] || [ -e "$new_resolv" ]; then
  fail 'directories were created before the lock was taken'
fi
if grep -q '^iptables\|^chown' "$log"; then fail 'rules or owner were changed while the lock was held'; fi
# 同時に 3 回走らせても、直列化されて 1 組のまま。
reset_state
prepare & p1=$!
prepare & p2=$!
prepare & p3=$!
for pid in "$p1" "$p2" "$p3"; do
  if ! wait "$pid"; then fail 'concurrent prepare failed'; fi
done
expect_rules lan0 'concurrent prepare'
expect_invariant_in_snapshots

# 10. 引数なしの起動も、準備を行ってから依頼を巡回する（手動の起動の互換）。
reset_state
sh "$root/compose/host-preparation/slot-worker.sh" &
worker_pid=$!
attempt=0
until [ -f "$state/owner" ] && [ "$(grep -c . "$rules")" -eq 5 ]; do
  attempt=$((attempt + 1))
  [ "$attempt" -le 200 ] || fail 'worker startup did not install the rules and owner'
  /bin/sleep 0.05
done
kill -KILL "$worker_pid" 2>/dev/null || :
wait "$worker_pid" 2>/dev/null || :
worker_pid=
expect_rules lan0 'worker startup'
expect_owner 'worker startup'

# 11. --run（ExecStart）は準備をせず巡回だけ行う。規則にも所有者にも触れない。
reset_state
run_requests="$temporary/run-requests"
env SLOT_REQUEST_DIR="$run_requests" timeout 2 sh "$root/compose/host-preparation/slot-worker.sh" --run || :
if grep -q '^iptables\|^chown' "$log"; then fail '--run prepared the rules or owner (it must only loop)'; fi
[ -d "$run_requests" ] || fail '--run did not create the working directories under the lock'

# 12. unit の定義: 準備は ExecStartPre、巡回は ExecStart（--run）に分かれている。
reset_state
rm -f "$unit"
place || fail 'placement failed'
grep -Fxq 'After=docker.service' "$unit" || fail 'unit does not start after docker.service'
grep -Fxq 'Requires=docker.service' "$unit" || fail 'unit does not require docker.service'
grep -q '^ExecStartPre=/bin/sh .*slot-worker.sh --prepare$' "$unit" || fail 'unit has no ExecStartPre for the preparation'
grep -q '^ExecStart=/bin/sh .*slot-worker.sh --run$' "$unit" || fail 'unit ExecStart does not run the loop only'

# 13. 新規起動（Docker 稼働中）: 準備はちょうど一度だけ走り、サービスの起動より前に終わる。
reset_state
rm -f "$unit"
place || fail 'placement failed on a new start'
expect_rules lan0 'new start'
expect_owner 'new start'
[ "$(count_log '^iptables -w -S DOCKER-USER$')" -eq 1 ] || fail 'preparation did not run exactly once on a new start'
[ "$(count_log '^chown 10001:10001 ')" -eq 1 ] || fail 'owner was not set exactly once on a new start'
prep_line=$(grep -n '^chown 10001:10001 ' "$log" | cut -d: -f1)
start_line=$(grep -n '^service start ' "$log" | cut -d: -f1)
if [ -z "$prep_line" ] || [ -z "$start_line" ]; then fail 'start order is not recorded'; fi
if [ "$prep_line" -ge "$start_line" ]; then fail 'service started before preparation'; fi

# 14. 稼働中の再配置: LAN_IFACE を lan0 から lan1 に変えて再配置すると、restart で準備が走り、旧 IF の許可は消える。
reset_state
rm -f "$unit"
place || fail 'first placement failed'
[ -f "$state/service-running" ] || fail 'service is not running after placement'
printf 'LAN_IFACE=lan1\n' > "$temporary/env/.env"
: > "$log"
rm -f "$state/owner"
place || fail 'placement while running failed'
grep -Fxq 'service stop' "$log" || fail 'running service was not restarted'
[ "$(count_log '^iptables -w -S DOCKER-USER$')" -eq 1 ] || fail 'preparation did not run exactly once on re-placement'
expect_rules lan1 'running re-placement with LAN_IFACE changed'
if grep -q 'lan0' "$rules"; then fail 'the old LAN interface rule survived a running re-placement'; fi
printf 'LAN_IFACE=lan0\n' > "$temporary/env/.env"

# 15. 配置（Docker が停止中）: 準備は Docker の起動の後に走り、サービスの起動より前に終わる。
reset_state
rm -f "$state/docker-active" "$unit"
touch "$state/no-chain"
place || fail 'placement failed while Docker was stopped'
expect_rules lan0 'placement with Docker stopped'
expect_owner 'placement with Docker stopped'
docker_line=$(grep -n '^docker start$' "$log" | cut -d: -f1)
prep_line=$(grep -n '^iptables -w -S DOCKER-USER$' "$log" | head -n 1 | cut -d: -f1)
start_line=$(grep -n '^service start ' "$log" | cut -d: -f1)
if [ -z "$docker_line" ] || [ -z "$prep_line" ] || [ -z "$start_line" ]; then fail 'placement order is not recorded'; fi
[ "$docker_line" -lt "$prep_line" ] || fail 'preparation ran before Docker started'
[ "$prep_line" -lt "$start_line" ] || fail 'service started before preparation'

# 16. 配置（Docker が起動できない）: 準備は走らず、配置は失敗する。
reset_state
rm -f "$state/docker-active" "$unit"
touch "$state/no-chain" "$state/docker-fails"
if place; then fail 'placement succeeded although Docker cannot start'; fi
rm -f "$state/no-chain" "$state/docker-fails"
if grep -q '^iptables\|^chown 10001:10001 ' "$log"; then fail 'preparation ran although Docker cannot start'; fi
if grep -q '^service start' "$log"; then fail 'service started although Docker cannot start'; fi

# 17. 配置の準備（ExecStartPre）が失敗したら、サービスは起動しない（LAN_IFACE が無い）。
reset_state
rm -f "$unit"
if (
  script_dir="$root/compose"
  hp_slot_worker_unit_path="$unit"
  SLOT_ENV_ROOT="$noenv_root"
  export SLOT_ENV_ROOT
  . "$root/compose/host-preparation/slot-worker-service.sh"
  hp_apply_slot_worker
); then fail 'placement succeeded although preparation failed'; fi
if grep -q '^service start' "$log"; then fail 'service started although preparation failed'; fi

# 18. LAN 名の検査は共通の関数で行い、_lan0 は事前検査と常駐処理の両方で同じく受理する。不正な名前は両方で拒否する。
reset_state
printf 'LAN_IFACE=_lan0\n' > "$temporary/env/.env"
prepare || fail 'worker rejected the valid name _lan0'
expect_rules _lan0 'LAN name _lan0'
printf 'LAN_IFACE=lan0\n' > "$temporary/env/.env"
# shellcheck disable=SC1091 # テストの実行時に、リポジトリの共通関数を読む
. "$root/compose/host-preparation/common.sh"
for name in _lan0 lan0 eth0.1 br-lan; do
  hp_lan_iface_valid "$name" || fail "common check rejected $name"
done
for name in -lan0 'lan 0' 'lan0;x' abcdefghijklmnop; do
  if hp_lan_iface_valid "$name"; then fail "common check accepted $name"; fi
done
for name in -lan0 'lan 0' abcdefghijklmnop; do
  printf 'LAN_IFACE=%s\n' "$name" > "$temporary/env/.env"
  if prepare; then fail "worker accepted the invalid name $name"; fi
done
printf 'LAN_IFACE=lan0\n' > "$temporary/env/.env"

printf '%s\n' 'slot-worker-host: ok'
