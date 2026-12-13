#!/bin/sh
# 責務: 登録済みデバイスの段コンテナの依頼（待機の配置と削除）を検査し、網・コンテナ・入口の保存領域を作り直す常駐処理。
set -u

script_root=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
requests=${SLOT_REQUEST_DIR:-/var/lib/docker/volumes/vpngwgui_slot-requests/_data/requests}
responses=${SLOT_RESPONSE_DIR:-/var/lib/docker/volumes/vpngwgui_slot-requests/_data/responses}
registry=${DEVICE_REGISTRY_FILE:-/var/lib/docker/volumes/vpngwgui_api-data/_data/devices.json}
processed=${SLOT_PROCESSED_DIR:-/var/lib/vpngwgui-slot-worker/processed}
vendors_dir=${SLOT_VENDORS_DIR:-$script_root/vendors}
resolv_dir=${SLOT_RESOLV_DIR:-/var/lib/vpngwgui-slot-worker/resolv}
# 内側の段が名前解決に使う外部の DNS（暫定の初期値。ホスト準備の設定で変える）
dns_server=${SLOT_DNS:-1.1.1.1}
# 依頼を開くときの上限秒数。名前付きパイプなどで開いたまま止まらないようにする。
read_timeout=${SLOT_READ_TIMEOUT:-5}
# 読み込みの上限バイト。依頼は既定 64 KiB、登録（devices.json）は 1 MiB、応答は 64 KiB。
# 上限を超えるファイルは中身を取り込まず、形式不正（登録なら不一致）として扱う。
request_max_bytes=${SLOT_READ_MAX_BYTES:-65536}
registry_max_bytes=${SLOT_REGISTRY_MAX_BYTES:-1048576}
response_max_bytes=65536
# 外の網と制御用の通信口の保存領域（設計で固定の名前）
outer_network=vpngwgui-out
outer_bridge=vgw-out
outer_subnet=10.212.0.0/16
control_volume=vpngwgui_ctl-socket
control_dir=/var/run/vpngw-ctl
# 固定の転送規則で使う網（設計で固定）。段の間の網は vgw-l<k>、範囲は 10.213.0.0/16。
link_bridge_glob='vgw-l+'
link_subnet=10.213.0.0/16
bridge_glob='vgw-+'
# API コンテナの実行ユーザー（docker-compose.yml の user: 10001:10001）。依頼の置き場の所有者にする。
api_uid=10001
# LAN_IFACE を読む共通の関数（hp_read_lan_iface）を使う。読み込みだけで副作用はない。
# shellcheck disable=SC1091 # 実行時の位置（リポジトリ内）で読むため、静的解析では辿らない
. "$script_root/compose/host-preparation/common.sh"

# 依頼の形。1 つの JSON オブジェクトを読んだ後の値に対して使う。
# deviceId は設計の「ハッシュ値の先頭 11 桁（16 進）」、MAC はユニキャスト（最下位ビットが 0）。
object_schema='(keys == ["action","deviceId","mac","provider","requestId","role"])
  and (.requestId | type == "string" and test("^[A-Za-z0-9_-]{1,128}\\z"))
  and (.action | type == "string" and (. == "ensure" or . == "remove"))
  and (.role | type == "string" and (. == "exit" or . == "hop"))
  and (.deviceId | type == "string" and test("^[0-9a-f]{11}\\z"))
  and (.provider | type == "string" and test("^[a-z][a-z0-9-]{0,31}\\z"))
  and (.mac | type == "string" and test("^[0-9A-Fa-f][02468ACEace]:([0-9A-Fa-f]{2}:){4}[0-9A-Fa-f]{2}\\z"))'

# 提供元の宣言（vendors/<提供元>/profile.json の slotRuntime）の形。イメージ・保存領域・装置はここから読む。
runtime_schema='(.slotRuntime | type == "object")
  and (.slotRuntime.image | type == "string" and test("^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}\\z"))
  and (.slotRuntime.volumes | type == "array" and all(.[]; type == "object"
    and (.name | type == "string" and test("^[a-z0-9][a-z0-9_-]{0,63}\\z"))
    and (.path | type == "string" and test("^/[A-Za-z0-9_./-]{1,200}\\z"))))
  and (.slotRuntime.devices | type == "array" and all(.[]; type == "string" and test("^/dev/[A-Za-z0-9/_-]{1,100}\\z")))'

