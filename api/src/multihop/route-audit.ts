// 責務: 経路の接続・切断・遮断の 1 件を、段の位置と端末の番号つきで監査ログへ書く。ベンダーの出力は書かない。

import { appendAuditLog } from "../audit-log/audit-log-store.js";
import type { RouteAuditEntry } from "./route-controller.js";

/** 経路の 1 件を監査ログへ追記する。失敗の結果は error に固定の語（failed）で残す。 */
export function appendRouteAudit(entry: RouteAuditEntry): void {
  appendAuditLog({
    action: `route-${entry.action}`,
    input: { position: entry.position, deviceId: entry.deviceId },
    ...(entry.result === "failed" ? { error: "failed" } : {}),
  });
}
