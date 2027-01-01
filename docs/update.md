# 更新

## リリース版へ更新する

[インストール](install.md) と同じ手順で新しい版を展開し、`vpngwctl install` を実行します。`/opt/vpngwgui/.env` と保存データは引き継ぎます。イメージを作った後に入れ替えるため、通信が途切れるのは入れ替えの間だけです。

```sh
sudo sh vpngwgui-<版>/bin/vpngwctl install
```

この方法には、失敗したときに元の版へ自動で戻す機能はありません。

## main へ更新する

`main` の最新の版が GitHub Actions のテストに全て合格していれば、次のコマンドで更新できます。`git`・`jq`・`curl` が必要です。

```sh
sudo vpngwctl update --check  # 反映できる版があるかを調べる
sudo vpngwctl update          # 更新する
```

- イメージの作成は、稼働中の版を動かしたまま行います。通信を扱う部品が変わる版では、入れ替えの間、VPN 経由の通信が途切れます。
- 更新後は、画面と API の応答と、更新前に接続していた VPN の復帰を確かめます。確かめられなければ、手元の控え（配布物・イメージ・API の保存データ）で元の版へ戻します。
- 更新と、VPN の接続の操作は重ねないでください。
- 配布物のファイルは上書きします。`.env` と、自分で置いたファイルは変えません。

## 自動で更新する

初期状態では無効です。有効にすると、次のときに `main` へ更新します。

- 毎週日曜 3:30（ホストの時刻）
- OS の起動から 3 分後。Web UI の「設定」→「メンテナンス」→「ゲートウェイ再起動」のほか、手動の再起動や停電からの復帰も含みます

```sh
sudo vpngwctl auto-update enable --check-only  # 調べて記録するだけ（何も更新しない）
sudo vpngwctl auto-update enable               # 自動の更新を有効にする
sudo vpngwctl auto-update status               # 登録の状態と、直近の結果
sudo vpngwctl auto-update disable              # やめる
```

起動後の更新は、いったん今の版で動き始めてから、新しいイメージを作って入れ替えます。通信を扱う部品が変わる版では、起動後にもう一度、通信が途切れます。

失敗して元に戻した版は、`main` が次へ進むまで自動では試しません。`sudo vpngwctl update` なら、もう一度試せます。

`status` に出る結果の意味は次のとおりです。

| 結果 | 意味 | 必要な対応 |
|---|---|---|
| `updated` | 更新した | なし |
| `current` | 最新の版が動いている | なし |
| `available` | 反映できる版がある（調べるだけのとき） | 必要なら `update` |
| `skipped` | テストの合格を確かめられない、または前に失敗した版のため見送った | なし |
| `manual` | ホスト準備の変更を含む | 下の手順で更新 |
| `rolled_back` | 失敗したため、元の版へ戻した | 説明を確かめる |
| `failed` | 更新できなかった | 説明を確かめる |

## ホスト準備の変更を含む版

ホストで動く処理（`host/prepare.sh`・`host/prepare/`・`host/slot-worker.sh`）が変わる版は、自動では反映しません。都合のよいときに次を実行します。通信が数分途切れます。

```sh
sudo vpngwctl update --with-host
```

## 更新の途中で止まったとき

入れ替えの途中で電源が落ちたときは、次の起動時に元の版へ戻します。すぐに戻すには `sudo vpngwctl recover` を使います。

作業場所は `/var/lib/vpngwgui-auto-update` です。控えに API の保存データが含まれるため、root だけが読めます。
