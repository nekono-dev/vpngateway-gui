# Design Document

## Overview

LAN の機器の通信を、1 つ以上の入口を経由してから出口の接続先へ送る仕組みを作る。経路上の 1 本の接続を「段」と呼び、段ごとに専用のコンテナ（**段コンテナ**）を 1 つ持つ。全段のコンテナは、1 つの共有の仮想ネットワークに置く。出口も段コンテナであり、段数 1（出口だけ）は段数 n の特別な場合として同じ仕組みで動く。これに伴い、ベンダーごとに 1 つだった今の VPN コンテナ（`runner-<ベンダーID>`）は廃止する。

今の画面は、出口の段コンテナを操作する。入口のある経路は、この spec では API だけで操作する（画面は `multihop-ui`）。

用語:
- **bridge**: Docker がホスト内に作る仮想のネットワーク機器。全段で 1 つを共有する（**共有 bridge**）。
- **経路表の使い分け**: Linux の `ip rule` で、送信元などの条件に応じて参照する経路表を変える仕組み。ホストが通常使う経路表を「main 表」と呼ぶ。
- **NAT**: 中継する通信の送信元アドレスを、中継役のアドレスに書き換える処理。
- **nftables**: Linux の通信規則の仕組み。
- **Kill Switch**: VPN が切れているときに通信を止める仕組み。
- **MTU**: 一度に送れる通信の最大サイズ。**MSS 調整**は、TCP の 1 回分の大きさを MTU に合わせて書き換える処理。
- **UDS**: 同じホスト内のプロセス同士が使う通信口のファイル。
- **多段の要求**: 利用者が段数 2 以上で要求した経路。段を外して残りが 1 段になっても、多段の要求として扱う（**暫定**）。
- **暫定**: 利用者の判断を待っている既定の扱い。末尾の Open Questions にまとめる。

### Goals
- 段数 n の経路を、API、proxy、ホストの常駐処理、段コンテナまで通して接続・切断できる
- 段数 1 の接続が、今の画面の操作（ログイン、接続先の一覧、接続、切断）で今と同じ結果になる
- 段が切れたときに LAN の通信が漏れない
- API、proxy、ホストの再起動の後に、経路の状態を正しく引き継ぐ

### Non-Goals
- 経路を組む画面（`multihop-ui`）
- 同時接続数の上限の設定と検出
- ProtonVPN の Secure Core
- 3 段以上での長い転送の安定性の保証
- 明示的プロキシ（LAN の機器がプロキシ設定をして使う機能）の多段対応。起動しないままにする

## Boundary Commitments

### This Spec Owns
- 経路の指定、段の接続先の決定、経路の接続・切断・張り直し・状態の保存と監視
- 段ごとのデバイス（1 回のログインに対応する、固定した MAC アドレスと保存領域の組）の登録、準備、ログイン、削除
- 段コンテナと共有 bridge の作成・削除（ホストの常駐処理）
- LAN の通信と DNS 中継を経路へ送るホスト側の規則、内側の段が直接外へ出ないホスト側の保護規則、段コンテナ内の既定の経路と中継規則、MTU の設定
- 今の接続系 API（`/v1/connection`・`/v1/session`・接続先の一覧・提供元の切替）の接続先を、出口の段コンテナへ付け替えること
- 上記に伴う Compose、ホスト準備（`host-preparation.sh`）、ゲートウェイの検証機能、試験用モックの変更

### Out of Boundary
- 画面の追加と変更（`multihop-ui`）
- 接続先の一覧・都市・距離の並び順の仕様（`location-city-selection`・`location-distance-sort`）
- 試験基盤そのものの拡充（`e2e-tests`）。この spec は、今の試験を壊さないためのモックの作り直しまで
- TCP のトンネルを重ねることによる長い転送の途中終了の対策

### Allowed Dependencies
- Docker 28 以上（bridge の `nat-unprotected` 指定を使う）、Linux の経路表の使い分けと nftables
- 既存の proxy と API の間の通信、proxy と段コンテナの UDS、依頼ファイルをホストの常駐処理が実行する方式
- ベンダーの公式 CLI と `vendors/<ID>/profile.json` の宣言。本体にベンダー名の分岐を書かない
- ホストの `jq`（常駐処理が使う。ホスト準備の必須コマンドに加える）

### Revalidation Triggers
- `ChainStatus`、`PUT /net/chain`、常駐処理への依頼ファイルの形式の変更
- `profile.json` の `slotRuntime`・`hopSelection` の形式の変更
- 共有 bridge の名前、アドレスの割り当て方、保存領域の名前の変更
- Docker の版が変わり、bridge への転送の扱いが変わること
- ホスト準備の必須条件の追加

## Architecture

### Existing Architecture Analysis
コードを読んで確認した今の実装の欠陥と、直し方（実機では未確認）。

| 欠陥 | この設計での直し方 |
|---|---|
| ホストの転送規則が追記され続け、遮断と通過が切り替わらない | 出口専用の表を廃止し、置き換え方式の既存の表（`inet vpngwgui`）だけを使う |
| ホスト自身の既定の経路を置き換える | 経路表の使い分けで、LAN と DNS 中継の通信だけを出口へ送る |
| 出口の NAT と Kill Switch を適用する呼び出しがない | 全段に同じ中継規則を proxy が適用する |
| MTU の測定が、proxy にない `docker` を使う | 段コンテナの中で測る |
| 段コンテナに制御 UDS と保存領域が足りない | ベンダーの宣言から常駐処理が組み立てる |
| 依頼の置き場に API のユーザーが書けない | 常駐処理が起動時に所有者を整える |
| ログインの確認がコンテナ作成より前にあり、ログイン API がない | 準備、ログイン、接続の順にする |
| デバイスの識別子に提供元がない | 識別子の元に提供元を含める |
| 経路の ID が規則側の長さ制限を超える | 経路の ID を使わない |
| 接続中の接続要求を扱わない | 張り直しとして扱う |
| 監視の定期実行と、API 再起動後の引き継ぎがない | 経路を保存し、一定間隔で照合する |
| 段の住所やインターフェース名の計算値が実物と一致しない | 計算をやめ、実物を読み取る |
| 今の規則は「VPN のインターフェースから入る新しい転送」をすべて破棄し、そこへ出る通信をすべて NAT する。出口を bridge にすると、段コンテナ自身の通信が止まる | 共有 bridge 用の形にし、LAN との間の通信だけを対象にする |

