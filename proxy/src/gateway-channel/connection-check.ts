// 責務: POST /net/connection-checks を処理する。今の内容（設定・VPN接続状態・出口の形）で nft ルールを再適用し、その成否を返す。ホストの既定経路は書き換えない。

import type { ServerResponse } from "node:http";
import { sendJson } from "../lib/http-json.js";
import type { GatewayController } from "../network/gateway-controller.js";

/**
 * 目的: `POST /net/connection-checks`を処理する。GatewayController の現在の内容を再適用し、結果を返す。
 * 入力: controller(再適用を行うGatewayController), res(応答), audit(監査ログへの記録関数)。ボディは使わない。
 * 出力: なし。`200 { checked: boolean }`を返す。再適用が成功したときだけ checked=true。
 *      失敗（nft の失敗・例外）は checked=false とし、遮断の状態は GatewayController と GatewayGuard が保つ。
 * 副作用: nft ルールを再適用する（同じ内容でも組み直す）。例外は監査ログへ記録する。
 */
export async function handleConnectionCheck(
  controller: Pick<GatewayController, "reapply">,
  res: ServerResponse,
  audit: (event: Record<string, unknown>) => void,
): Promise<void> {
  try {
    const outcome = await controller.reapply();
    sendJson(res, 200, { checked: outcome.succeeded });
  } catch (error) {
    audit({
      event: "gateway_reconcile_error",
      message: error instanceof Error ? error.message : String(error),
    });
    sendJson(res, 200, { checked: false });
  }
}
