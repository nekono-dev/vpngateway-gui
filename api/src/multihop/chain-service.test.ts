// 責務: 経路の要求（接続・切断・状態・段変更の拒否）が計画・実行・状態保存へ正しく結び付くことを、fake の proxy で確かめる。

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ChainRequestError, ChainService } from "./chain-service.js";
import { DeviceRegistry, type DeviceRegistration } from "./device-registry.js";
import { getChainStatus, saveChainStatus } from "./chain-state-store.js";
import type { ChainSpec } from "./chain-spec.js";
import { parseProfileFile } from "../profile/profile-loader.js";
import type { Provider } from "../providers/provider-registry.js";
import type { LocationCatalog } from "../locations/location-catalog.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  delete process.env.STATE_DIR;
});

const profile = parseProfileFile(join(import.meta.dirname, "../../../vendors/adguardvpn/profile.json"));
const provider: Provider = { id: "provider-a", displayName: "Provider A", profile };
const catalog: LocationCatalog = {
  "provider-a": [
    { locationId: "loc-exit", provider: "provider-a", values: { ping: 5 } },
    { locationId: "loc-hop", provider: "provider-a", values: { ping: 3 } },
  ],
};
const registrations: Record<string, DeviceRegistration> = {
  "exit:provider-a": { deviceId: "exit:provider-a", provider: "provider-a", mac: "02:00:00:00:00:01", volume: "volume-exit", runnerSlot: "slot-exit", runnerImage: "runner", runnerNetwork: "network", dataPath: "/data" },
  "hop:hop1": { deviceId: "hop:hop1", provider: "provider-a", mac: "02:00:00:00:00:02", volume: "volume-hop1", runnerSlot: "slot-hop1", runnerImage: "runner", runnerNetwork: "network", dataPath: "/data" },
};

interface SetupOptions {
  failConnectAt?: string;
  hopLoginState?: "loggedIn" | "notLoggedIn";
  controlAvailable?: boolean;
}

async function setup(options: SetupOptions = {}) {
  const dir = mkdtempSync(join(tmpdir(), "chain-service-")); dirs.push(dir);
  process.env.STATE_DIR = dir;
  const registry = new DeviceRegistry(join(dir, "devices.json"));
  for (const registration of Object.values(registrations)) {
    await registry.register(registration);
    await registry.setLoginState(registration.deviceId, registration.deviceId === "hop:hop1" ? (options.hopLoginState ?? "loggedIn") : "loggedIn");
  }
  const calls: string[] = [];
  const proxyClient = {
    setBlocked: async (blocked: boolean) => { calls.push(blocked ? "blocked" : "open"); },
    setDefaultRoute: async (hop: { hopId: string }) => { calls.push(`route:${hop.hopId}`); },
    connect: async (hop: { hopId: string }) => { calls.push(`connect:${hop.hopId}`); if (hop.hopId === options.failConnectAt) throw new Error("connect failed"); },
    disconnect: async (hop: { hopId: string }) => { calls.push(`disconnect:${hop.hopId}`); },
    measureAndApplyExitMtu: async () => { calls.push("mtu"); return { ok: true as const, value: { payloadMax: 1400, tunnelMtu: 1428 } }; },
  };
  const service = new ChainService({
    registry,
    proxyClient,
    readLoginOutput: async () => ({ exitCode: 0, output: "Account status" }),
    profileFor: () => profile,
    prepareSlot: async (hop) => { calls.push(`slot:${hop.hopId}`); return { status: "done" as const }; },
    providers: () => [provider],
    catalog: async () => catalog,
    registrationFor: (deviceId) => registrations[deviceId] as DeviceRegistration,
    controlAvailable: () => options.controlAvailable ?? true,
    rng: () => 0,
  });
  return { service, calls };
}

const manualHop = { selection: "manual" as const, hopId: "hop1", provider: "provider-a", manualLocationId: "loc-hop", onFailure: "blockAll" as const };
const manualSpec: ChainSpec = { exit: { locationId: "loc-exit" }, hops: [manualHop] };

async function captureError(promise: Promise<unknown>): Promise<ChainRequestError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ChainRequestError) return error;
    throw error;
  }
  throw new Error("expected a ChainRequestError");
}

