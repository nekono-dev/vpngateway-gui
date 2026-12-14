// 責務: 接続処理（applyConnectionChange）に渡した対象の段コンテナの番号が、CLI の実行先（ランナーの slot）まで届くことを確かめる。省略時は従来どおり出口のランナーになることも確かめる。

import { beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "vpngwgui-apply-device-test-"));
process.env.VENDORS_DIR = join(import.meta.dirname, "../../../e2e/vendors");
process.env.ENABLED_PROVIDERS = "mockproton";
process.env.STATE_DIR = dir;
process.env.PROVIDER_CACHE_DIR = join(dir, "cache");
process.env.AUDIT_LOG_FILE = join(dir, "audit.log");

const { executeVendorCommandMock } = vi.hoisted(() => ({ executeVendorCommandMock: vi.fn() }));
vi.mock("../proxy-client/proxy-client.js", () => ({
  executeVendorCommand: (providerId: string, input: unknown, slot?: string) => executeVendorCommandMock(providerId, input, slot),
  requestConnectionCheck: async () => true,
  checkRunnerHealth: async () => true,
}));

const { applyConnectionChange } = await import("./apply-connection.js");
const { getActiveProvider } = await import("../providers/active-provider-store.js");

const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });

describe("接続処理の実行先", () => {
  beforeEach(() => {
    executeVendorCommandMock.mockReset();
    executeVendorCommandMock.mockResolvedValue(ok("Disconnected"));
  });

  it("対象の段コンテナの番号を、切断コマンドの実行先（slot）として渡す", async () => {
    await applyConnectionChange(getActiveProvider(), { connect: false }, "aaaaaaaaaa1");

    expect(executeVendorCommandMock).toHaveBeenCalledTimes(1);
    expect(executeVendorCommandMock.mock.calls[0][2]).toBe("aaaaaaaaaa1");
  });

  it("対象を省略したときは、従来どおり出口のランナー（slot なし）で実行する", async () => {
    await applyConnectionChange(getActiveProvider(), { connect: false });

    expect(executeVendorCommandMock.mock.calls[0][2]).toBeUndefined();
  });
});
