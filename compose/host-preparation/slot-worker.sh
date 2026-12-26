#!/bin/sh
# 責務: 登録済みデバイスの段コンテナの依頼（待機の配置と削除）を検査し、網・コンテナ・入口の保存領域を作り直す常駐処理。
set -u

script_root=$(CDPATH='' cd -- "$(dirname -- "$0")/../.." && pwd)
env_root=${SLOT_ENV_ROOT:-$script_root}
# LAN_IFACE と SLOT_DNS を読む共通の関数、段の網と固定の規則の共有定義を使う。読み込みだけで副作用はない。
# shellcheck disable=SC1091 # 実行時の位置（リポジトリ内）で読むため、静的解析では辿らない
. "$script_root/compose/host-preparation/common.sh"
requests=${SLOT_REQUEST_DIR:-/var/lib/docker/volumes/vpngwgui_slot-requests/_data/requests}
responses=${SLOT_RESPONSE_DIR:-/var/lib/docker/volumes/vpngwgui_slot-requests/_data/responses}
registry=${DEVICE_REGISTRY_FILE:-/var/lib/docker/volumes/vpngwgui_api-data/_data/devices.json}
processed=${SLOT_PROCESSED_DIR:-/var/lib/vpngwgui-slot-worker/processed}
vendors_dir=${SLOT_VENDORS_DIR:-$script_root/vendors}
resolv_dir=${SLOT_RESOLV_DIR:-/var/lib/vpngwgui-slot-worker/resolv}
# 内側の段が名前解決に使う外部の DNS（.env の SLOT_DNS。既定値は 1.1.1.1）。検査できない場合は空になり、resolv.conf を書けずに失敗する。
dns_server=$(hp_read_slot_dns "$env_root" 2>/dev/null) || dns_server=
# 依頼を開くときの上限秒数。名前付きパイプなどで開いたまま止まらないようにする。
read_timeout=${SLOT_READ_TIMEOUT:-5}
# 読み込みの上限バイト。依頼は既定 64 KiB、登録（devices.json）は 1 MiB、応答は 64 KiB。
# 上限を超えるファイルは中身を取り込まず、形式不正（登録なら不一致）として扱う。
request_max_bytes=${SLOT_READ_MAX_BYTES:-65536}
registry_max_bytes=${SLOT_REGISTRY_MAX_BYTES:-1048576}
response_max_bytes=65536
# 外の網と制御用の通信口の保存領域（設計で固定の名前）。網の名前は common.sh の共有定義。
# shellcheck disable=SC2154 # hp_slot_outer_network は読み込んだ common.sh が定義する
outer_network=$hp_slot_outer_network
outer_bridge=vgw-out
outer_subnet=10.212.0.0/16
control_volume=vpngwgui_ctl-socket
control_dir=/var/run/vpngw-ctl
# 段コンテナにつながる網を「網の名前=ID」の行で読む照会（2 本目の網の付け外しに使う）。
# shellcheck disable=SC2016 # Go テンプレートの $k・$v は docker が展開するため、シェルでは展開させない
attached_template='{{range $k, $v := .NetworkSettings.Networks}}{{$k}}={{$v.NetworkID}}{{"\n"}}{{end}}'
# API コンテナの実行ユーザー（docker-compose.yml の user: 10001:10001）。依頼の置き場の所有者にする。
api_uid=10001

