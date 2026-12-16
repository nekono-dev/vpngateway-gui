#!/bin/sh
# 責務: slot worker の依頼の検査、待機の配置、作り直し、削除、中断後の再処理を偽の docker で検証する。
set -eu
root=$(CDPATH='' cd -- "$(dirname -- "$0")/../../.." && pwd)
temporary=$(mktemp -d)
worker_pid=
# 終了時は worker を SIGKILL で止めるだけにし、wait では待たない（回収の待ちで止まらないため）。
cleanup() {
  if [ -n "$worker_pid" ]; then
    kill -KILL "$worker_pid" 2>/dev/null || :
  fi
  rm -rf "$temporary"
}
trap cleanup EXIT HUP INT TERM

fail() {
  printf '%s\n' "slot-worker test failed: $*" >&2
  exit 1
}

mkdir -p "$temporary/bin" "$temporary/requests" "$temporary/responses" "$temporary/processed" "$temporary/state" "$temporary/vendors/alpha" "$temporary/vendors/beta" "$temporary/vendors/broken" "$temporary/vendors/gamma" "$temporary/vendors/cachebad"
export DOCKER_LOG="$temporary/docker.log" DOCKER_STATE="$temporary/state"
: > "$DOCKER_LOG"
# compose が作った出口の保存領域を模す（ラベルなし）。出口の削除で残ることを確かめる。
printf 'compose\n' > "$DOCKER_STATE/vol-vpngwgui_alpha-data"
printf 'compose\n' > "$DOCKER_STATE/vol-vpngwgui_alpha-config"

# 偽の docker。呼び出しを記録し、網・保存領域・段コンテナの実状態を state に持つ。
cat > "$temporary/bin/docker" <<'MOCK'
#!/bin/sh
printf '%s\n' "$*" >> "$DOCKER_LOG"
if [ -f "$DOCKER_STATE/daemon-down" ]; then
  printf '%s\n' 'Cannot connect to the Docker daemon' >&2
  exit 1
fi
case "$1 $2" in
  "network inspect")
    if [ -f "$DOCKER_STATE/network-$5" ]; then cat "$DOCKER_STATE/network-$5"; else printf '%s\n' "Error response from daemon: network $5 not found" >&2; exit 1; fi ;;
  "network create")
    for last in "$@"; do name=$last; done
    printf 'id-%s\n' "$(date +%s%N)" > "$DOCKER_STATE/network-$name" ;;
  "volume inspect")
    if [ -f "$DOCKER_STATE/vol-$5" ]; then printf '%s\n' "$5"; else printf '%s\n' "Error: No such volume: $5" >&2; exit 1; fi ;;
  "volume create")
    for last in "$@"; do name=$last; done
    printf '%s\n' "$*" > "$DOCKER_STATE/vol-$name" ;;
  "volume rm")
    if [ -f "$DOCKER_STATE/vol-$3" ]; then rm -f "$DOCKER_STATE/vol-$3"; else printf '%s\n' "Error: No such volume: $3" >&2; exit 1; fi ;;
  "volume ls")
    if [ -f "$DOCKER_STATE/ls-fail" ]; then printf '%s\n' 'Cannot connect to the Docker daemon' >&2; exit 1; fi
    filters=
    for arg in "$@"; do
      case "$arg" in label=*) filters="$filters ${arg#label=}" ;; esac
    done
    for file in "$DOCKER_STATE"/vol-*; do
      [ -f "$file" ] || continue
      match=1
      for kv in $filters; do grep -Fq -- "--label $kv" "$file" || match=0; done
      if [ "$match" -eq 1 ]; then printf '%s\n' "${file##*/vol-}"; fi
    done ;;
  "inspect -f")
    name=$4
    if [ ! -f "$DOCKER_STATE/container-$name" ]; then printf '%s\n' "Error: No such container: $name" >&2; exit 1; fi
    case "$3" in
      *vpngwgui.spec*) cat "$DOCKER_STATE/container-$name" ;;
      *State.Running*) if [ -f "$DOCKER_STATE/running-$name" ]; then printf '%s\n' true; else printf '%s\n' false; fi ;;
      *NetworkSettings*)
        # 接続中の網は cnet-<名前> に「網の名前=ID」の行で持つ。範囲の照会は全部、index の照会は指定の網の ID を返す。
        case "$3" in
          *range*) cat "$DOCKER_STATE/cnet-$name" 2>/dev/null || : ;;
          *) wanted=$(printf '%s' "$3" | sed -n 's/.*index .NetworkSettings.Networks "\([^"]*\)".*/\1/p'); sed -n "s/^$wanted=//p" "$DOCKER_STATE/cnet-$name" 2>/dev/null || : ;;
        esac ;;
      *'{{.Id}}'*) printf 'cid-%s\n' "$name" ;;
      *) exit 1 ;;
    esac ;;
  "restart "*)
    if [ -f "$DOCKER_STATE/restart-fail" ]; then printf '%s\n' 'restart failed' >&2; exit 1; fi
    if [ ! -f "$DOCKER_STATE/container-$2" ]; then printf '%s\n' "Error: No such container: $2" >&2; exit 1; fi
    : > "$DOCKER_STATE/running-$2"
    exit 0 ;;
  "rm -f")
    if [ ! -f "$DOCKER_STATE/container-$3" ]; then printf '%s\n' "Error: No such container: $3" >&2; exit 1; fi
    rm -f "$DOCKER_STATE/container-$3" "$DOCKER_STATE/running-$3" "$DOCKER_STATE/cnet-$3"
    exit 0 ;;
  "network connect")
    # 最後の引数が段コンテナ、その前が網の名前。接続の失敗は段コンテナごとのフラグで起こす。
    prev=
    for arg in "$@"; do net=$prev; prev=$arg; done
    container=$prev
    if [ ! -f "$DOCKER_STATE/container-$container" ]; then printf '%s\n' "Error: No such container: $container" >&2; exit 1; fi
    if [ -f "$DOCKER_STATE/connect-fail-$container" ]; then printf '%s\n' 'network connect failed' >&2; exit 1; fi
    if [ ! -f "$DOCKER_STATE/network-$net" ]; then printf '%s\n' "Error: network $net not found" >&2; exit 1; fi
    printf '%s=%s\n' "$net" "$(cat "$DOCKER_STATE/network-$net")" >> "$DOCKER_STATE/cnet-$container"
    exit 0 ;;
  "network disconnect")
    if [ -f "$DOCKER_STATE/cnet-$4" ]; then
      grep -v -- "^$3=" "$DOCKER_STATE/cnet-$4" > "$DOCKER_STATE/cnet-$4.tmp" || :
      mv "$DOCKER_STATE/cnet-$4.tmp" "$DOCKER_STATE/cnet-$4"
    fi
    exit 0 ;;
  "run -d")
    name= spec= net=
    while [ "$#" -gt 0 ]; do
      case "$1" in
        --name) name=$2 ;;
        --label)
          case "$2" in vpngwgui.spec=*) spec=${2#vpngwgui.spec=} ;; esac ;;
        --network)
          net=${2#name=}
          net=${net%%,*} ;;
      esac
      shift
    done
    if [ -f "$DOCKER_STATE/fail-$name" ]; then printf '%s\n' 'docker run failed' >&2; exit 1; fi
    if [ ! -f "$DOCKER_STATE/network-$net" ]; then printf '%s\n' "Error: network $net not found" >&2; exit 1; fi
    printf '%s\n' "$spec" > "$DOCKER_STATE/container-$name"
    : > "$DOCKER_STATE/running-$name"
    printf '%s=%s\n' "$net" "$(cat "$DOCKER_STATE/network-$net")" > "$DOCKER_STATE/cnet-$name"
    if [ -f "$DOCKER_STATE/crash-$name" ]; then
      rm -f "$DOCKER_STATE/crash-$name"
      kill -KILL "$PPID"
    fi
    printf '%s\n' "$name" ;;
  *)
    printf '%s\n' "unexpected docker call: $*" >&2
    exit 1 ;;
esac
MOCK
cat > "$temporary/bin/sleep" <<'MOCK'
#!/bin/sh
/bin/sleep 0.05
MOCK
chmod +x "$temporary/bin/docker" "$temporary/bin/sleep"
# 応答の生成だけを失敗させられる jq。フラグがあるときだけ -cn（応答の生成）を失敗させる。
real_jq=$(command -v jq)
export REAL_JQ="$real_jq"
cat > "$temporary/bin/jq" <<'MOCK'
#!/bin/sh
for arg in "$@"; do
  if [ "$arg" = '-cn' ] && [ -f "$DOCKER_STATE/jq-fail" ]; then exit 1; fi