### Architecture Pattern & Boundary Map

全段のコンテナを 1 つの共有 bridge に置き、**各段の既定の経路を、コンテナ内で前の段（1 つ外側）へ向ける**。これは、AdGuard VPN と ProtonVPN の 2 段接続が VPN ありで成立した構成である（discovery の section 15・16）。コンテナのインターフェースは `eth0` の 1 つなので、ログインしたときと同じネットワーク構成になる。

```mermaid
graph LR
    LAN[LAN device] --> Host[Host]
    Host --> Exit[Exit stage]
    Exit --> Mid[Middle stage]
    Mid --> Outer[Outer stage]
    Outer --> HostWan[Host]
    HostWan --> WAN[Internet]
```

通信の流れ（段の位置は、外側を 1、出口を n と数える）:
1. LAN の通信は、ホストが出口の段コンテナへ送る。このときホストは送信元を共有 bridge 側の自分のアドレスに書き換える（コンテナに LAN への戻り経路が要らない）。
2. 段 k は通信を自分のトンネルへ中継する。
3. 段 k（k ≥ 2）のトンネルの暗号化された通信は、コンテナ内の既定の経路に従い、段 k−1 のコンテナへ直接届く。段 k−1 はそれを自分のトンネルへ中継する。
4. 段 1 の暗号化された通信は、共有 bridge のホスト側アドレスを通って、ホストの経路で外へ出る。

#### VPN が未接続のときに漏れないこと
「漏れる」は、通る予定の段を飛ばして外へ出ることを指す。コンテナは再起動すると、既定の経路がホスト向きに戻り、中の規則も消える。このため、ホスト側にも保護を置く。

| 状況 | 止める仕組み |
|---|---|
| 出口のトンネルがない | 出口の段の規則が、トンネル以外への転送を拒否する |
| 出口コンテナが再起動した直後 | LAN の通信は送信元がホスト自身のアドレスになっているため、送り返されるとホストが破棄する |
| 中継の段のトンネルがない | 中継の段の規則が転送を拒否し、内側の段のトンネルは切れる |
| 中継の段が再起動して規則がない、または内側の段の経路がホスト向きに戻った | ホストの保護規則「段 2 以降のアドレスから、共有 bridge の外への転送を破棄する」 |
| 段数 1 で Kill Switch が切 | 仕様として通す（4.7） |

経路に入っていない段（ログインや一覧取得に使う）は、ホストの経路で直接出る。LAN の通信はここを通らない。

#### 段どうしが届くこと
共有 bridge では、経路に入っていない段を含め、全段のコンテナが互いに届く。
- 各段は、**次の段（1 つ内側）のアドレスから届いた通信だけ**をトンネルへ中継する。出口の段は、ホスト側アドレスからの通信だけを中継する。他のコンテナはトンネルを使えない。
- 段コンテナは TCP の待ち受けを持たない。
- 残る点は Security Considerations に記す。

持ち主の分担と、使ってよい向き:

| 役割 | 持ち主 |
|---|---|
| どの段を、どの接続先へ、どの順で張るか | API |
| ベンダー CLI の実行（接続、状態、ログイン） | API が proxy 経由で段コンテナへ依頼する |
| 通信規則（ホストと段コンテナ）、経路表、MTU | proxy。API は経路の内容だけを渡す |
| コンテナと bridge の作成・削除 | ホストの常駐処理 |

API の中では「型と宣言 → 保存 → 経路サービス → API ルート」の順で、右側が左側を使ってよい（逆は禁止）。proxy と API は互いのコードを使わず、API は proxy の HTTP（UDS）だけを呼ぶ。段コンテナと常駐処理は、渡された値だけで動く。

### Technology Stack

| Layer | Choice | Role | Notes |
|---|---|---|---|
| API / proxy | 既存の TypeScript・Fastify・Node | 経路の管理と規則の生成 | 新しい npm 依存はない |
| ネットワーク | 共有の Docker bridge 1 つ（`gateway_mode_ipv4=nat-unprotected`） | 段の接続 | 通常の bridge は、外からの新しい接続を破棄するため、LAN と出口の段の間の転送ができない |
| 規則 | nftables と `ip rule` | 転送、NAT、経路の選択 | ホストの表は毎回まとめて置き換える |
| ホスト | `sh`・`jq`・systemd | 段コンテナの作成と削除 | 再起動依頼と同じ方式 |
| 段コンテナ | 既存のランナーイメージと `ping` の追加 | MTU の測定 | Ubuntu は `iputils-ping`、Alpine は `iputils` |

## File Structure Plan