# 依頼や登録を読む。記号リンク・通常ファイル以外は開かない。
# 開いた記述子が通常ファイルで、今のパスと同じ実体で、上限バイト以下のときだけ、記述子から内容を読む。
# 上限を超えるものは、中身をシェル変数に取り込まず失敗（1）として返す。
# 開いた後に育ったファイルも、head -c で上限までしか読まない。
# 開く処理は上限秒数の中で行い、名前付きパイプなどで止まっても巡回を止めない。失敗したら 1 を返す。
# 引数: 読むファイルのパス 上限バイト
safe_read() {
  [ ! -L "$1" ] && [ -f "$1" ] || return 1
  # shellcheck disable=SC2016 # 内側の sh が引数の $1 と $2 を展開するため、単一引用符で書く
  timeout "$read_timeout" sh -c '
    exec 3< "$1" || exit 1
    [ -f /proc/self/fd/3 ] || exit 1
    fd_id=$(stat -L -c "%d:%i" /proc/self/fd/3) || exit 1
    path_id=$(stat -c "%d:%i" -- "$1") || exit 1
    [ -n "$fd_id" ] && [ "$fd_id" = "$path_id" ] || exit 1
    size=$(stat -L -c %s /proc/self/fd/3) || exit 1
    [ "$size" -le "$2" ] || exit 1
    head -c "$2" <&3
  ' sh "$1" "$2"
}

# 応答の JSON を標準出力に出す。引数: requestId ok [error]
build_response() {
  if [ "$2" = true ]; then
    jq -cn --arg id "$1" '{requestId: $id, ok: true}'
  else
    jq -cn --arg id "$1" --arg error "$3" '{requestId: $id, ok: false, error: $error}'
  fi
}

# 応答の JSON が、指定の requestId の応答として読めるかを確かめる。引数: requestId ファイル
# 上限（64 KiB）を超えるもの、JSON の値が 1 つでないものは有効としない。
# 応答先は safe_read で読み、jq にはパスを渡さない（FIFO で止まらず、複数の値を受理しない）。
response_is_valid() {
  response_content=$(safe_read "$2" "$response_max_bytes") || return 1
  printf '%s\n' "$response_content" | jq -es --arg id "$1" 'length == 1 and (.[0] | type == "object" and .requestId == $id and (.ok | type == "boolean"))' >/dev/null 2>&1
}

# 応答先の状態を標準出力に出す。引数: requestId
# absent（無い）、valid（通常ファイルで、指定の requestId の有効な応答）、foreign（それ以外）。
# 通常ファイルでないもの（FIFO・記号リンク・ディレクトリ）は、開く前に -f で除く。
response_state() {
  target="$responses/$1.json"
  if [ ! -e "$target" ] && [ ! -L "$target" ]; then printf '%s\n' absent; return 0; fi
  if [ ! -L "$target" ] && [ -f "$target" ] && response_is_valid "$1" "$target"; then
    printf '%s\n' valid
    return 0
  fi
  printf '%s\n' foreign
}

# 応答を公開する（{requestId, ok, error?}）。
# 同じディレクトリの一時ファイルを、宛先が記号リンク・ディレクトリでないときだけ mv -T で置く。
# 公開後に、応答先の状態が valid であることを確かめる。失敗なら 1 を返す。
publish_response() {
  target="$responses/$1.json"
  # 記号リンクとディレクトリは、リンクの先へ書かないよう置き換えない。
  if [ -L "$target" ] || [ -d "$target" ]; then return 1; fi
  temporary=$(mktemp "$responses/.response.XXXXXX") || return 1
  if ! build_response "$@" > "$temporary" || ! response_is_valid "$1" "$temporary"; then
    rm -f "$temporary"
    return 1
  fi
  if ! chmod 0644 "$temporary" || ! mv -T -- "$temporary" "$target"; then
    rm -f "$temporary"
    return 1
  fi
  [ "$(response_state "$1")" = valid ] || return 1
}

