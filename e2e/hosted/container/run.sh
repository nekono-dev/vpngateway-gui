#!/bin/sh
# 責務: hosted E2E を、使い捨てのコンテナ（試験用ホスト）の中で流す。手元のマシンの経路・設定は変えない。
# 流れ: イメージを作る → 強い権限（privileged）で起動して systemd と Docker を待つ → リポジトリを複写して npm ci →
#       アプリのイメージを作る → e2e/hosted/run.sh を実行 → 成果物を e2e/artifacts/hosted へ取り出す → コンテナを消す。
# 終了コード: e2e/hosted/run.sh の終了コード。準備に失敗したときは 2。
# 使い方: npm run test:e2e（自動更新の試験は npm run test:e2e:update。リポジトリルートで。npm test からも呼ばれる）。必要なのは手元の Docker だけ。

set -u
cd "$(dirname "$0")/../../.." || exit 2

IMAGE="vpngwgui-e2e-host"
NAME="vpngwgui-e2e-host-$$"
PW_VERSION="$(node -p "require('./package-lock.json').packages['node_modules/playwright'].version")"

# 後始末: コンテナと、その中の Docker の保存領域（匿名 volume）を消す
cleanup() { docker rm -f -v "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

in_host() { docker exec "$NAME" "$@"; }
as_runner() { docker exec -u runner -w /home/runner/repo -e PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers -e E2E_GROUPS="${E2E_GROUPS:-}" "$NAME" "$@"; }

echo "試験用ホストのイメージを作ります（playwright $PW_VERSION）"
docker build -q -t "$IMAGE" --build-arg PLAYWRIGHT_VERSION="$PW_VERSION" e2e/hosted/container >/dev/null || exit 2

# /var/lib/docker と /var/lib/containerd は匿名 volume にする（overlay の上に overlay を重ねられないため）。毎回まっさらな状態から始める。
# /lib/modules は、WireGuard などのカーネルモジュールを読み込めるように読み取り専用で渡す。
docker run -d --name "$NAME" --privileged --cgroupns=private \
  --tmpfs /run --tmpfs /run/lock --tmpfs /tmp:exec \
  -v /var/lib/docker -v /var/lib/containerd -v /lib/modules:/lib/modules:ro \
  "$IMAGE" >/dev/null || exit 2

echo "試験用ホストの起動を待ちます"
i=0
until in_host docker info >/dev/null 2>&1; do
  i=$((i + 1))
  if [ "$i" -ge 60 ]; then echo "試験用ホストの Docker が起動しませんでした" >&2; in_host systemctl --failed --no-pager >&2; exit 2; fi
  sleep 2
done

# git の管理対象（と未追跡の新規ファイル）だけを複写する。node_modules・生成物・成果物は持ち込まない
in_host install -d -o runner -g runner /home/runner/repo || exit 2
git ls-files -z -co --exclude-standard | tar -cf - --null -T - | docker exec -i -u runner "$NAME" tar -xf - -C /home/runner/repo || exit 2

echo "依存を導入します（ホスト準備は e2e/hosted/run.sh が群ごとに適用する）"
as_runner npm ci --no-audit --no-fund --loglevel=error || exit 2

# アプリのイメージを先に作っておく（試験中の `up --build` は、作ったものを使い回す）。
# 1 つずつ作り、通信の失敗に備えて 3 回まで試す（並列の npm ci は、遅い回線で取得に失敗しやすい）。
echo "アプリのイメージを作ります"
n=0
until as_runner env COMPOSE_BAKE=false COMPOSE_PARALLEL_LIMIT=1 npx tsx e2e/hosted/fixtures/compose-cli.ts build >/dev/null; do
  n=$((n + 1))
  if [ "$n" -ge 3 ]; then echo "アプリのイメージを作れませんでした" >&2; exit 2; fi
  echo "イメージの作成に失敗しました。もう一度試します（${n} 回目）" >&2
done

as_runner sh e2e/hosted/run.sh
rc=$?

rm -rf e2e/artifacts/hosted
mkdir -p e2e/artifacts
docker cp "$NAME:/home/runner/repo/e2e/artifacts/hosted" e2e/artifacts/hosted >/dev/null 2>&1 || true
exit "$rc"