### New Files
```
api/src/multihop/
  route-controller.ts      # 経路の確立・張り直し・切断を外側の段から順に実行する
  route-store.ts           # 経路の指定・計画・意図の保存
  device-service.ts        # デバイスの準備・ログイン確認・削除、候補の取得
api/src/session/
  session-service.ts       # ログイン・ログアウトを、対象のデバイスを引数にして実行する
api/src/routes/
  connection-chain-devices.ts  # デバイスの準備・ログイン・削除の API
proxy/src/network/
  chain-gateway.ts         # PUT /net/chain の内容に実物を合わせる
  chain-rules.ts           # 段コンテナの経路と規則、ホストの経路表と保護規則の内容を作る
proxy/src/exec/
  stage-endpoints.ts       # 段コンテナの状態・MTU・一覧キャッシュ読み取り
```

### 多段の既存モジュールの扱い

| モジュール | 扱い | 内容 |
|---|---|---|
| `api/src/multihop/hop-selector.ts` | 修正 | `"any"` の扱いを削除。候補に接続名の項目を足す |
| `api/src/multihop/login-check.ts`・`result.ts` | 維持 | — |
| `api/src/multihop/chain-spec.ts` | 修正 | 段の並びを入口から出口の順にする。段数の上限 64 と `"any"` を外す。出口の提供元と接続先を省略可にする。`hopId` の文字を限定する |
| `api/src/multihop/chain-planner.ts` | 修正 | ログイン確認、住所の割り当て、`"any"` を外す。候補を段ごとに受け取る |
| `api/src/multihop/device-registry.ts` | 修正 | 記録を識別の項目だけにする（イメージや保存領域は宣言で決まる） |
| `api/src/multihop/slot-request.ts` | 修正 | 依頼を「作成と確認」と「削除」の 2 種にする |
| `api/src/multihop/connection-monitor.ts` | 修正 | 定期照合と、連続失敗の判定を足す |
| `api/src/multihop/chain-service.ts` | 修正 | 接続状態の唯一の持ち主にする。今の接続系 API もここを通す |
| `api/src/multihop/chain-wiring.ts`（未コミット） | 修正 | 仮実装を外して実物を結線する。`chain-runtime.ts` は取り込んで削除 |
| `api/src/multihop/chain-orchestrator.ts` | 置き換え | `route-controller.ts` へ。切断の扱いの試験は流用する |
| `api/src/multihop/chain-state-store.ts` | 置き換え | `route-store.ts` へ |
| `api/src/multihop/chain-network.ts` | 削除 | 住所は実物の bridge から読む |
| `api/src/routes/connection-chain.ts`・`schemas/connection-chain.ts`・`app.ts`（未コミットの変更あり） | 修正 | 下記の API 契約に合わせる |
| `proxy/src/network/multihop-rules.ts` | 置き換え | `chain-rules.ts` へ |
| `proxy/src/network/exit-runner-state.ts` | 削除 | — |
| `proxy/src/network/path-mtu.ts` | 修正 | 二分探索の `findPathMtu` は維持。`docker exec` を段コンテナの呼び出しにする |
| `proxy/src/exec/stage-rules.ts` | 修正 | 受け付ける規則の形を新しい規則に合わせる。コンテナ内の経路操作は、既定の経路の置き換えだけにする |
| `e2e/multihop-lab/*` | 置き換え | 新しい規則の確認にする |

### Other Modified Files
- API の接続系: `connection-state/apply-connection.ts`（対象のデバイスを引数にする）、`connection-state/restore-connection.ts`（削除して経路サービスの復元にする）、`providers/provider-switcher.ts`、`routes/connection.ts`・`session.ts`・`connection-cities.ts`・`providers.ts`、`locations/location-fetcher.ts`、`session/session-probe.ts`（デバイスごとのキャッシュ）、`proxy-client/proxy-client.ts`、`profile/profile.schema.ts`（`slotRuntime` を定義し、`gatewayNetwork` を削除）。API の型定義が変わるため、web の生成クライアントを再生成する
- proxy: `server.ts`（ホストの既定経路の置き換えと、ホストのトンネル監視を削除）、`gateway-channel/gateway-routes.ts`、`network/gateway-controller.ts`（出口専用の表を削除し、出口を経路から受け取る）、`network/ruleset.ts`（出口が共有 bridge のときの形を足す）、`verification/rule-audit.ts`（同じ形に合わせる）、`network/tunnel-interface.ts`（判定を段コンテナ内へ移す）、`dns-relay/upstream.ts`・`relay.ts`（送信元アドレスの指定）、`runner.ts`、`verification/gateway-checks.ts`・`egress-probe.ts`（送信元アドレスを指定して出口を確認する）
- ベンダー: `vendors/*/profile.json`（`slotRuntime`）、`vendors/*/compose.yml`（ランナーは起動数 0 にしてイメージの作成定義だけを残し、専用ネットワークと固定 MAC を削除。保存領域の宣言は残す）、`vendors/*/Dockerfile`（`ping`）
- ホスト: `compose/host-preparation/slot-worker.sh`（作り直し）、`common.sh`（`jq`）、`status.sh`・`remove.sh`（段コンテナと bridge の表示と削除）
- 検査と試験: `scripts/test-compose-contract.sh`、`e2e/hosted`（モックのイメージを段コンテナとして使う）、`README.md`

## System Flows

### 経路の接続
```mermaid
sequenceDiagram
    participant A as API
    participant W as Host worker
    participant P as Proxy
    participant S as Stage container
    A->>P: PUT net chain with no stages
    A->>W: ensure container for each device
    A->>S: check login
    A->>S: list candidates and resolve locations
    A->>A: save plan
    loop outer to exit
        A->>P: PUT net chain with stages so far
        P->>P: apply host guard
        P->>S: set default route and rules
        A->>S: connect command
    end
    A->>P: PUT net chain with traffic open
    P->>S: apply relay rules on all stages
    P->>S: measure and set MTU on exit
    P->>P: route LAN and DNS to exit
```

