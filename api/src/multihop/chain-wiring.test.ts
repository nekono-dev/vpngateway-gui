// 責務: 本番の段の確認（queryStageStatus）が、CLI の status だけでなく段のトンネルの実状態も見ることを確かめる。CLI が connected でもトンネルが無ければ未接続とする（CLI は落ちたトンネルを報告しないことがあるため）。

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "chain-wiring-"));
process.env.VENDORS_DIR = join(import.meta.dirname, "../../../vendors");
process.env.ENABLED_PROVIDERS = "adguardvpn";
process.env.STATE_DIR = dir;
process.env.AUDIT_LOG_FILE = join(dir, "audit.log");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const { execMock, tunnelMock } = vi.hoisted(() => ({ execMock: vi.fn(), tunnelMock: vi.fn() }));
vi.mock("../proxy-client/proxy-client.js", () => ({
  executeVendorCommand: (providerId: string, input: unknown, slot?: string) => execMock(input, providerId, slot),
  applyChain: async () => ({ ok: true }),
  requestStageTunnel: (providerId: string, slot: string) => tunnelMock(providerId, slot),
  requestConnectionCheck: async () => true,
  checkRunnerHealth: async () => true,
}));

const { queryStageStatus } = await import("./chain-wiring.js");
const { deviceIdFor } = await import("./device-service.js");
const { getActiveProvider } = await import("../providers/active-provider-store.js");

const exitId = deviceIdFor({ provider: "adguardvpn", role: "exit" });
const stage = { position: 1, hopId: "exit", deviceId: exitId, provider: "adguardvpn", locationId: undefined, country: undefined } as never;

// CLI の status の応答（接続中）。実機の AdGuard CLI の文言に合わせる。
const cliConnected = { exitCode: 0, stdout: "Connected to \x1B[1mTOKYO\x1B[0m in \x1B[1mTUN\x1B[0m mode, running on \x1B[1mtun0\x1B[0m", stderr: "" };
const cliDisconnected = { exitCode: 0, stdout: "VPN is disconnected", stderr: "" };

beforeEach(() => {
  execMock.mockReset();
  tunnelMock.mockReset();
  expect(getActiveProvider().id).toBe("adguardvpn");
});

describe("本番の段の確認（queryStageStatus）", () => {
  it("CLI が接続中で、段のトンネルがあれば接続中", async () => {
    execMock.mockResolvedValue(cliConnected);
    tunnelMock.mockResolvedValue("tun0");
    await expect(queryStageStatus(stage)).resolves.toBe("connected");
    expect(tunnelMock).toHaveBeenCalledWith("adguardvpn", exitId);
  });

  it("CLI が接続中でも、段のトンネルが無ければ未接続（落ちたトンネルを CLI が報告しなくても検出する）", async () => {
    execMock.mockResolvedValue(cliConnected);
    tunnelMock.mockResolvedValue(null);
    await expect(queryStageStatus(stage)).resolves.toBe("disconnected");
  });

  it("CLI が未接続なら、トンネルは確かめずに未接続", async () => {
    execMock.mockResolvedValue(cliDisconnected);
    await expect(queryStageStatus(stage)).resolves.toBe("disconnected");
    expect(tunnelMock).not.toHaveBeenCalled();
  });

  it("段のトンネルを確かめられなければ例外（連続の失敗として数える側へ送る）", async () => {
    execMock.mockResolvedValue(cliConnected);
    tunnelMock.mockRejectedValue(new Error("gateway unavailable"));
    await expect(queryStageStatus(stage)).rejects.toThrow("gateway unavailable");
  });
});
