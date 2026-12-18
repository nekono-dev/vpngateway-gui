# Research & Design Decisions

---
**Purpose**: 多段接続（multihop-backend）の設計判断の根拠を残す。結論は design.md に自己完結した形で書く。
**Language**: ja
**更新**: 2026-12-13 に再設計した。利用者の決定は `.kiro/discovery/multihop-redesign-decisions.md`。同日に項目 1 を 2 度変更し、実機検証（section 18）の後に「段の間ごとの `--internal` の bridge」で確定した。決定 11〜18 も追加された。以前の設計の記録のうち、今も有効な実測だけを残している。
---

## Summary
- **Discovery Scope**: Complex Integration。ゲートウェイ、API、段コンテナ、ホスト常駐処理、Compose に跨る。手順は design-discovery-full に従った（コード調査と検証サーバの確認）。
- **Key Findings**:
  - 今の実装には、API から段コンテナまで通すと動かない欠陥が複数ある（design.md の Existing Architecture Analysis の表）。
  - Docker 29 の bridge は、LAN からの新しい接続を破棄する。`DOCKER-USER` の許可で通る。
  - 段の間ごとの `--internal` の bridge で、AdGuard VPN の 3 段が成立した（section 18）。
  - 外側の段の再起動による漏れは、網の分け方では防げず、ホストの固定の規則で止まる（VPN なしで確認）。
  - 今のホストの規則（`ruleset.ts`）は、出口を bridge にすると段コンテナ自身の通信まで破棄する。
- **訂正の経緯**: 最初の記録の「段ごとに bridge を分ける方式が両ベンダーで成立した」は誤り。2 段（section 15・16）は 1 つの共有 bridge の構成だった。段の間ごとの網は、section 18 で AdGuard VPN だけが確認済み。

## Research Log

### 既存コードの調査（2026-12-13）
- **Sources**: `api/src/multihop/*`、`api/src/routes/*`、`api/src/connection-state/*`、`proxy/src/network/*`、`proxy/src/exec/stage-rules.ts`、`proxy/src/server.ts`、`vendors/*`、`compose/host-preparation/*`、`docker-compose.yml`、`e2e/*`
- **Findings**:
  - `gateway-controller` は既存の表を置き換えた後に、`add` だけの出口用の表を足すため、規則が溜まる。
  - `server.ts` の経路操作は、ホストの main 表の既定経路を置き換える（非 root で sudo もない）。
  - `buildExitContainerRules` を呼ぶ箇所がない。MTU 測定は proxy から `docker exec` する。
  - `slot-worker.sh` は UDS の保存領域、`CTL_SOCKET_PATH`、Proton の keyrings と cache を渡さない。`jq` は前提コマンドの確認にない。
  - `slot-requests` の保存領域は root 所有で、API（uid 10001）が書けない。
  - 計画の時点でログインを確認するため、初回は必ず拒否される。ログイン API がない。
  - 出口の接続は `apply-connection.ts` に都市、サーバ、お気に入り、自動接続の処理がある。出口はこれを流用する。
  - 両ベンダーのイメージに DF 指定の使える `ping` がない（Ubuntu は ping なし、Alpine は BusyBox）。
  - `.kiro/settings/templates/specs/design.md` は作業ツリーにない。前の design.md と同じ章立てで書いた。

### 段の間ごとの網の確認（2026-12-13、VPN あり、discovery の section 18）
- AdGuard VPN の 3 段と、模擬の LAN 機器からの通信が成立した。中段を 2 つの網につないでもログインは保たれた。
- 通常の網では中段の再起動で漏れ、`--internal` の網では漏れなかった。
- `--internal` の網では Docker の名前解決が外へ問い合わせない。
- VPN の処理の異常終了後は、再起動しないと再接続できないことがある。`disconnect` が応答しないことがあった。
- 検証イメージの `ping` は分割禁止の指定に対応せず、MTU は測れていない。