# 依頼の形。1 つの JSON オブジェクトを読んだ後の値に対して使う。
# deviceId は設計の「ハッシュ値の先頭 11 桁（16 進）」、MAC はユニキャスト（最下位ビットが 0）。
# 必須は requestId・action・deviceId・provider・role・mac。配置（placement）と再起動（restart）は任意。
# placement の位置と段数は、jq が採用した値の原文（tojson）が「1 以上の整数の表記（9 桁以内）」のときだけ受ける。
# jq は 1.0 や 1e0 などの数値リテラルを原文のまま保持するため、1.0 は弾かれる（jq のバージョンにより 1e0 や 01 は正規化されて 1 になるが、その場合も値は整数の表記になる）。
# 重複キーは jq が最後の値を採用するので、採用された値が検査される。段数の上限は設けない（多段は常駐処理が拒否する）。
# 削除（remove）には配置と再起動を付けない。
object_schema='(["action","deviceId","mac","provider","requestId","role"] - keys | length == 0)
  and (keys - ["action","deviceId","mac","placement","provider","requestId","restart","role"] | length == 0)
  and (.requestId | type == "string" and test("^[A-Za-z0-9_-]{1,128}\\z"))
  and (.action | type == "string" and (. == "ensure" or . == "remove"))
  and (.role | type == "string" and (. == "exit" or . == "hop"))
  and (.deviceId | type == "string" and test("^[0-9a-f]{11}\\z"))
  and (.provider | type == "string" and test("^[a-z][a-z0-9-]{0,31}\\z"))
  and (.mac | type == "string" and test("^[0-9A-Fa-f][02468ACEace]:([0-9A-Fa-f]{2}:){4}[0-9A-Fa-f]{2}\\z"))
  and (if has("restart") then (.restart | type == "boolean") else true end)
  and (if has("placement") then (.action == "ensure") and (.placement | type == "object"
    and keys == ["length","position"]
    and (.position | type == "number" and (tojson | test("^[1-9][0-9]{0,8}$")))
    and (.length | type == "number" and (tojson | test("^[1-9][0-9]{0,8}$")))
    and (.position <= .length)) else true end)
  and (if .action == "remove" then (has("restart") | not) else true end)'

# 段の数の表記（1 以上の整数の文字列、9 桁以内）かを確かめる。jq の検査の後に、シェルへ渡す値だけを見る二重の確認。引数: 値
is_slot_count() {
  case "$1" in ''|*[!0-9]*|0*) return 1 ;; esac
  [ "${#1}" -le 9 ]
}

# 提供元の宣言（vendors/<提供元>/profile.json の slotRuntime）の形。イメージ・保存領域・装置はここから読む。
runtime_schema='(.slotRuntime | type == "object")
  and (.slotRuntime.image | type == "string" and test("^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}\\z"))
  and (.slotRuntime.volumes | type == "array" and all(.[]; type == "object"
    and (.name | type == "string" and test("^[a-z0-9][a-z0-9_-]{0,63}\\z"))
    and (.path | type == "string" and test("^/[A-Za-z0-9_./-]{1,200}\\z"))))
  and (.slotRuntime.devices | type == "array" and all(.[]; type == "string" and test("^/dev/[A-Za-z0-9/_-]{1,100}\\z")))
  and (.slotRuntime.cacheDir == null or (.slotRuntime.cacheDir | type == "string" and test("^/[A-Za-z0-9_./-]{1,200}\\z")))
  and (.slotRuntime.startAsRoot == null or (.slotRuntime.startAsRoot | type == "boolean"))'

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
# 対象なしの文言は版で違う（network の照会は Docker 28 以降 "not found"、volume・container は "no such"）ため、両方を見る。
query() {
  query_output=$(docker "$@" 2>&1) && return 0
  case "$(printf '%s' "$query_output" | tr '[:upper:]' '[:lower:]')" in
    *'no such'*|*'not found'*) return 1 ;;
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
  # 一覧キャッシュの置き場。宣言がなければ空（段コンテナへ渡さない）。
  runtime_cache_dir=$(jq -r '.slotRuntime.cacheDir // empty' "$profile")
  # 起動時の利用者。既定は proxy と同じ 10001。root で始める宣言があるベンダーだけ root にする。
  if [ "$(jq -r '.slotRuntime.startAsRoot // false' "$profile")" = true ]; then runtime_user=0:0; else runtime_user=10001:10001; fi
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
  hp_slot_dns_valid "$dns_server" || return 1
  [ -e "$resolv_file" ] || : > "$resolv_file" || return 1
  chmod 0666 "$resolv_file" || return 1
  printf 'nameserver %s\n' "$dns_server" > "$resolv_file"
}

