// 責務: 経路の段ごとの実行順、失敗時の切断順、構築中の遮断を確かめる。

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DeviceRegistry } from "./device-registry.js";
import type { ChainPlan } from "./chain-planner.js";
import { ChainOrchestrator } from "./chain-orchestrator.js";
import { getChainStatus } from "./chain-state-store.js";
import { parseProfileFile } from "../profile/profile-loader.js";
import { assignStageNetwork } from "./chain-network.js";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); delete process.env.STATE_DIR; });

function setup(failConnectAt?: string) {
  const dir = mkdtempSync(join(tmpdir(), "chain-orchestrator-")); dirs.push(dir);
  process.env.STATE_DIR = dir;
  const registry = new DeviceRegistry(join(dir, "devices.json"));
  const profile = parseProfileFile(join(import.meta.dirname, "../../../vendors/adguardvpn/profile.json"));
  const calls: string[] = [];
  const proxy = {
    setBlocked: vi.fn(async (blocked: boolean) => { calls.push(blocked ? "blocked" : "open"); }),
    setDefaultRoute: vi.fn(async (hop: { hopId: string }) => { calls.push(`route:${hop.hopId}`); }),
    connect: vi.fn(async (hop: { hopId: string }) => { calls.push(`connect:${hop.hopId}`); if (hop.hopId === failConnectAt) throw new Error("connect failed"); }),
    disconnect: vi.fn(async (hop: { hopId: string }) => { calls.push(`disconnect:${hop.hopId}`); }),
    measureAndApplyExitMtu: vi.fn(async () => { calls.push("mtu"); return { ok: true as const, value: { payloadMax: 1400, tunnelMtu: 1428 } }; }),
    reconfigureAfterDrop: vi.fn(async (position: number) => { calls.push(`relay:${position}`); }),
    verifyChain: vi.fn(async () => { calls.push("verify"); return true; }),
  };
  const records = ["outer", "middle", "exit"].map((deviceId, index) => ({
    deviceId, provider: "provider-a", mac: `02:00:00:00:00:0${index + 1}`, volume: `volume-${deviceId}`,
    runnerSlot: `slot-${deviceId}`, runnerImage: "runner", runnerNetwork: "network", dataPath: "/data",
  }));
  const plan: ChainPlan = {
    hops: [
      { position: 2, hopId: "outer", deviceId: "outer", locationId: "loc-outer", provider: "provider-a", selection: "random", onFailure: "blockAll", network: assignStageNetwork({ position: 2, provider: "provider-a" }, { bridgeIface: "br-vgw", runnerAddress: "172.31.40.2" }) },
      { position: 1, hopId: "middle", deviceId: "middle", locationId: "loc-middle", provider: "provider-a", selection: "provider", onFailure: "blockAll" },
    ],
    exit: { position: 0, hopId: "exit", deviceId: "exit", locationId: "loc-exit", provider: "provider-a", selection: "manual", onFailure: "blockAll" },
  };
  const orchestrator = new ChainOrchestrator({
    registry,
    proxy,
    readLoginOutput: async () => ({ exitCode: 0, output: "Account status" }),
    profileFor: () => profile,
    prepareSlot: async (hop) => { calls.push(`slot:${hop.hopId}`); return { status: "done" }; },
  });
  return { orchestrator, proxy, calls, records, plan };
}

