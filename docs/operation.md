# 運用

操作には `vpngwctl` を使います。`docker compose` を直接使うと、VPN の接続を担う段コンテナとホストの処理が対象から漏れます。

| コマンド | 内容 |
|---|---|
| `sudo vpngwctl status` | 版、コンテナ、ホスト準備、自動更新の状態を表示します |
| `sudo vpngwctl logs -f api` | ログを表示します。引数は `docker compose logs` と同じです |
| `sudo vpngwctl stop` | 全体を止めます |
| `sudo vpngwctl start` | 起動します |
| `sudo vpngwctl restart web` | コンテナを再起動します。名前（`web`・`api`・`proxy`）を省くと全部です |
| `sudo vpngwctl install` | `.env` の変更を反映します |
| `sudo vpngwctl host status` | ホスト準備の状態だけを表示します |
| `sudo vpngwctl host apply` | ホスト準備をやり直します。通信が途切れます |

更新は [更新](update.md)、うまく動かないときは [困ったとき](troubleshooting.md) を見てください。

## 停止中の通信

止めている間は、このサーバを経由する LAN の機器の通信は使えません。Kill Switch がオンのときは、VPN を通らない通信が漏れないように止めます。機器の通信を続けるには、先に機器のゲートウェイの設定を変えてください。

## 控えを取る

Web UI の「設定」→「メンテナンス」→「設定を書き出す」で 1 つのファイルに保存し、「設定を読み込む」で戻します。VPN のログイン情報、管理者アカウント、接続ログ、選択中の提供元は含まれません。サーバの `/opt/vpngwgui/.env` は別に控えてください。

## 撤去する

```sh
sudo vpngwctl uninstall
```

コンテナを消し、ホスト準備と自動更新の登録を外します。保存データは残るため、もう一度 `install` すると続きから使えます。

保存データも消すには、次を使います。管理者アカウント、設定、VPN のログイン、監査ログが消え、元に戻せません。

```sh
sudo vpngwctl uninstall --purge
```

どちらの場合も、`/opt/vpngwgui`（配布物と `.env`）、Docker、Compose plugin は残ります。`/etc/docker/daemon.json` は、この製品が作った内容のままのときだけ消します。反映には Docker の再起動が必要です。