# 段の間の網 k を作る（無ければ）。外につながらない（--internal）。範囲は 10.213.0.0/16 の k 番目の /28（オフセット 16*(k-1)）、bridge 名は vgw-l<k>。引数: k
ensure_link_network() {
  name="vpngwgui-link-$1"
  query network inspect -f '{{.Id}}' "$name"
  case $? in
    0) return 0 ;;
    1) ;;
    *) return 1 ;;
  esac
  offset=$(( ($1 - 1) * 16 ))
  docker network create --driver bridge --internal --subnet "10.213.$((offset / 256)).$((offset % 256))/28" --opt "com.docker.network.bridge.name=vgw-l$1" "$name" >/dev/null 2>&1
}

# 段の間の網 k の中の、段のアドレスを出す。下側（位置 k の段）は .2、上側（位置 k+1 の段）は .3。引数: k と側（lower か upper）
link_address() {
  offset=$(( ($1 - 1) * 16 ))
  if [ "$2" = lower ]; then host=$((offset % 256 + 2)); else host=$((offset % 256 + 3)); fi
  printf '10.213.%d.%d\n' $((offset / 256)) "$host"
}

# 配置から、1 本目（eth0）と 2 本目（eth1）の段の間の網の番号とアドレスを決める（外の網の番号は空にする）。
# 位置 p が 2 以上なら 1 本目は網 p−1（上側）。位置 p が段数 n より小さいなら 2 本目は網 p（下側）。待機は 1 本目が外の網で、2 本目はない。
# 出力は変数 eth0_link・eth0_ip・eth1_link・eth1_ip。
plan_networks() {
  eth0_link='' eth0_ip='' eth1_link='' eth1_ip=''
  if [ -z "$placement_position" ]; then return 0; fi
  if [ "$placement_position" -ge 2 ]; then
    eth0_link=$((placement_position - 1))
    eth0_ip=$(link_address "$eth0_link" upper)
  fi
  if [ "$placement_position" -lt "$placement_length" ]; then
    eth1_link=$placement_position
    eth1_ip=$(link_address "$eth1_link" lower)
  fi
}

# 2 本目の網を、動かしたまま合わせる。接続中の網（名前=ID）のうち、1 本目と期待する 2 本目以外は外し、2 本目が無ければつなぐ。
# 入力: container・net0・net0_id・net1_id・eth1_link・eth1_ip。失敗時は reason を入れて 1 を返す。
sync_eth1() {
  query inspect -f "$attached_template" "$container" || { reason='slot container could not be inspected'; return 1; }
  attached=$query_output
  want0="$net0=$net0_id"
  want1=
  if [ -n "$eth1_link" ]; then want1="vpngwgui-link-$eth1_link=$net1_id"; fi
  present=
  for line in $attached; do
    if [ "$line" = "$want0" ]; then continue; fi
    if [ -n "$want1" ] && [ "$line" = "$want1" ]; then present=1; continue; fi
    if ! docker network disconnect "${line%%=*}" "$container" >/dev/null 2>&1; then reason='network could not be disconnected'; return 1; fi
  done
  if [ -n "$want1" ] && [ -z "$present" ]; then
    if ! docker network connect --driver-opt com.docker.network.endpoint.ifname=eth1 --ip "$eth1_ip" "vpngwgui-link-$eth1_link" "$container" >/dev/null 2>&1; then
      reason='eth1 network could not be connected'
      return 1
    fi
  fi
}