### 検証サーバでの確認（2026-12-13、VPN なし）
- **環境**: Docker 29.1.3、規則の方式は iptables、`rp_filter=2`、`br_netfilter` は通常は未読み込み。
- 2 つの `--internal` の網と外の網、3 コンテナ、LAN 役の名前空間で確認した。
  - 中継は通る。`--internal` の網にもホスト側のアドレスは付く。
  - 外側の段の規則を消すと、内側の段を送信元とする通信が実回線へ出た（戻りは `DOCKER-INTERNAL` が破棄）。`DOCKER-USER` の「段の間の網の範囲から、段の間の網以外へ出る転送は破棄」で出なくなり、正しい中継は通る。
  - 中段を再起動すると既定の経路がなく、通信は出ない。
  - LAN から `--internal` の出口、外の網の出口のどちらも、`DOCKER-USER` の許可がないと通らない。
  - 段数 1 の出口の規則を消しても、ホストが送信元を書き換えた LAN の通信は外へ出ない。
  - `br_netfilter` を読み込むと、許可の規則がなければ `DOCKER-INTERNAL` が中継を破棄する。「段の間の網どうしの許可」で通る。
  - 再起動で `eth0` と `eth1` が入れ替わることがある。`driver-opt=com.docker.network.endpoint.ifname` の指定で固定でき、指定した MAC は `eth0` に残る。
- 作ったコンテナ、網、規則は削除し、`br_netfilter` は元に戻した。インストールはしていない。
- それ以前に、ホストの経路表で 2 つの bridge をつなぐ案と共有 bridge の案も VPN なしで確認したが、利用者の決定により不採用。
- **未確認**: Proton、混在、固定の規則を入れた VPN ありの構成。

### 多段接続の成立と制約（2026-11-08、discovery の section 14〜17）
- ログインは作成時の MAC に結び付く。同じ MAC と保存領域なら、作り直しても残る。ネットワーク名前空間の方式は AdGuard のログインが失われた。
- 外側の段を先に接続し、内側の段の通信を外側へ向けてから、内側を接続する。中継は NAT で成立する。
- Proton の段では、fwmark のない中継通信が Proton の経路表を使う。
- MTU: 2・3 段は IP サイズ 1440、5 段は 1368。
- AdGuard の段を内側に重ねると、長い転送が途中で切れることがある（要件の制約にしない）。
- Proton の Score は CLI のキャッシュ `VPN/serverlist.json` の `LogicalServers[].Score` にある。

## Architecture Pattern Evaluation

| Option | Description | Strengths | Risks / Limitations | 判断 |
|---|---|---|---|---|
| 段の間ごとの `--internal` の bridge、中段は 2 つにつなぐ | 外につながるのは段 1 だけ | 中段の再起動で漏れない。届くのは隣の段だけ。AdGuard の 3 段で成立 | 段数が変わるとコンテナの作り直しが要る。Proton は未確認 | 採用（利用者の決定） |
| 共有 bridge 1 つ | 全段が同じ網 | VPN ありの 2 段で成立 | 段どうしが届く。LAN の平文が共有の網を通る。漏れ止めがホスト側だけに依る | 不採用（利用者の決定の変更） |
| 段ごとの bridge をホストの経路表でつなぐ | コンテナは自分の bridge だけ | 作り直しが要らない | VPN ありで未検証 | 不採用 |

## Design Decisions

### Decision: 段の間ごとの網と、位置による配置
- 利用者の決定 1。網は位置で名付け（段 k と k+1 の間が k）、アドレスは位置から決まる。
- `eth0` は外側の網で固定の MAC を持つ。`eth0` の網が変わる配置は、同じ MAC と保存領域で作り直す。
- ログインと候補の取得は、外の網の待機中に行う。切断後は全段を待機に戻し、今の画面の操作を使えるようにする。

