# Research & Design Decisions

---
**Purpose**: 多段接続（multihop-backend）の設計判断の根拠を残す。結論は design.md に自己完結した形で書く。
**Language**: ja
**更新**: 2026-12-13 に再設計した。利用者の決定 10 件は `.kiro/discovery/multihop-redesign-decisions.md`。以前の設計の記録のうち、今も有効な実測だけを残している。
---

## Summary
- **Discovery Scope**: Complex Integration。ゲートウェイ、API、段コンテナ、ホスト常駐処理、Compose に跨る。手順は design-discovery-full に従った（コード調査と検証サーバの確認）。
- **Key Findings**:
  - 今の実装には、API から段コンテナまで通すと動かない欠陥が複数ある（design.md の Existing Architecture Analysis の表）。
  - Docker 29 の通常の bridge は、他のインターフェースからの新しい接続を破棄する。`nat-unprotected` を指定した bridge は許可する。
  - 段ごとに bridge を分けたまま、段同士をホストの経路表だけでつなげる（VPN なしで確認）。
  - 両ベンダーの多段接続そのものは、共有の bridge の構成で 5 段まで成立済み（2026-11-08）。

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

### 検証サーバでの確認（2026-12-13）
- **環境**: Docker 29.1.3、`rp_filter=2`、`br_netfilter` 未読み込み。
- **bridge の指定による規則の違い**: 通常の bridge は `DOCKER ! -i br -o br -j DROP`、`nat-unprotected` は同じ条件で `ACCEPT`。どちらも送信元が自分の網の通信は MASQUERADE する。
- **ホスト経路表による中継**: 2 つの bridge（`nat-unprotected`）と 2 つのコンテナを作り、内側のコンテナの通信を `ip rule` で外側のコンテナへ送った。
  - 外側に NAT がないと通らない（外側がホストへ送り返した通信は、送信元がホストのアドレスのため破棄される）。
  - NAT を入れると通る。
  - ホスト自身が bridge のアドレスを送信元にした通信も、同じ経路で通る（DNS 中継の想定）。
  - LAN 役の名前空間からの転送も通る。
  - 作ったコンテナ、bridge、規則は削除した。
- **未確認**: VPN を張った状態での同じ構成。検証サーバに配備中のイメージは古く、nft と ping がないため、ホストの道具を使って確認した。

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
| bridge を段ごとに分け、ホストの経路表でつなぐ | コンテナは自分の bridge だけ | ログイン時と同じ構成。Docker の接続操作が不要。経路の組み替えは proxy の規則だけ | VPN を張った状態は未確認 | 採用 |
| bridge を段ごとに分け、隣の段の bridge にも接続する | コンテナにインターフェースを 2 つ持たせる | 共有 bridge の実測に近い | 2 つ目の MAC が AdGuard のログインに影響しうる。Proton の CLI が自分の上り側へサーバ経路を足し、前段を迂回しうる。常駐処理に接続操作が要る | 予備案 |
| 共有 bridge | 全段を 1 つの網に置く | 実測済み | 利用者の決定（段ごとに分ける）に反する | 不採用 |

## Design Decisions

### Decision: 段の中継はホストの経路表で行う
- 利用者の決定 1（段ごとの bridge）の実現方法。上の表の理由で採る。Phase 0 で失敗したら予備案を検討する。

### Decision: ホストは LAN の通信の送信元を書き換えて出口へ送る
- **Alternatives**: LAN の送信元のまま送り、出口コンテナに LAN への戻り経路を足す。
- **Rationale**: 既存の表の `oifname <VPN> masquerade` と規則の検査がそのまま使え、出口コンテナが他の段と同じ規則になる。Proton の経路表と戻り経路の干渉もない。LAN の送信元アドレスを出口まで保つ要件はない。

### Decision: 住所は proxy が bridge から読む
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
- **Build vs. Adopt**: 外部からの転送許可は Docker の `nat-unprotected`、経路の選択は Linux の `ip rule`、MTU 測定は `iputils` の ping と既存の `findPathMtu` を使う。新しい npm 依存はない。
- **Simplification**: 経路の ID、コンテナ内の経路操作、`docker network connect`、出口専用の nftables の表、API への住所の受け渡しをなくした。

## Risks & Mitigations
- VPN を張った状態の経路表中継が未確認 — 製品コードの前に手作業で確認する。
- `nat-unprotected` でコンテナが外から届く — ホストの規則で出口以外への転送を拒否する。
- Compose の起動数 0 でのイメージ作成と取得が未確認 — Phase 0 で確認する。
- E2E のモックは、ホストのネットワークを前提にしている — 段コンテナ内にトンネル役のインターフェースを作る形に直す。

## References
- `.kiro/discovery/multihop-redesign-decisions.md` — 利用者の決定
- `.kiro/discovery/multihop-chain-input.md` — 検証の記録（section 9〜17）
