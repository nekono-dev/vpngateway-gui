// 責務: 経路の接続・切断・遮断と、段の状態の変化の 1 件を、段の位置と端末の番号つきで監査ログへ書く。ベンダーの出力は書かない。

import { appendAuditLog } from "../audit-log/audit-log-store.js";
import type { RouteAuditEntry, RouteStage } from "./route-controller.js";

// 切断に気づいた理由。disconnected は VPN のコマンドが未接続と答えた、no-response はトンネルを通る通信に応答がない。
export type DropCause = "disconnected" | "no-response";

/** 経路の 1 件を監査ログへ追記する。失敗の結果は error に固定の語（failed）で残す。 */
export function appendRouteAudit(entry: RouteAuditEntry): void {
  appendAuditLog({
    action: `route-${entry.action}`,
    input: { position: entry.position, deviceId: entry.deviceId, hopId: entry.hopId },
    ...(entry.result === "failed" ? { error: "failed" } : {}),
  });
}

/** 多段でつながらず、出口だけの接続へ切り替えたことを監査ログへ追記する。position は原因の段の位置（元の経路での位置）。 */
export function appendExitOnlyAudit(position: number): void {
  appendAuditLog({ action: "route-exit-only", input: { position } });
}

/** 切れた経路の、自動のつなぎ直しの結果を監査ログへ追記する。attempt は何回目か。 */
export function appendReconnectAudit(attempt: number, connected: boolean): void {
  appendAuditLog({ action: "route-reconnect", input: { attempt }, ...(connected ? { exitCode: 0 } : { error: "failed" }) });
}

/** 監視が検知した段の切断を監査ログへ追記する。段の位置（切断の前の並び。入口が 1）と新しい状態を残す。cause は気づいた理由。 */
export function appendStageDropAudit({ position, deviceId, hopId }: Pick<RouteStage, "position" | "deviceId" | "hopId">, cause: DropCause): void {
  appendAuditLog({ action: "route-drop", input: { position, deviceId, hopId, state: "disconnected", cause } });
}

/** 切れていない段から通信を続けたことを監査ログへ追記する。position は通信を出している段の位置。 */
export function appendFailoverAudit(position: number, opened: boolean): void {
  appendAuditLog({ action: "route-failover", input: { position }, ...(opened ? { exitCode: 0 } : { error: "failed" }) });
}

/** 家の回線が外へ通じなくなったこと・戻ったことを監査ログへ追記する。 */
export function appendUplinkAudit(up: boolean): void {
  appendAuditLog({ action: up ? "uplink-restored" : "uplink-lost", trigger: "auto" });
}
