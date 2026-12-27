# VPNGateway-GUI

VPN の接続を LAN の機器で共有するゲートウェイです。1 台の Linux サーバに設置し、Web UI から操作します。

- 機器のゲートウェイをこのサーバに向けるだけで、通信が VPN を通ります
- AdGuard VPN と Proton VPN に対応し、複数の VPN を順に通せます（多段接続）
- VPN が切れたときに通信を止められます（Kill Switch）
- 設置・起動・更新・撤去は、1 つのコマンド `vpngwctl` で行います

## はじめる

Debian 12 以降か Ubuntu 22.04 以降のサーバで、[GitHub Releases](https://github.com/nekono-dev/vpngateway-gui/releases) の配布物を展開して実行します。

```sh
mkdir vpngwgui-<版>
tar -xzf vpngwgui-<版>.tar.gz -C vpngwgui-<版> --strip-components=1
sudo sh vpngwgui-<版>/bin/vpngwctl install
```

表示に従って `/opt/vpngwgui/.env` を書き、`sudo vpngwctl install` をもう一度実行すると起動します。Docker の導入やホストの設定の変更を含むため、先に [インストール](docs/install.md) を読んでください。

## ドキュメント

| 文書 | 内容 |
|---|---|
| [インストール](docs/install.md) | 対応環境、設置、ホストで変わるもの |
| [設定](docs/configuration.md) | `.env` の項目、Web の HTTPS |
| [運用](docs/operation.md) | 起動と停止、状態の確認、控え、撤去 |
| [更新](docs/update.md) | 手動の更新と、毎週の自動更新 |
| [困ったとき](docs/troubleshooting.md) | 症状ごとの確かめ方 |
| [Web UI の経路と通信保護](docs/web-ui.md) | 多段接続、Kill Switch、DNS 中継 |
| [構成](docs/architecture.md) | 部品の役割とディレクトリ |
| [開発](docs/development.md) | テスト、配布物の作成 |

## ライセンス

[LICENSE](LICENSE)（日本語訳: [LICENSE-jp](docs/LICENSE-jp)）