# 段コンテナを配置する。印（設定）・実行中・1 本目の網の ID が今と一致すれば作り直さない。違えば作り直す。
# 1 本目の網は設定の一部で、変わるときは作り直す（同じ MAC と保存領域）。2 本目の網は動かしたまま合わせる（sync_eth1）。
# 入力: device・provider・mac・role と runtime_*、restart_requested、placement_position・placement_length（待機なら空）。
# 失敗時は reason を入れて 1 を返す。
ensure_slot() {
  container="vpngwgui-slot-$device"
  control_socket="$control_dir/runner-$provider-$device.sock"
  # 前の依頼の印を持ち越さないよう、毎回空にする。
  keep=
  if ! ensure_outer_network; then reason='outer network could not be prepared'; return 1; fi
  plan_networks
  if [ -n "$eth0_link" ] && ! ensure_link_network "$eth0_link"; then reason='link network could not be prepared'; return 1; fi
  if [ -n "$eth1_link" ] && ! ensure_link_network "$eth1_link"; then reason='link network could not be prepared'; return 1; fi
  net0=$outer_network
  if [ -n "$eth0_link" ]; then net0="vpngwgui-link-$eth0_link"; fi
  if ! query network inspect -f '{{.Id}}' "$net0"; then reason='network could not be inspected'; return 1; fi
  net0_id=$query_output
  net1_id=
  if [ -n "$eth1_link" ]; then
    if ! query network inspect -f '{{.Id}}' "vpngwgui-link-$eth1_link"; then reason='network could not be inspected'; return 1; fi
    net1_id=$query_output
  fi
  if ! write_resolv "$device"; then reason='resolv.conf could not be written'; return 1; fi
  net0_arg="name=$net0,driver-opt=com.docker.network.endpoint.ifname=eth0"
  if [ -n "$eth0_ip" ]; then net0_arg="$net0_arg,ip=$eth0_ip"; fi
  # 段コンテナのランナーは proxy と同じ UID/GID 10001 で動かす（作る UDS を proxy が読めるように）。
  # root で始めるベンダーは、起動処理がランナーを 10001 へ落とす。
  set -- --name "$container" --user "$runtime_user" \
    --network "$net0_arg" \
    --mac-address "$mac" --restart always --init --cap-add NET_ADMIN --sysctl net.ipv4.ip_forward=1 \
    --env "CTL_SOCKET_PATH=$control_socket" \
    -v "$control_volume:$control_dir" \
    -v "$resolv_file:/etc/resolv.conf" \
    --label "vpngwgui.role=$role" --label "vpngwgui.slot=$device"
  # 宣言された一覧キャッシュの置き場があれば、段コンテナのランナーに渡す（宣言がなければ渡さない）。
  if [ -n "$runtime_cache_dir" ]; then set -- "$@" --env "STAGE_CACHE_DIR=$runtime_cache_dir"; fi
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
  # 設定（イメージと引数）の印。同じ名前のまま中身が新しくなったイメージでも作り直すよう、イメージの ID を含める。
  if ! query image inspect -f '{{.Id}}' "$runtime_image"; then reason='slot image could not be inspected'; return 1; fi
  spec=$(printf '%s\n' "$runtime_image" "$query_output" "$@" | sha256sum)
  spec=${spec%% *}
  query inspect -f '{{.Id}}' "$container"
  container_state=$?
  if [ "$container_state" -eq 2 ]; then reason='slot container could not be inspected'; return 1; fi
  if [ "$container_state" -eq 0 ]; then
    query inspect -f '{{index .Config.Labels "vpngwgui.spec"}}' "$container" || { reason='slot container could not be inspected'; return 1; }
    current=$query_output
    query inspect -f '{{.State.Running}}' "$container" || { reason='slot container could not be inspected'; return 1; }
    running=$query_output
    query inspect -f "$attached_template" "$container" || { reason='slot container could not be inspected'; return 1; }
    attached=$query_output
    if [ "$current" = "$spec" ] && [ "$running" = true ] && printf '%s\n' "$attached" | grep -Fxq "$net0=$net0_id"; then
      keep=1
    elif ! docker rm -f "$container" >/dev/null 2>&1; then
      reason='existing slot container could not be removed'
      return 1
    fi
  fi
  if [ -z "$keep" ] && ! docker run -d --label "vpngwgui.spec=$spec" "$@" "$runtime_image" >/dev/null 2>&1; then
    reason='docker container creation failed'
    return 1
  fi
  sync_eth1 || return 1
  # 再起動の指定があれば、配置の後に再起動する（指定がなければ再起動しない）。
  if [ "$restart_requested" = true ] && ! docker restart "$container" >/dev/null 2>&1; then
    reason='slot container could not be restarted'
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
  # 配置（段の位置と段数）と再起動の指定は任意。無ければ空（待機）と false。
  placement_position=$(printf '%s\n' "$object" | jq -r '.placement.position // empty')
  placement_length=$(printf '%s\n' "$object" | jq -r '.placement.length // empty')
  restart_requested=$(printf '%s\n' "$object" | jq -r '.restart // false')
  if [ -n "$placement_position" ] && { ! is_slot_count "$placement_position" || ! is_slot_count "$placement_length"; }; then
    finish "$request_id" false 'request format is invalid'
    return 0
  fi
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
  # 配置は役割と段の位置が合うときだけ行う。出口は経路の最後の段、入口はそれより前の段。
  if [ -n "$placement_position" ]; then
    if { [ "$role" = exit ] && [ "$placement_position" -ne "$placement_length" ]; } \
      || { [ "$role" = hop ] && [ "$placement_position" -eq "$placement_length" ]; }; then
      finish "$request_id" false 'placement does not match role'
      return 0
    fi
    # 段の間の網の番号は 1 から 4096 まで（10.213.0.0/16 の /28）。段数 4097 の出口が最後の網 4096 を使う。
    if [ "$placement_length" -gt 4097 ]; then
      finish "$request_id" false 'placement exceeds the segment network range'
      return 0
    fi
  fi
  if ! load_runtime "$provider"; then
    finish "$request_id" false 'runtime declaration is invalid'
    return 0
  fi
  if ensure_slot; then finish "$request_id" true; else finish "$request_id" false "$reason"; fi
}

