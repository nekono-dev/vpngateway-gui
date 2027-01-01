// 責務: 接続ログの行が、切断と自動の再接続を読み取れる形になることを確かめる。

import { expect, it } from "vitest";
import { toLogRows } from "./connection-log-rows";

const at = "2026-12-31T00:00:00.000Z";
const summarize = (entries: Array<Omit<Parameters<typeof toLogRows>[0][number], "timestamp">>) => toLogRows(entries.map((entry) => ({ timestamp: at, ...entry }))).map(({ trigger, action, target, result }) => [trigger, action, target, result]);

it("出口の切断から自動の再接続までを、段と接続先を並べた行で示す", () => {
  expect(summarize([
    { action: "route-drop", trigger: "auto", input: { position: 2, hopId: "exit", cause: "no-response" } },
    { action: "route-failover", trigger: "auto", input: { position: 1 }, exitCode: 0 },
    { action: "connect", trigger: "auto", input: { connect: true, locationId: "jp-tokyo" }, exitCode: 0 },
    { action: "route-connect", trigger: "auto", input: { position: 2, hopId: "exit" } },
    { action: "route-reconnect", trigger: "auto", input: { attempt: 1 }, exitCode: 0 },
  ])).toEqual([
    ["自動", "VPN の切断を検知", "出口", "応答なし"],
    ["自動", "残った段で通信を継続", "1段目", "成功"],
    ["自動", "接続", "出口 JP / tokyo", "成功"],
    ["自動", "再接続", "1回目", "成功"],
  ]);
});

it("きっかけの無い古い記録も読め、続く遮断は 1 行にし、切断済みの段の切断は成功とする", () => {
  expect(summarize([
    { action: "disconnect", input: { connect: false }, exitCode: 14 },
    { action: "route-disconnect", input: { position: 1 } },
    { action: "route-block", input: { position: 2 } },
    { action: "route-block", input: { position: 1 } },
    { action: "connect", trigger: "manual", input: { country: "jp" }, exitCode: 1 },
  ])).toEqual([
    ["-", "切断", "1段目", "成功"],
    ["-", "通信を遮断", "-", "遮断"],
    ["手動", "接続", "JP", "失敗 (exit 1)"],
  ]);
});
