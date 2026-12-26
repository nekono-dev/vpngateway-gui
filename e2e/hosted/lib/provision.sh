#!/bin/sh
# 責務: hosted E2E 用の root Compose と mock runner を準備し、サービスの応答を待つ。
# 呼び出し側が先に env.sh と topology.sh を読むこと。
# shellcheck disable=SC2024 # ログ出力先はホスト側の E2E 作業ディレクトリで、sudo の外側からリダイレクトする。

PROVISION_TIMEOUT_S=180
PROVISION_E2E_BUNDLE="/etc/vpngwgui/e2e-ca-bundle.crt"
PROVISION_ENV_BACKUP="${E2E_WORK_DIR:-e2e/hosted/.work}/hosted-env.backup"
PROVISION_ENV_EXISTED=0
PROVISION_ENV_ACTIVE=0

# 目的: fixture が定義する固定 project と fragment 構成で Compose 操作を実行する。
# 出力: docker compose の標準出力。
provision_compose() {
  action="$1"
  shift
  npx tsx e2e/hosted/fixtures/compose-cli.ts "$action" "$@"
}

# 目的: E2E 専用の ISP 証明書を作り、proxy が読める trust bundle を用意する。
provision_certs() {
  sh e2e/hosted/lib/certs.sh "$E2E_WORK_DIR/certs" >/dev/null || return 1
  cat /etc/ssl/certs/ca-certificates.crt "$E2E_WORK_DIR/certs/ca.crt" > "$E2E_WORK_DIR/ca-bundle.crt"
  sudo install -d -m 0755 /etc/vpngwgui
  sudo install -m 0644 "$E2E_WORK_DIR/ca-bundle.crt" "$PROVISION_E2E_BUNDLE"
}

# 目的: HTTP 既定の root Compose を検証して起動する。TLS fragment・証明書は使用しない。
provision_start() {
  provision_certs || return 1
  export LAN_IFACE="$E2E_BRIDGE"
  export WEB_PORT="$E2E_WEB_PORT"
  export VPN_PROVIDERS="protonvpn,adguardvpn"
  provision_compose config || return 1
  provision_compose up
}

# 目的: host-preparation が読む root .env に hosted topology の LAN を設定する。
provision_set_host_env() {
  mkdir -p "$(dirname "$PROVISION_ENV_BACKUP")"
  if [ -f .env ]; then
    cp -p .env "$PROVISION_ENV_BACKUP" || return 1
    PROVISION_ENV_EXISTED=1
  else
    rm -f "$PROVISION_ENV_BACKUP"
    PROVISION_ENV_EXISTED=0
  fi
  temporary_env=".env.hosted.$$"
  if [ -f .env ]; then
    awk '!/^[[:space:]]*LAN_IFACE[[:space:]]*=/' .env > "$temporary_env" || return 1
  else
    : > "$temporary_env"
  fi
  printf 'LAN_IFACE=%s\n' "$E2E_BRIDGE" >> "$temporary_env" || return 1
  chmod 600 "$temporary_env" || return 1
  mv "$temporary_env" .env || return 1
  PROVISION_ENV_ACTIVE=1
}

# 目的: host-preparation の .env 変更を元に戻し、次の群と作業環境へ影響させない。
provision_restore_host_env() {
  if [ "$PROVISION_ENV_ACTIVE" -eq 1 ]; then
    if [ "$PROVISION_ENV_EXISTED" -eq 1 ] && [ -f "$PROVISION_ENV_BACKUP" ]; then
      cp -p "$PROVISION_ENV_BACKUP" .env || return 1
    elif [ "$PROVISION_ENV_EXISTED" -eq 0 ]; then
      rm -f .env
    fi
  fi
  rm -f "$PROVISION_ENV_BACKUP"
  PROVISION_ENV_EXISTED=0
  PROVISION_ENV_ACTIVE=0
}

# 目的: topology 作成後、Compose 起動前にホスト要件を検査して適用する。
provision_host_preparation() {
  group="$1"
  out="e2e/artifacts/hosted/$group/diag"
  mkdir -p "$out"
  provision_set_host_env || { echo 'hosted 用 .env を準備できませんでした' >&2; return 1; }
  if ! sudo sh compose/host-preparation.sh check > "$out/host-preparation-check.txt" 2>&1; then
    echo 'host-preparation check に失敗しました:' >&2
    cat "$out/host-preparation-check.txt" >&2
    return 1
  fi
  if ! sudo sh compose/host-preparation.sh apply > "$out/host-preparation-apply.txt" 2>&1; then
    echo 'host-preparation apply に失敗しました:' >&2
    cat "$out/host-preparation-apply.txt" >&2
    return 1
  fi
}

