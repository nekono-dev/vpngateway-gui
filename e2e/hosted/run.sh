#!/bin/sh
# 責務: hosted E2E の駆動。群（既定は stack・gateway。環境変数 E2E_GROUPS で選ぶ。自動更新の試験は update）を順に実行し、結果を集める。
# 終了コード: 全て合格 0、試験の失敗 1、準備（導入・経路）の失敗 2。
# 群ごとに、前回の残りを消してから実行する。準備に失敗した群は全試験を失敗として記録し、残りの群を実行する。
#
# 使い方: 通常は npm run test:e2e から、試験用ホストのコンテナの中で呼ばれる（e2e/hosted/container/run.sh）。
# 前提: ホストの経路・設定を書き換えるため、使い捨てのホストで、sudo が使える一般ユーザー（root では経路規則が試験の通信を巻き込む）として実行する。Docker は導入済みであること。

set -u
cd "$(dirname "$0")/../.." || exit 2
. e2e/hosted/lib/env.sh
. e2e/hosted/lib/topology.sh
. e2e/hosted/lib/provision.sh
. e2e/hosted/lib/cleanup.sh
hosted_install_traps

ARTIFACTS="e2e/artifacts/hosted"
mkdir -p "$ARTIFACTS"
RESULT_FILE="$ARTIFACTS/groups.txt"
: > "$RESULT_FILE"

# 1 群を実行する。引数: 群の名前、準備の関数（空なら準備なし）
run_group() {
  group="$1"
  prep="$2"
  # 群の実行プロジェクト（stack は ui → api の順に依存で実行される api を指定する）
  project="$group"
  [ "$group" = stack ] && project="stack-api"
  if [ -n "$prep" ]; then
    if ! provision_group_prepare "$prep"; then
      echo "$group prepare-failed" >> "$RESULT_FILE"
      sh e2e/hosted/lib/diagnose.sh "$group" || true
      return 2
    fi
  fi
  # 出力先は絶対パスで渡す（Playwright は報告の相対パスを設定ファイルの場所基準で解決するため）
  E2E_JSON_OUT="$PWD/$ARTIFACTS/$group.json" npx playwright test -c e2e/hosted/playwright.config.ts --project="$project" --output "$PWD/$ARTIFACTS/$group/test-output"
  rc=$?
  if [ "$rc" -eq 0 ]; then
    echo "$group pass" >> "$RESULT_FILE"
  else
    echo "$group fail" >> "$RESULT_FILE"
    sh e2e/hosted/lib/diagnose.sh "$group" || true
  fi
  return "$rc"
}

overall=0
# 群の順序: stack（Web/API）→ gateway（経路を使う）
for group in ${E2E_GROUPS:-stack gateway}; do
  # stack 群は specs/ui と specs/api からなる（ui が先に実行される）
  case "$group" in
    stack) dirs="e2e/hosted/specs/ui e2e/hosted/specs/api" ;;
    *) dirs="e2e/hosted/specs/$group" ;;
  esac
  # shellcheck disable=SC2086
  if ! ls $dirs/*.spec.ts >/dev/null 2>&1; then
    echo "$group skipped" >> "$RESULT_FILE"
    continue
  fi
  run_group "$group" "$group" || { rc=$?; [ "$rc" -eq 2 ] && [ "$overall" -eq 0 ] && overall=2; [ "$rc" -eq 1 ] && [ "$overall" -eq 0 ] && overall=1; }
done

# 後始末は EXIT trap が行う（volume は保持する）。

cat "$RESULT_FILE"
exit "$overall"