- ログイン確認と候補の決定は、対象の段が経路に入っていない状態で行う。このとき段コンテナはホストの経路で直接出るため、ping の値は VPN を通さない値になる。
- 接続コマンドは、その段の既定の経路と保護規則ができてから実行する。
- 途中で失敗したら、張った段を内側から切断し、失敗した段の位置と理由を返す。

### 通信の扱い

| 状況 | 保存する意図 | LAN の通信（`traffic`） |
|---|---|---|
| 未接続、利用者が切断 | disconnected | 全体の Kill Switch の設定に従う（`off`） |
| 全段が接続 | connected | 経路へ送る（`open`） |
| 最初の接続の途中 | disconnected | `off` |
| 多段の要求の張り直し中、段の切断後（4.1、4.4、4.8） | connected または blocked | 遮断（`blocked`） |
| 段数 1 の要求の張り直し中、切断後（4.7） | connected または blocked | `off` |

張り直し中は、前と後のどちらかが多段の要求なら `blocked` にする。

### 段の切断と張り直し
「位置 p から出口まで張り直す」処理を 1 つ作り、次の場面で使う。p より外側の段は接続を保つ。通信の扱いは上の表に従う。

| きっかけ | 処理 |
|---|---|
| 出口の切断（4.4、4.7） | 状態を切断にする |
| `blockAll` の入口の切断（4.1） | 状態を切断にする |
| `dropHop` の入口の切断（4.2） | その段を指定と計画から外し、位置 p から同じ接続先で張り直す。張り直せなければ状態を切断にする（4.5） |
| 段の選び方の変更（2.7） | 変わる段の接続先だけを決め直し、位置 p から張り直す |
| 今の画面で出口の接続先を変更（10.2） | 入口を保ち、位置 n だけを張り直す |
| 接続中の新しい経路の要求 | 位置 1 から張り直す |

切断後の自動の再接続はしない（今の挙動と同じ）。切断後は、利用者の接続か切断の操作を待つ。

## Requirements Traceability

| Requirement | Summary | Components | Interfaces | Flows |
|---|---|---|---|---|
| 1.1 | n−1 段の入口を経由 | RouteController, ChainGateway | POST chain, PUT net chain | 経路の接続 |
| 1.2 | 段数の上限なし | chain-spec, DeviceRegistry, SlotWorker | 依頼ファイル | — |
| 1.3 | 段数 1 は今と同じ結果 | ChainService | `/v1/connection` | 経路の接続 |
| 1.4 | 失敗の位置と理由 | RouteController | ChainError | 経路の接続 |
| 1.5 | 段の並びの保持 | RouteStore | ChainStatus | — |
| 2.1 | ランダム | HopSelector, DeviceService | ChainSpec | 経路の接続 |
| 2.2 | プロバイダ選択 | HopSelector, DeviceService, StageEndpoints | `hopSelection` 宣言 | 経路の接続 |
| 2.3 | 既定は出口と同じ提供元 | chain-spec, HopSelector | ChainSpec | — |
| 2.4 | 手動 | HopSelector | ChainSpec | — |
| 2.5 | 自動の選択は読み取り専用 | ChainService | PATCH hops | — |
| 2.6 | 候補なしは開始しない | ChainPlanner | ChainError | 経路の接続 |
| 2.7 | 選び方の変更で決め直す | ChainService, RouteController | PATCH hops | 張り直し |
| 3.1 | 段ごとに違う提供元 | DeviceRegistry, RouteController | ChainSpec | 経路の接続 |
| 3.2 | 同じ提供元も同じ扱い | DeviceRegistry, RouteController | ChainSpec | 経路の接続 |
| 3.3 | プランで使えない組み合わせ | ChainPlanner, DeviceService | ChainError | 経路の接続 |
| 4.1 | 多段は既定で必ず遮断 | RouteController, ChainGateway, HostRules | `traffic: blocked` | 張り直し |
| 4.2 | 段を外して継続 | RouteController | `onFailure` | 張り直し |
| 4.3 | 段ごとに指定 | chain-spec | ChainSpec | — |
| 4.4 | 多段の出口の切断は遮断 | RouteController | ChainStatus | 張り直し |
| 4.5 | 成立しなければ遮断 | RouteController | ChainStatus | 張り直し |
| 4.6 | 位置と動作を返す | RouteStore | `ChainStatus.lastDrop` | — |
| 4.7 | 段数 1 の切断は設定に従う | RouteController, GatewayController | `traffic: off` | 張り直し |
| 4.8 | 多段の張り直し中は遮断 | RouteController, ChainGateway | `traffic: blocked` | 張り直し |
| 5.1 | 段の接続先と状態 | ChainService | GET chain | — |
| 5.2 | 変化した位置と状態 | ConnectionMonitor, RouteStore | ChainStatus | 張り直し |
| 5.3 | 段数 1 は今と同じ内容 | ChainService | `/v1/connection` | — |
| 6.1 | 全段を経由 | HostRules, StageRules | PUT net chain | 経路の接続 |
| 6.2 | 最大サイズの設定 | ChainGateway, PathMtu | stage mtu | 経路の接続 |
| 6.3 | 上限以下は止めない | PathMtu, StageRules | MSS 調整 | — |
| 6.4 | 段追加で設定し直し | ChainGateway | 張り直しのたびに測る | 張り直し |
| 7.1 | 再作成でもログイン維持 | DeviceRegistry, SlotWorker | 固定 MAC と保存領域 | — |
| 7.2 | 失われたら再ログインを返す | DeviceService | `relogin-required` | 経路の接続 |
| 8.1 | 段の準備 | DeviceService, DeviceRegistry, SlotWorker | POST devices | — |
| 8.2 | 段ごとのログイン操作 | DeviceService, session-service | devices session | — |
| 8.3 | 準備、ログイン、接続の順 | DeviceService, RouteController | devices, POST chain | 経路の接続 |
| 8.4 | 未準備・未ログインは開始しない | DeviceService | ChainError | 経路の接続 |
| 9.1 | 計画の保存 | RouteStore | `route.json` | 経路の接続 |
| 9.2 | 接続を保って引き継ぐ | ChainService, ConnectionMonitor | PUT net chain | 引き継ぎ |
| 9.3 | 保存した接続先で張り直す | ChainService, RouteController | PUT net chain | 引き継ぎ |
| 9.4 | 失敗時の扱い | ChainService | `traffic` | 引き継ぎ |
| 9.5 | 遮断の引き継ぎ | ChainService, RouteStore | `traffic: blocked` | 引き継ぎ |
| 10.1 | 今の操作は出口の段へ | ChainService, session-service | 今の接続系 API | — |
| 10.2 | 入口を保って出口を変更 | ChainService, RouteController | `PUT /v1/connection` | 張り直し |
| 10.3 | 切断は経路全体 | ChainService | `PUT /v1/connection` | — |

