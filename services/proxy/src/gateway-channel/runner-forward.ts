// 責務: `/runners/<ベンダーID>[/<段ID>]/*`宛のリクエストを、対応するランナーのUDSへ
// 転送する。proxy とランナーは同一ホスト上で動作するため、共有 Docker ボリューム上の UDS を使う。

import { request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { sendJson } from "../lib/http-json.js";

// 呼び出しごとに読む（テストで切り替えるため。services/api/src/providers/provider-state-paths.tsと同方針）。
function socketDir(): string {
  return process.env.CTL_SOCKET_DIR ?? "/var/run/vpngw-ctl";
}

// ベンダーIDはprovider-registry側で英数字・ハイフンのみに制限されている。
// ここでも同じ形式のみを許可し、パス経由でソケットディレクトリ外を指させない。
const SLOT_RUNNER_PATH_PATTERN = /^\/runners\/([a-z0-9-]+)\/([a-z0-9-]+)(\/[^?]+)(\?.*)?$/;
const RUNNER_PATH_PATTERN = /^\/runners\/([a-z0-9-]+)(\/[^?]+)(\?.*)?$/;

interface RunnerTarget {
  vendorId: string;
  slot?: string;
  runnerPath: string;
}

/**
 * 目的: リクエストURLが`/runners/<ベンダーID>/*`形式かを判定し、転送先を取り出す。
 * 入力: url(リクエストの`req.url`)。
 * 出力: 一致すれば{ vendorId, runnerPath }、しなければundefined。
 * 例: matchRunnerPath("/runners/vendora/exec") // => { vendorId: "vendora", runnerPath: "/exec" }
 */
export function matchRunnerPath(url: string | undefined): RunnerTarget | undefined {
  if (!url) return undefined;
  const slotMatch = SLOT_RUNNER_PATH_PATTERN.exec(url);
  if (slotMatch) return { vendorId: slotMatch[1], slot: slotMatch[2], runnerPath: `${slotMatch[3]}${slotMatch[4] ?? ""}` };
  const match = RUNNER_PATH_PATTERN.exec(url);
  if (!match) return undefined;
  return { vendorId: match[1], runnerPath: `${match[2]}${match[3] ?? ""}` };
}

/**
 * 目的: リクエストを、指定したベンダーのランナーのUDSへそのまま転送する（ヘッダ・ボディ・応答を中継）。
 * 入力: vendorId(転送先ランナーのベンダーID), runnerPath(ランナー側のパス。例 "/exec"・"/health"),
 *      req(受信リクエスト), res(応答先)。
 * 出力: なし（副作用としてresへランナーの応答を書き込む）。
 * 失敗時の方針: 対応するソケットが無い・接続できない場合は502。
 */
export function forwardToRunner(vendorId: string, runnerPath: string, req: IncomingMessage, res: ServerResponse, slot?: string): void {
  const socketName = slot === undefined ? `runner-${vendorId}.sock` : `runner-${vendorId}-${slot}.sock`;
  const socketPath = join(socketDir(), socketName);
  let runnerResponse: IncomingMessage | undefined;
  let clientGone = false;
  const forwardedReq = httpRequest({ socketPath, path: runnerPath, method: req.method, headers: req.headers }, (runnerRes) => {
    runnerResponse = runnerRes;
    res.writeHead(runnerRes.statusCode ?? 502, runnerRes.headers);
    runnerRes.pipe(res);
    // ランナーの応答が完了する前に途切れたら（ランナーが途中で中止した）、API 側の応答も閉じて、途中で終わったことを伝える。
    // 正常に完了した応答（complete）には何もしない。Content-Length つきの応答を途中で閉じれば、API 側は不完全だと判別できる。
    const onRunnerIncomplete = (): void => {
      if (!runnerRes.complete) res.destroy();
    };
    runnerRes.once("aborted", onRunnerIncomplete);
    runnerRes.once("error", onRunnerIncomplete);
    runnerRes.once("close", onRunnerIncomplete);
  });
  forwardedReq.on("error", () => {
    if (clientGone) return;
    if (!res.headersSent) {
      sendJson(res, 502, { error: "runner_unavailable" });
    } else {
      res.destroy();
    }
  });
  // API 側の応答が終わる前に閉じられたら（途中切断）、ランナーへの要求と応答を破棄し、ランナー側のソケットとバッファを解放する。
  // 応答が完了した後の close は何もしない（ランナーの応答はすでに終わっている）。
  res.on("close", () => {
    if (res.writableFinished) return;
    clientGone = true;
    runnerResponse?.destroy();
    forwardedReq.destroy();
  });
  req.pipe(forwardedReq);
}
