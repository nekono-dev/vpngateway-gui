// 責務: 段コンテナの小さな要求本文（MTU・ping・キャッシュ読み取り）を、長さの上限つきで読んで JSON として解釈する。共有の readRequestBody（上限なし）には触れず、この境界の中で上限を入れる。

import type { IncomingMessage } from "node:http";

// 小さな要求本文の上限（4 KiB）。上限を超えたら、残りを読まずに too_large として返す。
export const SMALL_BODY_MAX_BYTES = 4096;
// 読み取りの期限（共有の readRequestBody と同じ 4 秒）。
const READ_TIMEOUT_MS = 4000;

export type SmallJsonBody = { kind: "ok"; value: unknown } | { kind: "too_large" } | { kind: "invalid" };

/**
 * 目的: 小さな JSON の本文を、上限と期限の中で読んで解釈する。
 * 入力: req(受信リクエスト), maxBytes(上限のバイト数。省略時は 4 KiB), timeoutMs(期限。省略時は 4 秒)。
 * 出力: 解釈できたら { kind: "ok", value }。上限を超えたら too_large（以後のデータは捨てる）。
 *   JSON として読めない・読み取りが途中で切れた・期限切れは invalid。
 * 後始末: 読み取りのリスナーと期限のタイマーは、どの終わり方でも外す。
 */
export function readSmallJsonBody(req: IncomingMessage, maxBytes: number = SMALL_BODY_MAX_BYTES, timeoutMs: number = READ_TIMEOUT_MS): Promise<SmallJsonBody> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    const cleanup = (): void => {
      clearTimeout(timer);
      req.off("data", onData);
      req.off("end", onEnd);
      req.off("error", onError);
      req.off("aborted", onAborted);
      req.off("close", onClose);
    };
    const finish = (result: SmallJsonBody): void => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    const onData = (chunk: Buffer): void => {
      total += chunk.length;
      if (total > maxBytes) {
        finish({ kind: "too_large" });
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = (): void => {
      try {
        finish({ kind: "ok", value: JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown });
      } catch {
        finish({ kind: "invalid" });
      }
    };
    const onError = (): void => finish({ kind: "invalid" });
    const onAborted = (): void => finish({ kind: "invalid" });
    const onClose = (): void => {
      if (!req.complete) finish({ kind: "invalid" });
    };
    const timer = setTimeout(() => finish({ kind: "invalid" }), timeoutMs);

    if (req.aborted || (req.destroyed && !req.complete)) {
      finish({ kind: "invalid" });
      return;
    }
    req.on("data", onData);
    req.on("end", onEnd);
    req.on("error", onError);
    req.on("aborted", onAborted);
    req.on("close", onClose);
  });
}