# 応答を公開できたときだけ処理済みの印を付ける（失敗したら、次の巡回で再処理する）。
finish() {
  if publish_response "$@"; then : > "$processed/$1"; fi
}

# docker の照会。出力は query_output に入れる。0 は成功、1 は対象なし、2 は照会の失敗。
query() {
  query_output=$(docker "$@" 2>&1) && return 0
  case "$(printf '%s' "$query_output" | tr '[:upper:]' '[:lower:]')" in
    *'no such'*) return 1 ;;
  esac
  return 2
}

# 登録の役割を出す。登録が 1 件に定まらなければ何も出さない。引数: deviceId 提供元 MAC
registration_role() {
  # 登録は API の書き込み領域にあるため、safe_read で 1 回だけ読み、その内容を jq に渡す。
  registry_content=$(safe_read "$registry" "$registry_max_bytes") || return 1
  printf '%s\n' "$registry_content" | jq -r --arg id "$1" --arg provider "$2" --arg mac "$3" '[.[] | select(.deviceId == $id and .provider == $provider and .mac == $mac)] | if length == 1 then .[0].role else empty end' 2>/dev/null
}

# 提供元の宣言を読む。失敗したら 1 を返す。読んだ値は runtime_* に入れる。
load_runtime() {
  profile="$vendors_dir/$1/profile.json"
  [ -f "$profile" ] && jq -e "$runtime_schema" "$profile" >/dev/null 2>&1 || return 1
  runtime_image=$(jq -r '.slotRuntime.image' "$profile")
  runtime_volumes=$(jq -r '.slotRuntime.volumes[] | "\(.name):\(.path)"' "$profile")
  runtime_devices=$(jq -r '.slotRuntime.devices[]' "$profile")
}

# 外の網が無ければ作る。
ensure_outer_network() {
  query network inspect -f '{{.Id}}' "$outer_network"
  case $? in
    0) return 0 ;;
    1) ;;
    *) return 1 ;;
  esac
  docker network create --driver bridge --subnet "$outer_subnet" --opt "com.docker.network.bridge.name=$outer_bridge" "$outer_network" >/dev/null 2>&1
}

# 入口の保存領域を、印（ラベル）付きで作る。既にあれば何もしない。引数: 保存領域名
ensure_slot_volume() {
  query volume inspect -f '{{.Name}}' "$1"
  case $? in
    0) return 0 ;;
    1) ;;
    *) return 1 ;;
  esac
  docker volume create --label "vpngwgui.slot=$device" --label "vpngwgui.role=hop" "$1" >/dev/null 2>&1
}

# デバイスごとの resolv.conf を書く。既存のファイルは中身だけ書き換え、bind mount の対象を変えない。
write_resolv() {
  mkdir -p "$resolv_dir" || return 1
  resolv_file="$resolv_dir/$1.resolv.conf"
  [ ! -L "$resolv_file" ] || return 1
  printf '%s\n' "$dns_server" | grep -Eq '^[0-9A-Fa-f.:]{3,45}$' || return 1
  [ -e "$resolv_file" ] || : > "$resolv_file" || return 1
  chmod 0666 "$resolv_file" || return 1
  printf 'nameserver %s\n' "$dns_server" > "$resolv_file"
}

