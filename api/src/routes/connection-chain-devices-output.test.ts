// 責務: ログインの CLI が失敗したとき、認可 URL・トークンを含む出力が、経路のデバイス API の応答にも `/v1/session` の応答にも出ないことを確かめる（模擬 CLI の失敗出力を使う）。

import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "chain-devices-output-"));
process.env.VENDORS_DIR = join(import.meta.dirname, "../../../vendors");
process.env.ENABLED_PROVIDERS = "adguardvpn";
process.env.STATE_DIR = dir;
process.env.AUDIT_LOG_FILE = join(dir, "audit.log");

// 模擬 CLI の失敗出力。URL と秘密の値を含む。
const secretOutput = {
  exitCode: 1,
  stdout: "open https://auth.example.test/device?user_code=SECRETCODE123",
  stderr: "failed: https://auth.example.test/device?user_code=SECRETCODE123 token=ABCDEF1234567890ABCDEF1234567890",
};
const { executeVendorCommandMock } = vi.hoisted(() => ({ executeVendorCommandMock: vi.fn() }));
vi.mock("../proxy-client/proxy-client.js", () => ({
  executeVendorCommand: (...args: unknown[]) => executeVendorCommandMock(...args),
  requestConnectionCheck: async () => true,
  checkRunnerHealth: async () => true,
  requestStageTunnel: async () => null,
}));

const { buildApp } = await import("../app.js");
const { withAuthenticatedInject } = await import("../auth/test-support.js");
const { DeviceRegistry } = await import("../multihop/device-registry.js");
const { DeviceService, deviceIdFor } = await import("../multihop/device-service.js");
const { findProvider, getProviders } = await import("../providers/provider-registry.js");
const { sessionLogin, sessionLogout, sessionStatus } = await import("../session/session-service.js");

const hopId = deviceIdFor({ provider: "adguardvpn", role: "hop", hopId: "hop-1" });

// 本番と同じ口（ログイン・状態・ログアウトは session-service）で、配置だけを偽物にした DeviceService。
function devicesWithRealSession(): InstanceType<typeof DeviceService> {
  return new DeviceService({
    registry: new DeviceRegistry(join(dir, "devices-output.json")),
    slot: { place: async () => ({ status: "done" as const }), remove: async () => ({ status: "done" as const }) } as never,
    providerIds: () => getProviders().map((provider) => provider.id),
    findProvider,
    session: { status: sessionStatus, login: sessionLogin, logout: sessionLogout },
    usedDeviceIds: () => new Set(),
    exclusive: async (task) => task(),
    fetchCandidates: async () => [],
  });
}

const leaked = ["SECRETCODE123", "auth.example.test", "ABCDEF1234567890"];

describe("ログイン失敗の出力は応答に出ない", () => {
  afterEach(() => {
    executeVendorCommandMock.mockReset();
    vi.restoreAllMocks();
  });

  it("経路のデバイスのログイン失敗は、固定の理由と終了コードだけを返す", async () => {
    const devices = devicesWithRealSession();
    await devices.prepareHop({ provider: "adguardvpn", hopId: "hop-1" });
    executeVendorCommandMock.mockResolvedValue(secretOutput);
    const app = withAuthenticatedInject(buildApp({ logger: false, chainDevices: devices }));

    const response = await app.inject({ method: "POST", url: `/v1/connection/chain/devices/${hopId}/session` });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toEqual({ error: "command_failed", exitCode: 1 });
    for (const secret of leaked) expect(response.body).not.toContain(secret);
    await app.close();
  });

  it("/v1/session の失敗応答も、URL とトークンを伏せた出力だけを返す", async () => {
    executeVendorCommandMock.mockResolvedValue(secretOutput);
    const app = withAuthenticatedInject(buildApp({ logger: false }));

    const response = await app.inject({ method: "POST", url: "/v1/session" });

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: "command_failed", exitCode: 1 });
    for (const secret of leaked) expect(response.body).not.toContain(secret);
    await app.close();
  });
});
