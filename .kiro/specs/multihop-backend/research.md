# Research & Design Decisions

---
**Purpose**: 多段接続（multihop-backend）の設計判断の根拠を残す。結論は design.md に自己完結した形で書く。
**Language**: ja
**更新**: 2026-12-13 に再設計した。利用者の決定は `.kiro/discovery/multihop-redesign-decisions.md`。同日に項目 1 を「共有 bridge」へ変更し、決定 11〜14 を追加した。以前の設計の記録のうち、今も有効な実測だけを残している。
---

## Summary
- **Discovery Scope**: Complex Integration。ゲートウェイ、API、段コンテナ、ホスト常駐処理、Compose に跨る。手順は design-discovery-full に従った（コード調査と検証サーバの確認）。
- **Key Findings**:
  - 今の実装には、API から段コンテナまで通すと動かない欠陥が複数ある（design.md の Existing Architecture Analysis の表）。
  - Docker 29 の通常の bridge は、他のインターフェースからの新しい接続を破棄する。`nat-unprotected` を指定した bridge は許可する。
  - 共有 bridge の中継は、ホストの保護規則を足せば、再起動などで段を飛ばして外へ出ることを止められる（VPN なしで確認）。
  - 今のホストの規則（`ruleset.ts`）は、出口を bridge にすると段コンテナ自身の通信まで破棄する。
- **訂正**: 以前の記録の「段ごとに bridge を分ける方式が両ベンダーで成立した」は誤り。2 段接続（section 15・16）は、2 つの段を 1 つの共有 bridge（`chain-ag`・`chain-pr`）に置いた構成で成立した。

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
- **環境**: Docker 29.1.3、`rp_filter=2`、`br_netfilter` 未読み込み、ホストの上流 DNS は LAN 内（192.168.3.251）。
- **bridge の指定による規則の違い**: 通常の bridge は `DOCKER ! -i br -o br -j DROP`、`nat-unprotected` は同じ条件で `ACCEPT`。どちらも送信元が自分の網の通信は MASQUERADE する。
- **共有 bridge の中継**（トンネル役は、中継コンテナにだけ足した 2 つ目の網）:
  - 内側が前の段を経由して出られる。
  - 中継の規則で送信元を次の段に限ると、他のコンテナは中継を使えない。
  - 中継のトンネルがなく規則がある場合は、出ない。
  - 中継の規則がない場合と、内側の既定経路がホスト向きに戻った場合は、保護規則なしでは外へ出る。
  - ホストで「内側の段のアドレスから bridge の外への転送を破棄」すると、上の 2 つは出ず、正しい中継は通る。
- **ホスト経路表で 2 つの bridge をつなぐ方式**（以前の案）も VPN なしでは成立した。利用者の決定の変更により不採用。
- 出口コンテナが LAN の通信をホストへ送り返した場合は、送信元がホストのアドレスになるため破棄される。
- LAN 役の名前空間から `nat-unprotected` の bridge への転送も通る。
- 作ったコンテナ、ネットワーク、規則は削除した。インストールはしていない。
- **未確認**: 保護規則を入れた VPN ありの構成。

### 実験に残るネットワーク構成（2026-12-13、読み取りのみ）
- 停止中の検証コンテナは、`chain-b` に `vh-ag3` と `vh-pr2`、`chain-d` に `vh-pr2` と `vh-pr1` がつながっている。中段の `vh-pr2` は 2 つの網を持つ。
- section 17 にはネットワーク構成の記録がない。このため、3 段以上（section 17）が共有 bridge で成立したかは、記録からは確定できない。2 段は共有 bridge で成立した記録がある（section 15・16）。
- 設計は利用者の決定（共有 bridge）に従い、3 段の確認を Phase 0 に置いた。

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
| 共有 bridge 1 つ、コンテナ内の既定経路を前の段へ | 全段が同じ網 | VPN ありの 2 段で成立。コンテナのインターフェースは 1 つ | 段どうしが届く。再起動時の漏れ止めがホスト側に要る | 採用（利用者の決定） |
| 段ごとの bridge をホストの経路表でつなぐ | コンテナは自分の bridge だけ | 段どうしが分かれる | VPN ありで未検証 | 不採用 |
| 段ごとの bridge で、隣の段の網にも接続する | 中段はインターフェースが 2 つ | 段どうしが分かれる。検証コンテナに同様の構成が残る | ネットワークの接続操作が要る | 不採用 |

## Design Decisions

### Decision: 共有 bridge と、コンテナ内の既定経路
- 利用者の決定 1。経路の向きは実験と同じく、内側の段の既定経路を前の段へ向けてから接続する。

### Decision: 漏れ止めをホストの専用の表に置く
- **Context**: コンテナは再起動すると、既定経路がホスト向きに戻り、規則が消える。
- **Alternatives**: コンテナの起動処理で規則を入れる。コンテナ内の出力を次の宛先で制限する。
- **Selected**: ホストで、内側の段のアドレスから共有 bridge の外への転送を破棄する。
- **Rationale**: コンテナの状態、起動の順序、ベンダー CLI が足す経路に依存しない。proxy の再起動でも消えないように、表を分ける。

### Decision: 中継する送信元を次の段に限る
- 共有 bridge では経路外のコンテナも届くため、各段は次の段（出口はホスト）のアドレスだけを中継する。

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
- **Build vs. Adopt**: 外部からの転送許可は Docker の `nat-unprotected`、経路の選択は Linux の `ip rule`、MTU 測定は `iputils` の ping と既存の `findPathMtu` を使う。新しい npm 依存はない。
- **Simplification**: 経路の ID、`docker network connect`、段ごとの bridge、提供元指定 `"any"`、出口専用の nftables の表、API への住所の受け渡し、起動時の拒否規則をなくした。

## Risks & Mitigations
- 共有 bridge の 3 段以上と、保護規則を入れた VPN ありの構成が未確認 — 製品コードの前に手作業で確認する。
- 共有 bridge では、侵害された段コンテナが他の段の通信を横取りできる — 残る点として design.md に記す。
- `nat-unprotected` でコンテナが外から届く — ホストの規則で LAN 以外からの転送を拒否する。
- Compose の起動数 0 でのイメージ作成と取得が未確認 — Phase 0 で確認する。
- E2E のモックは、ホストのネットワークを前提にしている — 段コンテナ内にトンネル役のインターフェースを作る形に直す。

## References
- `.kiro/discovery/multihop-redesign-decisions.md` — 利用者の決定
- `.kiro/discovery/multihop-chain-input.md` — 検証の記録（section 9〜17）
