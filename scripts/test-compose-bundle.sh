#!/bin/sh
# 責務: Compose bundle を作って展開でき、展開後の Compose 設定が読めることを確かめる。
set -eu

ROOT=$(CDPATH='' cd -- "$(dirname -- "$0")/.." && pwd)
TMP_ROOT=$(mktemp -d)
trap 'rm -rf "$TMP_ROOT"' EXIT HUP INT TERM

ARCHIVE="$TMP_ROOT/vpngwgui-test.tar.gz"
env -i PATH="$PATH" sh "$ROOT/scripts/build-compose-bundle.sh" test "$ARCHIVE"

mkdir "$TMP_ROOT/extracted"
tar -xzf "$ARCHIVE" -C "$TMP_ROOT/extracted"
BUNDLE="$TMP_ROOT/extracted/vpngwgui-test"

# 引数: 期待するサービスの一覧、続けて環境変数
services_are() {
  expected=$1
  shift
  actual=$(env -i PATH="$PATH" HOME="$TMP_ROOT" "$@" sh "$BUNDLE/bin/vpngwctl" compose config --services | sort | tr '\n' ' ')
  [ "$actual" = "$expected" ] || { printf 'サービスが違います（%s）: %s\n' "$*" "$actual" >&2; exit 1; }
}
services_are 'api proxy web ' VPN_PROVIDERS=
services_are 'api proxy runner-adguardvpn runner-protonvpn web ' VPN_PROVIDERS=adguardvpn,protonvpn WEB_HTTPS_ENABLED=true
# .env の設定を読み、古い COMPOSE_FILE は使わない。
printf 'VPN_PROVIDERS=protonvpn\nCOMPOSE_FILE=missing.yml\n' > "$BUNDLE/.env"
services_are 'api proxy runner-protonvpn web '
if env -i PATH="$PATH" HOME="$TMP_ROOT" VPN_PROVIDERS=../x sh "$BUNDLE/bin/vpngwctl" compose config --quiet 2>/dev/null; then
  printf '不正な VPN_PROVIDERS を受け付けました\n' >&2; exit 1
fi

printf 'Compose bundle の作成・展開・設定の読み込みに成功しました\n'