done
exec "$REAL_JQ" "$@"
MOCK
chmod +x "$temporary/bin/jq"
# 依頼の内容の照合に使う stat だけを失敗させられる偽の stat。フラグがあるときだけ失敗する。
real_stat=$(command -v stat)
export REAL_STAT="$real_stat"
cat > "$temporary/bin/stat" <<'MOCK'
#!/bin/sh
if [ -f "$DOCKER_STATE/stat-fail" ]; then exit 1; fi
exec "$REAL_STAT" "$@"
MOCK
chmod +x "$temporary/bin/stat"
# 起動時の固定の規則（iptables）と依頼の置き場の所有者（chown）は、実機に触れないよう偽のコマンドにする。
# 規則は無い状態として答え、変更は成功させる（規則の中身は slot-worker-host.test.sh で確かめる）。
cat > "$temporary/bin/iptables" <<'MOCK'
#!/bin/sh
case "$*" in
  *-C*) exit 1 ;;
esac
exit 0
MOCK
cat > "$temporary/bin/chown" <<'MOCK'
#!/bin/sh
exit 0
MOCK
# 規則の置き換え（iptables-restore）も偽にする。入力を読み捨てて成功させる。
cat > "$temporary/bin/iptables-restore" <<'MOCK'
#!/bin/sh
cat > /dev/null
exit 0
MOCK
chmod +x "$temporary/bin/iptables" "$temporary/bin/chown" "$temporary/bin/iptables-restore"
# 準備の排他ロックも試験用の場所に置く（既定の /run には触れない）。
SLOT_LOCK_FILE="$temporary/slot-worker.lock"
export SLOT_LOCK_FILE
# LAN_IFACE は .env から読むため、試験用の .env を置く（実際のリポジトリの .env には触れない）。
mkdir -p "$temporary/env"
printf 'LAN_IFACE=lan0\n' > "$temporary/env/.env"

# 試験用の宣言。実在のベンダー名は、ベンダー中立性の検査の対象になるため使わない。
cat > "$temporary/vendors/alpha/profile.json" <<'JSON'
{"slotRuntime":{"image":"vpngwgui-runner-alpha","volumes":[{"name":"alpha-data","path":"/var/lib/alpha"},{"name":"alpha-config","path":"/etc/alpha"}],"devices":["/dev/net/tun"]}}
JSON
cat > "$temporary/vendors/beta/profile.json" <<'JSON'
{"slotRuntime":{"image":"vpngwgui-runner-beta","volumes":[],"devices":[]}}
JSON
cat > "$temporary/vendors/broken/profile.json" <<'JSON'
{"slotRuntime":{"image":"vpngwgui-runner-broken","volumes":[{"name":"../escape","path":"/var/lib/broken"}],"devices":[]}}
JSON
# 一覧キャッシュの置き場を宣言するベンダー（宣言あり）と、相対パスの置き場を宣言するベンダー（拒否される）。
cat > "$temporary/vendors/gamma/profile.json" <<'JSON'
{"slotRuntime":{"image":"vpngwgui-runner-gamma","volumes":[],"devices":[],"cacheDir":"/home/vpngwgui/.cache/gamma"}}
JSON
cat > "$temporary/vendors/cachebad/profile.json" <<'JSON'
{"slotRuntime":{"image":"vpngwgui-runner-cachebad","volumes":[],"devices":[],"cacheDir":"cache/relative"}}
JSON

# 登録の役割は登録側が持つ（依頼から変えられない）。deviceId は 11 桁の 16 進。
EXIT_A=0a1b2c3d4e5
HOP_A=1f2e3d4c5b6
EXIT_B=2b3c4d5e6f7
RUNFAIL=3c4d5e6f7a8
CRASH=4d5e6f7a8b9
NOPROF=5e6f7a8b9c0
BROKEN=6f7a8b9c0d1
CRASH2=7a8b9c0d1e2
CHAIN_1=9a0b1c2d3e4
EXIT_C=6d3e4f5a6b7
GAMMA_A=7b8c9d0e1f2
BADCACHE_A=8c9d0e1f2a3
# 多段の配置（段の間の網）の試験に使う、入口と出口の登録
MULTI_HOP=0c1d2e3f4a5
MULTI_EXIT=1d2e3f4a5b6
cat > "$temporary/registry.json" <<JSON
[
  {"deviceId":"$EXIT_A","provider":"alpha","role":"exit","mac":"02:00:00:00:00:01","loginState":"unknown"},
  {"deviceId":"$HOP_A","provider":"alpha","role":"hop","mac":"02:00:00:00:00:02","loginState":"unknown"},
  {"deviceId":"$EXIT_B","provider":"beta","role":"exit","mac":"02:00:00:00:00:03","loginState":"unknown"},
  {"deviceId":"$RUNFAIL","provider":"alpha","role":"hop","mac":"02:00:00:00:00:04","loginState":"unknown"},
  {"deviceId":"$CRASH","provider":"alpha","role":"hop","mac":"02:00:00:00:00:05","loginState":"unknown"},
  {"deviceId":"$NOPROF","provider":"nosuch","role":"exit","mac":"02:00:00:00:00:06","loginState":"unknown"},
  {"deviceId":"$BROKEN","provider":"broken","role":"exit","mac":"02:00:00:00:00:07","loginState":"unknown"},
  {"deviceId":"$CRASH2","provider":"alpha","role":"hop","mac":"02:00:00:00:00:08","loginState":"unknown"},
  {"deviceId":"$CHAIN_1","provider":"alpha","role":"hop","mac":"02:00:00:00:00:21","loginState":"unknown"},
  {"deviceId":"$EXIT_C","provider":"alpha","role":"exit","mac":"02:00:00:00:00:31","loginState":"unknown"},
  {"deviceId":"$GAMMA_A","provider":"gamma","role":"exit","mac":"02:00:00:00:00:41","loginState":"unknown"},
  {"deviceId":"$BADCACHE_A","provider":"cachebad","role":"exit","mac":"02:00:00:00:00:42","loginState":"unknown"},
  {"deviceId":"$MULTI_HOP","provider":"alpha","role":"hop","mac":"02:00:00:00:00:51","loginState":"unknown"},
  {"deviceId":"$MULTI_EXIT","provider":"alpha","role":"exit","mac":"02:00:00:00:00:52","loginState":"unknown"}
]
JSON

export SLOT_REQUEST_DIR="$temporary/requests" SLOT_RESPONSE_DIR="$temporary/responses" DEVICE_REGISTRY_FILE="$temporary/registry.json" SLOT_PROCESSED_DIR="$temporary/processed" SLOT_VENDORS_DIR="$temporary/vendors" SLOT_RESOLV_DIR="$temporary/resolv" SLOT_DNS=1.1.1.1 SLOT_ENV_ROOT="$temporary/env"
export PATH="$temporary/bin:$PATH"
start_worker() {
  sh "$root/compose/host-preparation/slot-worker.sh" &
  worker_pid=$!
}
# 環境変数を指定して worker を起動する（上限の試験用）。引数: 変数=値 ...
start_worker_env() {
  env "$@" sh "$root/compose/host-preparation/slot-worker.sh" &
  worker_pid=$!
}
# 子が終わったかを /proc の状態で確かめる（終了済みか、回収待ちの zombie なら終わっている）。引数: pid
worker_gone() {
  [ -d "/proc/$1" ] || return 0
  grep -q '^State:[[:space:]]*Z' "/proc/$1/status" 2>/dev/null
}
# 子が終わるまで、上限付きで待つ。終わらなければ失敗にする。引数: pid
# wait 組み込みは、終了の信号を取りこぼすと止まることがあるため、状態を読んで待つ。
await_worker_exit() {
  attempt=0
  until worker_gone "$1"; do
    attempt=$((attempt + 1))
    [ "$attempt" -le 200 ] || fail "worker did not exit: $1"
    /bin/sleep 0.05
  done
}
# 起動中の worker を止める（止まっていれば何もしない）。
stop_worker() {
  if [ -n "$worker_pid" ]; then
    kill -KILL "$worker_pid" 2>/dev/null || :
    await_worker_exit "$worker_pid"
    worker_pid=
  fi
}
start_worker

