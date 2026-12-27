# 開発

ブランチの運用は [ブランチ運用](branch-rule_ja.md)、全体の構成は [構成](architecture.md) を見てください。

```sh
npm ci
npx playwright install --with-deps chromium
npm test
npm run build
```

`npm test` には、Docker（Compose plugin を含む）と、`docker` を sudo なしで使える権限が必要です。

| コマンド | 実行するテスト |
|---|---|
| `npm run test:unit` | proxy・API・Web の単体テスト |
| `npm run test:shell` | ホスト準備のテストと、配布物の作成・展開・設定の読み込み |
| `npm run test:screens -w services/web` | 画面のテスト（実ブラウザ。API はモック） |
| `npm run test:e2e` | 結合テスト（Web・API・LAN の通信） |
| `npm run test:e2e:update` | 結合テスト（`vpngwctl` による設置・更新・復帰・停止・撤去） |
| `npm run test:vendor-live` | 実際の VPN での接続・切断。`npm test` には含まれません（[手順](../e2e/vendor-live/README.md)） |

結合テストは、使い捨てのコンテナ（試験用ホスト）の中で流します。systemd と Docker を内蔵し、強い権限（privileged）で起動します。経路や通信規則の変更はコンテナの中だけで起きます。成果物は `e2e/artifacts/hosted/` に取り出します。初回はイメージを作るため時間がかかります。

PR と `main` への反映のたびに、GitHub Actions（`.github/workflows/test.yml`）が同じテストと、arm64 でのイメージの作成を実行します。全て合格すると `main-ready` が成功になります。自動更新は、この印を見て反映するかを決めます。

## 配布物

`v` で始まるタグを push すると、配布物とチェックサムを GitHub Release に添付します。手元で作るには次を実行します。含めるファイルは `scripts/bundle-manifest.txt` で決めます。

```sh
sh scripts/build-compose-bundle.sh <版> <出力.tar.gz>
```
