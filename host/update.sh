#!/bin/sh
# 責務: main のテスト合格済みの版を取得してイメージを作り、稼働中の版と入れ替え、確かめ、失敗したら元へ戻す。定期実行と OS の起動後の実行（systemd timer）の登録と解除も行う。
# 流れ: 取得 → 合格の確認 → 作業場所で別の名前のイメージを作る → 控えを取る → 入れ替え → 確認 →（失敗なら）元へ戻す。
# 稼働中の版に触れるのは「入れ替え」からで、そこから確認が終わるまでの間に落ちても、次の起動時（recover）に元へ戻す。
# ホスト準備（host/prepare*・host/slot-worker.sh）が変わる版は、--with-host を付けた手動の実行でだけ反映する。
set -u
umask 022

# 運用者は vpngwctl から呼ぶ。操作: check / run [--with-host] / enable [--check-only] / disable / status / recover / refresh / remove
# （scheduled と scheduled-check は systemd からだけ呼ぶ）
project=vpngwgui
next_project=vpngwgui-next
repository=${UPDATE_REPOSITORY:-nekono-dev/vpngateway-gui}
git_url=${UPDATE_GIT_URL:-https://github.com/$repository.git}
api_url=${UPDATE_API_URL:-https://api.github.com}
# テストが全て合格したコミットに付く印（.github/workflows/test.yml のジョブ名）。
required_check=main-ready
# Kill Switch や段の数によっては、つなぎ直しに数分かかる。
verify_seconds=${UPDATE_VERIFY_SECONDS:-420}
settle_seconds=${UPDATE_SETTLE_SECONDS:-40}
min_free_kb=${UPDATE_MIN_FREE_KB:-4000000}
install=/opt/vpngwgui
work=/var/lib/vpngwgui-auto-update
lock_file=/run/vpngwgui-auto-update.lock
installed_script=/usr/local/libexec/vpngwgui-auto-update
unit_dir=/etc/systemd/system
unit=vpngwgui-auto-update
repo=$work/repo
stage=$work/stage
backup=$work/backup

# 一覧の並び順（comm が使う）を、環境の言語設定に左右されないようにする。
export LC_ALL=C.UTF-8
# systemd から動くときは HOME が無く、git と docker が設定を読めない。
export HOME="${HOME:-/root}"

log() { printf '%s\n' "$*"; }
fail() { printf '失敗: %s\n' "$*" >&2; }

# 直近の結果を残す。引数: 状態 説明
record() {
  printf '%s\t%s\t%s\t%s\n' "$(date '+%Y-%m-%d %H:%M:%S')" "$1" "${target:--}" "$2" >> "$work/history"
  log "結果: $1 — $2"
}

# 1 行の値をファイルへ、途中で落ちても壊れないように書く。引数: 名前 値
save() { printf '%s\n' "$2" > "$work/$1.tmp" && sync -f "$work/$1.tmp" && mv -f "$work/$1.tmp" "$work/$1" && sync -f "$work"; }
load() { cat "$work/$1" 2>/dev/null || :; }

installed_version() { cat "$install/.bundle-version" 2>/dev/null || :; }
env_value() { sed -n "s/^[[:space:]]*$1[[:space:]]*=[[:space:]]*//p" "$install/.env" 2>/dev/null | tail -n 1 | tr -d "\"'"; }
volume_path() { docker volume inspect -f '{{.Mountpoint}}' "${project}_$1" 2>/dev/null; }
image_id() { docker image inspect -f '{{.Id}}' "$1" 2>/dev/null; }
# Compose の呼び方は版ごとに変わりうるため、それぞれの版の vpngwctl を使う。
compose() { sh "$install/bin/vpngwctl" compose "$@"; }
compose_next() { VPNGW_PROJECT=$next_project sh "$stage/bin/vpngwctl" compose "$@"; }

require_root() { [ "$(id -u)" -eq 0 ] || { fail 'root で実行してください（sudo を付ける）'; exit 1; }; }

prepare_work() {
  for command in git jq curl flock tar docker; do
    command -v "$command" >/dev/null 2>&1 || { fail "$command が入っていません"; exit 1; }
  done
  mkdir -p "$work" && chmod 0700 "$work" || exit 1
  exec 9>>"$lock_file"
  flock -n 9 || { fail '別の更新が実行中です'; exit 1; }
}

# main の最新のコミットを取得する。target に入れる。
fetch_target() {
  if [ ! -d "$repo/.git" ]; then
    git clone -q --branch main --single-branch "$git_url" "$repo" || { fail 'リポジトリを取得できません'; return 1; }
  fi
  git -C "$repo" fetch -q "$git_url" '+refs/heads/main:refs/remotes/origin/main' || { fail 'main を取得できません'; return 1; }
  target=$(git -C "$repo" rev-parse refs/remotes/origin/main)
}

# 自動の実行では、停電の後のように回線や時計がまだ整っていないことがあるため、30 秒おきに 10 回まで試す。
fetch_with_retry() {
  attempt=1
  until fetch_target; do
    if [ "$attempt" -ge "$fetch_attempts" ]; then return 1; fi
    attempt=$((attempt + 1))
    sleep 30
  done
}

# target がテストに合格しているか。0 は合格、1 は未合格か確かめられない。
passed_tests() {
  checks=$(curl -fsS --max-time 30 -H 'Accept: application/vnd.github+json' \
    "$api_url/repos/$repository/commits/$target/check-runs?check_name=$required_check&filter=latest") || { fail 'テストの結果を取得できません'; return 1; }
  # 合格の印は GitHub Actions が付けたものだけを認める。
  printf '%s' "$checks" | jq -e --arg name "$required_check" \
    '[.check_runs[] | select(.app.slug == "github-actions" and .name == $name)] | length > 0 and all(.[]; .conclusion == "success")' >/dev/null 2>&1
}

# target の配布物を作業場所へ展開し、今の .env を写す。
make_stage() {
  git -C "$repo" checkout -q --force --detach "$target" && git -C "$repo" clean -qfdx || return 1
  rm -rf "${stage:?}"
  sh "$repo/scripts/build-compose-bundle.sh" "$target" "$work/next.tar.gz" &&
    mkdir -p "$stage" && tar -xzf "$work/next.tar.gz" -C "$stage" --strip-components=1 &&
    cp "$stage/.bundle-files" "$work/next.files" &&
    cp -p "$install/.env" "$stage/.env"
}

host_changed() {
  ! diff -q "$install/host/prepare.sh" "$stage/host/prepare.sh" >/dev/null 2>&1 ||
    ! diff -q "$install/host/slot-worker.sh" "$stage/host/slot-worker.sh" >/dev/null 2>&1 ||
    ! diff -rq "$install/host/prepare" "$stage/host/prepare" >/dev/null 2>&1
}

# 反映できるかを調べる。0 は反映できる、1 は失敗か手動の反映が要る、2 は反映するものが無い。
examine() {
  fetch_with_retry || { record failed '取得に失敗しました'; return 1; }
  # 手動で設置した版は、コミットではなくリリースの版の名前になる。
  installed=$(installed_version)
  if [ "$installed" = "$target" ]; then record current '最新の版が動いています'; return 2; fi
  if [ "$scheduled" = 1 ] && [ "$(load rejected)" = "$target" ]; then record skipped '前回の更新で失敗した版のため、main が次に進むまで見送ります'; return 2; fi
  if ! passed_tests; then record skipped 'テストの合格を確かめられないため、見送ります'; return 2; fi
  if printf '%s' "$installed" | grep -qxE '[0-9a-f]{40}' && ! git -C "$repo" merge-base --is-ancestor "$installed" "$target" 2>/dev/null; then
    record failed '稼働中の版が main の履歴にありません。履歴を確かめて、手動で更新してください'
    return 1
  fi
  make_stage || { record failed '配布物の準備に失敗しました'; return 1; }
  if host_changed && [ "$with_host" = 0 ]; then
    record manual "ホスト準備の変更を含むため、手動の更新が要ります: sudo vpngwctl update --with-host"
    return 1
  fi
}

# 作業場所で、別の名前のイメージを作る。稼働中のイメージには触れない。
build_next() {
  free_kb=$(df -Pk "$(docker info -f '{{.DockerRootDir}}')" | awk 'NR == 2 { print $4 }')
  if [ "${free_kb:-0}" -lt "$min_free_kb" ]; then record failed "ディスクの空きが足りません（${free_kb:-0} KB）"; return 1; fi
  if ! compose_next config --quiet; then record failed '新しい版の Compose 設定が、今の .env で読めません'; return 1; fi
  services=$(compose_next config --format json | jq -r '.services | to_entries[] | select(.value.build != null) | .key')
  if [ -z "$services" ]; then record failed '作るイメージがありません'; return 1; fi
  if ! VPNGW_PROJECT=$next_project sh "$stage/bin/vpngwctl" build; then record failed 'イメージを作れませんでした'; return 1; fi
}

# 戻すための控え: 設置場所の全ファイルと、今のイメージ。API の保存データは、API を止めてから取る。
take_backup() {
  rm -rf "${backup:?}" && mkdir -p "$backup" && tar -cpf "$backup/install.tar" -C "$install" . || return 1
  : > "$backup/images"
  for service in $services; do
    image="$project-$service"
    current=$(image_id "$image") || continue
    previous=$(image_id "$image:previous") || previous=
    docker tag "$current" "$image:previous" || return 1
    printf '%s\n' "$service" >> "$backup/images"
    # 1 つ前の控えは、どの名前からも参照されなくなったら消す（使用中なら Docker が断る）。
    if [ -n "$previous" ] && [ "$previous" != "$current" ]; then docker image rm "$previous" >/dev/null 2>&1 || :; fi
  done
  sync -f "$backup"
}

# 標準入力の一覧（設置場所からの相対パス）のファイルを消す。
remove_listed() {
  while IFS= read -r listed; do rm -f -- "${install:?}/${listed:?}"; done
}

# 配布物を設置場所へ上書きする。運用者が置いたファイルには触れない。前の版の配布物だけにあるファイルは消す。
install_files() {
  comm -23 "$install/.bundle-files" "$work/next.files" | remove_listed
  tar -xzf "$work/next.tar.gz" -C "$install" --strip-components=1 || return 1
  sync -f "$install"
}

# API を止めてから始めるため、起動は proxy、残りの順に行う（API が起動時に経路を引き継げるように）。
start_all() {
  compose up -d --no-build proxy || return 1
  # 提供元の設定（vendors）は起動時に読むため、イメージが同じでも読み直させる。
  if [ "$restart_proxy" = 1 ]; then compose restart proxy || return 1; fi
  compose up -d --no-build
}

# 稼働中の proxy は転送の規則を書き続け、ホスト準備の確認とぶつかるため、先に止める。
apply_host() { compose stop proxy && (cd "$install" && sh host/prepare.sh apply); }

swap() {
  data=$(volume_path api-data)
  if [ -z "$data" ]; then fail 'API の保存データが見つかりません'; return 1; fi
  was_connected=0
  if [ "$(jq -r '.intent // empty' "$data/multihop/route.json" 2>/dev/null)" = connected ]; then was_connected=1; fi
  host_applied=0
  if host_changed; then host_applied=1; fi
  restart_proxy=0
  if ! diff -rq "$install/vendors" "$stage/vendors" >/dev/null 2>&1; then restart_proxy=1; fi
  save was_connected "$was_connected" && save host_applied "$host_applied" && save data_saved 0 && save phase swapping || return 1
  compose stop api || return 1
  tar -cpf "$backup/api-data.tar" --exclude=./audit.log -C "$data" . && sync -f "$backup/api-data.tar" && save data_saved 1 || return 1
  install_files || return 1
  for service in $services; do docker tag "$next_project-$service" "$project-$service" || return 1; done
  if [ "$host_applied" = 1 ]; then apply_host || return 1; fi
  start_all
}

# 動いているかを確かめる。画面から API までの応答、コンテナの状態、更新前に接続中だった VPN の復帰を見る。
# 引数: 起動の完了の記録（startup.json）を待つなら 1（元の版は記録を書かないことがあるため、戻したときは待たない）。
verify() {
  scheme=http
  if [ "$(env_value WEB_HTTPS_ENABLED)" = true ]; then scheme=https; fi
  port=$(env_value WEB_PORT)
  origin="$scheme://127.0.0.1:${port:-80}"
  data=$(volume_path api-data)
  deadline=$(($(date +%s) + verify_seconds))
  good_since=
  seen=
  while [ "$(date +%s)" -lt "$deadline" ]; do
    verify_reason=
    if ! curl -fsSk --max-time 5 -o /dev/null "$origin/" 2>/dev/null; then verify_reason='画面が応答しません'
    elif ! curl -fsSk --max-time 5 -o /dev/null "$origin/api/v1/operator" 2>/dev/null; then verify_reason='API が応答しません'
    elif [ "$(docker inspect -f '{{.State.Running}} {{.State.Restarting}}' "$project-proxy-1" 2>/dev/null)" != 'true false' ]; then verify_reason='proxy が動いていません'
    elif [ "$1" = 1 ] && [ -z "$(find "$data/startup.json" -newer "$work/swap-started" 2>/dev/null)" ]; then verify_reason='経路の引き継ぎが終わりません'
    elif [ "$(load was_connected)" = 1 ] && [ "$(jq -r .intent "$data/multihop/route.json" 2>/dev/null)" != connected ]; then verify_reason='VPN の接続が戻りません'
    fi
    # 起動の直後だけ動いて止まる版を合格にしないよう、続けて良い状態の時間を見る。
    containers=$(docker inspect -f '{{.Id}} {{.RestartCount}} {{.State.StartedAt}}' "$project-web-1" "$project-api-1" "$project-proxy-1" 2>/dev/null)
    if [ -n "$verify_reason" ]; then good_since=
    elif [ -z "$good_since" ] || [ "$containers" != "$seen" ]; then good_since=$(date +%s); seen=$containers
    elif [ $(($(date +%s) - good_since)) -ge "$settle_seconds" ]; then return 0
    fi
    sleep 3
  done
  verify_reason=${verify_reason:-動作が安定しません}
  return 1
}

# 控えから元の版へ戻す。外部との通信も再ビルドも要らない。何度実行しても同じ結果になる。
restore() {
  data=$(volume_path api-data)
  # 配布物が入れ替えの途中かもしれないため、vpngwctl を使わずに止める。
  docker stop "$project-api-1" >/dev/null 2>&1 || :
  # 新しい版だけにあるファイルを消してから、元のファイルを戻す。
  tar -tf "$backup/install.tar" | grep -v '/$' | sed 's#^\./##' | sort > "$backup/install.files" || return 1
  comm -13 "$backup/install.files" "$work/next.files" | remove_listed
  tar -xpf "$backup/install.tar" -C "$install" && sync -f "$install" || return 1
  while IFS= read -r service; do docker tag "$project-$service:previous" "$project-$service" || return 1; done < "$backup/images"
  # 監査ログは、更新中の記録を残すため控えに含めていない。新しい版だけが作ったファイルは、元の版が読まないため残す。
  if [ "$(load data_saved)" = 1 ]; then
    if [ -z "$data" ] || ! tar -xpf "$backup/api-data.tar" -C "$data"; then return 1; fi
  fi
  if [ "$(load host_applied)" = 1 ]; then apply_host || return 1; fi
  restart_proxy=1
  start_all
}

# 途中の更新を元へ戻し、同じ版を自動で繰り返さないようにする。引数: 理由
roll_back() {
  log "元の版へ戻します: $1"
  save rejected "$target"
  verify_reason=
  if restore && verify 0; then
    save phase idle
    record rolled_back "$1。元の版に戻しました"
  else
    record failed "$1。元の版へ戻す処理も完了していません（${verify_reason:-戻す途中で失敗}）。手動の復旧が要ります: sudo vpngwctl recover"
    return 1
  fi
}

recover() {
  if [ "$(load phase)" != swapping ]; then log '途中で止まった更新はありません'; return 0; fi
  target=$(load target)
  roll_back '更新の途中で止まりました'
}

update() {
  if [ "$(load phase)" = swapping ]; then recover || return 1; fi
  target=
  examine; result=$?
  case "$result" in 0) ;; 2) return 0 ;; *) return 1 ;; esac
  build_next || return 1
  # 起動時に自動で元へ戻す登録が無いと、入れ替えの途中の停電から戻れない。
  if ! save target "$target" || ! install_recovery; then record failed '起動時の復旧を登録できないため、更新しません'; return 1; fi
  take_backup || { record failed '戻すための控えを作れないため、更新しません'; return 1; }
  save swap-started 1
  if ! swap; then roll_back '入れ替えに失敗しました'; return 1; fi
  if ! verify 1; then roll_back "新しい版の確認に失敗しました（$verify_reason）"; return 1; fi
  save phase idle
  save rejected ''
  for service in $services; do docker image rm "$next_project-$service" >/dev/null 2>&1 || :; done
  rm -rf "${stage:?}"
  record updated '更新しました'
  # 次回からは新しい版の更新スクリプトを使う。
  sh "$install/host/update.sh" refresh
}