### Decision: 経路に依存しない固定の規則を常駐処理が `DOCKER-USER` に置く
- **Context**: LAN から bridge への転送の許可と、段 1 の再起動の漏れ止めは、Docker の規則より先に評価する場所が要る。
- **Alternatives**: proxy が `iptables` で入れる（proxy のイメージに追加が要り、ホストと方式を合わせる必要がある）。漏れ止めを `inet vpngwgui` に置く（許可は `DOCKER-USER` が要るため二重になる）。
- **Selected**: root でホストで動く常駐処理が、起動時と配置のたびに入れる。内容は bridge 名の共通の接頭辞とアドレス範囲だけで、経路に依存しない。
- 経路に応じた規則は proxy が作る（利用者の決定 6 の範囲）。

### Decision: 中継する通信を内側のインターフェースに限る
- 中継の段は `eth1` から来た通信だけ、出口はホスト側アドレスからの通信だけをトンネルへ中継する。外の網を待機中のコンテナと共有するため。

### Decision: ホストは LAN の通信の送信元を書き換えて出口へ送る
- **Alternatives**: LAN の送信元のまま送り、出口コンテナに LAN への戻り経路を足す。
- **Rationale**: 出口コンテナが他の段と同じ形の規則になる。Proton の経路表と戻り経路の干渉もない。LAN の送信元アドレスを出口まで保つ要件はない。
- **Note**: 今の `ruleset.ts` の形（出口から入る新しい転送の一律破棄、出口へ出る通信の一律 NAT）は bridge には使えない。LAN との間に限る形を足す。

### Decision: 住所は proxy が実物から読む
- API は段の `deviceId` と提供元だけを渡す。`chain-network.ts` の計算は実物と一致しないため削除する。
- 経路の ID は使わないため、規則側の長さ制限の問題もなくなる。

### Decision: 出口の保存領域は今の名前を使う
- API が読み取りで参照する Proton の一覧キャッシュの結線を変えずに済む。入口は段ごとの保存領域にする。

### Decision: 入口の候補は、その段のデバイスから取る
- **Alternatives**: 提供元の出口デバイスをカタログ役にする。
- **Rationale**: 出口のログインを入口の利用条件にすると、ベンダーの同時接続の枠が増える。ping も接続前の段から測るのが素直。Proton の Score は段コンテナのキャッシュ読み取り API で取る。

### Decision: 常駐処理はイメージや保存領域を依頼から受け取らない
- root で `docker run` するため、ホストに導入した `profile.json` から読む。以前の「API の登録簿と照合する」方式は、登録簿を API が書くため防御にならない。

## Synthesis
- **Generalization**: 段数 1 は段数 n の特別な場合。接続、`dropHop`、選び方の変更は「位置 p から張り直す」の 1 処理。proxy の操作は「この内容に合わせる」の 1 API。
- **Build vs. Adopt**: LAN からの転送許可と漏れ止めは Docker の `DOCKER-USER`、経路の選択は Linux の `ip rule`、MTU 測定は `iputils` の ping と既存の `findPathMtu` を使う。新しい npm 依存はない。
- **Simplification**: 経路の ID、提供元指定 `"any"`、出口専用の nftables の表、API への住所の受け渡し、起動時の拒否規則、経路に応じて変わる保護規則、`nat-unprotected` の指定をなくした。

## Risks & Mitigations
- Proton と混在が未確認 — 契約が終了したため実機では確認しない（決定 19）。実装は残し、単体テストとモックで確認する。
- `DOCKER-USER` と Docker の版への依存 — ホスト準備の確認と、版が変わったときの再確認を行う。
- Compose の起動数 0 でのイメージ作成と取得が未確認 — Phase 0 で確認する。
- E2E のモックは、ホストのネットワークを前提にしている — 段コンテナ内にトンネル役のインターフェースを作る形に直す。

## References
- `.kiro/discovery/multihop-redesign-decisions.md` — 利用者の決定
- `.kiro/discovery/multihop-chain-input.md` — 検証の記録（section 9〜18）