# 依頼の JSON を作る。引数: requestId action deviceId provider role mac
request() {
  printf '{"requestId":"%s","action":"%s","deviceId":"%s","provider":"%s","role":"%s","mac":"%s"}\n' "$1" "$2" "$3" "$4" "$5" "$6"
}
# 依頼を原子的に置く。引数: 依頼のファイル名（拡張子なし） 内容
submit() {
  printf '%s\n' "$2" > "$temporary/requests/.$1.tmp"
  mv "$temporary/requests/.$1.tmp" "$temporary/requests/$1.json"
}
wait_response() {
  attempt=0
  while [ ! -f "$temporary/responses/$1.json" ] || [ -L "$temporary/responses/$1.json" ]; do
    attempt=$((attempt + 1))
    [ "$attempt" -le 200 ] || fail "response timeout: $1"
    /bin/sleep 0.05
  done
}
expect_ok() {
  wait_response "$1"
  grep -Eq "\"requestId\"[[:space:]]*:[[:space:]]*\"$1\"" "$temporary/responses/$1.json" || fail "$1 response has another requestId: $(cat "$temporary/responses/$1.json")"
  grep -Eq '"ok"[[:space:]]*:[[:space:]]*true' "$temporary/responses/$1.json" || fail "$1 is not ok: $(cat "$temporary/responses/$1.json")"
}
expect_error() {
  wait_response "$1"
  grep -Eq '"ok"[[:space:]]*:[[:space:]]*false' "$temporary/responses/$1.json" || fail "$1 is not an error: $(cat "$temporary/responses/$1.json")"
  grep -Eq "\"error\"[[:space:]]*:[[:space:]]*\"$2\"" "$temporary/responses/$1.json" || fail "$1 error is not $2: $(cat "$temporary/responses/$1.json")"
}
# 既存の応答（無効な内容や別の requestId）が、指定の requestId の ok の応答に置き換わるまで待つ。引数: requestId
# 応答が FIFO のときは開かずに待つ（開くと止まるため -f で先に確かめる）。
wait_ok_response() {
  attempt=0
  until [ -f "$temporary/responses/$1.json" ] && [ ! -L "$temporary/responses/$1.json" ] \
    && grep -Eq "\"requestId\"[[:space:]]*:[[:space:]]*\"$1\"" "$temporary/responses/$1.json" \
    && grep -Eq '"ok"[[:space:]]*:[[:space:]]*true' "$temporary/responses/$1.json"; do
    attempt=$((attempt + 1))
    [ "$attempt" -le 200 ] || fail "response was not replaced with ok: $1"
    /bin/sleep 0.05
  done
}
# 処理済みの印が付くまで待つ。応答の公開の後に印を付けるため、応答を確かめた直後は、まだ付いていないことがある。引数: requestId
wait_processed() {
  attempt=0
  while [ ! -e "$temporary/processed/$1" ]; do
    attempt=$((attempt + 1))
    [ "$attempt" -le 200 ] || fail "not marked processed: $1"
    /bin/sleep 0.05
  done
}
count_log() {
  grep -c -- "^$1" "$DOCKER_LOG" || :
}
count_runs() {
  grep -c -- "^run -d .*--name $1 " "$DOCKER_LOG" || :
}
assert_log() {
  grep -Fq -- "$1" "$DOCKER_LOG" || fail "docker call missing: $1"
}
refute_log() {
  if grep -Fq -- "$1" "$DOCKER_LOG"; then fail "unexpected docker call: $1"; fi
}
# 指定の段コンテナを作った最後の docker run の行
run_line() {
  grep -- "^run -d .*--name $1 " "$DOCKER_LOG" | tail -n 1
}
# 最後の run の行に、指定の断片がすべて含まれることを確かめる。引数: 名前 断片...
expect_in_run() {
  name=$1
  shift
  line=$(run_line "$name")
  [ -n "$line" ] || fail "no run line for $name"
  for fragment; do
    case "$line" in
      *"$fragment"*) ;;
      *) fail "run for $name lacks: $fragment" ;;
    esac
  done
}
count_containers() {
  find "$temporary/state" -name 'container-*' | wc -l | tr -d ' '
}

# 1. 出口の配置（今の保存領域名、固定の MAC・網・規則・UDS・resolv.conf、ラベル）
submit ensure-exit-a "$(request ensure-exit-a ensure "$EXIT_A" alpha exit 02:00:00:00:00:01)"
expect_ok ensure-exit-a
assert_log 'network create --driver bridge --subnet 10.212.0.0/16 --opt com.docker.network.bridge.name=vgw-out vpngwgui-out'
expect_in_run "vpngwgui-slot-$EXIT_A" \
  '--network name=vpngwgui-out,driver-opt=com.docker.network.endpoint.ifname=eth0' \
  '--mac-address 02:00:00:00:00:01' \
  '--restart always' \
  '--init' \
  '--user 10001:10001' \
  '--cap-add NET_ADMIN' \
  '--sysctl net.ipv4.ip_forward=1' \
  "--env CTL_SOCKET_PATH=/var/run/vpngw-ctl/runner-alpha-$EXIT_A.sock" \
  '-v vpngwgui_ctl-socket:/var/run/vpngw-ctl' \
  '-v vpngwgui_alpha-data:/var/lib/alpha' \
  '-v vpngwgui_alpha-config:/etc/alpha' \
  '--device /dev/net/tun' \
  "-v $temporary/resolv/$EXIT_A.resolv.conf:/etc/resolv.conf" \
  '--label vpngwgui.role=exit' \
  "--label vpngwgui.slot=$EXIT_A"
case "$(run_line "vpngwgui-slot-$EXIT_A")" in
  *' vpngwgui-runner-alpha') ;;
  *) fail "run line does not end with the declared image" ;;
esac
grep -Fxq 'nameserver 1.1.1.1' "$temporary/resolv/$EXIT_A.resolv.conf" || fail "resolv.conf content is wrong"
refute_log 'volume create'
[ "$(count_containers)" -eq 1 ] || fail "expected one container after ensure"

# 2. 同じ依頼（別の requestId）は作り直さず、コンテナは 1 つのまま
runs_before=$(count_log 'run ')
rms_before=$(count_log 'rm ')
submit ensure-exit-a-again "$(request ensure-exit-a-again ensure "$EXIT_A" alpha exit 02:00:00:00:00:01)"
expect_ok ensure-exit-a-again
[ "$(count_log 'run ')" -eq "$runs_before" ] || fail "same request recreated the container"
[ "$(count_log 'rm ')" -eq "$rms_before" ] || fail "same request removed the container"
[ "$(count_containers)" -eq 1 ] || fail "duplicate request left more than one container"

# 3. 登録の役割と違う役割の依頼は拒否し、docker を呼ばない（役割は依頼から変えられない）
before_switch=$(count_log '')
submit role-switch "$(request role-switch ensure "$EXIT_A" alpha hop 02:00:00:00:00:01)"
expect_error role-switch 'device registration does not match'
[ "$(count_log '')" -eq "$before_switch" ] || fail "a role switch reached docker"

# 4. 入口の配置。入口の保存領域は段ごとの名前で、ラベル付きで作る。出口の保存領域は残る
submit ensure-hop-a "$(request ensure-hop-a ensure "$HOP_A" alpha hop 02:00:00:00:00:02)"
expect_ok ensure-hop-a
assert_log "volume create --label vpngwgui.slot=$HOP_A --label vpngwgui.role=hop vpngwgui-slot-$HOP_A-alpha-data"
assert_log "volume create --label vpngwgui.slot=$HOP_A --label vpngwgui.role=hop vpngwgui-slot-$HOP_A-alpha-config"
expect_in_run "vpngwgui-slot-$HOP_A" \
  '--mac-address 02:00:00:00:00:02' \
  "-v vpngwgui-slot-$HOP_A-alpha-data:/var/lib/alpha" \
  "-v vpngwgui-slot-$HOP_A-alpha-config:/etc/alpha" \
  '--label vpngwgui.role=hop'
[ -f "$DOCKER_STATE/vol-vpngwgui_alpha-data" ] || fail "exit volume was touched by a hop placement"

# 5. 同じ依頼では作り直さない
runs_before=$(count_runs "vpngwgui-slot-$HOP_A")
volumes_before=$(count_log 'volume create')
submit ensure-hop-a-again "$(request ensure-hop-a-again ensure "$HOP_A" alpha hop 02:00:00:00:00:02)"
expect_ok ensure-hop-a-again
[ "$(count_runs "vpngwgui-slot-$HOP_A")" -eq "$runs_before" ] || fail "unchanged hop request recreated the container"
[ "$(count_log 'volume create')" -eq "$volumes_before" ] || fail "unchanged hop request created volumes again"

# 6. 停止中の段コンテナは作り直す
rm -f "$DOCKER_STATE/running-vpngwgui-slot-$HOP_A"
runs_before=$(count_runs "vpngwgui-slot-$HOP_A")
submit ensure-hop-a-stopped "$(request ensure-hop-a-stopped ensure "$HOP_A" alpha hop 02:00:00:00:00:02)"
expect_ok ensure-hop-a-stopped
[ "$(count_runs "vpngwgui-slot-$HOP_A")" -eq "$((runs_before + 1))" ] || fail "a stopped container was not recreated"