write_unit() { cat > "$unit_dir/$1.tmp" && chmod 0644 "$unit_dir/$1.tmp" && mv -f "$unit_dir/$1.tmp" "$unit_dir/$1"; }

install_script() {
  mkdir -p "$(dirname "$installed_script")" && cp "$install/host/update.sh" "$installed_script.tmp" &&
    chmod 0755 "$installed_script.tmp" && mv -f "$installed_script.tmp" "$installed_script"
}

# 起動時に、途中で止まった更新を元へ戻す unit を置く。ホスト準備が Docker を再起動しても止められないよう、Docker には Wants で従う。
install_recovery() {
  install_script && write_unit "$unit-recover.service" <<UNIT || return 1
[Unit]
Description=VPN Gateway GUI の途中で止まった更新の復旧
After=docker.service network-online.target
Wants=docker.service network-online.target
ConditionPathExists=$work/phase

[Service]
Type=oneshot
ExecStart=/bin/sh $installed_script recover

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload && systemctl enable -q "$unit-recover.service"
}

# 毎週の実行と、OS の起動後の実行を登録する。引数: 定期実行の操作（scheduled か scheduled-check）
install_timer() {
  install_recovery || return 1
  write_unit "$unit.service" <<UNIT || return 1
[Unit]
Description=VPN Gateway GUI の自動更新
# 起動時の復旧が動いていれば、終わるまで待つ。
After=docker.service network-online.target $unit-recover.service
Wants=docker.service network-online.target

[Service]
Type=oneshot
ExecStart=/bin/sh $installed_script $1
UNIT
  write_unit "$unit.timer" <<UNIT || return 1
[Unit]
Description=VPN Gateway GUI の自動更新（毎週日曜の夜間）

[Timer]
OnCalendar=Sun *-*-* 03:30:00
# 機器が止まっていて逃した回は、OS の起動後の実行が補う。
Persistent=false

[Install]
WantedBy=timers.target
UNIT
  write_unit "$unit-boot.timer" <<UNIT || return 1
[Unit]
Description=VPN Gateway GUI の自動更新（OS の起動後）

[Timer]
# 起動直後の VPN の復帰と重なりにくいよう、少し待つ。
OnBootSec=3min
Unit=$unit.service

[Install]
WantedBy=timers.target
UNIT
  # 起動後の実行は --now を付けない（起動から 3 分を過ぎていると、登録した瞬間に更新が始まるため）。
  save mode "$1" && systemctl daemon-reload && systemctl enable -q --now "$unit.timer" && systemctl enable -q "$unit-boot.timer"
}

