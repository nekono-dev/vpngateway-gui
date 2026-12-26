# VPNGateway-GUI

VPN 接続を複数の LAN 機器で共有するための Web 管理画面付きゲートウェイです。VPN ランナー、API、Web はすべて同じ Linux ノード上の Docker Compose で動作します。Web UI から接続先やネットワーク設定を管理できます。

## 対応環境

| 項目 | 対応内容 |
|---|---|
| OS | Debian 12 以降または Ubuntu 22.04 以降 |
| 配置 | 全サービスを同一ノードで動かす構成のみ |
| Docker | ローカル Docker Engine と Compose plugin を使う rootful Docker のみ |
| ホスト機能 | nftables と systemd が必要。起動時の Kill Switch guard を適用・確認できない環境は非対応 |
| 非対応 | rootless Docker、リモート Docker Engine、複数ホストへの分離配置 |

`check` はホスト設定を変更せず、OS・権限・必要コマンド・LAN interface・Docker の状態を確認します。Docker 未導入、Docker 公式版の 28 未満、Compose plugin の不足は `apply` で解消できる項目として表示します。OS 標準 Docker が 28 未満、rootless Docker、対応外 OS など、自動で解消できない状態は失敗として表示します。必要コマンド、LAN interface、権限などの前提条件を満たさない場合も失敗します。

`apply` は Docker と Compose plugin の状態を先に整え、その後にホスト設定を適用します。Docker または Compose plugin の導入・更新が必要な場合は、内容を表示して同意を求めます。同意しない場合、または対話端末がなく `--yes` も指定されていない場合は、Docker 以外のホスト設定を変更せず中止します。端末のない自動実行では `--yes` を指定してください。`--yes` は同意の問い合わせを省略します。同意前の中止では何も変更しません。Docker 処理の途中で失敗した場合は自動では元に戻さず、失敗した段階と手動で確認する事項を表示します。

| apply 開始時の Docker 状態 | `apply` の動作 |
|---|---|
| 未導入 | `https://get.docker.com` から公式導入スクリプトを取得し、取得元・取得内容の SHA-256・Docker Engine と関連パッケージ（Compose plugin を含む）の導入内容を表示して同意後に実行します。取得には `curl` を優先し、なければ `wget` を使います。どちらもなければ、`curl` と CA 証明書の導入にも同意を得てから取得します。 |
| Docker 公式版（`docker-ce`）が 28 未満 | 公式導入スクリプトで更新します。Docker と稼働中コンテナが再起動され、スクリプトは既存 Docker の検出後に約20秒待機して続行することを表示して同意を求めます。 |
| OS 標準版（`docker-ce` 以外）が 28 未満 | 自動更新せず中止します。Docker を手動で更新してから再度確認してください。 |
| 28 以上 | Docker の導入・更新には触れません。 |

| Compose plugin の状態（Docker Engine 28 以上） | `apply` の動作 |
|---|---|
| Docker 公式版 | Docker 公式配布元の `docker-compose-plugin` を同意後に導入します。 |
| Ubuntu 標準版 `docker.io` | Ubuntu 標準配布元の `docker-compose-v2` を同意後に導入します。 |
| Debian 12 標準版 `docker.io` | Docker 公式配布元を追加して `docker-compose-plugin` のみを導入します。Docker 本体は更新しません。 |
| 上記以外 | 自動導入せず中止し、手動導入を案内します。 |

Docker と Compose plugin の再検査に成功した後、`apply` は sysctl、boot guard、Docker forwarding 設定を適用します。Docker が管理する FORWARD chain の DROP policy が LAN forwarding を遮断しないように、`/etc/docker/daemon.json` が存在しない場合だけ `{"ip-forward-no-drop": true}` を作成して Docker を再起動します。既存ファイルは変更しません。既存ファイルにこのキーがない場合は、運用者が設定を追加して Docker を再起動してください。

## 配布物の取得