## Components and Interfaces

| Component | ファイル | Intent | Requirements | Contracts |
|---|---|---|---|---|
| ChainService | `chain-service.ts` | 経路と接続状態の唯一の窓口。操作を 1 本ずつ実行する | 1.3, 2.5, 2.7, 5 | Service, API |
| RouteController | `route-controller.ts` | 確立、張り直し、切断 | 1.1, 1.4, 4 | Service |
| ConnectionMonitor | `connection-monitor.ts` | 定期照合と切断の検知 | 4, 5.2 | Service |
| ChainPlanner・HopSelector | `chain-planner.ts`・`hop-selector.ts` | 指定と候補から計画を作る。副作用なし | 2, 3.3 | Service |
| RouteStore | `route-store.ts` | 指定・計画・意図の保存 | 1.5, 4.6 | State |
| DeviceRegistry・DeviceService | `device-registry.ts`・`device-service.ts` | デバイスの登録、準備、ログイン、候補取得 | 3, 7 | Service, API, State |
| ChainGateway・PathMtu | `chain-gateway.ts`・`path-mtu.ts` | 経路の内容を規則と MTU に反映する | 4.1, 6 | API |
| HostRules・StageRules | `chain-rules.ts` | 経路表、保護規則、中継規則の内容 | 4.1, 6.1, 6.3 | Service |
| StageEndpoints | `stage-endpoints.ts`・`stage-rules.ts` | 段コンテナ内の規則適用、状態、MTU、一覧読み取り | 2.2, 6.2 | API |
| SlotWorker | `slot-worker.sh` | 段コンテナと bridge の作成・削除 | 1.2, 7.1 | Batch |

### API

#### ChainService
- 経路の操作（接続、切断、変更、切断の検知、照合）は 1 つの順番待ちで直列に実行する。提供元の切替も同じ順番待ちを使う。
- 出口の接続は、既存の `applyConnectionChange` に対象デバイスを渡して実行し、都市指定、サーバ指定、お気に入り、自動接続（接続先なし）の挙動を保つ。入口の接続は、候補の接続名で接続コマンドを直接実行する。

| Method | Endpoint | 内容 | Errors |
|---|---|---|---|
| GET | `/v1/connection/chain` | `ChainStatus` | 502 |
| POST | `/v1/connection/chain` | `ChainSpec` で接続または張り直し | 400, 409, 422, 502 |
| DELETE | `/v1/connection/chain` | 全段を切断 | 502 |
| PATCH | `/v1/connection/chain/hops/:position` | 入口 1 段の指定を置き換える。接続中なら張り直す | 404, 409, 422, 502 |
| POST | `/v1/connection/chain/devices` | 入口のデバイス（`hopId` と提供元）を準備する。同じ指定なら同じ結果 | 400, 502 |
| GET | `/v1/connection/chain/devices` | 出口を含むデバイスの一覧 | 502 |
| GET・POST・DELETE | `/v1/connection/chain/devices/:deviceId/session` | `/v1/session` と同じ形式のログイン操作 | `/v1/session` と同じ、404 |
| DELETE | `/v1/connection/chain/devices/:deviceId` | ログアウトして入口のデバイスを削除。使用中と出口は 409 | 404, 409, 502 |

```typescript
type ChainSpec = {
  exit: { provider?: string; locationId?: string };  // 省略時は選択中の提供元。接続先なしは自動接続
  hops: HopSpec[];                                    // 入口から出口の順。出口は含まない
};
type HopSpec = { hopId: string; provider: string; onFailure: "blockAll" | "dropHop" } &
  ({ selection: "random" | "provider" } | { selection: "manual"; manualLocationId: string });

type ChainStatus = {
  state: "connected" | "disconnected" | "unknown";
  traffic: "open" | "blocked" | "direct";
  hops: Array<{
    position: number; hopId: string; deviceId: string; provider: string;  // 出口は最後で hopId は "exit"
    selection: "random" | "provider" | "manual"; onFailure: "blockAll" | "dropHop";
    locationId?: string; country?: string;
    state: "connected" | "disconnected" | "unknown";
  }>;
  lastDrop?: { position: number; hopId: string; action: "blocked" | "continued"; at: string };
  mtu?: number;
};

type ChainError = {
  error: "no-candidate" | "plan-unavailable" | "relogin-required" | "connect-failed"
       | "device-unavailable" | "apply-failed" | "hop-read-only";
  position?: number;   // ChainStatus と同じ数え方
  message?: string;    // ベンダー CLI の出力は秘密を伏せて入れる
};
```

