// 責務: 接続先を選べないプランの段が自動接続の計画になることと、使えない段を今の経路に触れる前に断ることを確かめる。

import { describe, expect, it, vi } from "vitest";
import type { Provider } from "../providers/provider-registry.js";
import { planChain, type HopPlan } from "./chain-planner.js";
import type { HopSpec } from "./chain-spec.js";
import type { DeviceRegistry } from "./device-registry.js";
import { deviceIdFor, DeviceService, type StageAccount } from "./device-service.js";

const auto: HopSpec = { hopId: "hop-1", provider: "free", selection: "provider", onFailure: "blockAll" };

describe("接続先を選べないプラン", () => {
  const plan = (hop: HopSpec, pinned?: HopPlan) => planChain({ exit: { locationId: "jp-tokyo" }, hops: [hop] }, {
    exitProvider: "paid", candidates: [[]], restricted: [pinned === undefined], rng: () => 0, ruleFor: () => undefined, supports: () => true, deviceFor: ({ hopId }) => `dev-${hopId}`, pinned: [pinned],
  });

  it("段は接続先を持たない自動接続の計画になり、つなぎ直さない段はそのまま残る。接続先の指定は断る", () => {
    const planned = plan(auto);
    expect(planned.ok && planned.value.hops).toMatchObject([{ hopId: "hop-1", provider: "free", deviceId: "dev-hop-1" }]);
    expect(planned.ok && planned.value.hops[0].locationId).toBeUndefined();
    const kept = plan(auto, { position: 1, hopId: "hop-1", deviceId: "dev-hop-1", provider: "free", selection: "provider", onFailure: "blockAll", name: "Osaka" });
    expect(kept.ok && kept.value.hops).toMatchObject([{ name: "Osaka" }]);
    expect(plan({ hopId: "hop-1", provider: "free", selection: "manual", manualLocationId: "jp-osaka", onFailure: "blockAll" })).toMatchObject({ ok: false, error: { kind: "plan-unavailable", hopIndex: 0 } });
  });

  it("出口と段のログインとプランを、候補の取得の前に確かめる", async () => {
    const hopDevice = deviceIdFor({ provider: "free", role: "hop", hopId: "hop-1" });
    const inspect = async (hop: StageAccount, exit: StageAccount) => {
      const fetchCandidates = vi.fn(async () => []);
      const service = new DeviceService({
        registry: { get: async (deviceId: string) => ({ deviceId, provider: "free", role: "hop", hopId: "hop-1", mac: "" }) } as unknown as DeviceRegistry,
        slot: { place: async () => ({ status: "done" }), remove: vi.fn() }, providerIds: () => ["free", "paid"], findProvider: (id) => ({ id }) as Provider,
        session: { status: vi.fn(), login: vi.fn(), logout: vi.fn() }, usedDeviceIds: () => new Set(), exclusive: (task) => task(), fetchCandidates,
        checkAccount: async (_provider, deviceId) => (deviceId === hopDevice ? hop : exit),
      });
      return { result: await service.hopCandidates({ exitProvider: "paid", hops: [auto], exitHasLocation: true }), fetched: fetchCandidates.mock.calls.length };
    };
    const ready = { login: "loggedIn", restricted: false } as const;
    expect(await inspect({ ...ready, restricted: true }, ready)).toEqual({ result: { ok: true, value: [{ restricted: true, candidates: [] }] }, fetched: 0 });
    expect((await inspect({ ...ready, login: "notLoggedIn" }, ready)).result).toEqual({ ok: false, error: { position: 1, reason: "login" } });
    expect((await inspect(ready, { ...ready, login: "unknown" })).result).toEqual({ ok: false, error: { position: 2, reason: "unknown" } });
    expect((await inspect(ready, { ...ready, restricted: true })).result).toEqual({ ok: false, error: { position: 2, reason: "plan" } });
  });
});
