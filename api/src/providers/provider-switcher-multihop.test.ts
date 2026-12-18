// 責務: 多段の経路が接続中・切断されて遮断中の間は、提供元の切り替えを 409 で拒否し、切断した後は切り替えられることを確かめる（決定 21）。CLI と proxy は模擬し、切り替えの拒否は保存の経路だけで判断することを見る。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "provider-switch-multi-"));
process.env.VENDORS_DIR = join(import.meta.dirname, "../../../vendors");
process.env.ENABLED_PROVIDERS = "adguardvpn,protonvpn";
process.env.STATE_DIR = dir;
process.env.AUDIT_LOG_FILE = join(dir, "audit.log");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

vi.mock("../proxy-client/proxy-client.js", () => ({
  executeVendorCommand: async () => ({ exitCode: 1, stdout: "", stderr: "" }),
  applyChain: async () => ({ ok: true }),
  requestConnectionCheck: async () => true,
  checkRunnerHealth: async () => true,
}));

const { switchProvider } = await import("./provider-switcher.js");
const { ProviderSwitchingError } = await import("../errors.js");
const { saveRoute, routeFile } = await import("../multihop/route-store.js");
const { deviceIdFor } = await import("../multihop/device-service.js");
const { getActiveProvider } = await import("./active-provider-store.js");

const exitId = deviceIdFor({ provider: "adguardvpn", role: "exit" });
const hopId = deviceIdFor({ provider: "adguardvpn", role: "hop", hopId: "hop1" });
const multiRoute = (intent: "connected" | "blocked" | "disconnected") =>
  intent === "disconnected"
    ? { version: 1 as const, intent }
    : {
      version: 1 as const,
      intent,
      multiHop: true,
      stageCount: 2,
      spec: { exit: { provider: "adguardvpn" }, hops: [{ selection: "random" as const, hopId: "hop1", provider: "adguardvpn", onFailure: "blockAll" as const }] },
      plan: {
        hops: [{ position: 1, provider: "adguardvpn", hopId: "hop1", deviceId: hopId, selection: "random" as const, onFailure: "blockAll" as const }],
        exit: { position: 2, provider: "adguardvpn", hopId: "exit", deviceId: exitId, selection: "random" as const, onFailure: "blockAll" as const },
      },
    };

beforeEach(() => {
  rmSync(routeFile(), { force: true });
});

describe("多段の経路がある間の提供元の切り替え（決定 21）", () => {
  it("入口のある経路が接続中なら、切り替えを 409 で拒否し、選択を変えない", async () => {
    saveRoute(multiRoute("connected"));
    await expect(switchProvider("protonvpn", async () => undefined)).rejects.toBeInstanceOf(ProviderSwitchingError);
    expect(getActiveProvider().id).toBe("adguardvpn");
  });

  it("入口のある経路が切断されて遮断中なら、切り替えを 409 で拒否する", async () => {
    saveRoute(multiRoute("blocked"));
    await expect(switchProvider("protonvpn", async () => undefined)).rejects.toBeInstanceOf(ProviderSwitchingError);
  });

  it("経路を切断した後（切断の意図）は、切り替えを拒否しない", async () => {
    saveRoute(multiRoute("disconnected"));
    await expect(switchProvider("protonvpn", async () => undefined)).resolves.toMatchObject({ id: "protonvpn" });
  });
});