describe("ChainService", () => {
  it("接続要求で、外段から順に接続して状態を返す", async () => {
    const { service, calls } = await setup();
    const status = await service.connect(manualSpec);
    expect(status).toEqual({
      state: "connected",
      hops: [
        { position: 1, locationId: "loc-hop", provider: "provider-a", selection: "manual", state: "connected", onFailure: "blockAll" },
        { position: 2, locationId: "loc-exit", provider: "provider-a", selection: "manual", state: "connected", onFailure: "blockAll" },
      ],
      exitMtu: 1428,
    });
    expect(calls).toEqual(["blocked", "slot:hop1", "route:hop1", "connect:hop1", "slot:exit", "route:exit", "connect:exit", "mtu", "open"]);
    expect(getChainStatus()).toMatchObject({ state: "connected" });
  });

  it("出口の接続先が候補にないと、接続を始めず 422 を返す", async () => {
    const { service, calls } = await setup();
    const error = await captureError(service.connect({ ...manualSpec, exit: { locationId: "loc-unknown" } }));
    expect(error).toMatchObject({ statusCode: 422, error: "chain_exit_not_found" });
    expect(calls).toEqual([]);
  });

  it("段の候補がないと、接続を始めず段の位置を添えて 422 を返す", async () => {
    const { service, calls } = await setup();
    const error = await captureError(service.connect({ ...manualSpec, hops: [{ ...manualHop, manualLocationId: "loc-missing" }] }));
    expect(error).toMatchObject({ statusCode: 422, error: "chain_no_candidate", hopIndex: 0 });
    expect(calls).toEqual([]);
  });

  it("段のログインが失われていると、接続を始めず 409 relogin_required を返す", async () => {
    const { service, calls } = await setup({ hopLoginState: "notLoggedIn" });
    const error = await captureError(service.connect(manualSpec));
    expect(error).toMatchObject({ statusCode: 409, error: "relogin_required", hopIndex: 0 });
    expect(calls).toEqual([]);
  });

  it("途中の段の接続が失敗したら 502 を返し、LAN の遮断を維持する", async () => {
    const { service, calls } = await setup({ failConnectAt: "hop1" });
    const error = await captureError(service.connect(manualSpec));
    expect(error).toMatchObject({ statusCode: 502, error: "chain_connect_failed" });
    expect(calls).toEqual(["blocked", "slot:hop1", "route:hop1", "connect:hop1", "blocked"]);
    expect(getChainStatus()).toMatchObject({ state: "blocked" });
  });

  it("制御口が未接続のときは、どの処理も始めずに 501 を返す", async () => {
    const { service, calls } = await setup({ controlAvailable: false });
    const error = await captureError(service.connect(manualSpec));
    expect(error).toMatchObject({ statusCode: 501, error: "chain_control_unavailable" });
    expect(calls).toEqual([]);
  });

  it("同じ段名が二度あると 400 を返す", async () => {
    const { service } = await setup();
    const error = await captureError(service.connect({ ...manualSpec, hops: [manualHop, manualHop] }));
    expect(error).toMatchObject({ statusCode: 400, error: "invalid_input" });
  });

  it("経路が無いときの状態取得は、proxy に問い合わせずに切断を返す", async () => {
    const { service, calls } = await setup();
    expect(await service.status()).toEqual({ state: "disconnected", hops: [] });
    expect(calls).toEqual([]);
  });

  it("切断は接続済みの経路がないとき、proxy に触れず切断を返す", async () => {
    const { service, calls } = await setup({ controlAvailable: false });
    saveChainStatus({ state: "disconnected", hops: [] });
    expect(await service.disconnect()).toEqual({ state: "disconnected", hops: [] });
    expect(calls).toEqual([]);
  });

  it("読み取り専用の段（ランダム・プロバイダ選択）の変更は理由つきで拒否する", async () => {
    const { service } = await setup();
    saveChainStatus({ state: "connected", hops: [{ position: 1, locationId: "loc-hop", provider: "provider-a", selection: "random", state: "connected", onFailure: "blockAll" }] });
    const error = await captureError(service.changeHop(1, "manual"));
    expect(error).toMatchObject({ statusCode: 409, error: "hop_read_only" });
    expect(error.message).toContain("変更できません");
  });

  it("手動選択の段の変更は、再接続が必要な理由を返す", async () => {
    const { service } = await setup();
    saveChainStatus({ state: "connected", hops: [{ position: 1, locationId: "loc-hop", provider: "provider-a", selection: "manual", state: "connected", onFailure: "blockAll" }] });
    const error = await captureError(service.changeHop(1, "random"));
    expect(error).toMatchObject({ statusCode: 409, error: "chain_reconnect_required" });
  });

  it("存在しない段の変更は 404 を返す", async () => {
    const { service } = await setup();
    saveChainStatus({ state: "connected", hops: [] });
    const error = await captureError(service.changeHop(3, "manual"));
    expect(error).toMatchObject({ statusCode: 404, error: "hop_not_found" });
  });
});