# 待機の段コンテナを配置する。印（設定）・実行中・網の ID が今と一致すれば何もしない。違えば作り直す。
# 入力: device・provider・mac・role と runtime_*。失敗時は reason を入れて 1 を返す。
ensure_standby() {
  container="vpngwgui-slot-$device"
  control_socket="$control_dir/runner-$provider-$device.sock"
  if ! ensure_outer_network; then reason='outer network could not be prepared'; return 1; fi
  if ! query network inspect -f '{{.Id}}' "$outer_network"; then reason='outer network could not be inspected'; return 1; fi
  outer_id=$query_output
  if ! write_resolv "$device"; then reason='resolv.conf could not be written'; return 1; fi
  set -- --name "$container" \
    --network "name=$outer_network,driver-opt=com.docker.network.endpoint.ifname=eth0" \
    --mac-address "$mac" --restart always --init --cap-add NET_ADMIN --sysctl net.ipv4.ip_forward=1 \
    --env "CTL_SOCKET_PATH=$control_socket" \
    -v "$control_volume:$control_dir" \
    -v "$resolv_file:/etc/resolv.conf" \
    --label "vpngwgui.role=$role" --label "vpngwgui.slot=$device"
  # 出口の保存領域は今の名前、入口の保存領域は段ごとの名前（印を付けて作る）。
  for mapping in $runtime_volumes; do
    volume_path=${mapping#*:}
    volume_name=${mapping%%:*}
    if [ "$role" = exit ]; then
      volume_name="vpngwgui_$volume_name"
    else
      volume_name="vpngwgui-slot-$device-$volume_name"
      if ! ensure_slot_volume "$volume_name"; then reason='slot volume could not be prepared'; return 1; fi
    fi
    set -- "$@" -v "$volume_name:$volume_path"
  done
  for device_path in $runtime_devices; do set -- "$@" --device "$device_path"; done
  # 設定（イメージと引数）の印。
  spec=$(printf '%s\n' "$runtime_image" "$@" | sha256sum)
  spec=${spec%% *}
  query inspect -f '{{.Id}}' "$container"
  container_state=$?
  if [ "$container_state" -eq 2 ]; then reason='slot container could not be inspected'; return 1; fi
  if [ "$container_state" -eq 0 ]; then
    query inspect -f '{{index .Config.Labels "vpngwgui.spec"}}' "$container" || { reason='slot container could not be inspected'; return 1; }
    current=$query_output
    query inspect -f '{{.State.Running}}' "$container" || { reason='slot container could not be inspected'; return 1; }
    running=$query_output
    query inspect -f '{{with index .NetworkSettings.Networks "vpngwgui-out"}}{{.NetworkID}}{{end}}' "$container" || { reason='slot container could not be inspected'; return 1; }
    attached=$query_output
    if [ "$current" = "$spec" ] && [ "$running" = true ] && [ "$attached" = "$outer_id" ]; then return 0; fi
    if ! docker rm -f "$container" >/dev/null 2>&1; then reason='existing slot container could not be removed'; return 1; fi
  fi
  if ! docker run -d --label "vpngwgui.spec=$spec" "$@" "$runtime_image" >/dev/null 2>&1; then
    reason='docker container creation failed'
    return 1
  fi
}

# 段コンテナを削除する。入口の保存領域は、作成時の印（ラベル）が付いたものだけを消す。
# 削除対象の照会を、コンテナを消す前に終える。照会が失敗したら何も消さずに失敗として返す。
# 出口の保存領域と網・規則は消さない。
remove_standby() {
  container="vpngwgui-slot-$device"
  query inspect -f '{{.Id}}' "$container"
  container_state=$?
  if [ "$container_state" -eq 2 ]; then reason='slot container could not be inspected'; return 1; fi
  if ! query volume ls -q --filter "label=vpngwgui.slot=$device" --filter 'label=vpngwgui.role=hop'; then
    reason='slot volumes could not be listed'
    return 1
  fi
  volumes=$query_output
  if [ "$container_state" -eq 0 ] && ! docker rm -f "$container" >/dev/null 2>&1; then
    reason='existing slot container could not be removed'
    return 1
  fi
  for volume_name in $volumes; do
    if ! docker volume rm "$volume_name" >/dev/null 2>&1; then reason='slot volume could not be removed'; return 1; fi
  done
}

process_request() {
  request=$1
  base=${1##*/}
  request_id=${base%.json}
  case "$request_id" in ''|*[!A-Za-z0-9_-]*) return 0 ;; esac
  [ ! -e "$processed/$request_id" ] || return 0
  # 応答が有効なら、処理済みにして終える。無い・無効・別の requestId の応答は、下で作り直す。
  if [ "$(response_state "$request_id")" = valid ]; then : > "$processed/$request_id"; return 0; fi
  # 応答先が記号リンクやディレクトリなら、応答を書けないので処理しない。
  if [ -L "$responses/$request_id.json" ] || [ -d "$responses/$request_id.json" ]; then return 0; fi
  [ -e "$request" ] || [ -L "$request" ] || return 0
  # 依頼は一度だけ読み、以後の検査と実行はこの値だけで行う。
  if ! content=$(safe_read "$request" "$request_max_bytes"); then
    finish "$request_id" false 'request format is invalid'
    return 0
  fi
  object=$(printf '%s\n' "$content" | jq -cs 'if length == 1 and (.[0] | type == "object") then .[0] else empty end' 2>/dev/null)
  if [ -z "$object" ] || ! printf '%s\n' "$object" | jq -e "$object_schema" >/dev/null 2>&1; then
    finish "$request_id" false 'request format is invalid'
    return 0
  fi
  if [ "$(printf '%s\n' "$object" | jq -r '.requestId')" != "$request_id" ]; then
    finish "$request_id" false 'request format is invalid'
    return 0
  fi
  action=$(printf '%s\n' "$object" | jq -r '.action')
  device=$(printf '%s\n' "$object" | jq -r '.deviceId')
  provider=$(printf '%s\n' "$object" | jq -r '.provider')
  mac=$(printf '%s\n' "$object" | jq -r '.mac')
  requested_role=$(printf '%s\n' "$object" | jq -r '.role')
  reason=
  # 役割は登録が持つ。依頼の役割が登録と違えば拒否する。
  role=$(registration_role "$device" "$provider" "$mac")
  if [ -z "$role" ] || [ "$role" != "$requested_role" ]; then
    finish "$request_id" false 'device registration does not match'
    return 0
  fi
  if [ "$action" = remove ]; then
    if remove_standby; then finish "$request_id" true; else finish "$request_id" false "$reason"; fi
    return 0
  fi
  if ! load_runtime "$provider"; then
    finish "$request_id" false 'runtime declaration is invalid'
    return 0
  fi
  if ensure_standby; then finish "$request_id" true; else finish "$request_id" false "$reason"; fi
}

# DOCKER-USER の一覧（iptables -S）から、利用者の規則の行（-A DOCKER-USER の行）だけを取り出す。
# 自前の固定の規則の形（規則 1・2 は完全一致、規則 3・4 は LAN 名によらない形）は外す。
# 引数: 規則 1 の行 規則 2 の行。標準入力: 一覧。
user_rules_from_listing() {
  awk -v r1="$1" -v r2="$2" '
    /^-A DOCKER-USER / {
      if ($0 == r1 || $0 == r2) next
      if ($0 ~ /^-A DOCKER-USER -i [^ ]+ -o vgw-\+ -j ACCEPT$/) next
      if ($0 ~ /^-A DOCKER-USER -i vgw-\+ -o [^ ]+ -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT$/) next
      print
    }'
}

# 固定の規則 4 行を、決めた順で DOCKER-USER の先頭に入れ、利用者の規則を後ろに残す。
# 一覧の読み取りから置き換えまでを 1 回の iptables-restore（--noflush）で行うため、途中で規則 1 が無い状態は外から見えない。
# 古い自前の規則（LAN 名が変わったものを含む）は、置き換えで消える。引数: LAN_IFACE（検査済み）。失敗したら reason を入れて 1 を返す。
# 受け入れ済みの限界: 読み取り（-S）と復元の間に第三者が DOCKER-USER を更新すると、その更新は失われる（同時編集の排他は範囲外）。
install_fixed_rules() {
  fixed_lan=$1
  if ! listing=$(iptables -w -S DOCKER-USER 2>/dev/null); then reason='DOCKER-USER chain is not available'; return 1; fi
  # 1: 段の間の網の送信元が、段の間の網以外へ出るのを破棄する（段 1 の再起動で内側の段が出ないように）
  rule1="-A DOCKER-USER -s $link_subnet ! -o $link_bridge_glob -j DROP"
  # 2: 段の間の網の中の転送を許可する（br_netfilter の下で DOCKER-INTERNAL が中継を壊さないように）
  rule2="-A DOCKER-USER -i $link_bridge_glob -o $link_bridge_glob -j ACCEPT"
  # 3: LAN から bridge への新しい転送を許可する（Docker は LAN から bridge への接続を破棄する）
  rule3="-A DOCKER-USER -i $fixed_lan -o $bridge_glob -j ACCEPT"
  # 4: bridge から LAN への確立済みの通信を許可する（--internal の出口から LAN への戻り）
  rule4="-A DOCKER-USER -i $bridge_glob -o $fixed_lan -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT"
  user_rules=$(printf '%s\n' "$listing" | user_rules_from_listing "$rule1" "$rule2")
  restore=$(printf '%s\n' '*filter' ':DOCKER-USER - [0:0]' '-F DOCKER-USER' "$rule1" "$rule2" "$rule3" "$rule4")
  if [ -n "$user_rules" ]; then restore=$(printf '%s\n%s' "$restore" "$user_rules"); fi
  restore=$(printf '%s\n%s\n' "$restore" COMMIT)
  if ! printf '%s\n' "$restore" | iptables-restore -w --noflush; then
    reason='fixed rules could not be replaced'
    return 1
  fi
}

# 依頼の置き場の所有者を API の uid にし、API が書けるようにする。記号リンクや通常でないものは触らない。失敗したら 1 を返す。
prepare_request_dir() {
  if [ -L "$requests" ] || [ ! -d "$requests" ]; then reason='request directory is not a plain directory'; return 1; fi
  if ! chown "$api_uid:$api_uid" "$requests" || ! chmod 0700 "$requests"; then reason='request directory could not be prepared'; return 1; fi
}

# 作業用のディレクトリを作る。排他ロックの中でだけ呼ぶ（ロックを取る前に作らない）。
ensure_dirs() {
  if ! mkdir -p "$requests" "$responses" "$processed" "$resolv_dir"; then
    printf '%s\n' 'slot worker: 作業用のディレクトリを作れません' >&2
    return 1
  fi
}

# 常駐処理の準備の本体（ロックの中で呼ぶ）。LAN_IFACE を検査し、ディレクトリ・固定の規則・依頼の置き場を整える。失敗したら 1 を返す。
prepare_host() {
  reason=
  env_root=${SLOT_ENV_ROOT:-$script_root}
  lan_iface=$(hp_read_lan_iface "$env_root" 2>/dev/null) || lan_iface=
  if ! hp_lan_iface_valid "$lan_iface"; then
    printf '%s\n' 'slot worker: .env の LAN_IFACE がないか、使えない名前です' >&2
    return 1
  fi
  ensure_dirs || return 1
  if ! install_fixed_rules "$lan_iface"; then
    printf 'slot worker: 固定の転送規則を入れられません（%s）\n' "$reason" >&2
    return 1
  fi
  if ! prepare_request_dir; then
    printf 'slot worker: 依頼の置き場を整えられません（%s）\n' "$reason" >&2
    return 1
  fi
}

# 関数をロックの中で実行する。起動・配置・巡回の開始が同時に走っても、準備と作業用ディレクトリの作成を直列化する。
# ロックは子のシェルで保持し、常駐の巡回には持ち越さない。引数: 実行する関数名
with_lock() {
  lock_file=${SLOT_LOCK_FILE:-/run/vpngwgui-slot-worker.lock}
  lock_wait=${SLOT_LOCK_WAIT:-60}
  (
    exec 9>>"$lock_file" || { printf '%s\n' 'slot worker: ロックファイルを開けません' >&2; exit 1; }
    flock -w "$lock_wait" 9 || { printf '%s\n' 'slot worker: ロックを取得できません' >&2; exit 1; }
    "$1"
  )
}

# 引数の意味:
#   --prepare: 準備（ディレクトリ・規則・所有者）だけ行って終わる。unit の ExecStartPre から呼ぶ（Docker の起動後）。
#   --run: 準備はせず巡回だけ行う。unit の ExecStart から呼ぶ（準備は ExecStartPre で済んでいる）。
#   引数なし: 準備してから巡回する（手動の起動の互換）。
case "${1-}" in
  --prepare)
    with_lock prepare_host
    exit $?
    ;;
  --run)
    with_lock ensure_dirs || exit 1
    ;;
  '')
    with_lock prepare_host || exit 1
    ;;
  *)
    printf '%s\n' 'slot worker: 不明な引数です' >&2
    exit 2
    ;;
esac

while :; do
  for request in "$requests"/*; do
    [ -e "$request" ] || [ -L "$request" ] || continue
    case "$request" in *.json) process_request "$request" ;; esac
  done
  sleep 1
done