show_status() {
  if systemctl is-enabled -q "$unit.timer" 2>/dev/null; then
    if [ "$(load mode)" = scheduled ]; then log '自動更新: 有効（毎週と、OS の起動後）'; else log '自動更新: 調べて記録するだけ（毎週と、OS の起動後）'; fi
    log "次回（毎週の分）: $(systemctl show -p NextElapseUSecRealtime --value "$unit.timer")"
  else log '自動更新: 無効'
  fi
  if [ "$(load phase)" = swapping ]; then log '注意: 更新の途中です。止まっている場合は sudo vpngwctl recover を実行してください'; fi
  if [ -f "$work/history" ]; then log '直近の結果（日時・状態・版・説明）:'; tail -n 5 "$work/history"; fi
}

with_host=0
scheduled=0
fetch_attempts=1
target=
case "$*" in
  check|run|enable|disable|status|recover|refresh|remove|scheduled|scheduled-check|'enable --check-only') ;;
  'run --with-host') with_host=1 ;;
  *) printf '操作が正しくありません。vpngwctl から実行してください\n' >&2; exit 2 ;;
esac
require_root
case "$1" in
  status) show_status; exit 0 ;;
  disable|remove)
    systemctl disable -q --now "$unit.timer" 2>/dev/null || :
    systemctl disable -q --now "$unit-boot.timer" 2>/dev/null || :
    rm -f /etc/systemd/system/vpngwgui-auto-update.timer /etc/systemd/system/vpngwgui-auto-update-boot.timer /etc/systemd/system/vpngwgui-auto-update.service
    if [ "$1" = remove ]; then
      systemctl disable -q "$unit-recover.service" 2>/dev/null || :
      rm -f /etc/systemd/system/vpngwgui-auto-update-recover.service /usr/local/libexec/vpngwgui-auto-update
    fi
    systemctl daemon-reload
    log '自動更新の登録を解除しました'
    exit 0
    ;;
esac
# 復旧だけは、配布物が入れ替えの途中でも進める。
if [ "$1" != recover ] && [ ! -f "$install/.bundle-files" ]; then fail "$install に設置されていません（先に sudo sh bin/vpngwctl install）"; exit 1; fi
# 更新の最後に、新しい版の自分から呼ばれる。ロックは呼び出し元が持っている。
if [ "$1" = refresh ]; then
  if systemctl is-enabled -q "$unit.timer" 2>/dev/null; then install_timer "$(load mode)"; else install_recovery; fi
  exit $?
fi
prepare_work
case "$1" in scheduled|scheduled-check) fetch_attempts=10 ;; esac
case "$1" in
  enable)
    if [ "$*" = 'enable --check-only' ]; then mode='scheduled-check'; else mode=scheduled; fi
    install_timer "$mode" || { fail '自動更新を登録できません'; exit 1; }
    show_status
    ;;
  check|scheduled-check)
    examine; result=$?
    case "$result" in 0) record available '反映できる版があります' ;; 2) ;; *) exit 1 ;; esac
    ;;
  run) update ;;
  scheduled) scheduled=1; update ;;
  recover) recover ;;
esac
