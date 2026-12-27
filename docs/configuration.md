# 設定

設定は `/opt/vpngwgui/.env` に書きます。変えたら、次のコマンドで反映します。通信を扱う部品を止めるため、VPN 経由の通信が途切れます。

```sh
sudo vpngwctl install
```

| 項目 | 必須 | 意味 | 省略時 |
|---|---|---|---|
| `LAN_IFACE` | はい | LAN 側のインターフェース名。`ip link` で確かめます | なし |
| `VPN_PROVIDERS` | はい | 使う VPN の提供元。`adguardvpn`・`protonvpn` をカンマ区切りで書きます | なし |
| `WAN_IFACE` | | インターネット側のインターフェース名。LAN 側と別の回線のときに書きます | `LAN_IFACE` と同じ |
| `WEB_PORT` | | Web UI のポート | `80` |
| `WEB_HTTPS_ENABLED` | | Web UI を HTTPS にするか（`true`・`false`） | `false` |
| `WEB_TLS_CERT_HOST_PATH`・`WEB_TLS_KEY_HOST_PATH` | | 用意した証明書と秘密鍵の場所。書くときは両方必要です | 自動で作る |
| `SLOT_DNS` | | VPN の接続を担うコンテナが名前解決に使う DNS。IP アドレスを 1 つ書きます | `1.1.1.1` |
| `DNS_RELAY_PORT` | | DNS 中継が待ち受けるポート | `53` |

使う Compose ファイルは、`vpngwctl` が `VPN_PROVIDERS` と `WEB_HTTPS_ENABLED` から決めます。`COMPOSE_FILE` は使いません。独自の Compose ファイルを重ねるときは、`VPNGW_EXTRA_COMPOSE_FILES` に、設置先からの相対パスか絶対パスをコロン区切りで書きます。

## Web の HTTPS

`.env` を次のようにします。

```dotenv
WEB_HTTPS_ENABLED=true
WEB_PORT=443
```

iPhone・iPad のホーム画面に追加して使う場合、自動作成した証明書や自前の認証局の証明書では、端末で信頼する設定にしても、アイコンが頭文字になります。アイコンを出すには、公的な認証局の証明書を使うか、HTTP のまま使ってください。

反映の手順は次のとおりです。

```sh
sudo vpngwctl install
sudo vpngwctl restart web
```

サーバの内部の通信（Web から API、API から Gateway）は、同じサーバの中だけで行うため暗号化しません。API のポートはサーバの外へ公開しません。

### 自動作成した証明書

`openssl` が必要です。`install` は、このサーバ専用の認証局（証明書の発行元）と、Web 用の証明書を作ります。証明書は、サーバのホスト名、`<ホスト名>.local`、`LAN_IFACE` の IPv4 アドレスで使えます。それ以外の名前で開く場合は、外部の証明書を使ってください。

警告なしで開くには、`/etc/vpngwgui/tls/auto/ca.crt` を端末へ渡し、信頼する設定にします。`ca.key` は秘密の鍵なので、渡さないでください。

- iPhone・iPad: `ca.crt` を AirDrop やメールで渡して開き、「設定」→「一般」→「VPN とデバイス管理」でインストールします。続けて「設定」→「一般」→「情報」→「証明書信頼設定」でオンにします。
- そのほかの端末: OS またはブラウザの証明書の設定で、信頼する認証局として追加します。

証明書の期限は 820 日です。更新するには、上の反映の手順をもう一度実行します。`install` は、期限まで 30 日を切ったときと、ホスト名やアドレスが変わったときだけ証明書を作り直します。認証局は 10 年有効で、使える限り同じものを使うため、通常は端末の設定をやり直す必要はありません。ホスト名を変えたときなど、認証局も作り直した場合は、`install` が `ca.crt` の場所を表示します。

`uninstall` は、自動で作った認証局と証明書を削除します。外部の証明書は削除しません。

### 外部の証明書

証明書は PEM 形式とし、開くときに使う名前または IP アドレスを SAN（証明書に書かれた、使える名前とアドレスの一覧）に含めてください。中間証明書がある場合は、証明書のファイルの後ろに続けて入れます。

```dotenv
WEB_TLS_CERT_HOST_PATH=/etc/vpngwgui/tls/web.crt
WEB_TLS_KEY_HOST_PATH=/etc/vpngwgui/tls/web.key
```

秘密鍵はリポジトリや `.env` に置かず、ホスト上の保護された場所へ保存してください。Web のコンテナは UID・GID 10001 で動くため、この GID から読める権限にします。読めない場合、Web は起動に失敗します。

```sh
# 例: 鍵を root 所有・グループ 10001 で読み取りだけ許可する
sudo chown root:10001 /etc/vpngwgui/tls /etc/vpngwgui/tls/web.crt /etc/vpngwgui/tls/web.key
sudo chmod 0750 /etc/vpngwgui/tls
sudo chmod 0640 /etc/vpngwgui/tls/web.crt /etc/vpngwgui/tls/web.key
```

証明書のファイルを入れ替えたあとは、`sudo vpngwctl restart web` で反映します。
