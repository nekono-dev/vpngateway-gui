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

(cd "$BUNDLE" && env -i PATH="$PATH" HOME="$TMP_ROOT" docker compose -p vpngwgui -f docker-compose.yml config --quiet)

printf 'Compose bundle の作成・展開・設定の読み込みに成功しました\n'