[GitHub Releases](https://github.com/nekono-dev/vpngateway-gui/releases) から同じ版の `vpngwgui-<版>.tar.gz` と `vpngwgui-<版>.tar.gz.sha256` を取得します。チェックサムファイルで tarball を検証してから展開してください。以下の `<版>` は取得したリリース版に置き換えます。

```sh
sha256sum -c vpngwgui-<版>.tar.gz.sha256
mkdir vpngwgui
tar -xzf vpngwgui-<版>.tar.gz -C vpngwgui --strip-components=1
cd vpngwgui
```

展開したディレクトリを運用ディレクトリとして使います。`.env` と証明書は配布物に含まれないため、運用者が準備します。

## 初回導入

最初に `.env` を作成し、ホスト側の LAN インターフェース名を `LAN_IFACE` に設定してください。値はこのノードの `ip link` で確認できる実在の interface 名です。

```sh
cp .env.example .env
```

`.env` を編集して、例えば次のように設定します。

```dotenv
LAN_IFACE=br0
VPN_PROVIDERS=
WEB_PORT=80
WEB_HTTPS_ENABLED=false
```

`VPN_PROVIDERS` は有効にする runner のディレクトリ名をカンマ区切りで指定します。利用する各 runner の Compose fragment も追加します。例えば次の例では `adguardvpn` runner を選びます。

```dotenv
COMPOSE_FILE=docker-compose.yml:vendors/adguardvpn/compose.yml
VPN_PROVIDERS=adguardvpn
```

複数の fragment を使う場合は、root の `docker-compose.yml` を先頭にし、選択する `vendors/<ID>/compose.yml` を後ろへ追加します。`COMPOSE_FILE` の代わりに、すべての Compose command で `-f docker-compose.yml -f vendors/<ID>/compose.yml` のように指定することもできます。Compose の file 指定は root を先に、vendor fragment を後に並べてください。

`proxy` は host network で動作し、選択した VPN runner は専用 bridge network 上で動作します。proxy と runner は共有 UDS volume を通じて制御し、runner 内のトンネルと出口・中継用の nftables 規則は runner のネットワーク名前空間で扱います。AdGuard runner は CLI が必要とする既存のパスワードなし sudo で `ip` を実行し、Proton runner は CLI が必要とするサービスをコンテナ内で起動するため root で始まり、VPN CLI を動かす処理は `vpngwgui` へ権限を落として、規則適用に必要な `ip` と `nft` だけを sudo で実行します。両 runner に `iproute2`・`nftables` を含め、runner ごとに固定したローカル管理 MAC を割り当てます。

`check` は前提条件、Docker version、daemon 設定、実効 FORWARD policy を読むだけの検査です。Docker 28 未満では必要な daemon option が使えないため失敗します。LAN interface が未設定なら既定ルートの interface を候補として表示しますが、`.env` は作成・変更しません。候補を確認して `.env` に `LAN_IFACE` を明記してから再実行してください。`apply` は sysctl、boot guard、Docker forwarding 設定を適用し、Docker 再起動後に FORWARD policy を再確認します。Docker の再起動では稼働中の他のコンテナも再起動されます。

| daemon.json の状態 | `apply` の動作 |
|---|---|
| ファイルなし | 製品設定を作成し、Docker を再起動して policy を確認 |
| `ip-forward-no-drop: true` 設定済み | policy が DROP の場合だけ Docker を再起動 |
| 設定キーなしの既存ファイル | 変更せず失敗。運用者がキーを追加して Docker を再起動 |

`remove` は製品が作成した内容と完全一致する daemon.json だけを削除します。削除後の設定を反映する Docker 再起動は運用者が行ってください。Docker Engine、Compose plugin、追加した Docker 公式配布元は撤去しません。必要なら運用者が手動で撤去してください。

VPN の経路の各段は、段コンテナ（その段を動かす Docker コンテナ）として動きます。段コンテナを使うため、`check` と `apply` は次の条件も確かめ、満たさないと失敗します。

- `jq` と `iptables` が入っていること。
- Docker Engine が 28 以上であること。28 未満は `check` で失敗し、`apply` で 28 以上へ更新します。
- Docker の規則の方式が iptables であること。`daemon.json` の `firewall-backend` が `nftables` の場合は失敗します。
- `.env` の `SLOT_DNS` が IP アドレスの表記を 1 つだけ指定していること。段コンテナが名前解決に使う DNS で、指定がなければ `1.1.1.1` を使います。

`status` は段コンテナ、段の網、DOCKER-USER に入れる段コンテナ用の規則 5 行を読み取り専用で表示します。`remove` は段コンテナを止めてから、段コンテナ、段の網、この 5 行を削除します。利用者が入れた DOCKER-USER の規則と、Docker の保存領域は残ります。

| コマンド | 効果 |
|---|---|
| `sudo compose/host-preparation.sh check` | ホストの前提条件を読み取り専用で確認します。 |
| `sudo compose/host-preparation.sh apply` | 必要な同意を得て Docker/Compose を整え、ホスト設定を適用します。 |
| `sudo compose/host-preparation.sh apply --yes` | 同意の問い合わせを省略して Docker/Compose とホスト設定を適用します。端末のない自動実行ではこの指定が必要です。 |
| `sudo docker compose -p vpngwgui config --quiet` | Compose 設定を検査し、問題があれば起動前に終了します。 |
| `sudo docker compose -p vpngwgui up -d --build` | イメージを構築し、選択したサービスをバックグラウンドで起動します。 |

`config --quiet` が設定エラーを返した場合は `up` を実行せず、`.env` と選択した Compose fragment を修正してください。boot guard の適用または確認が失敗した環境はサポート対象外です。

初回起動後は `http://<サーバーのアドレス>` を開きます（既定は 80 番ポート）。最初にアクセスした利用者が管理者アカウントを作成します。`WEB_PORT` を変更した場合は、`http://<サーバーのアドレス>:<ポート>` を開きます。Web HTTPS を有効にする場合は `WEB_PORT=443` を設定してください。

## Web の HTTPS

既定では、ブラウザと Web の間は HTTP です。HTTPS にするには、`.env` で `compose/web-tls.yml` を追加し、`WEB_HTTPS_ENABLED=true` を設定します。

```dotenv
COMPOSE_FILE=docker-compose.yml:vendors/adguardvpn/compose.yml:compose/web-tls.yml
WEB_HTTPS_ENABLED=true
WEB_PORT=443
```

証明書は次のどちらかを使います。

| 方式 | `.env` の設定 | 証明書の用意 |
|---|---|---|
| 自動作成 | 証明書のパスを書かない | `apply` がサーバごとに作り、`/etc/vpngwgui/tls/auto` に保存します。 |
| 外部の証明書 | `WEB_TLS_CERT_HOST_PATH` と `WEB_TLS_KEY_HOST_PATH` を両方書く | 運用者が発行・更新・保管します。 |

設定を変えたら、次の順に反映します。

```sh
sudo compose/host-preparation.sh apply
sudo docker compose -p vpngwgui config --quiet
sudo docker compose -p vpngwgui up -d --build --force-recreate web
```

サーバの内部の通信（Web から API、API から Gateway）は、同じサーバの中だけで行うため暗号化しません。API のポートはサーバの外へ公開しません。

### 自動作成した証明書

`openssl` が必要です。`apply` は、このサーバ専用の認証局（証明書の発行元）と、Web 用の証明書を作ります。証明書は、サーバのホスト名、`<ホスト名>.local`、`LAN_IFACE` の IPv4 アドレスで使えます。それ以外の名前で開く場合は、外部の証明書を使ってください。

警告なしで開くには、`/etc/vpngwgui/tls/auto/ca.crt` を端末へ渡し、信頼する設定にします。`ca.key` は秘密の鍵なので、渡さないでください。

- iPhone・iPad: `ca.crt` を AirDrop やメールで渡して開き、「設定」→「一般」→「VPN とデバイス管理」でインストールします。続けて「設定」→「一般」→「情報」→「証明書信頼設定」でオンにします。信頼していないと、ホーム画面に追加したときのアイコンが頭文字になることがあります。
- そのほかの端末: OS またはブラウザの証明書の設定で、信頼する認証局として追加します。

証明書の期限は 820 日です。更新するには `apply` を実行し、Web を作り直します。`apply` は、期限まで 30 日を切ったときと、ホスト名やアドレスが変わったときだけ証明書を作り直します。認証局は 10 年有効で、使える限り同じものを使うため、通常は端末の設定をやり直す必要はありません。ホスト名を変えたときなど、認証局も作り直した場合は、`apply` が `ca.crt` の場所を表示します。

`remove` は、自動で作った認証局と証明書を削除します。外部の証明書は削除しません。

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

証明書のファイルを入れ替えたあとは、Web を作り直して反映します。

## 更新

新しい版の tarball と sha256 ファイルを取得し、チェックサムを確認します。bundle には `api/`、`web/`、`proxy/`、`vendors/`、`compose/`、ホスト準備スクリプト、`.env.example`、`docker-compose.yml` など、イメージの build に必要な資材がすべて含まれます。Compose 資材や `compose/` だけでなく、bundle 全体を展開して既存の配布資材を置き換えてください。

安全に更新するには、bundle を新しいディレクトリへ展開し、運用者が管理する `.env` をコピーします。`.env` に `COMPOSE_FILE` の選択があればそのまま引き継がれます。証明書を既存インストールディレクトリ内に置いている場合は、そのディレクトリも新しい場所へコピーし、`.env` の証明書パスがコピー先を指すようにします。証明書を `/etc/vpngwgui/tls` などインストールディレクトリ外に置いている場合は、移動せずそのまま使います。

以前の版で API と Gateway の間の TLS（`compose/api-tls.yml`）を使っていた場合は、`.env` の `COMPOSE_FILE` から `compose/api-tls.yml` を外してください。`GATEWAY_TLS_*` は使われなくなったため、残っていても影響はありません。

```sh
sha256sum -c vpngwgui-<版>.tar.gz.sha256
mkdir -p ../vpngwgui-<版>
tar -xzf vpngwgui-<版>.tar.gz -C ../vpngwgui-<版> --strip-components=1
cp .env ../vpngwgui-<版>/.env
# 証明書が既存の配布ディレクトリ内にある場合だけ、該当ディレクトリもコピーする。
# 例: cp -a ./certs ../vpngwgui-<版>/certs
cd ../vpngwgui-<版>
sudo compose/host-preparation.sh apply
sudo docker compose -p vpngwgui config --quiet
sudo docker compose -p vpngwgui up -d --build
```

`apply` はホスト準備を現在の `.env` と新しい資材に合わせます。この版への更新では、上の `apply` によるホスト準備の再実行が必要です（段コンテナの網と規則を入れるため）。更新後は VPN の出口サービス（AdGuard VPN など）へ一度ログインし直してください。`config --quiet` が成功した後に `up -d --build` を実行すると、新しい `api/`・`web/`・`proxy/`・選択した runner からイメージを再構築します。更新時にレジストリからイメージを取得する必要はありません。Compose project 名 `vpngwgui` の named volume は更新後も使われ、管理者設定、監査ログ、runner の認証状態が保持されます。更新のために `down -v` を実行しないでください。これは保存データを削除する操作です。

### main への自動更新

`main` の最新の版が GitHub Actions のテストに全て合格していれば、毎週日曜 3:30（ホストの時刻）に自動で更新できます。初期状態では無効です。ホストに `git`・`jq`・`curl` が必要です。先に、`compose/auto-update.sh` を含む版へ上の手順で更新しておきます。

```sh
sudo sh compose/auto-update.sh enable --check-only  # 調べて記録するだけ（何も更新しない）
sudo sh compose/auto-update.sh enable               # 毎週の更新を有効にする
sudo sh compose/auto-update.sh status               # 登録の状態と、直近の結果
sudo sh compose/auto-update.sh check                # 反映できる版があるかを今すぐ調べる
sudo sh compose/auto-update.sh run                  # 今すぐ更新する
sudo sh compose/auto-update.sh disable              # 自動更新をやめる
```

- イメージの作成は、稼働中の版を動かしたまま行います。通信を扱う部品が変わる版では、入れ替えの間、VPN 経由の通信が途切れます。
- 更新後は、画面と API の応答と、更新前に接続していた VPN の復帰を確かめます。確かめられなければ、手元に残した控え（配布物・イメージ・API の保存データ）で元の版へ戻します。失敗した版は、`main` が次へ進むまで自動では試しません。
- 入れ替えの途中で電源が落ちたときは、次の起動時に元の版へ戻します。`disable` の後も、この復旧の登録（`vpngwgui-auto-update-recover.service`）は残ります。
- ホスト準備（`compose/host-preparation.sh` と `compose/host-preparation/`）の変更を含む版は、自動では反映しません。`status` に `manual` と表示されたら、`sudo sh compose/auto-update.sh run --with-host` で更新します。通信が数分途切れます。
- 配布物のファイルは上書きします。設置場所の `.env` と、自分で置いたファイルは変えません。
- 作業場所は `/var/lib/vpngwgui-auto-update` です。控えには API の保存データが含まれるため、root だけが読めます。

## 停止と削除

通常の停止は Compose のコンテナとネットワークを停止・削除します。named volume の設定、監査ログ、runner の保存状態は残ります。

```sh
sudo docker compose -p vpngwgui down
```

ホスト設定も解除する場合は、必ず先に Compose を停止し、その後 `remove` を実行します。ホスト準備の解除は Compose volume を削除しません。

```sh
sudo docker compose -p vpngwgui down
sudo compose/host-preparation.sh remove
```

設定だけを控える場合は、Web UI の「設定」→「メンテナンス」→「設定を書き出す」で 1 つのファイルに保存し、「設定を読み込む」で戻します。ファイルには VPN のログイン情報、管理者アカウント、接続ログ、選択中のベンダーは含まれません。

`down -v` は永続データを削除します。管理者アカウント、設定、お気に入り、監査ログ、runner の認証状態を含む named volume が削除され、復元できません。

```sh
sudo docker compose -p vpngwgui down -v
```

データを消去してホスト設定も解除する場合は、`down -v` の完了後に `sudo compose/host-preparation.sh remove` を実行してください。

すべての Compose 操作では project 名 `vpngwgui` を固定します。`-p vpngwgui` またはこの値と一致する `name:` を使ってください。`COMPOSE_PROJECT_NAME` や別の `-p` 値は Compose の `name:` より優先され、volume 名を変えるためサポートしません。

## 経路と多段接続

Web UI の「経路」に、通信が通る順番を表示します。最初は出口（インターネットへ出る VPN）だけで、出口の接続先を選んで［接続］を押すとつながります。出口のベンダーの変更とログインは、出口の［設定］で行います。

複数の VPN を順に通すには、出口の手前に段（途中で通す VPN 接続の 1 本分）を足します（多段接続）。

1. ［＋ 段を追加］を押し、［段にログイン］でその段にログインします。段のログインは出口とは別に必要です。
2. 段ごとに、ベンダー・接続先・切れたときの動作を選びます。経路の図で段か出口を押すと、その設定を開けます。スマートフォンでは、設定の画面を右へスワイプしても戻れます。
   - 接続先を選べないプラン（Proton VPN の無料プラン）の段は、ベンダーが選ぶサーバへ自動でつなぎます。つながった場所は、接続後に経路の図へ表示します。同じアカウントを複数の段で使うと、同時接続数の上限でつながらないことがあります。
   - Proton VPN の無料プランでは、つながったサーバの回線が不安定で、次の段がつながらないことがあります。時間をおいて［切断］し、つなぎ直してください。別のサーバにつながると直ることがあります。
3. ［接続］を押します。段が多いほど時間がかかり、1〜2 分になることがあります。途中は、どの段で何をしているかを上のカードと経路の図に表示します。つながらない段は、3 回まで試します。

接続とつなぎ直しの途中の通信は、「設定」の Kill Switch で変わります。

| Kill Switch | 途中の通信 | 段がつながらなかったとき |
|---|---|---|
| オン | 全部の段がつながるまで止めます。 | 通信を止めたままにします。 |
| 出口だけは保つ | 全部の段か、出口だけがつながるまで止めます。 | 出口だけでつなぎ直します。出口もつながらなければ、通信を止めたままにします。 |
| オフ | つながった段から順に出します。1 段目がつながるまでは、VPN を通さずに出します。 | つながった段までで通信を続けます。［残りをつなぐ］で、残りの段だけをもう一度つなげます。1 段もつながらなければ、未接続に戻り、VPN を通さずに出します。 |

「出口だけは保つ」では、途中の段の VPN を通らないため、出口の VPN の事業者に家の回線の IP アドレスが伝わります。多段には自動で戻りません。戻すには、［切断］してから［接続］を押してください。

オフのときは、段がつながるたびに出口の IP アドレスが変わり、開いている通信は切れることがあります。

段が切れたときの動作は、段ごとに次から選べます。

| この段が切れたら | 動作 |
|---|---|
| 通信を止める（初期値） | 経路全体の通信を止めます。［接続］でつなぎ直すか、［遮断を解除］で止めるのをやめます。Kill Switch が「出口だけは保つ」のときは、止めずに出口だけでつなぎ直します。出口が切れたときも同じです。 |
| 外して続ける | 切れた段を外し、残りの段で通信を続けます。 |

接続中に段の指定を変えたときは、［1段目の変更を反映］のボタンで、その段から出口までつなぎ直します。段の追加も接続中にでき、［3段目を経路に加える］のボタンで、出口のすぐ手前に足します。このときは足した段と出口だけをつなぎ直します。つなぎ直している間の通信は、最初の接続と同じく Kill Switch の設定に従います。

段の並べ替えと削除は、経路の画面の［編集］でまとめて行います。接続中は、［変更を反映］を押すと、最初に変わる段から出口までを 1 回でつなぎ直します。全ての段を外すと、出口だけの接続になります。

［保存した経路］で、接続中の経路に名前を付けて保存し、切断中に読み込めます。段の無い、出口だけの経路も保存できます。保存した経路は設定の書き出しにも含まれます。ログイン情報は含まれません。

### 出口だけの接続が切れたとき

段の無い、出口だけの接続（「出口だけは保つ」で出口だけになった接続を含む）が意図せず切れると、同じ接続先へ自動でつなぎ直します。切れた直後に 1 回試し、つながらなければ 30 秒・1 分・2 分・5 分の間隔をおいて、合わせて 5 回まで試します。5 回ともつながらないか、ログインが切れていたときは、つなぎ直しをやめて画面で知らせます。起動時につなげなかったときも、同じ間隔で試します。

つなぎ直すまでの通信は、Kill Switch がオフなら VPN を通さずに外へ出ます。それ以外なら止まります。つなぎ直しをやめるには、画面の［つなぎ直さない］を押します。

VPN の状態を確かめるコマンドが応答しないだけで、VPN のトンネル（暗号化された通り道）が残っているときは、2 分までは接続中とみなし、切断しません。

## 通信保護と Kill Switch

Kill Switch は透過ゲートウェイのみを対象とし、VPN が利用できない間の LAN 転送を boot guard で遮断します。起動時は nftables.service の後、network-pre.target と Docker socket/service の前に BLOCK を適用します。boot guard が失敗した場合は Docker も起動しません。明示的プロキシ（SOCKS5/HTTP）は multihop-backend の出口コンテナ方式では無効で、設定されても起動しません。

Web UI の設定にあるゲートウェイ再起動操作は、認証済み要求をホストの固定 systemd 処理へ渡して OS を再起動します。再起動中は Gateway と Web UI が利用できません。

## DNS 中継の上流

「設定」の「自宅DNSサーバ（DoHのURL）」には、URL の末尾に端末の識別名を付けた問い合わせ（`<設定した URL>/<識別名>`）を受け付けるサーバを指定します。受け付けないサーバでは名前を引けません。

| 指定する URL の例 | 使えるか |
|---|---|
| `https://94.140.14.140/dns-query`（AdGuard DNS） | 使える |
| `https://9.9.9.9/dns-query`（Quad9） | 使えない |
| `https://1.1.1.1/dns-query`（Cloudflare）、`https://8.8.8.8/dns-query`（Google） | 使えない |

## 旧環境について

旧方式は未リリースのため、旧方式からの移行・互換対応・保存データの引き継ぎには対応しません。新しい Compose 方式で新規導入してください。旧方式で保存した設定や runner の認証情報は新方式へ移行されません。

## 開発者向け

以下はリポジトリの開発・検証用です。

```sh
npm ci
npx playwright install --with-deps chromium
npm test
npm run build
```

`npm test` は API クライアントを生成してから、単体テスト、シェルのテスト、画面のテスト、結合テスト（hosted E2E）、自動更新の結合テストを順に実行します。実行には Docker（Compose plugin を含む）と、`docker` を sudo なしで使える権限が必要です。

結合テストは、使い捨てのコンテナ（試験用ホスト）の中で流します。このコンテナは systemd と Docker を内蔵し、強い権限（privileged）で起動します。経路・ネットワーク名前空間・nftables・ホスト準備の変更はコンテナの中だけで起き、実行したマシンには残りません。試験の成果物（スクリーンショット・診断）は `e2e/artifacts/hosted/` に取り出します。初回は試験用ホストのイメージを作るため時間がかかります。

PR と `main` への反映のたびに、GitHub Actions（`.github/workflows/test.yml`）が同じテストと、arm64 でのイメージの作成を実行します。全て合格すると `main-ready` が成功になります。

| コマンド | 実行するテスト |
|---|---|
| `npm run test:unit` | proxy・API・Web の単体テスト |
| `npm run test:shell` | ホスト準備スクリプトのテストと、Compose bundle の作成・展開 |
| `npm run test:screens -w web` | 画面のテスト（実ブラウザ。API はモック） |
| `npm run test:e2e` | 結合テスト（hosted E2E。試験用ホストのコンテナの中で実行） |
| `npm run test:e2e:update` | 自動更新の結合テスト（更新・見送り・失敗と中断からの復帰。同じく試験用ホストのコンテナの中で実行） |
| `npm run test:vendor-live` | 実ベンダーでの接続・切断の確認。`npm test` には含まれず、手動で実行します（[e2e/vendor-live/README.md](e2e/vendor-live/README.md)） |
