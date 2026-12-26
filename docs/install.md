# インストール

## 対応環境

| 項目 | 条件 |
|---|---|
| OS | Debian 12 以降、または Ubuntu 22.04 以降（systemd と nftables が必要） |
| CPU | x86_64、arm64 |
| Docker | Engine 28 以上と Compose plugin。無ければ設置の途中で、同意を得て導入します |
| コマンド | `jq`、`iptables`、`nft`。HTTPS の証明書を自動で作るときは `openssl`。`main` へ更新するときは `git` と `curl` |

rootless Docker、別のマシンの Docker、複数のマシンへの分散には対応しません。

## 新規に設置する

[GitHub Releases](https://github.com/nekono-dev/vpngateway-gui/releases) から、同じ版の `vpngwgui-<版>.tar.gz` と `vpngwgui-<版>.tar.gz.sha256` を取得し、次を実行します。

```sh
sha256sum -c vpngwgui-<版>.tar.gz.sha256
mkdir vpngwgui-<版>
tar -xzf vpngwgui-<版>.tar.gz -C vpngwgui-<版> --strip-components=1
sudo sh vpngwgui-<版>/bin/vpngwctl install
```

初回は、配布物を `/opt/vpngwgui` へ置き、設定の候補を表示して止まります。`/opt/vpngwgui/.env` の次の 2 つを書きます（ほかの項目は [設定](configuration.md)）。

```dotenv
LAN_IFACE=br0
VPN_PROVIDERS=adguardvpn
```

もう一度実行すると、ホスト準備、イメージの作成、起動まで進みます。

```sh
sudo vpngwctl install
sudo vpngwctl status
```

`http://<サーバーのアドレス>` を開きます。最初に開いた人が管理者アカウントを作ります。

展開したディレクトリは、設置の後は不要です。

## ホスト準備で変わるもの

`install` は、コンテナの起動のほかに、ホストの次の設定を変えます。先に条件だけを確かめるには `sudo vpngwctl host check` を使います（何も変えません）。

- 転送を許可するカーネルの設定
- 起動の途中の通信を止める処理（boot guard）。適用できない環境には対応しません
- 段コンテナ（VPN の接続 1 本ごとに動くコンテナ）を作る常駐処理と、その通信規則
- Web UI からホストを再起動するための処理
- Docker の設定 `/etc/docker/daemon.json`

`daemon.json` は次のように扱います。

| 状態 | 動作 |
|---|---|
| ファイルが無い | `{"ip-forward-no-drop": true}` を作り、Docker を再起動します |
| `ip-forward-no-drop: true` がある | 必要なときだけ Docker を再起動します |
| ファイルはあるが、この設定が無い | 変更せずに止まります。設定を足し、Docker を再起動してから、もう一度実行してください |

Docker を再起動すると、同じマシンのほかのコンテナも再起動します。`daemon.json` の `firewall-backend` が `nftables` の環境では使えません。

## Docker の導入と更新

Docker か Compose plugin が条件を満たさないときは、内容を表示して同意を求めます。同意しなければ、ホストの設定は変えません。端末の無い自動実行では `install --yes` を使います。

| Docker の状態 | 動作 |
|---|---|
| 未導入 | 公式の導入スクリプト（`https://get.docker.com`）で導入します |
| Docker 公式版が 28 未満 | 公式の導入スクリプトで更新します。稼働中のコンテナが再起動します |
| OS 標準版が 28 未満 | 止まります。手動で更新してください |
| 28 以上で Compose plugin が無い | Docker 公式版、Ubuntu・Debian 12 の標準版なら導入します。それ以外は止まります |

途中で失敗したときは、自動では元に戻しません。表示された段階と確認事項に従ってください。

## `vpngwctl` の無い版からの切り替え

`docker compose` を直接使って設置した版からは、次の手順で一度だけ切り替えます。`.env` と保存データ（管理者・設定・VPN のログイン）は引き継ぎます。

1. 古い設置場所が `/opt/vpngwgui` でなければ、`.env` を `/opt/vpngwgui/.env` へ写します。
2. 「新規に設置する」の手順で、新しい版の `vpngwctl install` を実行します。
3. `sudo vpngwctl status` と Web UI で、動作を確かめます。
4. `/opt/vpngwgui` に残った古い `api`・`web`・`proxy`・`compose`・`docker-compose.yml` を削除します。`.env` の `COMPOSE_FILE` は使われなくなるため、残っていても影響はありません。
