// 責務: ランナーコンテナ（`runner-<ベンダー>`）のエントリポイント。APIコンテナからUDS経由で受信した解決済みコマンドを
// 実行する内部専用HTTPサーバ。コンテナ外部（LAN含む）から一切到達不能なUnixドメインソケット上でのみlistenする。
// 正式なAPI（OpenAPI公開対象）ではなく、テキスト化された解決済みコマンドをそのまま実行させるための内部チャネル。
// ネットワーク制御（nftables・3proxy・接続監視）は持たない（それはネットワークコンテナ`server.ts`の責務。
//   POST /exec         : 解決済みコマンドの実行（自ベンダーのバイナリのみ許可。exec/exec-handler.ts）
//   GET  /health       : 利用可否の確認（APIの`GET /v1/providers`が使う。CLIは起動しない副作用なしの応答）
//   GET  /stage/status : 段コンテナの状態の読み取り（exec/stage-endpoints.ts）
//   POST /stage-rules  : 段の既定の経路と規則の適用（exec/stage-rules.ts）
//   POST /stage/mtu-probe・/stage/mtu : 分割禁止の ping とトンネルの MTU 設定（exec/stage-mtu.ts）
//   GET  /stage/probe  : トンネルを通る通信に応答があるかの確認（exec/stage-probe.ts）
//   POST /stage/cache-file : 宣言された一覧キャッシュの置き場の下のファイルの読み取り（exec/stage-cache-file.ts）
// 振り分けは runner-router.ts にある。

import { createServer } from "node:http";
import { getAllowedBinary } from "./allowlist.js";
import { logAuditEvent } from "./lib/audit-event.js";
import { listenOnUnixSocket } from "./lib/socket-bootstrap.js";
import { createRunnerHandler } from "./runner-router.js";

const SOCKET_PATH = process.env.CTL_SOCKET_PATH;
const SOCKET_MODE = 0o770;

if (!SOCKET_PATH) {
  throw new Error("CTL_SOCKET_PATH is required for the runner (e.g. /var/run/vpngw-ctl/runner-<vendor-id>.sock)");
}

const server = createServer(createRunnerHandler());

await listenOnUnixSocket(server, SOCKET_PATH, SOCKET_MODE);
logAuditEvent({ event: "runner_started", socketPath: SOCKET_PATH, allowedBinary: getAllowedBinary() ?? null });
