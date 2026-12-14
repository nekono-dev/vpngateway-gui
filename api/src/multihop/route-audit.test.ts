// 責務: 経路の接続・切断・遮断を、段の位置と端末の番号つきで監査ログへ書くことを確かめる（失敗の結果は error に残し、ベンダーの出力は含めない）。

import { mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "vpngwgui-route-audit-test-"));
process.env.AUDIT_LOG_FILE = join(dir, "audit.log");

const { appendRouteAudit } = await import("./route-audit.js");
const { readAuditLog } = await import("../audit-log/audit-log-store.js");

describe("経路の監査ログ", () => {
  it("段の接続・切断・遮断を、段の位置と端末の番号つきで記録する", () => {
    appendRouteAudit({ action: "connect", position: 2, deviceId: "aaaaaaaaaa2", result: "ok" });
    appendRouteAudit({ action: "disconnect", position: 2, deviceId: "aaaaaaaaaa2", result: "failed" });
    appendRouteAudit({ action: "block", position: 1, deviceId: "aaaaaaaaaa1", result: "ok" });

    const entries = readAuditLog(10).slice(-3);
    expect(entries.map((entry) => entry.action)).toEqual(["route-connect", "route-disconnect", "route-block"]);
    expect(entries[0].input).toEqual({ position: 2, deviceId: "aaaaaaaaaa2" });
    expect(entries[0].error).toBeUndefined();
    expect(entries[1].error).toBe("failed");
    expect(entries[2].input).toEqual({ position: 1, deviceId: "aaaaaaaaaa1" });
  });
});
