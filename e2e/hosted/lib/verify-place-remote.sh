#!/bin/sh
# 責務: 検証サーバ上で、稼働中の構成を退避してから置き換え、AdGuard VPN だけの構成を配置する。片付けと残留確認も行う（多段 1.3）。root で実行する。
#
# 実行（verify-place.sh が sudo で呼ぶ。配置と片付けは呼び出し側の flock の中で行う）:
#   sudo sh <run>/verify-place-remote.sh place <bundle.tar.gz>   検証 → 退避（検証済み）→ 停止 → 撤去 → 展開 → ホスト準備 → Compose 起動
#   sudo sh <run>/verify-place-remote.sh teardown                退避（検証済み）→ Compose 停止 → ホスト準備の解除 → プロキシの残りのテーブル削除
#   sudo sh <run>/verify-place-remote.sh residue                 片付け後の残留を確かめる（残れば非 0。照会が失敗すれば非 0）
#   sudo sh <run>/verify-place-remote.sh status                  状態の表示（読み取りのみ）
#
# 中止の原則（どの段の失敗も非 0 で終わり、以降の段に進まない）:
#   - 検証: bundle は一時ディレクトリへ展開し、必要なファイル・構文・Compose 定義（配置と同じ .env の docker compose config）を確かめてから、旧構成には触れる。
#   - 退避: 旧構成があれば、設定・保存領域・コンテナの home を退避し、tar の読み取り・SHA256SUMS の検証が通るまで停止に進まない。
#           永続データを持たない空のコンテナ home は許容し、「空だった」とログに残す。
#   - 停止: compose down が失敗したら、ホスト準備の解除にも網の撤去にも進まない。
#   - 照会: nft・ip・docker・systemctl の照会が失敗したら、「対象なし」と見なさず止める。
#
# 試験用の強制失敗（確認のためだけに使う）: VGW_PLACE_FAIL_AT=backup|stop|up を設定すると、その段で失敗させる。

set -eu

opt_dir=/opt/vpngwgui
state_dir=/var/lib/vpngwgui-host-preparation
state_file=$state_dir/state.json
host_ctl_dir=/var/lib/vpngwgui-host-ctl
backup_root=/home/ubuntu/vgw-backup
work_root=/home/ubuntu/vgw-lab/stage
lock_file=/run/vgw-place.lock
lan_iface=vgwlan-h
web_port=18080
project=vpngwgui
vendor_subnet=172.31.40.0/24
# 配置の完了判定で必ず稼働していること（段コンテナは常駐処理が作るため、Compose のサービスには含めない）
expected_services='api proxy web'
# 検証用に作られた網（名前の完全一致で限定する）。これ以外の網は、重なっていても自動では消さない
lab_networks='chain-ag chain-b chain-d chain-pr chain-x'

log() { printf '[%s] %s\n' "$(date +%H:%M:%S)" "$*"; }
die() { printf '[%s] 失敗: %s\n' "$(date +%H:%M:%S)" "$*" >&2; exit 1; }
fail_at() { if [ "${VGW_PLACE_FAIL_AT:-}" = "$1" ]; then die "試験用の強制失敗（段: $1）"; fi; return 0; }

# ソケット用の保存領域は退避しない（ラベル列挙と Mounts 列挙の両方で同じ規則）
is_socket_volume() {
  case "$1" in
    *-socket) return 0 ;;
  esac
  return 1
}

# 配置と片付けを直列化する（この処理内で同時に 2 つ走らせない）
acquire_lock() {
  exec 9>"$lock_file" || die "ロックファイルを開けません: $lock_file"
  flock -n 9 || die "別の配置・片付けが実行中です（$lock_file）"
}

# 照会。docker の一覧。失敗は終了コードで返す（呼び出し側は「ids=$(project_containers) || die」の形で受ける。
# $() の中で die しない。$() の中の die は親の判定に届かず、失敗を「無し」と見なす原因になるため）
project_containers() {
  docker ps -aq --filter "label=com.docker.compose.project=$project"
}