# 固定の規則 5 行を、決めた順で DOCKER-USER の先頭に入れ、利用者の規則を後ろに残す。
# 一覧の読み取りから置き換えまでを 1 回の iptables-restore（--noflush）で行うため、途中で規則 2（遮断）が無い状態は外から見えない。
# 古い自前の規則（LAN 名が変わったものを含む）は、置き換えで消える。引数: LAN_IFACE（検査済み）。失敗したら reason を入れて 1 を返す。
# 規則の中身は common.sh の hp_slot_fixed_rule_lines（状態表示・削除と共有）。
# 既知の限界: 読み取り（-S）と復元の間に第三者が DOCKER-USER を更新すると、その更新は失われる（同時編集の排他は範囲外）。
install_fixed_rules() {
  fixed_lan=$1
  if ! listing=$(iptables -w -S DOCKER-USER 2>/dev/null); then reason='DOCKER-USER chain is not available'; return 1; fi
  fixed_rules=$(hp_slot_fixed_rule_lines "$fixed_lan")
  rule2=$(printf '%s\n' "$fixed_rules" | sed -n 2p)
  rule3=$(printf '%s\n' "$fixed_rules" | sed -n 3p)
  user_rules=$(printf '%s\n' "$listing" | hp_slot_user_rules_from_listing "$rule2" "$rule3")
  restore=$(printf '%s\n' '*filter' ':DOCKER-USER - [0:0]' '-F DOCKER-USER' "$fixed_rules")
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

# 稼働中の復旧: 保存領域を作り直すと依頼の置き場が消えるため、作り直してから API が書ける所有者に戻す（ロックの中で呼ぶ）。
repair_dirs() {
  ensure_dirs || return 1
  prepare_request_dir
}

# 常駐処理の準備の本体（ロックの中で呼ぶ）。LAN_IFACE を検査し、ディレクトリ・固定の規則・依頼の置き場を整える。失敗したら 1 を返す。
prepare_host() {
  reason=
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
  # 依頼の置き場が無ければ（保存領域の作り直しなど）、稼働中に作り直す。ある間は何もしない。
  if [ ! -d "$requests" ] || [ ! -d "$responses" ]; then
    with_lock repair_dirs || printf '%s\n' 'slot worker: 依頼の置き場を作り直せません' >&2
  fi
  for request in "$requests"/*; do
    [ -e "$request" ] || [ -L "$request" ] || continue
    case "$request" in *.json) process_request "$request" ;; esac
  done
  sleep 1
done
