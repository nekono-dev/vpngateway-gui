# 困ったとき

まず状態とログを確かめます。

```sh
sudo vpngwctl status
sudo vpngwctl logs --tail 100
sudo vpngwctl host check
```

| 症状 | 確かめること |
|---|---|
| `install` が「LAN_IFACE と VPN_PROVIDERS を設定してから」で止まる | `/opt/vpngwgui/.env` に 2 つの項目を書き、もう一度実行します |
| `install` が `daemon.json` で止まる | [ホスト準備で変わるもの](install.md#ホスト準備で変わるもの) に従い、設定を足して Docker を再起動します |
| Web UI が開かない | `WEB_PORT` と、`status` の `web` の状態を確かめます。HTTPS で外部の証明書を使うときは、鍵を GID 10001 から読めるかも確かめます |
| iPhone・iPad のホーム画面のアイコンが頭文字になる | 自前の認証局の証明書で HTTPS にしていると起きます。[Web の HTTPS](configuration.md#web-の-https) を見てください |
| HTTPS から HTTP に変えた後、ログインできない | ブラウザに残った、以前の HTTPS のログイン情報が妨げている場合があります。ブラウザで、このサイトのデータを消します |
| LAN の機器の通信が止まる | Web UI で VPN の接続を確かめます。Kill Switch が Off 以外なら、VPN が切れている間に止まることがあります（[選択肢ごとの動作](web-ui.md#通信保護と-kill-switch)）。接続ログで、切断と再接続の記録を見られます |
| サーバを起動すると Docker も起動しない | 起動の途中の通信を止める処理に失敗しています。`systemctl status vpngwgui-boot-guard.service` を確かめます |
| 「途中で止まった更新があります」と出る | `sudo vpngwctl recover` で元の版へ戻します |
| 「更新か、別の操作が実行中です」と出る | 終わるまで待ちます。`sudo vpngwctl auto-update status` で更新の結果を見られます |
| 更新に失敗した | `sudo vpngwctl auto-update status` の説明と、`journalctl -u vpngwgui-auto-update.service` を確かめます |

Compose の設定を直接調べるには、`sudo vpngwctl compose config` のように `compose` に続けて `docker compose` の引数を渡します。