# unit の存在を LoadState で照会する。not-found なら 1（無い）、読み込まれていれば 0（ある）。
# 照会自体が失敗したら止める（不在と見なさない）。$() の中では使わない
unit_exists() {
  rc=0
  st=$(systemctl show -p LoadState --value "$1" 2>&1) || rc=$?
  [ "$rc" -eq 0 ] || die "systemctl show の照会が失敗しました（$1）: $st"
  case "$st" in
    not-found) return 1 ;;
    loaded|masked|error|bad-setting|stub|merged) return 0 ;;
    *) die "unit の状態を判定できません（$1）: $st" ;;
  esac
}

# unit が動いているかの照会。動いていれば 0、止まっていれば 1、照会自体が失敗すれば止める（$() の中では使わない）
unit_running() {
  st=$(systemctl is-active "$1" 2>&1 || true)
  case "$st" in
    active|activating|reloading|deactivating) return 0 ;;
    inactive|failed|unknown) return 1 ;;
    *) die "systemctl の照会が失敗しました（$1）: $st" ;;
  esac
}

# 照会（失敗は止める）。nft のテーブル: 有れば 0、無ければ 1
nft_table_exists() {
  out=$(nft list table "$1" "$2" 2>&1) && return 0
  case "$out" in
    *"No such file or directory"*) return 1 ;;
  esac
  die "nft の照会が失敗しました（$1 $2）: $out"
}

# 照会（失敗は止める）。ip のリンク・名前空間
ip_link_exists() {
  out=$(ip link show dev "$1" 2>&1) && return 0
  case "$out" in
    *"does not exist"*|*"Cannot find device"*) return 1 ;;
  esac
  die "ip link の照会が失敗しました（$1）: $out"
}
ip_netns_exists() {
  out=$(ip netns list 2>&1) || die "ip netns list が失敗しました: $out"
  printf '%s\n' "$out" | awk '{print $1}' | grep -qx "$1"
}

# 2 つの CIDR が重なるかを判定する（重なれば 0）
cidr_overlaps() {
  python3 -c 'import ipaddress,sys
a=ipaddress.ip_network(sys.argv[1]); b=ipaddress.ip_network(sys.argv[2])
sys.exit(0 if a.version == b.version and a.overlaps(b) else 1)' "$1" "$2"
}

is_lab_network() {
  case " $lab_networks " in
    *" $1 "*) return 0 ;;
  esac
  return 1
}

# Compose の .env（配置時と同じ内容）。展開した bundle の中に置く
write_env() {
  umask 077
  cat > "$1/.env" <<EOF
WEB_HTTPS_ENABLED=false
WEB_PORT=$web_port
GATEWAY_TLS_ENABLED=false
VPN_PROVIDERS=adguardvpn
LAN_IFACE=$lan_iface
COMPOSE_FILE=docker-compose.yml:vendors/adguardvpn/compose.yml
EOF
}

# 1. bundle の検証（旧構成には触れない）。展開先を staged_root に残す
prepare_bundle() {
  bundle=$1
  [ -f "$bundle" ] && [ ! -L "$bundle" ] || die "bundle が通常のファイルではありません: $bundle"
  mkdir -p "$work_root"
  staged_parent=$(mktemp -d -p "$work_root") || die "一時ディレクトリを作れません"
  tar -tzf "$bundle" >/dev/null || die "bundle を読めません"
  tar -xzf "$bundle" -C "$staged_parent" || die "bundle を展開できません"
  staged_root=$(find "$staged_parent" -mindepth 1 -maxdepth 1 -type d | head -n 1)
  [ -n "$staged_root" ] || die "bundle に展開先のディレクトリがありません"
  for f in docker-compose.yml .env.example compose/host-preparation.sh compose/host-preparation/common.sh \
    vendors/adguardvpn/compose.yml vendors/adguardvpn/Dockerfile api/Dockerfile web/Dockerfile proxy/Dockerfile; do
    [ -s "$staged_root/$f" ] || die "bundle に必要なファイルがありません（または空です）: $f"
  done
  sh -n "$staged_root/compose/host-preparation.sh" || die "host-preparation.sh の構文が不正です"
  write_env "$staged_root"
  # 配置と同じ .env で Compose 定義を検証する（YAML 不正・未定義サービスの参照などを、旧構成を止める前に止める）
  (cd "$staged_root" && docker compose -p "$project" config -q) || die "Compose 定義が不正です（旧構成には触れていません）"
  log "bundle を検証（展開・必要ファイル・構文・Compose 定義）: OK"
}