`provider` は `"exit"`（出口と同じ、既定）かベンダー ID。今のコードにある `"any"`（全提供元から選ぶ）は削除する。

今の接続系 API との対応:

| 今の操作 | 新しい実体 |
|---|---|
| `PUT /v1/connection` 接続 | 多段の要求が接続中なら、入口を保って出口を張り直す。切断後に遮断中の場合も同じ（**暫定**、Q2）。それ以外は段数 1 の経路の接続 |
| `PUT /v1/connection` 切断 | 経路全体の切断 |
| `GET /v1/connection` | 出口の段の状態（形式は変えない） |
| `/v1/session`、接続先と都市の一覧 | 選択中の提供元の出口デバイス |
| 提供元の一覧の利用可否 | 出口デバイスの UDS の応答 |
| 提供元の切替 | 段数 1 なら切断して切替。入口のある経路が接続中なら拒否（今のまま、**暫定**、Q3） |

#### RouteController と ConnectionMonitor
- 接続コマンドの前に、`PUT /net/chain` の成功でその段の経路表ができたことを確かめる。
- 監視は 10 秒間隔。全段の `status` を並行に実行し、今の内容の `PUT /net/chain` を送って規則のずれを直す。
- 「接続していない」という応答は 1 回で切断とする。コマンドの失敗や時間切れは、2 回続いたら切断とする。
- 漏れは段コンテナの規則とホストの保護規則がその場で止める。監視の役目は、状態の更新と、`dropHop` の張り直しや `off` への切り替えである。

#### 再起動後の引き継ぎ
API は起動時に、選択できる全提供元の出口デバイスを準備し、保存した意図に従う。

| 保存した意図 | 段の状態 | 処理 |
|---|---|---|
| connected | 全段接続 | そのまま引き継ぐ |
| connected | 一部でも未接続（ホスト再起動など） | 保存した計画の接続先で張り直す。失敗したら状態を切断にし、意図を blocked にする |
| blocked | — | 保存した扱い（多段は遮断、段数 1 は `off`）を送り直す。再接続しない |
| disconnected | — | 何もしない |

#### DeviceRegistry と DeviceService
- デバイスは、出口が提供元ごとに 1 つ、入口が `hopId` と提供元の組ごとに 1 つ。準備していない、またはログインしていない段を含む接続は始めない（8.4）。
- `deviceId` は、`exit:<提供元>` または `hop:<提供元>:<hopId>` のハッシュ値の先頭 11 桁（16 進）。MAC アドレスも同じ元から作り、以後変えない。段の位置が変わってもログインは保たれる（7.1）。
- 接続の前に、各段で `account` コマンドによりログインとプランを確かめる。未ログインは `relogin-required`。接続先の指定を制限するプランは、入口では `plan-unavailable`、出口では今と同じく自動接続を使う。
- 候補は、その段のデバイス自身で取得する（一覧コマンド、または段コンテナのキャッシュファイル）。他の段や出口のログインに依存しない。

### proxy

#### ChainGateway（`PUT /net/chain`）
送られた内容に実物を合わせる 1 本の API。何度呼んでも同じ結果で、差分だけを書き換える。

```typescript
type StageRef = { deviceId: string; provider: string };
type ChainApplyRequest = {
  stages: StageRef[];   // 経路の段。入口から出口の順
  idle: StageRef[];     // 経路に入っていない登録済みデバイス
  traffic: "open" | "blocked" | "off";
};
type ChainApplyResponse = {
  stages: Array<{ deviceId: string; address: string; tunnelInterface: string | null }>;
  traffic: "open" | "blocked" | "off";
  mtu?: number;
};
```
- 事前条件: 共有 bridge `vgw-chain` がホストにあり、各段コンテナが応答する。`open` は全段にトンネルがある。
- 事後条件: `idle` の段は、既定の経路がホスト向きで、転送を全部拒否する。失敗したら `blocked` にして 409 を返す。
- 適用の順: ホストの保護規則、段コンテナの経路と規則、MTU、LAN の経路。外すときは LAN の経路を先に外す。
- proxy は共有 bridge のホスト側アドレスをホストから、各段のアドレスを段コンテナの `/stage/status` から読む。API は住所を渡さない。

#### HostRules

| 対象 | 内容 |
|---|---|
| 保護規則 | 専用の表 `inet vpngwgui_chain`。`vgw-chain` から入り、送信元が経路の段 2 以降のアドレスで、`vgw-chain` 以外へ出る転送を破棄する。proxy が起動時に消さない |
| LAN（`open`） | `LAN_IFACE` から入る通信は、main 表の既定以外の経路、次に出口の表（出口コンテナ、予備に到達不可） |
| DNS 中継（`open`） | 問い合わせの送信元を共有 bridge のホスト側アドレスにし、そのアドレスは出口の表を使う。LAN 内の上流 DNS へは main 表の経路で直接届く |
| DNS 中継（`blocked`） | 上流へ問い合わせず、失敗を返す |
| `off` | LAN と DNS 中継の経路表の規則を消す |
| nftables | 既存の `inet vpngwgui` を使う。`open` は出口を `vgw-chain` にする。`blocked` は Kill Switch を強制する。`off` は設定に従う |
| 外からの保護 | LAN と `vgw-chain` 以外から `vgw-chain` への新しい転送を拒否する |

`inet vpngwgui` は、出口が `vgw-chain` のときは次の形にする（今の形のままでは、段コンテナどうしと段 1 の通信まで止まるか、送信元が書き換わる）。
- NAT は「LAN から `vgw-chain` へ」の通信だけ。
- 許可は「LAN から `vgw-chain` へ」と、その戻りの確立済み通信。
- 「`vgw-chain` から入る転送をすべて破棄」の行は置かない。VPN 側からの新しい接続は、出口の段の規則が拒否する。