# 7. 外の網が作り直されたら（接続先の網の ID が変わる）、段コンテナも作り直す
rm -f "$DOCKER_STATE/network-vpngwgui-out"
runs_before=$(count_runs "vpngwgui-slot-$HOP_A")
networks_before=$(count_log 'network create')
submit ensure-hop-a-network "$(request ensure-hop-a-network ensure "$HOP_A" alpha hop 02:00:00:00:00:02)"
expect_ok ensure-hop-a-network
[ "$(count_log 'network create')" -eq "$((networks_before + 1))" ] || fail "the outer network was not restored"
[ "$(count_runs "vpngwgui-slot-$HOP_A")" -eq "$((runs_before + 1))" ] || fail "a container on a replaced network was not recreated"

# 8. 出口の削除は、コンテナだけを消す。実在する出口の保存領域は残る。入口として削除することはできない
submit remove-exit-a "$(request remove-exit-a remove "$EXIT_A" alpha exit 02:00:00:00:00:01)"
expect_ok remove-exit-a
assert_log "rm -f vpngwgui-slot-$EXIT_A"
refute_log 'volume rm'
if ! { [ -f "$DOCKER_STATE/vol-vpngwgui_alpha-data" ] && [ -f "$DOCKER_STATE/vol-vpngwgui_alpha-config" ]; }; then
  fail "exit removal deleted an exit volume"
fi
before_role=$(count_log '')
submit remove-hop-as-exit "$(request remove-hop-as-exit remove "$HOP_A" alpha exit 02:00:00:00:00:02)"
expect_error remove-hop-as-exit 'device registration does not match'
[ "$(count_log '')" -eq "$before_role" ] || fail "a role switch on removal reached docker"
[ -f "$DOCKER_STATE/vol-vpngwgui-slot-$HOP_A-alpha-data" ] || fail "a rejected removal deleted a hop volume"

# 9. 入口の削除は、コンテナと、印の付いた入口の保存領域だけを消す
submit remove-hop-a "$(request remove-hop-a remove "$HOP_A" alpha hop 02:00:00:00:00:02)"
expect_ok remove-hop-a
assert_log "rm -f vpngwgui-slot-$HOP_A"
assert_log "volume rm vpngwgui-slot-$HOP_A-alpha-data"
assert_log "volume rm vpngwgui-slot-$HOP_A-alpha-config"
refute_log 'volume rm vpngwgui_alpha'
[ "$(count_containers)" -eq 0 ] || fail "hop removal left a container"
[ -f "$DOCKER_STATE/vol-vpngwgui_alpha-data" ] || fail "hop removal deleted an exit volume"

# 10. docker の照会ができないときは、配置も削除も失敗として返し、消さない
submit ensure-exit-b "$(request ensure-exit-b ensure "$EXIT_B" beta exit 02:00:00:00:00:03)"
expect_ok ensure-exit-b
: > "$DOCKER_STATE/daemon-down"
submit ensure-while-down "$(request ensure-while-down ensure "$EXIT_B" beta exit 02:00:00:00:00:03)"
expect_error ensure-while-down 'outer network could not be prepared'
submit remove-while-down "$(request remove-while-down remove "$EXIT_B" beta exit 02:00:00:00:00:03)"
expect_error remove-while-down 'slot container could not be inspected'
[ -f "$DOCKER_STATE/container-vpngwgui-slot-$EXIT_B" ] || fail "a failed removal deleted the container"
rm -f "$DOCKER_STATE/daemon-down"
submit remove-exit-b "$(request remove-exit-b remove "$EXIT_B" beta exit 02:00:00:00:00:03)"
expect_ok remove-exit-b
[ ! -f "$DOCKER_STATE/container-vpngwgui-slot-$EXIT_B" ] || fail "exit removal left a container"

# 10a. 削除対象の照会が失敗したら、コンテナも消さずに失敗として返す
submit ensure-exit-b-ls "$(request ensure-exit-b-ls ensure "$EXIT_B" beta exit 02:00:00:00:00:03)"
expect_ok ensure-exit-b-ls
: > "$DOCKER_STATE/ls-fail"
submit remove-ls-fail "$(request remove-ls-fail remove "$EXIT_B" beta exit 02:00:00:00:00:03)"
expect_error remove-ls-fail 'slot volumes could not be listed'
[ -f "$DOCKER_STATE/container-vpngwgui-slot-$EXIT_B" ] || fail "a failed volume listing still removed the container"
rm -f "$DOCKER_STATE/ls-fail"

# 10b. 稼働中で網も一致していても、設定（ラベル）が違えば作り直す
runs_before=$(count_runs "vpngwgui-slot-$EXIT_B")
printf 'stale-spec\n' > "$DOCKER_STATE/container-vpngwgui-slot-$EXIT_B"
submit ensure-exit-b-relabel "$(request ensure-exit-b-relabel ensure "$EXIT_B" beta exit 02:00:00:00:00:03)"
expect_ok ensure-exit-b-relabel
[ "$(count_runs "vpngwgui-slot-$EXIT_B")" -eq "$((runs_before + 1))" ] || fail "a container with other settings was not recreated"
[ "$(cat "$DOCKER_STATE/container-vpngwgui-slot-$EXIT_B")" != stale-spec ] || fail "the recreated container still carries the stale setting mark"