# 2. 退避（旧構成がある場合のみ）。検証（tar の読み取り・SHA256SUMS）が通るまで返らない。失敗なら止める
backup_current() {
  ts=$1
  ids=$(project_containers) || die "docker ps が失敗しました（退避の判定）"
  existing=0
  if [ -d "$opt_dir" ] || [ -n "$ids" ] || [ -e "$state_file" ]; then existing=1; fi
  if [ "$existing" -eq 0 ]; then
    backup_dir=
    log "旧構成なし（初回）: 退避をスキップ（判定: /opt・コンテナ・ホスト準備の記録がいずれも無い）"
    return 0
  fi

  backup_dir=$backup_root/$ts
  mkdir -p "$backup_root" "$backup_dir" || die "退避先を作れません"
  chmod 700 "$backup_root" "$backup_dir"
  chown ubuntu:ubuntu "$backup_root" "$backup_dir"
  fail_at backup

  if [ -d "$opt_dir" ]; then tar -C /opt -czf "$backup_dir/opt-vpngwgui.tar.gz" vpngwgui || die "/opt/vpngwgui を退避できません"; fi
  if [ -d /etc/vpngwgui ]; then tar -C /etc -czf "$backup_dir/etc-vpngwgui.tar.gz" vpngwgui || die "/etc/vpngwgui を退避できません"; fi
  for unit in vpngwgui-boot-guard.service vpngwgui-slot-worker.service vpngwgui-reboot.path vpngwgui-reboot.service \
    vpngwgui-host-reboot.path vpngwgui-host-reboot.service; do
    if [ -e "/etc/systemd/system/$unit" ]; then cp -p "/etc/systemd/system/$unit" "$backup_dir/" || die "unit を退避できません: $unit"; fi
  done
  if [ -d "$state_dir" ]; then tar -C /var/lib -czf "$backup_dir/var-host-preparation.tar.gz" vpngwgui-host-preparation || die "ホスト準備の状態を退避できません"; fi
  if [ -d "$host_ctl_dir" ]; then tar -C /var/lib -czf "$backup_dir/var-host-ctl.tar.gz" vpngwgui-host-ctl || die "再起動要求の場所を退避できません"; fi

  # 保存領域: 本プロジェクトの label が付いた名前付きボリューム（コンテナの有無に関係なく）。ソケットは除く
  vols=$(docker volume ls -q --filter "label=com.docker.compose.project=$project") || die "docker volume ls が失敗しました"
  for vname in $vols; do
    if is_socket_volume "$vname"; then log "ソケットの保存領域を除外: $vname"; continue; fi
    mp=$(docker volume inspect -f '{{.Mountpoint}}' "$vname") || die "ボリュームの実体を取得できません: $vname"
    [ -d "$mp" ] || die "保存領域の実体がありません: $vname（$mp）"
    tar -C "$mp" -czf "$backup_dir/vol-$vname.tar.gz" . || die "保存領域を退避できません: $vname"
  done

  # 稼働中のコンテナの home（ログイン情報が書き込み層にある場合に備える）。Mounts が報告する保存領域も同じ規則で列挙する
  for id in $ids; do
    name=$(docker inspect -f '{{.Name}}' "$id") || die "コンテナ名を取得できません: $id"
    name=${name#/}
    docker inspect -f '{{range .Mounts}}{{if eq .Type "volume"}}{{.Name}} {{.Source}}{{"\n"}}{{end}}{{end}}' "$id" > "$backup_dir/mounts-$name.txt" \
      || die "マウントを取得できません: $name"
    while read -r vname src; do
      [ -n "$vname" ] || continue
      if is_socket_volume "$vname"; then continue; fi
      [ -d "$src" ] || die "保存領域の実体がありません: $vname（$src）"
      tar -C "$src" -czf "$backup_dir/mounts-$name-$vname.tar.gz" . || die "保存領域を退避できません: $vname"
    done < "$backup_dir/mounts-$name.txt"
    docker cp "$id:/home/vpngwgui" "$backup_dir/container-$name-home" || die "コンテナの home を退避できません: $name"
    if [ -n "$(ls -A "$backup_dir/container-$name-home")" ]; then
      log "コンテナ $name の home を退避（非空）"
    else
      log "コンテナ $name の home は空（永続データなし）として退避"
    fi
  done

  # 検証: tar の読み取り、空でないべき退避物の非空、SHA256SUMS（自分自身を除く）の作成と照合。停止より前に行う
  [ -s "$backup_dir/opt-vpngwgui.tar.gz" ] || [ ! -d "$opt_dir" ] || die "/opt/vpngwgui の退避が空です"
  for a in "$backup_dir"/*.tar.gz; do
    [ -e "$a" ] || continue
    [ -s "$a" ] || log "空の保存領域を退避: $(basename "$a")"
    tar -tzf "$a" >/dev/null || die "退避ファイルを読めません: $a"
  done
  (cd "$backup_dir" && find . -type f ! -name SHA256SUMS -exec sha256sum {} +) > "$backup_dir/SHA256SUMS" || die "チェックサムを作れません"
  (cd "$backup_dir" && sha256sum -c --quiet SHA256SUMS) || die "退避のチェックサムが一致しません"
  files=$(find "$backup_dir" -type f ! -name SHA256SUMS | wc -l)
  chown -R ubuntu:ubuntu "$backup_dir"
  log "退避完了（tar の読み取りと SHA256SUMS の照合 OK）: $backup_dir（ファイル $files 件）"
}

# 3. 停止。compose down が失敗したら止める（後続の解除・網の撤去に進まない）
stop_current() {
  ids=$(project_containers) || die "docker ps が失敗しました（照会の失敗は「無し」と見なしません）"
  if [ -n "$ids" ]; then
    [ -f "$opt_dir/docker-compose.yml" ] || die "旧構成のコンテナがあるのに $opt_dir/docker-compose.yml がありません（手で止めてください）"
    (cd "$opt_dir" && docker compose -p "$project" down --remove-orphans) || die "compose down が失敗しました（以降は進めません）"
  fi
  fail_at stop
  rest=$(project_containers) || die "docker ps が失敗しました（停止後の確認）"
  [ -z "$rest" ] || die "停止後もコンテナが残っています: $rest"
  log "停止を確認（本プロジェクトのコンテナなし。保存領域は残す）"
}

# ホスト準備の解除。常駐（slot worker）が動いたままだと解除の途中で状態とガードを作り直すため、先に止める。
# 解除後に残りが無いことを確かめる（記録・ガードのテーブル・ガードの unit・常駐）
host_prep_remove() {
  if unit_exists vpngwgui-slot-worker.service; then
    systemctl stop vpngwgui-slot-worker.service || die "slot worker を止められません"
  fi
  sh "$opt_dir/compose/host-preparation.sh" remove || die "host-preparation remove が失敗しました"
  if unit_running vpngwgui-slot-worker.service; then die "解除後も slot worker が動いています"; fi
  if [ -e "$state_file" ]; then die "解除後もホスト準備の状態記録が残っています: $state_file"; fi
  if nft_table_exists inet vpngwgui_guard; then die "解除後もガードのテーブルが残っています"; fi
  if [ -e /etc/systemd/system/vpngwgui-boot-guard.service ]; then die "解除後も boot guard の unit が残っています"; fi
  log "ホスト準備を解除（記録・ガード・常駐の残りなし）"
}

# 4. 旧い構成の撤去。state の記録があれば解除し、旧 installer の unit と記録の場所は外す（退避済み）
retire_host_prep() {
  if [ -e "$state_file" ] || [ -e /etc/systemd/system/vpngwgui-boot-guard.service ]; then
    [ -f "$opt_dir/compose/host-preparation.sh" ] || die "ホスト準備の記録か unit があるのに host-preparation.sh がありません"
    host_prep_remove
  fi
  for unit in vpngwgui-boot-guard.service vpngwgui-reboot.path vpngwgui-reboot.service; do
    if [ -e "/etc/systemd/system/$unit" ] || [ -L "/etc/systemd/system/$unit" ]; then
      systemctl disable --now "$unit" || die "unit を止められません: $unit"
      rm -f "/etc/systemd/system/$unit" || die "unit を削除できません: $unit"
      log "旧 unit を撤去: $unit"
    fi
  done
  rm -f /etc/systemd/system/docker.service.requires/vpngwgui-boot-guard.service \
    /etc/systemd/system/multi-user.target.wants/vpngwgui-boot-guard.service \
    /etc/systemd/system/sysinit.target.wants/vpngwgui-boot-guard.service \
    /etc/systemd/system/multi-user.target.wants/vpngwgui-reboot.path || die "旧の有効化リンクを削除できません"
  systemctl daemon-reload || die "systemd の再読み込みに失敗"
  if nft_table_exists inet vpngwgui; then nft delete table inet vpngwgui || die "旧 nft テーブルを削除できません"; fi
  if [ -d "$host_ctl_dir" ]; then rmdir "$host_ctl_dir" || die "$host_ctl_dir が空ではないため撤去できません"; fi
}

# 5. 検証済みの bundle を配置する（旧の /opt/vpngwgui は退避済み）
install_bundle() {
  if [ -d "$opt_dir" ]; then rm -rf "$opt_dir" || die "旧の $opt_dir を削除できません"; fi
  mv "$staged_root" "$opt_dir" || die "bundle を配置できません"
  rm -rf "$staged_parent"
  chown -R root:root "$opt_dir"
  log "bundle を配置: $opt_dir（.env は AdGuard VPN のみ）"
}

# 6. ホスト準備（確認 → 適用）
host_prep() {
  ip_link_exists "$lan_iface" || die "LAN 役（$lan_iface）がありません。先に lan-role.sh up"
  sh "$opt_dir/compose/host-preparation.sh" check || die "host-preparation check が失敗"
  sh "$opt_dir/compose/host-preparation.sh" apply --yes || die "host-preparation apply が失敗"
  sh "$opt_dir/compose/host-preparation.sh" status || die "host-preparation status が失敗"
  log "ホスト準備を適用"
}

# 7. 段コンテナの網（旧ランナーの固定の網 $vendor_subnet を含む）と重なる網を整理する。
#    検証用の網は名前の完全一致で限定し、接続中のコンテナがあれば撤去しない。それ以外は重なっていても止める
clear_overlapping_networks() {
  net_dir=$backup_root/$ts-networks
  networks=$(docker network ls --format '{{.Name}}') || die "docker network ls が失敗しました"
  for name in $networks; do
    case "$name" in "$project"_*) continue ;; esac
    subnets=$(docker network inspect "$name" -f '{{range .IPAM.Config}}{{.Subnet}} {{end}}') || die "網の情報を取得できません: $name"
    for s in $subnets; do
      cidr_overlaps "$s" "$vendor_subnet" || continue
      if ! is_lab_network "$name"; then
        die "網 $name（$s）が $vendor_subnet と重なります。検証用として確認できないため自動では撤去しません"
      fi
      used=$(docker network inspect "$name" -f '{{len .Containers}}') || die "網の接続数を取得できません: $name"
      [ "$used" = 0 ] || die "網 $name（$s）は接続中のコンテナがあるため撤去しません"
      mkdir -p "$net_dir" || die "網の退避先を作れません"
      docker network inspect "$name" > "$net_dir/$name.json" || die "網の定義を退避できません: $name"
      docker network rm "$name" >/dev/null || die "網を撤去できません: $name"
      log "重なる検証用の網を撤去: $name（定義は $net_dir/$name.json）"
    done
  done
}

# 8. Compose 起動（.env の COMPOSE_FILE により AdGuard VPN の fragment を含む。runner は起動数 0 のため起動しない）
compose_up() {
  clear_overlapping_networks
  fail_at up
  (cd "$opt_dir" && docker compose -p "$project" up -d --build) || die "compose up が失敗しました"
  (cd "$opt_dir" && docker compose -p "$project" ps) || die "compose ps が失敗しました"
  # 完了の判定: 稼働中のサービスを列挙し、空なら失敗、AdGuard VPN 構成の 4 つが揃わなければ失敗（照会の失敗も止める）
  running=$(cd "$opt_dir" && docker compose -p "$project" ps --status running --services) || die "稼働中のサービスの照会に失敗しました"
  [ -n "$running" ] || die "稼働中のサービスが 0 件です（配置は完了していません）"
  for svc in $expected_services; do
    if ! printf '%s\n' "$running" | grep -qx "$svc"; then die "期待するサービスが稼働していません: $svc"; fi
  done
  log "Compose を起動（稼働中: $(printf '%s' "$running" | tr '\n' ' ')）"
}

place() {
  bundle=${1:-}
  [ -n "$bundle" ] || die "bundle を指定してください"
  acquire_lock
  ip_link_exists "$lan_iface" || die "LAN 役（$lan_iface）がありません。先に lan-role.sh up"
  ts=$(date +%Y%m%d-%H%M%S)-$$
  # 途中で止まったら、展開しただけの一時ディレクトリを消す（配置済みの /opt/vpngwgui には触れない）
  trap 'if [ -n "${staged_parent:-}" ] && [ -d "$staged_parent" ]; then rm -rf "$staged_parent"; fi' EXIT
  prepare_bundle "$bundle"
  backup_current "$ts"
  stop_current
  retire_host_prep
  install_bundle
  host_prep
  compose_up
  status
  log "配置完了"
}

# 片付けの後の残留を、照会の失敗を含めて確かめる（残れば列挙して非 0。照会が失敗すれば非 0）
residue() {
  left=
  if ip_netns_exists vgwlan; then left="$left netns"; fi
  if ip_link_exists vgwlan-h; then left="$left veth"; fi
  if nft_table_exists ip vgwlan_lan; then left="$left nft-lan"; fi
  if nft_table_exists inet vpngw_multihop; then left="$left nft-proxy"; fi
  if nft_table_exists inet vpngwgui; then left="$left nft-vpngwgui"; fi
  if nft_table_exists inet vpngwgui_guard; then left="$left nft-guard"; fi
  ids=$(project_containers) || die "docker ps が失敗しました（残留の照会。残りなしとは見なしません）"
  if [ -n "$ids" ]; then left="$left compose"; fi
  if [ -e "$state_file" ]; then left="$left hostprep-state"; fi
  if [ -e /etc/systemd/system/vpngwgui-boot-guard.service ]; then left="$left guard-unit"; fi
  if [ -e /etc/netns/vgwlan ]; then left="$left netns-dir"; fi
  if unit_running vpngwgui-slot-worker.service; then left="$left slot-worker"; fi
  if [ -n "$left" ]; then die "片付け後に残りがあります:$left"; fi
  log "片付け後の残りなし（名前空間・veth・nft テーブル（vgwlan_lan・vpngw_multihop・vpngwgui・vpngwgui_guard）・Compose・ホスト準備の記録・ガードの unit・常駐・/etc/netns）"
}

status() {
  if [ -f "$opt_dir/docker-compose.yml" ]; then
    (cd "$opt_dir" && docker compose -p "$project" ps -a) || true
  else
    log "配置された bundle がありません"
  fi
  if [ -f "$opt_dir/compose/host-preparation.sh" ]; then sh "$opt_dir/compose/host-preparation.sh" status || true; fi
  nft list table inet vpngwgui_guard 2>/dev/null | head -n 12 || log "ガードのテーブルなし"
}

teardown() {
  acquire_lock
  ts=$(date +%Y%m%d-%H%M%S)-$$
  # 停止の前に、検証済みの退避を作る（退避に失敗したら止まり、停止しない。稼働中の home も退避に入る）
  backup_current "$ts"
  stop_current
  if [ -e "$state_file" ] || [ -e /etc/systemd/system/vpngwgui-boot-guard.service ]; then
    [ -f "$opt_dir/compose/host-preparation.sh" ] || die "ホスト準備の記録か unit があるのに host-preparation.sh がありません"
    host_prep_remove
  fi
  for table in "inet vpngw_multihop" "inet vpngwgui"; do
    # shellcheck disable=SC2086
    if nft_table_exists $table; then
      # shellcheck disable=SC2086
      nft delete table $table || die "nft テーブルを削除できません: $table"
      log "プロキシの残りのテーブルを撤去: $table"
    fi
  done
  log "片付け完了（保存領域は残す）"
}

[ "$(id -u)" -eq 0 ] || die "root で実行してください（sudo）"
case "${1:-}" in
  place) place "${2:-}" ;;
  status) status ;;
  teardown) teardown ;;
  residue) residue ;;
  *) printf '%s\n' '使い方: verify-place-remote.sh {place <bundle>|teardown|residue|status}' >&2; exit 2 ;;
esac
