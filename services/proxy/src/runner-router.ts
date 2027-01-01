// 責務: ランナーの HTTP 要求を、エンドポイントごとの処理へ振り分ける（テストできるよう runner.ts から分けた）。
// 対応は次のとおり。GET /health・POST /exec（exec/exec-handler.ts）、GET /stage/status・POST /stage-rules（exec/stage-endpoints.ts・stage-rules.ts）、
// POST /stage/mtu-probe・/stage/mtu（exec/stage-mtu.ts）、GET /stage/probe（exec/stage-probe.ts）、POST /stage/cache-file（exec/stage-cache-file.ts）。
// 対応しない組み合わせは 404 にし、どの処理も呼ばない。段の処理は本番のものを使い、差し替えるのは外部コマンドの実行関数だけ。

import type { IncomingMessage, ServerResponse } from "node:http";
import { getAllowedBinary } from "./allowlist.js";
import { handleExec } from "./exec/exec-handler.js";
import { handleStageCacheFile } from "./exec/stage-cache-file.js";
import { handleStageStatus } from "./exec/stage-endpoints.js";
import { handleStageMtu, handleStageMtuProbe } from "./exec/stage-mtu.js";
import { handleStageProbe } from "./exec/stage-probe.js";
import { handleStageRules } from "./exec/stage-rules.js";
import { defaultIsRoot, runStageCommand, type StageCommandRunner } from "./exec/stage-shared.js";
import { logAuditEvent } from "./lib/audit-event.js";
import { sendJson } from "./lib/http-json.js";

export interface RunnerRouteOptions {
  // 段の処理が外部コマンドを実行する関数（省略時は期限つきの実行）。試験では模擬の実行関数を渡す。
  stageRun?: StageCommandRunner;
  // root かどうか（省略時は実行ユーザーで判定）。
  isRoot?: () => boolean;
  // 宣言された一覧キャッシュの置き場（省略時は環境変数 STAGE_CACHE_DIR。要求ごとに読む）。
  stageCacheDir?: string;
}

/**
 * 目的: ランナーの HTTP ハンドラを作る。
 * 入力: options(段の処理が使う外部コマンドの実行関数と root 判定。省略可)。
 * 出力: createServer に渡せる (req, res) のハンドラ。
 */
export function createRunnerHandler(options: RunnerRouteOptions = {}): (req: IncomingMessage, res: ServerResponse) => void {
  const stageRun = options.stageRun ?? runStageCommand;
  const isRoot = options.isRoot ?? defaultIsRoot;
  return (req, res) => {
    if (req.method === "GET" && req.url === "/health") {
      sendJson(res, 200, { ok: true, binary: getAllowedBinary() ?? null });
      return;
    }
    if (req.method === "POST" && req.url === "/exec") {
      handleExec(req, res).catch((error: unknown) => {
        logAuditEvent({ event: "exec_error", message: error instanceof Error ? error.message : String(error) });
        sendJson(res, 500, { error: "internal_error" });
      });
      return;
    }
    if (req.method === "GET" && req.url === "/stage/status") {
      handleStageStatus(res, stageRun, isRoot).catch(() => sendJson(res, 500, { error: "internal_error" }));
      return;
    }
    if (req.method === "GET" && req.url === "/stage/probe") {
      void handleStageProbe(res, stageRun, isRoot);
      return;
    }
    if (req.method === "POST" && req.url === "/stage-rules") {
      handleStageRules(req, res, stageRun, isRoot).catch(() => sendJson(res, 500, { error: "internal_error" }));
      return;
    }
    if (req.method === "POST" && req.url === "/stage/mtu-probe") {
      handleStageMtuProbe(req, res, stageRun, isRoot).catch(() => sendJson(res, 500, { error: "internal_error" }));
      return;
    }
    if (req.method === "POST" && req.url === "/stage/mtu") {
      handleStageMtu(req, res, stageRun, isRoot).catch(() => sendJson(res, 500, { error: "internal_error" }));
      return;
    }
    if (req.method === "POST" && req.url === "/stage/cache-file") {
      const cacheRoot = options.stageCacheDir ?? process.env.STAGE_CACHE_DIR;
      handleStageCacheFile(req, res, cacheRoot).catch(() => sendJson(res, 500, { error: "internal_error" }));
      return;
    }
    sendJson(res, 404, { error: "not_found" });
  };
}