その他:
- 除外ドメインを VPN の外へ出す既存の経路（通信に目印を付けて別の表を使う）は、先に評価されるため今のまま働く。
- ホストの既定経路は変えない。
- proxy の再起動では経路表の規則と保護規則を消さない。

#### StageRules
既定の経路と、nftables の表（削除と作成をまとめた 1 回の適用）を置き換える。

| 段 | 既定の経路 | トンネルへ中継する送信元 |
|---|---|---|
| 段 1 | 共有 bridge のホスト側アドレス | 段 2（段数 1 なら出口なので下の行） |
| 段 k（2 ≤ k < n） | 段 k−1 のアドレス | 段 k+1 |
| 出口（段 n） | n ≥ 2 なら段 n−1、n = 1 ならホスト側アドレス | 共有 bridge のホスト側アドレス |
| 経路外（`idle`） | ホスト側アドレス | なし |

- 転送の既定は拒否。
- トンネルがあるときだけ、上の表の送信元から `eth0` に入りトンネルへ出る転送を許可し、戻りは確立済みの通信だけを許可し、トンネルへ出る通信を NAT し、TCP の MSS を調整する。

#### PathMtu
`open` にするとき、出口のトンネルを 1500 にしてから、出口の段コンテナから固定の宛先へ分割禁止の ping を送り、通る最大の大きさを二分探索して設定する。測定できないときは 1280 にして警告を記録する。張り直しのたびに測り直す。

### 段コンテナと常駐処理

#### StageEndpoints（UDS `runner-<提供元>-<deviceId>.sock`）

| Method | Endpoint | 内容 |
|---|---|---|
| GET・POST | `/health`・`/exec` | 既存のまま |
| GET | `/stage/status` | `eth0` のアドレス、トンネルのインターフェース名（なければ null）、既定の経路、規則の有無 |
| POST | `/stage-rules` | 既定の経路と規則の適用。受け付ける行の形を限定する |
| POST | `/stage/mtu-probe`・`/stage/mtu` | 指定の大きさの ping、トンネルの MTU 設定 |
| POST | `/stage/cache-file` | 宣言されたキャッシュ置き場の下のファイルだけを返す |

#### SlotWorker

##### Batch / Job Contract
- Trigger: API が `slot-requests` の `requests` に依頼を置く。応答は `responses`（180 秒で時間切れ）。
- Input: `{ requestId, action: "ensure" | "remove", deviceId, provider, role: "exit" | "hop", mac }`
- Output: `{ requestId, ok, error? }`
- 検証: 値の形式を確かめる。イメージ、保存領域、装置などは、依頼ではなくホストに導入した `vendors/<提供元>/profile.json` から読む（API が侵害されても任意の `docker run` はできない）。
- `ensure`: 共有ネットワーク `vpngwgui-chain` がなければ作る（bridge 名 `vgw-chain`、範囲 `10.213.0.0/16`、`nat-unprotected`、送信元の経路確認 `rp_filter` は緩い方にする）。コンテナがないか、イメージや設定が違えば作り直す。作り直しでは同じアドレスを使う。
- コンテナ: 名前 `vpngwgui-slot-<deviceId>`、固定の MAC、作成時に空きから選んで固定するアドレス、`--restart always`、`--init`、`NET_ADMIN`、`ip_forward=1`、UDS の保存領域と `CTL_SOCKET_PATH`、宣言の保存領域と装置。
- 保存領域: 出口は今の名前（`vpngwgui_proton-config` など。API が読み取る一覧キャッシュもそのまま使える）。入口は `vpngwgui-slot-<deviceId>-<名前>`。
- `remove`: コンテナと入口の保存領域を削除する。出口の保存領域は削除しない。共有ネットワークは、ホスト準備の `remove` でだけ削除する。
- 冪等性: 同じ依頼は何度実行しても同じ結果になる。

`profile.json` の宣言（`devices` は AdGuard VPN が `/dev/net/tun` を指定する）:
```json
"slotRuntime": {
  "image": "vpngwgui-runner-protonvpn",
  "volumes": [{ "name": "proton-config", "path": "/home/vpngwgui/.config/Proton" }],
  "cacheDir": "/home/vpngwgui/.cache/Proton",
  "devices": []
}
```

## Data Models

| データ | 置き場 | 内容 | 書き手 |
|---|---|---|---|
| デバイス登録 | API の `devices.json` | `deviceId`、提供元、役割、`hopId`、MAC | DeviceRegistry |
| 経路 | API の `multihop/route.json` | 版、意図（connected・blocked・disconnected）、多段の要求かどうか、`ChainSpec`、計画（段ごとの `deviceId`、接続先 ID、接続名、国）、`lastDrop` | RouteStore |
| ログイン | デバイスごとの Docker の保存領域 | ベンダー CLI が管理する。API と proxy は中身を扱わない | ベンダー CLI |

- 段が接続中かどうかは保存せず、毎回実物に問い合わせる。
- `route.json` は一時ファイルからの置き換えで書く。読めないときは意図を disconnected とし、警告を記録する。
- 旧形式の `chain-status.json` は読まない（未公開の方式のため移行しない）。

## Error Handling

| 失敗 | 扱い |
|---|---|
| 常駐処理の無応答、コンテナ作成の失敗 | `device-unavailable`。ホスト準備の実行を案内する |
| 未ログイン、ログインの喪失 | `relogin-required` と位置 |
| 候補なし、プランの制限 | `no-candidate`・`plan-unavailable` と位置。接続を始めない |
| ベンダーの接続失敗（同時接続数の超過を含む） | `connect-failed`、位置、伏せ字にした出力。張った段を切断する |
| 規則の適用失敗 | proxy が遮断して `apply-failed` |

