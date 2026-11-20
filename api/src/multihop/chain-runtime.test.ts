// 責務: ChainRuntime の問い合わせ入口が runner 状態を ChainStatus に保存することを確認する。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { getChainStatus } from "./chain-state-store.js";
import { createChainRuntime } from "./chain-runtime.js";
import { parseProfileFile } from "../profile/profile-loader.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); delete process.env.STATE_DIR; });

describe("createChainRuntime", () => {
  it("inquire 経由の runner 状態を ChainStatus に保存する", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chain-runtime-")); dirs.push(dir); process.env.STATE_DIR = dir;
    const device = { deviceId: "device-a", provider: "provider-a", mac: "02:00:00:00:00:01", volume: "volume-a", runnerSlot: "slot-a", runnerImage: "runner", runnerNetwork: "net", dataPath: "/data" };
    const runtime = createChainRuntime({
      registry: { get: async () => device, setLoginState: async () => undefined } as never,
      proxyClient: {
        setBlocked: async () => undefined,
        setDefaultRoute: async () => undefined,
        connect: async () => undefined,
        disconnect: async () => undefined,
        measureAndApplyExitMtu: async () => ({ ok: true, value: { payloadMax: 1400, tunnelMtu: 1428 } }),
      } as never,
      readLoginOutput: async () => ({ exitCode: 0, output: "Account status" }),
      profileFor: () => parseProfileFile(join(import.meta.dirname, "../../../vendors/adguardvpn/profile.json")),
      prepareSlot: async () => ({ status: "done" }),
      queryStatus: async () => "connected",
    });
    const status = { state: "connected" as const, hops: [{ position: 1, locationId: "loc-a", provider: "provider-a", selection: "manual" as const, state: "connected" as const, onFailure: "blockAll" as const }] };
    await runtime.orchestrator.connectChain({ hops: [], exit: { position: 0, hopId: "exit", deviceId: "device-a", locationId: "loc-a", provider: "provider-a", selection: "manual", onFailure: "blockAll" } });
    const result = await runtime.inquire(status);
    expect(result.kind).toBe("success");
    expect(getChainStatus()).toMatchObject({ state: "connected", hops: [{ position: 1, state: "connected" }] });
  });

  it("dropHop を処理した問い合わせは保存済みの継続状態を返す", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chain-runtime-drop-")); dirs.push(dir); process.env.STATE_DIR = dir;
    const devices = ["outer", "exit"].map((deviceId, index) => ({ deviceId, provider: "provider-a", mac: `02:00:00:00:01:0${index}`, volume: `volume-${deviceId}`, runnerSlot: `slot-${deviceId}`, runnerImage: "runner", runnerNetwork: "net", dataPath: "/data" }));
    const runtime = createChainRuntime({
      registry: { get: async (id: string) => devices.find((device) => device.deviceId === id), setLoginState: async () => undefined } as never,
      proxyClient: { setBlocked: async () => undefined, setDefaultRoute: async () => undefined, connect: async () => undefined, disconnect: async () => undefined, measureAndApplyExitMtu: async () => ({ ok: true, value: { payloadMax: 1400, tunnelMtu: 1428 } }), reconfigureAfterDrop: async () => undefined, verifyChain: async () => true } as never,
      readLoginOutput: async () => ({ exitCode: 0, output: "Account status" }),
      profileFor: () => parseProfileFile(join(import.meta.dirname, "../../../vendors/adguardvpn/profile.json")),
      prepareSlot: async () => ({ status: "done" }),
      queryStatus: async (_provider, slot) => slot === "slot-outer" ? "disconnected" : "connected",
    });
    const outer = { position: 1, hopId: "outer", deviceId: "outer", locationId: "loc-outer", provider: "provider-a", selection: "manual" as const, onFailure: "dropHop" as const };
    const exit = { position: 0, hopId: "exit", deviceId: "exit", locationId: "loc-exit", provider: "provider-a", selection: "manual" as const, onFailure: "blockAll" as const };
    await runtime.orchestrator.connectChain({ hops: [outer], exit });
    const stale = { state: "connected" as const, hops: [
      { position: 1, locationId: "loc-outer", provider: "provider-a", selection: "manual" as const, state: "connected" as const, onFailure: "dropHop" as const },
      { position: 2, locationId: "loc-exit", provider: "provider-a", selection: "manual" as const, state: "connected" as const, onFailure: "blockAll" as const },
    ] };
    const result = await runtime.inquire(stale);
    expect(getChainStatus()).toMatchObject({ state: "connected", hops: [{ position: 1, locationId: "loc-exit", state: "connected" }] });
    expect(result).toEqual({ kind: "success", hops: [{ position: 1, state: "connected" }] });
  });
});