# 11. 不正な依頼は拒否され、docker を呼ばない
before_invalid=$(count_log '')
submit bad-mac "$(request bad-mac ensure "$EXIT_A" alpha exit 03:00:00:00:00:01)"
expect_error bad-mac 'request format is invalid'
submit bad-action "$(request bad-action restart "$EXIT_A" alpha exit 02:00:00:00:00:01)"
expect_error bad-action 'request format is invalid'
submit bad-role "$(request bad-role ensure "$EXIT_A" alpha standby 02:00:00:00:00:01)"
expect_error bad-role 'request format is invalid'
submit extra-placement "{\"requestId\":\"extra-placement\",\"action\":\"ensure\",\"deviceId\":\"$EXIT_A\",\"provider\":\"alpha\",\"role\":\"exit\",\"mac\":\"02:00:00:00:00:01\",\"placement\":{\"position\":1,\"length\":1,\"extra\":1}}"
expect_error extra-placement 'request format is invalid'
submit remove-placement "{\"requestId\":\"remove-placement\",\"action\":\"remove\",\"deviceId\":\"$EXIT_A\",\"provider\":\"alpha\",\"role\":\"exit\",\"mac\":\"02:00:00:00:00:01\",\"placement\":{\"position\":1,\"length\":1}}"
expect_error remove-placement 'request format is invalid'
submit remove-restart "{\"requestId\":\"remove-restart\",\"action\":\"remove\",\"deviceId\":\"$EXIT_A\",\"provider\":\"alpha\",\"role\":\"exit\",\"mac\":\"02:00:00:00:00:01\",\"restart\":true}"
expect_error remove-restart 'request format is invalid'
submit restart-string "{\"requestId\":\"restart-string\",\"action\":\"ensure\",\"deviceId\":\"$EXIT_A\",\"provider\":\"alpha\",\"role\":\"exit\",\"mac\":\"02:00:00:00:00:01\",\"restart\":\"yes\"}"
expect_error restart-string 'request format is invalid'
submit bad-device-upper "$(request bad-device-upper ensure 0A1B2C3D4E5 alpha exit 02:00:00:00:00:01)"
expect_error bad-device-upper 'request format is invalid'
submit bad-device-short "$(request bad-device-short ensure abc alpha exit 02:00:00:00:00:01)"
expect_error bad-device-short 'request format is invalid'
submit bad-provider "$(request bad-provider ensure "$EXIT_A" ../../etc exit 02:00:00:00:00:01)"
expect_error bad-provider 'request format is invalid'
submit not-object '[]'
expect_error not-object 'request format is invalid'
submit two-objects "{\"requestId\":\"two-objects\",\"action\":\"remove\",\"deviceId\":\"$EXIT_A\",\"provider\":\"alpha\",\"role\":\"exit\",\"mac\":\"02:00:00:00:00:01\"}
{\"requestId\":\"two-objects\",\"action\":\"remove\",\"deviceId\":\"$EXIT_A\",\"provider\":\"alpha\",\"role\":\"exit\",\"mac\":\"02:00:00:00:00:01\"}"
expect_error two-objects 'request format is invalid'
submit id-mismatch "$(request other-id ensure "$EXIT_A" alpha exit 02:00:00:00:00:01)"
expect_error id-mismatch 'request format is invalid'
submit unknown-device "$(request unknown-device ensure fffffffffff alpha exit 02:00:00:00:00:01)"
expect_error unknown-device 'device registration does not match'
submit provider-mismatch "$(request provider-mismatch ensure "$EXIT_A" beta exit 02:00:00:00:00:01)"
expect_error provider-mismatch 'device registration does not match'
submit mac-mismatch "$(request mac-mismatch ensure "$EXIT_A" alpha exit 02:00:00:00:00:09)"
expect_error mac-mismatch 'device registration does not match'
submit no-profile "$(request no-profile ensure "$NOPROF" nosuch exit 02:00:00:00:00:06)"
expect_error no-profile 'runtime declaration is invalid'
submit broken-profile "$(request broken-profile ensure "$BROKEN" broken exit 02:00:00:00:00:07)"
expect_error broken-profile 'runtime declaration is invalid'
[ "$(count_log '')" -eq "$before_invalid" ] || fail "a rejected request reached docker"

# 12. docker run の失敗は失敗として返し、コンテナを残さない
: > "$DOCKER_STATE/fail-vpngwgui-slot-$RUNFAIL"
submit run-fails "$(request run-fails ensure "$RUNFAIL" alpha hop 02:00:00:00:00:04)"
expect_error run-fails 'docker container creation failed'
[ ! -f "$DOCKER_STATE/container-vpngwgui-slot-$RUNFAIL" ] || fail "failed run left a container"
rm -f "$DOCKER_STATE/fail-vpngwgui-slot-$RUNFAIL"

# 13. 配置の途中で止まっても、再起動後に同じ依頼を処理し、コンテナは 1 つのまま
: > "$DOCKER_STATE/crash-vpngwgui-slot-$CRASH"
submit crash-a "$(request crash-a ensure "$CRASH" alpha hop 02:00:00:00:00:05)"
await_worker_exit "$worker_pid"
worker_pid=
[ ! -f "$temporary/responses/crash-a.json" ] || fail "a crashed worker had already answered"
start_worker
expect_ok crash-a
[ "$(count_runs "vpngwgui-slot-$CRASH")" -eq 1 ] || fail "restart after a crash created the container again"

# 14. 中断の後に網と段コンテナが消えていたら、再起動後の処理で作り直す
: > "$DOCKER_STATE/crash-vpngwgui-slot-$CRASH2"
submit crash-b "$(request crash-b ensure "$CRASH2" alpha hop 02:00:00:00:00:08)"
await_worker_exit "$worker_pid"
worker_pid=
rm -f "$DOCKER_STATE/container-vpngwgui-slot-$CRASH2" "$DOCKER_STATE/running-vpngwgui-slot-$CRASH2" "$DOCKER_STATE/cnet-vpngwgui-slot-$CRASH2" "$DOCKER_STATE/network-vpngwgui-out"
start_worker
expect_ok crash-b
[ -f "$DOCKER_STATE/network-vpngwgui-out" ] || fail "restart did not restore the outer network"
[ -f "$DOCKER_STATE/container-vpngwgui-slot-$CRASH2" ] || fail "restart did not restore the container"
[ "$(count_runs "vpngwgui-slot-$CRASH2")" -eq 2 ] || fail "restart did not recreate the container once"

# 15. 処理済みの requestId は、内容を変えて送り直しても再処理しない
before_dup=$(count_log '')
submit ensure-exit-a "$(request ensure-exit-a ensure "$EXIT_A" alpha exit 02:00:00:00:00:01)"
/bin/sleep 0.3
[ "$(count_log '')" -eq "$before_dup" ] || fail "a processed request id was processed again"

# 16. 記号リンクの依頼は読まず、拒否として返す
outside_request="$temporary/outside-request.json"
request symlink-request ensure "$EXIT_B" beta exit 02:00:00:00:00:03 > "$outside_request"
ln -s "$outside_request" "$temporary/requests/symlink-request.json"
before_link=$(count_log '')
expect_error symlink-request 'request format is invalid'
[ "$(count_log '')" -eq "$before_link" ] || fail "a symlinked request was read"

# 17. 応答先が記号リンクなら、依頼を処理せず、リンクの先にも書かない。リンクを直せば処理する
outside="$temporary/outside"
printf 'outside data\n' > "$outside"
ln -s "$outside" "$temporary/responses/symlink-response.json"
before_response_link=$(count_log '')
submit symlink-response "$(request symlink-response ensure "$EXIT_B" beta exit 02:00:00:00:00:03)"
/bin/sleep 0.5
[ -L "$temporary/responses/symlink-response.json" ] || fail "response symlink was replaced"
[ "$(cat "$outside")" = 'outside data' ] || fail "response wrote through a symlink"
[ "$(count_log '')" -eq "$before_response_link" ] || fail "a request with an unsafe response path reached docker"
[ ! -e "$temporary/processed/symlink-response" ] || fail "an unanswered request was marked processed"
rm -f "$temporary/responses/symlink-response.json"
expect_ok symlink-response
[ -z "$(find "$temporary/responses" -name '.response.*' -print -quit)" ] || fail "response temporary file left behind"

# 18. 応答の生成（jq）に失敗したら、公開せず処理済みにもしない。直れば、次の巡回で応答する
: > "$DOCKER_STATE/jq-fail"
submit jq-fail "$(request jq-fail ensure "$EXIT_B" beta exit 02:00:00:00:00:03)"
/bin/sleep 0.5
[ ! -e "$temporary/responses/jq-fail.json" ] || fail "a response was published although jq failed"
[ ! -e "$temporary/processed/jq-fail" ] || fail "a request was marked processed although its response was not published"
rm -f "$DOCKER_STATE/jq-fail"
expect_ok jq-fail

# 19. 応答先がディレクトリなら、依頼を処理せず、ディレクトリも動かさない
mkdir "$temporary/responses/dir-response.json"
before_dir=$(count_log '')
submit dir-response "$(request dir-response ensure "$EXIT_B" beta exit 02:00:00:00:00:03)"
/bin/sleep 0.5
[ -d "$temporary/responses/dir-response.json" ] || fail "a response directory was changed"
[ "$(count_log '')" -eq "$before_dir" ] || fail "a request with a directory as its response reached docker"
[ ! -e "$temporary/processed/dir-response" ] || fail "an unanswered request was marked processed"
rmdir "$temporary/responses/dir-response.json"
expect_ok dir-response

# 20. FIFO の依頼は開かずに拒否し、後続の依頼を止めない
mkfifo "$temporary/requests/fifo-request.json"
submit after-fifo "$(request after-fifo ensure "$EXIT_B" beta exit 02:00:00:00:00:03)"
expect_error fifo-request 'request format is invalid'
expect_ok after-fifo

# 21. 応答先が FIFO のときは、開かずに有効な応答に置き換え、処理済みにする
mkfifo "$temporary/responses/fifo-response.json"
submit fifo-response "$(request fifo-response ensure "$EXIT_B" beta exit 02:00:00:00:00:03)"
wait_ok_response fifo-response
wait_processed fifo-response

# 22. 既存の応答が不正な JSON なら、有効な応答で上書きする
printf '%s\n' 'not a json' > "$temporary/responses/broken-response.json"
submit broken-response "$(request broken-response ensure "$EXIT_B" beta exit 02:00:00:00:00:03)"
wait_ok_response broken-response
wait_processed broken-response

# 23. 既存の応答が別の requestId なら、有効な応答で上書きする
printf '%s\n' '{"requestId":"someone-else","ok":true}' > "$temporary/responses/other-response.json"
submit other-response "$(request other-response ensure "$EXIT_B" beta exit 02:00:00:00:00:03)"
wait_ok_response other-response
wait_processed other-response

# 24. 既存の応答が有効なら再処理しない（冪等性）。応答は書き換えない
printf '%s\n' '{"requestId":"done-response","ok":true}' > "$temporary/responses/done-response.json"
before_done=$(count_log '')
submit done-response "$(request done-response ensure "$EXIT_B" beta exit 02:00:00:00:00:03)"
/bin/sleep 0.5
[ "$(count_log '')" -eq "$before_done" ] || fail "a request with a valid existing response was processed again"
grep -Fxq '{"requestId":"done-response","ok":true}' "$temporary/responses/done-response.json" || fail "a valid existing response was rewritten"
[ -e "$temporary/processed/done-response" ] || fail "a valid existing response was not marked processed"

# 25. 依頼の照合の stat が失敗している間は、依頼を読まず、docker を呼ばず、応答も処理済みの印も付けない。
#     応答の検証も stat を使うため、失敗の間は応答を公開できない。直れば、同じ依頼を通常どおり処理する
: > "$DOCKER_STATE/stat-fail"
before_stat=$(count_log '')
submit stat-fail "$(request stat-fail ensure "$EXIT_B" beta exit 02:00:00:00:00:03)"
/bin/sleep 0.5
[ ! -e "$temporary/responses/stat-fail.json" ] || fail "a response was published while stat failed"
[ ! -e "$temporary/processed/stat-fail" ] || fail "a request was marked processed while stat failed"
[ "$(count_log '')" -eq "$before_stat" ] || fail "a request read with a failed stat reached docker"
rm -f "$DOCKER_STATE/stat-fail"
expect_ok stat-fail

# 26. devices.json（登録）が FIFO のときは、巡回を止めず、登録の不一致として拒否する
mv "$temporary/registry.json" "$temporary/registry.saved"
mkfifo "$temporary/registry.json"
before_registry=$(count_log '')
submit fifo-registry "$(request fifo-registry ensure "$EXIT_B" beta exit 02:00:00:00:00:03)"
expect_error fifo-registry 'device registration does not match'
submit fifo-registry-next "$(request fifo-registry-next ensure "$EXIT_A" alpha exit 02:00:00:00:00:01)"
expect_error fifo-registry-next 'device registration does not match'
[ "$(count_log '')" -eq "$before_registry" ] || fail "a request reached docker while the registry was unreadable"
rm -f "$temporary/registry.json"
mv "$temporary/registry.saved" "$temporary/registry.json"

# 27. 上限（依頼 1024 バイト）を超える依頼は、空白を含んでいても読まずに拒否し、処理済みにする。後続の依頼は処理する
stop_worker
start_worker_env SLOT_READ_MAX_BYTES=1024
pad=$(head -c 2048 /dev/zero | tr '\0' ' ')
before_oversize=$(count_log '')
submit oversize-request "$(request oversize-request ensure "$EXIT_B" beta exit 02:00:00:00:00:03)$pad"
expect_error oversize-request 'request format is invalid'
[ -e "$temporary/processed/oversize-request" ] || fail "an oversized request was not marked processed"
[ "$(count_log '')" -eq "$before_oversize" ] || fail "an oversized request reached docker"
kill -0 "$worker_pid" 2>/dev/null || fail "the worker stopped on an oversized request"
submit after-oversize "$(request after-oversize ensure "$EXIT_B" beta exit 02:00:00:00:00:03)"
expect_ok after-oversize
stop_worker
start_worker

# 28. 仮想メモリの上限（32 MiB）の中で、48 MiB の空白の依頼を置いても、worker は 139 で落ちず、応答を付ける
stop_worker
# 部分シェル（( ... )）は、継承される EXIT の後始末を走らせるため使わない。
request ulimit-request ensure "$EXIT_B" beta exit 02:00:00:00:00:03 > "$temporary/ulimit-request.tmp"
head -c 50331648 /dev/zero | tr '\0' ' ' >> "$temporary/ulimit-request.tmp"
mv "$temporary/ulimit-request.tmp" "$temporary/requests/ulimit-request.json"
# shellcheck disable=SC3045 # ulimit -v は POSIX 外だが、検証に使う sh（dash）では使える。仮想メモリの上限の再現に必要
sh -c 'ulimit -v 32768 && exec sh "$1"' sh "$root/compose/host-preparation/slot-worker.sh" &
worker_pid=$!
expect_error ulimit-request 'request format is invalid'
kill -0 "$worker_pid" 2>/dev/null || fail "the worker died under a memory limit on an oversized request"
stop_worker
start_worker

# 29. 上限（devices.json 400 バイト）を超える登録は、読まずに登録の不一致として返し、worker は生存する。
#     通常サイズの登録に差し替えると、依頼を処理する
stop_worker
cp "$temporary/registry.json" "$temporary/registry.full"
start_worker_env SLOT_REGISTRY_MAX_BYTES=400
before_big_registry=$(count_log '')
submit oversize-registry "$(request oversize-registry ensure "$EXIT_B" beta exit 02:00:00:00:00:03)"
expect_error oversize-registry 'device registration does not match'
[ "$(count_log '')" -eq "$before_big_registry" ] || fail "a request reached docker while the registry was oversized"
kill -0 "$worker_pid" 2>/dev/null || fail "the worker stopped on an oversized registry"
printf '[{"deviceId":"%s","provider":"beta","role":"exit","mac":"02:00:00:00:00:03","loginState":"unknown"}]\n' "$EXIT_B" > "$temporary/registry.small.tmp"
mv "$temporary/registry.small.tmp" "$temporary/registry.json"
submit small-registry "$(request small-registry ensure "$EXIT_B" beta exit 02:00:00:00:00:03)"
expect_ok small-registry
mv "$temporary/registry.full" "$temporary/registry.json"
stop_worker
start_worker

# 30. 上限（応答 64 KiB）を超える既存の応答は、有効とみなさず、有効な応答で作り直す
pad=$(head -c 70000 /dev/zero | tr '\0' ' ')
printf '%s%s\n' '{"requestId":"oversize-response","ok":false,"error":"stale"}' "$pad" > "$temporary/responses/oversize-response.json"
submit oversize-response "$(request oversize-response ensure "$EXIT_B" beta exit 02:00:00:00:00:03)"
wait_ok_response oversize-response
wait_processed oversize-response

# 31. 複数の JSON 値を含む既存の応答は、有効とみなさず、有効な応答で作り直す
printf '%s\n' '{"x":1}{"requestId":"multi-response","ok":false,"error":"stale"}' > "$temporary/responses/multi-response.json"
submit multi-response "$(request multi-response ensure "$EXIT_B" beta exit 02:00:00:00:00:03)"
wait_ok_response multi-response
wait_processed multi-response

# 32. FIFO の応答の後も、後続の依頼は処理する（応答先の FIFO で巡回を止めない）
mkfifo "$temporary/responses/fifo-response-2.json"
submit fifo-response-2 "$(request fifo-response-2 ensure "$EXIT_B" beta exit 02:00:00:00:00:03)"
submit after-fifo-response "$(request after-fifo-response ensure "$EXIT_B" beta exit 02:00:00:00:00:03)"
wait_ok_response fifo-response-2
expect_ok after-fifo-response

# 33. 配置の依頼（段数 1 の出口）と再起動。段数 2 以上・役割の不一致・数の表記は、docker を呼ばずに拒否する
# 配置の依頼の JSON を作る。引数: requestId deviceId provider role mac position length restart(true|false)
place_request() {
  printf '{"requestId":"%s","action":"ensure","deviceId":"%s","provider":"%s","role":"%s","mac":"%s","placement":{"position":%s,"length":%s},"restart":%s}\n' "$1" "$2" "$3" "$4" "$5" "$6" "$7" "$8"
}
# 待機の依頼（配置なし）の JSON を作る。引数: requestId deviceId provider role mac restart(true|false)
standby_request() {
  printf '{"requestId":"%s","action":"ensure","deviceId":"%s","provider":"%s","role":"%s","mac":"%s","restart":%s}\n' "$1" "$2" "$3" "$4" "$5" "$6"
}
count_restarts() {
  grep -c -- "^restart $1\$" "$DOCKER_LOG" || :
}

# 33a. 段数 1 の出口を配置する: eth0 は外の網だけ。eth1 の接続はしない（段の間の網は 5.1）
submit place-exit-c "$(place_request place-exit-c "$EXIT_C" alpha exit 02:00:00:00:00:31 1 1 false)"
expect_ok place-exit-c
expect_in_run "vpngwgui-slot-$EXIT_C" '--network name=vpngwgui-out,driver-opt=com.docker.network.endpoint.ifname=eth0' '--mac-address 02:00:00:00:00:31'
refute_log 'network connect'
refute_log "restart vpngwgui-slot-$EXIT_C"

# 33b. 同じ配置で再起動の指定があれば、作り直さずに 1 回再起動する
runs_before=$(count_runs "vpngwgui-slot-$EXIT_C")
restarts_before=$(count_restarts "vpngwgui-slot-$EXIT_C")
submit restart-exit-c "$(place_request restart-exit-c "$EXIT_C" alpha exit 02:00:00:00:00:31 1 1 true)"
expect_ok restart-exit-c
[ "$(count_runs "vpngwgui-slot-$EXIT_C")" -eq "$runs_before" ] || fail "a restart request recreated the container"
[ "$(count_restarts "vpngwgui-slot-$EXIT_C")" -eq "$((restarts_before + 1))" ] || fail "a restart request did not restart the container once"

# 33c. 待機の依頼でも、再起動の指定は効く。指定がなければ再起動しない
restarts_before=$(count_restarts "vpngwgui-slot-$EXIT_C")
submit standby-restart "$(standby_request standby-restart "$EXIT_C" alpha exit 02:00:00:00:00:31 true)"
expect_ok standby-restart
[ "$(count_restarts "vpngwgui-slot-$EXIT_C")" -eq "$((restarts_before + 1))" ] || fail "a standby request with restart did not restart"
restarts_before=$(count_restarts "vpngwgui-slot-$EXIT_C")
submit standby-no-restart "$(standby_request standby-no-restart "$EXIT_C" alpha exit 02:00:00:00:00:31 false)"
expect_ok standby-no-restart
[ "$(count_restarts "vpngwgui-slot-$EXIT_C")" -eq "$restarts_before" ] || fail "a request without restart restarted the container"

# 33d. 再起動が失敗したら、失敗として返す
: > "$DOCKER_STATE/restart-fail"
submit restart-fail "$(place_request restart-fail "$EXIT_C" alpha exit 02:00:00:00:00:31 1 1 true)"
expect_error restart-fail 'slot container could not be restarted'
rm -f "$DOCKER_STATE/restart-fail"

# 33e. 役割と位置の不一致は、docker を呼ばずに拒否する（入口は出口の位置にできず、出口は途中の位置にできない）
before_reject=$(count_log '')
submit exit-in-middle "$(place_request exit-in-middle "$EXIT_C" alpha exit 02:00:00:00:00:31 1 2 false)"
expect_error exit-in-middle 'placement does not match role'
submit hop-alone "$(place_request hop-alone "$CHAIN_1" alpha hop 02:00:00:00:00:21 1 1 false)"
expect_error hop-alone 'placement does not match role'
[ "$(count_log '')" -eq "$before_reject" ] || fail "a rejected placement reached docker"

# 33f. 配置の数は、採用された値の原文が整数の表記（9 桁以内）のときだけ受ける。
#      1.0・負の数・文字列・0・10 桁以上は、位置と段数のどちらでも docker を呼ばずに拒否する
before_form=$(count_log '')
n=0
for value in '1.0' '-1' '"1"' '0' '99999999999999999999' '1.5'; do
  for placement in "{\"position\":$value,\"length\":1}" "{\"position\":1,\"length\":$value}"; do
    n=$((n + 1))
    submit "form-$n" "{\"requestId\":\"form-$n\",\"action\":\"ensure\",\"deviceId\":\"$EXIT_C\",\"provider\":\"alpha\",\"role\":\"exit\",\"mac\":\"02:00:00:00:00:31\",\"placement\":$placement}"
    expect_error "form-$n" 'request format is invalid'
  done
done
[ "$(count_log '')" -eq "$before_form" ] || fail "a placement with a non-integer count reached docker"

# 33g. jq が採用した原文で判断する。1e0 と 01 は jq 1.7 で 1 に正規化されるため、整数の表記として受け、シェルへは 1 を渡す
submit form-exp-one "{\"requestId\":\"form-exp-one\",\"action\":\"ensure\",\"deviceId\":\"$EXIT_C\",\"provider\":\"alpha\",\"role\":\"exit\",\"mac\":\"02:00:00:00:00:31\",\"placement\":{\"position\":1e0,\"length\":1}}"
expect_ok form-exp-one
submit form-exp-zero-one "{\"requestId\":\"form-exp-zero-one\",\"action\":\"ensure\",\"deviceId\":\"$EXIT_C\",\"provider\":\"alpha\",\"role\":\"exit\",\"mac\":\"02:00:00:00:00:31\",\"placement\":{\"position\":01,\"length\":1}}"
expect_ok form-exp-zero-one

# 33h. 重複キーは jq が最後の値を採用するので、採用された値（最後の値）が検査される
submit dup-last-ok "{\"requestId\":\"dup-last-ok\",\"action\":\"ensure\",\"deviceId\":\"$EXIT_C\",\"provider\":\"alpha\",\"role\":\"exit\",\"mac\":\"02:00:00:00:00:31\",\"placement\":{\"position\":1.0,\"position\":1,\"length\":1}}"
expect_ok dup-last-ok
before_dup=$(count_log '')
submit dup-last-bad "{\"requestId\":\"dup-last-bad\",\"action\":\"ensure\",\"deviceId\":\"$EXIT_C\",\"provider\":\"alpha\",\"role\":\"exit\",\"mac\":\"02:00:00:00:00:31\",\"placement\":{\"position\":1,\"position\":1.0,\"length\":1}}"
expect_error dup-last-bad 'request format is invalid'
[ "$(count_log '')" -eq "$before_dup" ] || fail "a duplicate-key placement whose adopted value is not an integer reached docker"

# 33i. requestId が placement という文字列の従来形式の依頼は、拒否されない（配置の検査は placement の項目だけを見る）
submit placement "{\"requestId\":\"placement\",\"action\":\"ensure\",\"deviceId\":\"$EXIT_C\",\"provider\":\"alpha\",\"role\":\"exit\",\"mac\":\"02:00:00:00:00:31\"}"
expect_ok placement

# 33j〜33s. 段の間の網（5.1）。段の位置と段数から、1 本目（eth0）と 2 本目（eth1）の網を決める。
#   段の間の網 k は 10.213.0.0/16 の k 番目の /28（オフセット 16*(k-1)）。下側（位置 k）が .2、上側（位置 k+1）が .3。
#   1 本目が変わるときは作り直し（同じ MAC と保存領域）、2 本目は動かしたまま付け外す。
#   入口（MULTI_HOP）は hop、出口（MULTI_EXIT）は exit。
# 網の接続の一覧（名前だけ、順不同）を、偽の docker の記録から出す。引数: 段コンテナの名前
attached_names() {
  if [ -f "$DOCKER_STATE/cnet-$1" ]; then sed 's/=.*//' "$DOCKER_STATE/cnet-$1" | sort | tr '\n' ' '; fi
}
# 段コンテナが、指定の網の名前だけにつながっていることを確かめる。引数: 段コンテナの名前 網の名前...
expect_attached() {
  name=$1
  shift
  expected=$(printf '%s\n' "$@" | sort | tr '\n' ' ')
  [ "$(attached_names "$name")" = "$expected" ] || fail "$name is attached to [$(attached_names "$name")], expected [$expected]"
}
# 1 本目の網が変わらないのに作り直したら失敗にする。引数: 段コンテナの名前 作り直し前の run の数
expect_same_runs() {
  [ "$(count_runs "$1")" -eq "$2" ] || fail "$1 was recreated although its first network did not change"
}
multi_hop=vpngwgui-slot-$MULTI_HOP
multi_exit=vpngwgui-slot-$MULTI_EXIT

# 33j. 段数 2 の入口（位置 1）: 1 本目は外の網、2 本目は段の間の網 1 の下側（.2）。網は作る
submit mh-1-2 "$(place_request mh-1-2 "$MULTI_HOP" alpha hop 02:00:00:00:00:51 1 2 false)"
expect_ok mh-1-2
assert_log 'network create --driver bridge --internal --subnet 10.213.0.0/28 --opt com.docker.network.bridge.name=vgw-l1 vpngwgui-link-1'
expect_in_run "vpngwgui-slot-$MULTI_HOP" '--network name=vpngwgui-out,driver-opt=com.docker.network.endpoint.ifname=eth0' '--mac-address 02:00:00:00:00:51'
assert_log "network connect --driver-opt com.docker.network.endpoint.ifname=eth1 --ip 10.213.0.2 vpngwgui-link-1 $multi_hop"
expect_attached "$multi_hop" vpngwgui-out vpngwgui-link-1

# 33k. 段数 3 の中段（位置 2）: 1 本目が段の間の網 1 の上側（.3）に変わるので作り直す（同じ MAC と保存領域）。
#      2 本目は段の間の網 2 の下側（.18）。内側の段なので、外部 DNS の resolv.conf を渡す
runs_before=$(count_runs "$multi_hop")
submit mh-2-3 "$(place_request mh-2-3 "$MULTI_HOP" alpha hop 02:00:00:00:00:51 2 3 false)"
expect_ok mh-2-3
[ "$(count_runs "$multi_hop")" -eq "$((runs_before + 1))" ] || fail "a hop whose first network changed was not recreated"
expect_in_run "vpngwgui-slot-$MULTI_HOP" \
  '--network name=vpngwgui-link-1,driver-opt=com.docker.network.endpoint.ifname=eth0,ip=10.213.0.3' \
  '--mac-address 02:00:00:00:00:51' \
  "-v vpngwgui-slot-$MULTI_HOP-alpha-data:/var/lib/alpha" \
  "-v $temporary/resolv/$MULTI_HOP.resolv.conf:/etc/resolv.conf"
grep -Fxq 'nameserver 1.1.1.1' "$temporary/resolv/$MULTI_HOP.resolv.conf" || fail "the inner stage has no external resolv.conf"
assert_log "network connect --driver-opt com.docker.network.endpoint.ifname=eth1 --ip 10.213.0.18 vpngwgui-link-2 $multi_hop"
expect_attached "$multi_hop" vpngwgui-link-1 vpngwgui-link-2

# 33l. 段数だけが変わる（位置 2 のまま 3 段から 4 段へ）: 1 本目も 2 本目も同じなので、作り直しも付け外しもしない
runs_before=$(count_runs "$multi_hop")
connects_before=$(count_log 'network connect')
disconnects_before=$(count_log 'network disconnect')
submit mh-2-4 "$(place_request mh-2-4 "$MULTI_HOP" alpha hop 02:00:00:00:00:51 2 4 false)"
expect_ok mh-2-4
expect_same_runs "$multi_hop" "$runs_before"
[ "$(count_log 'network connect')" -eq "$connects_before" ] || fail "a change of the length alone connected a network"
[ "$(count_log 'network disconnect')" -eq "$disconnects_before" ] || fail "a change of the length alone disconnected a network"
expect_attached "$multi_hop" vpngwgui-link-1 vpngwgui-link-2

# 33m. 待機（配置なし）にすると、1 本目が外の網に戻るので作り直す。2 本目はなし
runs_before=$(count_runs "$multi_hop")
submit mh-standby "$(standby_request mh-standby "$MULTI_HOP" alpha hop 02:00:00:00:00:51 false)"
expect_ok mh-standby
[ "$(count_runs "$multi_hop")" -eq "$((runs_before + 1))" ] || fail "a standby hop whose first network changed was not recreated"
expect_in_run "vpngwgui-slot-$MULTI_HOP" '--network name=vpngwgui-out,driver-opt=com.docker.network.endpoint.ifname=eth0'
expect_attached "$multi_hop" vpngwgui-out

# 33n. 待機の入口を（位置 1 の段数 2 に）戻すと、1 本目（外の網）は同じなので作り直さず、2 本目の網だけをつなぐ
runs_before=$(count_runs "$multi_hop")
connects_before=$(count_log 'network connect')
submit mh-1-2-again "$(place_request mh-1-2-again "$MULTI_HOP" alpha hop 02:00:00:00:00:51 1 2 false)"
expect_ok mh-1-2-again
expect_same_runs "$multi_hop" "$runs_before"
[ "$(count_log 'network connect')" -eq "$((connects_before + 1))" ] || fail "the second network was not connected to the running hop"
expect_attached "$multi_hop" vpngwgui-out vpngwgui-link-1

# 33o. 位置 1 の入口を待機に戻す: 1 本目（外の網）は変わらないので作り直さず、2 本目の網だけを外す（動かしたまま）
runs_before=$(count_runs "$multi_hop")
disconnects_before=$(count_log 'network disconnect')
submit mh-detach "$(standby_request mh-detach "$MULTI_HOP" alpha hop 02:00:00:00:00:51 false)"
expect_ok mh-detach
expect_same_runs "$multi_hop" "$runs_before"
[ "$(count_log 'network disconnect')" -eq "$((disconnects_before + 1))" ] || fail "the second network was not disconnected from the running hop"
expect_attached "$multi_hop" vpngwgui-out

# 33p. eth1 の接続が失敗したら、失敗として返す。直った後の同じ配置（別の requestId）で接続する
: > "$DOCKER_STATE/connect-fail-$multi_hop"
submit mh-connect-fail "$(place_request mh-connect-fail "$MULTI_HOP" alpha hop 02:00:00:00:00:51 1 2 false)"
expect_error mh-connect-fail 'eth1 network could not be connected'
rm -f "$DOCKER_STATE/connect-fail-$multi_hop"
submit mh-connect-retry "$(place_request mh-connect-retry "$MULTI_HOP" alpha hop 02:00:00:00:00:51 1 2 false)"
expect_ok mh-connect-retry
expect_attached "$multi_hop" vpngwgui-out vpngwgui-link-1

# 33q. 出口（段数 2 の位置 2）: 1 本目は段の間の網 1 の上側（.3）で、2 本目はなし。網 1 は二重に作らない
runs_before=$(count_runs "$multi_exit")
submit me-2-2 "$(place_request me-2-2 "$MULTI_EXIT" alpha exit 02:00:00:00:00:52 2 2 false)"
expect_ok me-2-2
[ "$(count_runs "$multi_exit")" -eq "$((runs_before + 1))" ] || fail "the exit was not placed"
expect_in_run "vpngwgui-slot-$MULTI_EXIT" '--network name=vpngwgui-link-1,driver-opt=com.docker.network.endpoint.ifname=eth0,ip=10.213.0.3' '--mac-address 02:00:00:00:00:52'
refute_log "network connect --driver-opt com.docker.network.endpoint.ifname=eth1 --ip 10.213.0.3"
expect_attached "$multi_exit" vpngwgui-link-1
[ "$(count_log 'network create --driver bridge --internal --subnet 10.213.0.0/28')" -eq 1 ] || fail "the link network 1 was created more than once"

# 33r. 段数 5 の出口（位置 5）と、段の間の網 17 の境界（10.213.1.0/28、上側 .3）。網 4 と 17 は、番号の桁が上がるところで正しい範囲にする
submit me-5-5 "$(place_request me-5-5 "$MULTI_EXIT" alpha exit 02:00:00:00:00:52 5 5 false)"
expect_ok me-5-5
expect_in_run "vpngwgui-slot-$MULTI_EXIT" '--network name=vpngwgui-link-4,driver-opt=com.docker.network.endpoint.ifname=eth0,ip=10.213.0.51'
assert_log 'network create --driver bridge --internal --subnet 10.213.0.48/28 --opt com.docker.network.bridge.name=vgw-l4 vpngwgui-link-4'
submit me-18-18 "$(place_request me-18-18 "$MULTI_EXIT" alpha exit 02:00:00:00:00:52 18 18 false)"
expect_ok me-18-18
expect_in_run "vpngwgui-slot-$MULTI_EXIT" '--network name=vpngwgui-link-17,driver-opt=com.docker.network.endpoint.ifname=eth0,ip=10.213.1.3'
assert_log 'network create --driver bridge --internal --subnet 10.213.1.0/28 --opt com.docker.network.bridge.name=vgw-l17 vpngwgui-link-17'

# 33s. 段数の上限は段の間の網の数（4096）で決まる。段数 4097 の出口は網 4096（10.213.255.240/28、上側 .243）、4098 は範囲外として docker を呼ばずに拒否する
submit me-4097 "$(place_request me-4097 "$MULTI_EXIT" alpha exit 02:00:00:00:00:52 4097 4097 false)"
expect_ok me-4097
expect_in_run "vpngwgui-slot-$MULTI_EXIT" '--network name=vpngwgui-link-4096,driver-opt=com.docker.network.endpoint.ifname=eth0,ip=10.213.255.243'
before_range=$(count_log '')
submit me-4098 "$(place_request me-4098 "$MULTI_EXIT" alpha exit 02:00:00:00:00:52 4098 4098 false)"
expect_error me-4098 'placement exceeds the segment network range'
[ "$(count_log '')" -eq "$before_range" ] || fail "a placement outside the network range reached docker"

# 33t. 同じ網の作成は、段の間の網 1 について 1 回だけ（上の全部の段で共有する）
[ "$(count_log 'network create --driver bridge --internal --subnet 10.213.0.0/28')" -eq 1 ] || fail "the link network 1 was created more than once"

# 34. 一覧キャッシュの置き場（cacheDir）は、宣言があるときだけ --env STAGE_CACHE_DIR で渡す。宣言がなければ渡さない（既存の段は変わらない）
submit place-gamma "$(place_request place-gamma "$GAMMA_A" gamma exit 02:00:00:00:00:41 1 1 false)"
expect_ok place-gamma
expect_in_run "vpngwgui-slot-$GAMMA_A" '--env STAGE_CACHE_DIR=/home/vpngwgui/.cache/gamma' '--env CTL_SOCKET_PATH='
case "$(run_line "vpngwgui-slot-$EXIT_C")" in
  *STAGE_CACHE_DIR*) fail "a declaration without cacheDir passed STAGE_CACHE_DIR" ;;
esac

# 34a. 相対パスの置き場は宣言として拒否し、docker を呼ばない（シェルへ渡す前に止める）
before_cachebad=$(count_log '')
submit place-cachebad "$(place_request place-cachebad "$BADCACHE_A" cachebad exit 02:00:00:00:00:42 1 1 false)"
expect_error place-cachebad 'runtime declaration is invalid'
[ "$(count_log '')" -eq "$before_cachebad" ] || fail "a relative cacheDir reached docker"

# 35. 保存領域の作り直しで依頼の置き場が消えても、稼働中の worker が作り直す（起動時だけの準備では戻らないため）
rm -rf "$temporary/requests" "$temporary/responses"
attempt=0
until [ -d "$temporary/requests" ] && [ -d "$temporary/responses" ]; do
  attempt=$((attempt + 1))
  [ "$attempt" -le 100 ] || fail "requests and responses were not recreated while the worker runs"
  /bin/sleep 0.05
done
[ -d "/proc/$worker_pid" ] || fail "the worker stopped after the directories were removed"

stop_worker
printf '%s\n' 'host-preparation slot-worker cases passed'