# 目的: hosted 群を準備する。host-preparation は topology が存在する間だけ適用する。
provision_group_prepare() {
  group="$1"
  hosted_cleanup
  topology_down
  topology_links || return 1
  if [ "$group" = update ]; then provision_update; return; fi
  provision_host_preparation "$group" || return 1
  provision_start || return 1
  if [ "$group" = gateway ]; then provision_isp_start || return 1; fi
  topology_route_isp || return 1
  provision_wait || return 1
  # 段コンテナの外の網（vgw-out）は段の配置で作られるため、出口役をつなぐのは配置の後
  topology_attach_outer || return 1
}

# 目的: ISP 模擬サービスを名前空間 isp で起動し、起動を待つ（上限30秒）。
provision_isp_start() {
  rm -f "$E2E_ISP_PID_FILE"
  sudo ip netns exec "$E2E_NS_ISP" "$PWD/node_modules/.bin/tsx" e2e/hosted/services/isp-main.ts \
    "0.0.0.0" "$E2E_ISP_SERVICE_IP" "$E2E_WORK_DIR/certs/server.key" "$E2E_WORK_DIR/certs/server.crt" "$E2E_ISP_PID_FILE" \
    > "$E2E_WORK_DIR/isp.log" 2>&1 &
  deadline=$(( $(date +%s) + 30 ))
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if [ -s "$E2E_ISP_PID_FILE" ]; then return 0; fi
    sleep 1
  done
  echo "ISP の模擬サービスが起動しなかった（$E2E_WORK_DIR/isp.log を参照）" 1>&2
  return 1
}

# 目的: Web と Web `/api` 経由の API 応答を待つ（上限180秒）。
provision_wait() {
  deadline=$(( $(date +%s) + PROVISION_TIMEOUT_S ))
  web=0
  api=0
  while [ "$(date +%s)" -lt "$deadline" ]; do
    if [ "$web" = 0 ] && [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$E2E_WEB_PORT/" || true)" = 200 ]; then web=1; fi
    if [ "$api" = 0 ] && [ "$(curl -s -o /dev/null -w '%{http_code}' "http://127.0.0.1:$E2E_WEB_PORT/api/v1/operator" || true)" = 200 ]; then api=1; fi
    if [ "$web" = 1 ] && [ "$api" = 1 ]; then
      echo "Compose 起動後の応答: Web UI と Web API proxy が応答した"
      return 0
    fi
    sleep 3
  done
  echo "応答の上限（${PROVISION_TIMEOUT_S} 秒）: web=$web api=$api" 1>&2
  return 1
}

# 目的: update 群の準備。試験用の main（/srv/update/origin.git）を作り、その配布物を /opt/vpngwgui へ設置して起動する。
# モックのランナーを使うため、試験用の main には、配布物の一覧へモックの資材を足したコミットを置く。
# 更新は root で外部（イメージの配布元）へ接続するため、既定経路を ISP へ向けない（LAN の通信は VPN の出口を通って ISP に届く）。
provision_update() {
  provision_certs || return 1
  sudo rm -rf /srv/update /opt/vpngwgui
  sudo install -d -o "$(id -un)" /srv/update || return 1
  mkdir /srv/update/src && tar -cf - --exclude=./node_modules --exclude=./e2e/hosted/.work --exclude=./e2e/artifacts --exclude=./.git --exclude=./.env . | tar -xf - -C /srv/update/src || return 1
  printf '%s\n' docker-compose.e2e-mock.yml e2e/hosted/vendors >> /srv/update/src/scripts/bundle-manifest.txt
  git init -q --bare -b main /srv/update/origin.git || return 1
  (
    cd /srv/update/src && git init -q -b main && git config user.name e2e && git config user.email e2e@example.test &&
      git add -A && git commit -qm base && git remote add origin /srv/update/origin.git && git push -q origin main &&
      sh scripts/build-compose-bundle.sh base /srv/update/base.tar.gz
  ) || return 1
  sudo git config --global --add safe.directory '*'
  sudo mkdir -p /opt/vpngwgui && sudo tar -xzf /srv/update/base.tar.gz -C /opt/vpngwgui --strip-components=1 || return 1
  sudo tee /opt/vpngwgui/.env >/dev/null <<ENV || return 1
LAN_IFACE=$E2E_BRIDGE
WEB_PORT=$E2E_WEB_PORT
VPN_PROVIDERS=protonvpn,adguardvpn
COMPOSE_FILE=docker-compose.yml:vendors/protonvpn/compose.yml:vendors/adguardvpn/compose.yml:docker-compose.e2e-mock.yml:e2e/hosted/vendors/protonvpn/compose.yml:e2e/hosted/vendors/adguardvpn/compose.yml
ENV
  sudo sh /opt/vpngwgui/compose/host-preparation.sh apply >/dev/null || return 1
  sudo sh -c 'cd /opt/vpngwgui && COMPOSE_BAKE=false docker compose -p vpngwgui up -d --build --quiet-build' || return 1
  provision_isp_start || return 1
  provision_wait || return 1
  topology_attach_outer
}
