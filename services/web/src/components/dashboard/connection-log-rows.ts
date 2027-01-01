// 責務: 接続・操作履歴（監査ログ）の記録を、接続ログの表の行へ変換する。同じ出来事の続きの記録は 1 行にまとめる。

import type { GetV1ConnectionLog200Item } from "../../generated/api/endpoints.schemas";

export interface LogRow {
  timestamp: string;
  // 自動の処理か、手動の操作か。区別を残していない古い記録は「-」。
  trigger: string;
  action: string;
  target: string;
  result: string;
  ok: boolean;
}

const ACTION_LABELS: Record<string, string> = {
  connect: "接続",
  disconnect: "切断",
  logout: "ログアウト",
  login: "ログイン",
  gateway_reboot: "ゲートウェイ再起動",
  "route-connect": "接続",
  "route-disconnect": "切断",
  "route-drop": "VPN の切断を検知",
  "route-failover": "残った段で通信を継続",
  "route-block": "通信を遮断",
  "route-continue": "段を外して継続",
  "route-exit-only": "出口だけの接続へ切り替え",
  "route-reconnect": "再接続",
  "route-chain-apply-failed": "通信規則の適用",
  "uplink-lost": "家の回線の不通を検知",
  "uplink-restored": "家の回線の復帰を検知",
};
const TRIGGER_LABELS = { auto: "自動", manual: "手動" } as const;
// VPN のコマンドの記録と、その直後に続く経路の段の記録の組。
const STAGE_ACTIONS: Record<string, string> = { connect: "route-connect", disconnect: "route-disconnect" };

function inputOf(entry: GetV1ConnectionLog200Item): Record<string, unknown> {
  return typeof entry.input === "object" && entry.input !== null ? (entry.input as Record<string, unknown>) : {};
}

/** 接続先の表示。例: "us-las-vegas" は "US / las vegas"、接続先IDの導入前の記録（国だけ）は "JP"。 */
function describePlace({ locationId, country }: Record<string, unknown>): string | undefined {
  if (typeof locationId === "string" && locationId.length > 0) {
    const [iso, ...city] = locationId.split("-");
    return city.length > 0 ? `${iso.toUpperCase()} / ${city.join(" ")}` : iso.toUpperCase();
  }
  return typeof country === "string" && country.length > 0 ? country.toUpperCase() : undefined;
}

function describeTarget(entry: GetV1ConnectionLog200Item): string | undefined {
  const input = inputOf(entry);
  // 遮断は経路全体に対するもので、段の位置に意味が無い。
  if (entry.action === "route-block") return undefined;
  if (typeof input.attempt === "number") return `${input.attempt}回目`;
  if (input.hopId === "exit") return "出口";
  if (typeof input.position === "number") return `${input.position}段目`;
  return describePlace(input);
}

function describeResult(entry: GetV1ConnectionLog200Item): Pick<LogRow, "result" | "ok"> {
  if (entry.action === "route-drop") return { result: inputOf(entry).cause === "no-response" ? "応答なし" : "切断", ok: false };
  if (entry.action === "route-block") return { result: "遮断", ok: false };
  if (entry.action === "uplink-lost") return { result: "不通", ok: false };
  if (entry.action === "uplink-restored") return { result: "復帰", ok: true };
  if (entry.exitCode === 0) return { result: "成功", ok: true };
  if (entry.exitCode !== undefined) return { result: `失敗 (exit ${entry.exitCode})`, ok: false };
  if (entry.error) return { result: "失敗", ok: false };
  return { result: entry.action.startsWith("route-") ? "成功" : "-", ok: true };
}

/**
 * 目的: 記録順（古い順）の監査ログを、同じ順の表の行にする。
 * まとめ方: 「接続」と直後の「経路の段の接続」（切断も同じ）は 1 つの出来事なので、段と接続先を並べた 1 行にする。結果は段の記録に従う（切断済みの段の切断のように、コマンドの終了コードが非 0 でも成功のことがあるため）。続く遮断の記録は 1 行にする。
 */
export function toLogRows(entries: readonly GetV1ConnectionLog200Item[]): LogRow[] {
  const rows: LogRow[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    if (entry.action === "route-block" && entries[index - 1]?.action === "route-block") continue;
    const next = entries[index + 1];
    const stage = next !== undefined && STAGE_ACTIONS[entry.action] === next.action ? next : undefined;
    if (stage !== undefined) index += 1;
    const shown = stage ?? entry;
    const target = [describeTarget(shown), stage === undefined ? undefined : describePlace(inputOf(entry))].filter((part) => part !== undefined).join(" ");
    rows.push({
      timestamp: entry.timestamp,
      trigger: shown.trigger === undefined ? "-" : TRIGGER_LABELS[shown.trigger],
      action: ACTION_LABELS[entry.action] ?? entry.action,
      target: target === "" ? "-" : target,
      ...describeResult(shown),
    });
  }
  return rows;
}