監査ログと構造化ログに、段の接続、切断、段を外した操作、遮断を、位置と `deviceId` で記録する。認証情報は記録しない。

## Security Considerations
- 常駐処理は root で動くため、依頼から受け取る値は識別子、提供元、役割、MAC に限る。
- `nat-unprotected` の bridge は、外からコンテナへ転送できる。ホストの規則で、LAN（出口への転送）以外からの新しい転送を拒否する。
- 共有 bridge では、侵害された段コンテナ（`NET_ADMIN` を持つ）が、他の段のアドレスになりすまして通信を横取りできる。出口へ向かう LAN の通信は、暗号化される前の状態でこの bridge を通る。共有 bridge を使う限り残る点である。
- 全段コンテナは UDS の保存領域を共有する（今のランナーと同じ）。1 つの段が侵害されると他の段の UDS に届く点は残る。
- `/stage-rules` と `/stage/cache-file` は、形とパスを限定して受け付ける。

## Testing Strategy
- Unit: 計画（段の順、提供元、候補なし、プラン制限）、張り直し（位置 p、`dropHop` の番号の詰め直し）、段数と Kill Switch の組ごとの通信の扱い、今の画面での出口変更で入口が保たれること、引き継ぎの 4 場合、段コンテナの経路と規則、保護規則、nftables の `open`・`blocked`・`off`。
- Integration: API と偽の proxy で呼び出し順を確認、今の接続系 API が出口デバイスに向くこと、常駐処理を偽の `docker` で実行して引数と拒否を確認、Compose の契約検査。
- E2E（モック）: モック CLI は段コンテナ内にトンネル役のインターフェースを作る。今の画面の接続と切断が通る。
- 実機（検証サーバ）:
  - 段数 1: LAN 役の端末から出口の国に出る。DNS 中継が経路を通る。コンテナ再作成後もログインが残る。出口コンテナを停止しても漏れない。ホスト再起動後に復元する。
  - 段数 2・3・5: 出口の国、入口の停止で遮断または継続、中継の段の再起動で段を飛ばした通信が出ないこと、経路外の段が中継を使えないこと、設定した MTU で大きい通信が通る。

## Performance & Scalability
- 接続の時間は段数に比例する。POST は完了まで応答しない（今の web と API のコードに応答の時間制限は見当たらない。実機で 5 段の所要時間を確認する）。
- 監視は段数分の CLI を並行に実行する。5 段で 1 回が 10 秒以内に終わることを確認する。
- 段数の固定の上限はない。デバイス数は、割り当て範囲（`/16` のアドレス）とベンダーの同時接続数で決まる。

## Migration Strategy

次の順に実装する。各段階の最後に実機で確認し、失敗したら次へ進まない。

```mermaid
graph TB
    P0[Phase 0 real machine checks] --> P1[Phase 1 one stage end to end]
    P1 --> P2[Phase 2 two or more stages]
    P2 --> P3[Phase 3 verification tools and docs]
```

0. **前提の確認（製品コードを書く前に手作業で）**
   - 段コンテナと同じ条件（共有 bridge、固定の MAC とアドレス）でログインし、作り直しても残ること（両ベンダー）。
   - ホストの保護規則を入れた状態で、3 段接続（両ベンダーを混ぜる）が成立すること。内側の段が名前解決でき、Proton の CLI が作るサーバ宛の経路も前の段を通ること。成立しなければ、設計を見直す。
   - Compose でランナーの起動数を 0 にして、イメージの作成と取得ができること。
1. **段数 1 を通しで動かす**: 宣言と常駐処理 → デバイス登録と出口の準備 → 今の接続系 API の付け替え → `PUT /net/chain`、ホストの規則、DNS 中継 → MTU、監視、引き継ぎ → 今のランナーの廃止と、ホスト準備の更新。
2. **段数 2 以上**: 段の既定の経路と保護規則 → 入口のデバイス API → 候補の取得と計画 → 張り直し、`dropHop`、変更。
3. **周辺**: ゲートウェイの検証機能、E2E モック、README。

利用者への影響: ホスト準備の再実行が必須になる。出口のログインは一度やり直す。取り下げは、ホスト準備の `remove` で段コンテナを消してから、前の版の Compose に戻す（保存領域は残る）。

## Open Questions / Risks

利用者の判断が必要な点（本文は暫定の扱いで書いている）:
- **Q1** 多段の要求で段を外して残りが 1 段になった後、出口が切れたときの扱い。暫定は、多段の要求として遮断を続ける。
- **Q2** 多段の要求が切断され遮断中のときに、今の画面で接続した場合。暫定は、入口を保って張り直す。
- **Q3** 入口のある経路の接続中の、今の画面での提供元の切替。暫定は、今と同じく拒否する（切断してから切り替える）。

実機で確認するリスク:
- 共有 bridge で 3 段以上が成立するか。共有 bridge の 1 つの構成で記録が残るのは 2 段まで（Phase 0）。
- 内側の段の名前解決と、Proton の CLI が作る経路が、前の段を通るか。通らない場合は、保護規則により接続に失敗する（漏れはしない）。
- AdGuard のログインが、段コンテナの作成条件で保たれるか（Phase 0）。
- 隣り合う段が同じサーバになると、前の段がそのサーバ宛をトンネルの外へ出そうとして拒否され、接続に失敗する可能性がある。
- 接続先の一覧と ping の値が、段コンテナから今と同じように取れるか（Phase 1）。
- 出口のサーバが ICMP を通さないと MTU を測れず、1280 になって速度が落ちる。
- ホスト再起動の直後、API が起動するまでは、Kill Switch が無効だと LAN の通信が直接出る。