describe("ChainOrchestrator", () => {
  it("外段から順に構築し、MTU 設定後にだけ LAN を開き、状態とイベントを記録する", async () => {
    const { orchestrator, proxy, calls, records, plan } = setup();
    for (const record of records) await orchestrator.dependencies.registry.register(record);
    const result = await orchestrator.connectChain(plan);
    expect(result.ok).toBe(true);
    expect(calls).toEqual([
      "blocked", "slot:outer", "route:outer", "connect:outer", "slot:middle", "route:middle", "connect:middle",
      "slot:exit", "route:exit", "connect:exit", "mtu", "open",
    ]);
    expect(proxy.setBlocked.mock.invocationCallOrder[1]).toBeGreaterThan(proxy.measureAndApplyExitMtu.mock.invocationCallOrder[0]);
    if (result.ok) expect(result.value.hops.map(({ locationId }) => locationId)).toEqual(["loc-outer", "loc-middle", "loc-exit"]);
    if (result.ok) expect(result.value.hops[0]?.network).toMatchObject({ address: "172.31.40.12", tunnelIface: "tun2", ingressIface: "eth2" });
    expect(orchestrator.events[0]?.hopState).toBe("connected");
  });

  it("途中の接続失敗では接続済み段を外側から切断し、通信を遮断したままにする", async () => {
    const { orchestrator, calls, records, plan } = setup("exit");
    for (const record of records) await orchestrator.dependencies.registry.register(record);
    const result = await orchestrator.connectChain(plan);
    expect(result.ok).toBe(false);
    expect(calls.slice(-3)).toEqual(["disconnect:outer", "disconnect:middle", "blocked"]);
    expect(calls).not.toContain("open");
  });

  it("中間段のdropHopは遮断・再設定・照合後に残存経路だけで再開する", async () => {
    const { orchestrator, proxy, calls, records, plan } = setup();
    for (const record of records) await orchestrator.dependencies.registry.register(record);
    await orchestrator.connectChain({ ...plan, hops: plan.hops.map((hop) => ({ ...hop, onFailure: "dropHop" as const })) });
    calls.length = 0;

    const result = await orchestrator.handleHopStateChange(2, "disconnected");

    expect(result.state).toBe("connected");
    expect(calls).toEqual(["blocked", "relay:2", "verify", "open"]);
    expect(proxy.reconfigureAfterDrop).toHaveBeenCalledWith(2, expect.arrayContaining([expect.objectContaining({ hopId: "outer" }), expect.objectContaining({ hopId: "exit" })]));
    expect(orchestrator.events.at(-1)).toMatchObject({ hopPosition: 2, hopState: "disconnected", action: "continued", status: { state: "connected" } });
  });

  it("出口切断では再設定せず遮断状態と理由付きイベントを残す", async () => {
    const { orchestrator, proxy, calls, records, plan } = setup();
    for (const record of records) await orchestrator.dependencies.registry.register(record);
    await orchestrator.connectChain(plan);
    calls.length = 0;

    const result = await orchestrator.handleHopStateChange(3, "disconnected");

    expect(result.state).toBe("disconnected");
    expect(calls).toEqual(["blocked"]);
    expect(orchestrator.events.at(-1)).toMatchObject({ hopPosition: 3, action: "blocked", reason: expect.any(String), status: { state: "disconnected" } });
    expect(proxy.reconfigureAfterDrop).not.toHaveBeenCalled();
  });

  it("残存経路の照合に失敗したら再開しない", async () => {
    const { orchestrator, proxy, calls, records, plan } = setup();
    for (const record of records) await orchestrator.dependencies.registry.register(record);
    await orchestrator.connectChain({ ...plan, hops: plan.hops.map((hop) => ({ ...hop, onFailure: "dropHop" as const })) });
    proxy.verifyChain.mockImplementation(async () => { calls.push("verify"); return false; });
    calls.length = 0;

    const result = await orchestrator.handleHopStateChange(2, "disconnected");

    expect(result.state).toBe("disconnected");
    expect(calls).toEqual(["blocked", "relay:2", "verify"]);
    expect(orchestrator.events.at(-1)).toMatchObject({ hopPosition: 2, action: "blocked", reason: expect.any(String) });
  });

  it("残存経路の再設定に失敗したら遮断を維持し失敗段位置を記録する", async () => {
    const { orchestrator, proxy, calls, records, plan } = setup();
    for (const record of records) await orchestrator.dependencies.registry.register(record);
    await orchestrator.connectChain({ ...plan, hops: plan.hops.map((hop) => ({ ...hop, onFailure: "dropHop" as const })) });
    proxy.reconfigureAfterDrop.mockImplementation(async (position: number) => { calls.push(`relay:${position}`); throw new Error("apply failed"); });
    calls.length = 0;
    const result = await orchestrator.handleHopStateChange(2, "disconnected");
    expect(result.state).toBe("disconnected");
    expect(calls).toEqual(["blocked", "relay:2"]);
    expect(orchestrator.events.at(-1)).toMatchObject({ hopPosition: 2, action: "blocked", reason: "apply failed", status: { state: "disconnected" } });
  });

  it("dropHop 後の activePlan 位置を保存済み ChainStatus と同じ連番にする", async () => {
    const { orchestrator, records, plan } = setup();
    for (const record of records) await orchestrator.dependencies.registry.register(record);
    await orchestrator.connectChain({ ...plan, hops: plan.hops.map((hop) => ({ ...hop, onFailure: "dropHop" as const })) });
    await orchestrator.handleHopStateChange(2, "disconnected");
    expect([...orchestrator.getActiveDeviceIds().entries()]).toEqual([[1, "outer"], [2, "exit"]]);
    const activePlan = (orchestrator as unknown as { activePlan: ChainPlan }).activePlan;
    expect([...activePlan.hops, activePlan.exit].map(({ position }) => position)).toEqual([1, 2]);
  });

  it("最初の setBlocked が失敗したら遮断確認不能として失敗状態を記録する", async () => {
    const { orchestrator, proxy, records, plan } = setup();
    for (const record of records) await orchestrator.dependencies.registry.register(record);
    proxy.setBlocked.mockRejectedValueOnce(new Error("gateway unavailable"));
    const result = await orchestrator.connectChain(plan);
    expect(result.ok).toBe(false);
    expect(orchestrator.events.at(-1)).toMatchObject({ action: "blocked", reason: expect.stringContaining("遮断状態を確認できません") });
    expect(proxy.connect).not.toHaveBeenCalled();
  });

  it("dropHop の遮断確認に失敗したら再設定・再開せず blockFailed を保存してエラーにする", async () => {
    const { orchestrator, proxy, records, plan } = setup();
    for (const record of records) await orchestrator.dependencies.registry.register(record);
    await orchestrator.connectChain({ ...plan, hops: plan.hops.map((hop) => ({ ...hop, onFailure: "dropHop" as const })) });
    proxy.setBlocked.mockRejectedValueOnce(new Error("gateway unavailable"));
    await expect(orchestrator.handleHopStateChange(2, "disconnected")).rejects.toThrow("gateway unavailable");
    expect(proxy.reconfigureAfterDrop).not.toHaveBeenCalled();
    expect(orchestrator.events.at(-1)).toMatchObject({ status: { state: "blockFailed" }, reason: expect.any(String) });
    expect(getChainStatus()?.state).toBe("blockFailed");
    expect(getChainStatus()?.hops.find((hop) => hop.position === 2)?.state).toBe("unknown");
    const restart = await orchestrator.connectChain(plan);
    expect(restart.ok).toBe(false);
    expect(proxy.connect).toHaveBeenCalledTimes(3);
  });
});
