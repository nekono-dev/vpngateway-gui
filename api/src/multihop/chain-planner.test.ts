// 責務: 経路の指定を、外段から並んだ計画へ変換し、失敗を段の位置つきのエラーで返すことを確かめる。
import { describe, expect, it } from "vitest";
import type { ChainSpec } from "./chain-spec.js";
import { planChain, type PlanInput } from "./chain-planner.js";
import type { LocationCandidate } from "./hop-selector.js";

const candidates: LocationCandidate[] = [
  { locationId: "JP-tokyo", provider: "adguardvpn", values: { ping: 4 } },
  { locationId: "CH-zurich", provider: "protonvpn", values: { Score: 0.8 } },
  { locationId: "US-seattle", provider: "protonvpn", values: { Score: 2.4 } },
];

function input(overrides: Partial<PlanInput> = {}): PlanInput {
  return {
    exitLocationId: "US-seattle",
    exitProvider: "protonvpn",
    candidates,
    rng: () => 0,
    ruleFor: (provider) => (provider === "adguardvpn" ? { value: "ping" } : { value: "Score" }),
    loggedIn: () => "loggedIn",
    supports: () => true,
    deviceFor: ({ hopId, position }) => `device-${hopId}-${position}`,
    ...overrides,
  };
}

describe("planChain", () => {
  it("段数 1（出口だけ）は、入口を持たない計画になる", () => {
    const spec: ChainSpec = { exit: { locationId: "US-seattle" }, hops: [] };
    const result = planChain(spec, input());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.hops).toEqual([]);
    expect(result.value.exit.locationId).toBe("US-seattle");
    expect(result.value.exit.position).toBe(0);
  });

  it("段の計画は、外段から内段の順に並び、位置は出口からの距離を表す", () => {
    const spec: ChainSpec = {
      exit: { locationId: "US-seattle" },
      hops: [
        { selection: "random", hopId: "test-hop", provider: "any", onFailure: "blockAll" }, // 出口の 1 つ前（位置 1）
        { selection: "provider", hopId: "test-hop", provider: "adguardvpn", onFailure: "dropHop" }, // 位置 2（最外段）
      ],
    };
    const result = planChain(spec, input());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.hops.map((hop) => hop.position)).toEqual([2, 1]);
    expect(result.value.hops[0].provider).toBe("adguardvpn");
    expect(result.value.hops[0].onFailure).toBe("dropHop");
    expect(result.value.hops[1].onFailure).toBe("blockAll");
  });

  it("候補が無い段は、段の位置つきの no-candidate を返す", () => {
    const spec: ChainSpec = {
      exit: { locationId: "US-seattle" },
      hops: [{ selection: "manual", hopId: "test-hop", provider: "exit", manualLocationId: "DE-berlin", onFailure: "blockAll" }],
    };
    expect(planChain(spec, input())).toEqual({ ok: false, error: { kind: "no-candidate", hopIndex: 0 } });
  });

  it("ログインが失われている提供元の段は、relogin-required を段の位置つきで返す", () => {
    const spec: ChainSpec = {
      exit: { locationId: "US-seattle" },
      hops: [{ selection: "random", hopId: "test-hop", provider: "adguardvpn", onFailure: "blockAll" }],
    };
    const result = planChain(spec, input({ loggedIn: (deviceId) => deviceId.includes("test-hop") ? "notLoggedIn" : "loggedIn" }));
    expect(result).toEqual({ ok: false, error: { kind: "relogin-required", hopIndex: 0 } });
  });

  it.each(["notLoggedIn", "unknown"] as const)("%s の段は fail closed で位置つき relogin-required にする", (status) => {
    const spec: ChainSpec = {
      exit: { locationId: "US-seattle" },
      hops: [{ selection: "random", hopId: "test-hop", provider: "adguardvpn", onFailure: "blockAll" }],
    };
    const result = planChain(spec, input({ loggedIn: (deviceId) => deviceId.includes("test-hop") ? status : "loggedIn" }));
    expect(result).toEqual({ ok: false, error: { kind: "relogin-required", hopIndex: 0 } });
  });

  it("プランで利用できない提供元の段は、plan-unavailable を理由つきで返す", () => {
    const spec: ChainSpec = {
      exit: { locationId: "US-seattle" },
      hops: [{ selection: "random", hopId: "test-hop", provider: "adguardvpn", onFailure: "blockAll" }],
    };
    const result = planChain(spec, input({ supports: (provider) => provider !== "adguardvpn" }));
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error).toEqual({ kind: "plan-unavailable", hopIndex: 0, reason: "plan" });
  });

  it("同じ提供元の複数段は異なるデバイスを使い、ログイン確認もデバイス単位で行う", () => {
    const spec: ChainSpec = {
      exit: { locationId: "US-seattle" },
      hops: [
        { selection: "manual", hopId: "near", provider: "exit", manualLocationId: "US-seattle", onFailure: "blockAll" },
        { selection: "manual", hopId: "far", provider: "exit", manualLocationId: "US-seattle", onFailure: "blockAll" },
      ],
    };
    const lookups: string[] = [];
    const result = planChain(spec, input({
      deviceFor: ({ hopId, position }) => `device-${hopId}-${position}`,
      loggedIn: (deviceId) => { lookups.push(deviceId); return "loggedIn"; },
    }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.hops.map((hop) => hop.deviceId)).toEqual(["device-far-2", "device-near-1"]);
    expect(new Set([...result.value.hops, result.value.exit].map((hop) => hop.deviceId)).size).toBe(3);
    expect(lookups).toContain("device-near-1");
    expect(lookups).toContain("device-far-2");
  });

  it.each(["notLoggedIn", "unknown"] as const)("出口デバイスが %s なら出口位置で relogin-required にする", (status) => {
    const result = planChain({ exit: { locationId: "US-seattle" }, hops: [] }, input({ loggedIn: (deviceId) => deviceId === "device-exit-0" ? status : "loggedIn" }));
    expect(result).toEqual({ ok: false, error: { kind: "relogin-required", hopIndex: -1 } });
  });

  it("選び方の規則が宣言されていない提供元の段は、plan-unavailable を返す", () => {
    const spec: ChainSpec = {
      exit: { locationId: "US-seattle" },
      hops: [{ selection: "provider", hopId: "test-hop", provider: "protonvpn", onFailure: "blockAll" }],
    };
    const result = planChain(spec, input({ ruleFor: () => undefined }));
    expect(result).toEqual({ ok: false, error: { kind: "plan-unavailable", hopIndex: 0, reason: "rule-missing" } });
  });
  it("提供元を「どれでも」にして選ばれた候補がログインしていない提供元なら、relogin-required を返す", () => {
    const spec: ChainSpec = {
      exit: { locationId: "US-seattle" },
      hops: [{ selection: "random", hopId: "test-hop", provider: "any", onFailure: "blockAll" }],
    };
    // rng 0 で先頭の候補（adguardvpn の JP-tokyo）が選ばれる。その提供元はログインしていない。
    const result = planChain(spec, input({ loggedIn: (deviceId) => deviceId.includes("test-hop") ? "notLoggedIn" : "loggedIn" }));
    expect(result).toEqual({ ok: false, error: { kind: "relogin-required", hopIndex: 0 } });
  });
});
