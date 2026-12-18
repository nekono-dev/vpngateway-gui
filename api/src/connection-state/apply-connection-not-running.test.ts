// 責務: 切断コマンドが「接続していない」ことを表す応答（プロファイルの成功の書式に一致する終了コード 14 の出力）を、切断の成功として扱うことを確かめる。接続の失敗や別の文言の失敗は、従来どおり失敗にすることも確かめる。

import { beforeEach, describe, expect, it, vi } from "vitest";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "vpngwgui-apply-notrunning-test-"));
// 本番の vendors を読み、AdGuard VPN のプロファイルで試験する（切断の成功の書式はベンダーのプロファイルに置く）。
process.env.VENDORS_DIR = join(import.meta.dirname, "../../../vendors");
process.env.ENABLED_PROVIDERS = "adguardvpn";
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

describe("切断の「接続していない」応答の扱い", () => {
  beforeEach(() => {
    executeVendorCommandMock.mockReset();
  });

  it("終了コード 14 で「接続していない（Process is not running）」と出ても、切断は成功として扱う", async () => {
    executeVendorCommandMock.mockResolvedValue({ exitCode: 14, stdout: "Failed to disconnect. Process is not running\n", stderr: "" });

    const status = await applyConnectionChange(getActiveProvider(), { connect: false }, "aaaaaaaaaa1");

    expect(status).toEqual({ status: "disconnected" });
  });

  it("同じ終了コードでも、接続していない以外の文言は従来どおり失敗にする", async () => {
    executeVendorCommandMock.mockResolvedValue({ exitCode: 14, stdout: "Failed to disconnect. something else\n", stderr: "" });

    await expect(applyConnectionChange(getActiveProvider(), { connect: false }, "aaaaaaaaaa1")).rejects.toThrow();
  });
});
