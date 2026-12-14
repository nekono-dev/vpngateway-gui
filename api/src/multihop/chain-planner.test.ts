// 責務: 経路の指定を、入口から出口の順に並んだ計画へ変換し、候補を段ごとに受け取って（接続名と国も引き継ぐ）、失敗を段の位置つきのエラーで返すことを確かめる。ログインは見ない。
import { describe, expect, it } from "vitest";
import type { ChainSpec } from "./chain-spec.js";
import { planChain, type PlanInput } from "./chain-planner.js";
import type { LocationCandidate } from "./hop-selector.js";

const adguardHop: LocationCandidate[] = [
  { locationId: "JP-tokyo", provider: "adguardvpn", values: { ping: 4 }, name: "Tokyo", country: "JP" },
  { locationId: "US-lasvegas", provider: "adguardvpn", values: { ping: 153 }, name: "Las Vegas", country: "US" },
];
const protonHop: LocationCandidate[] = [
  { locationId: "CH-zurich", provider: "protonvpn", values: { Score: 0.8 }, name: "Zurich", country: "CH" },
  { locationId: "US-seattle", provider: "protonvpn", values: { Score: 2.4 }, name: "Seattle", country: "US" },
];

function input(overrides: Partial<PlanInput> = {}): PlanInput {
  return {
    exitProvider: "protonvpn",
    candidates: [adguardHop, protonHop],
    rng: () => 0,
    ruleFor: (provider) => (provider === "adguardvpn" ? { value: "ping" } : { value: "Score" }),
    supports: () => true,
    deviceFor: ({ hopId, position }) => `device-${hopId}-${position}`,
    ...overrides,
  };
}

describe("planChain", () => {
  it("総段数 1（出口だけ）は、入口を持たず出口を位置 1 にした計画になる", () => {
    const spec: ChainSpec = { exit: { provider: "protonvpn", locationId: "US-seattle" }, hops: [] };
    const result = planChain(spec, input({ candidates: [] }));
    expect(result).toEqual({
      ok: true,
      value: {
        hops: [],
        exit: { position: 1, locationId: "US-seattle", provider: "protonvpn", hopId: "exit", deviceId: "device-exit-1", selection: "manual", onFailure: "blockAll" },
      },
    });
  });

  it("総段数 3（入口 2 段＋出口）の計画は入口から出口の順に並び、位置は入口が 1、出口が 3 になる", () => {
    const spec: ChainSpec = {
      exit: { locationId: "US-lasvegas" },
      hops: [
        { selection: "manual", hopId: "entry", provider: "adguardvpn", manualLocationId: "JP-tokyo", onFailure: "dropHop" },
        { selection: "provider", hopId: "middle", provider: "exit", onFailure: "blockAll" },
      ],
    };
    const result = planChain(spec, input());
    expect(result).toEqual({
      ok: true,
      value: {
        hops: [
          { position: 1, locationId: "JP-tokyo", name: "Tokyo", country: "JP", provider: "adguardvpn", hopId: "entry", deviceId: "device-entry-1", selection: "manual", onFailure: "dropHop" },
          { position: 2, locationId: "CH-zurich", name: "Zurich", country: "CH", provider: "protonvpn", hopId: "middle", deviceId: "device-middle-2", selection: "provider", onFailure: "blockAll" },
        ],
        exit: { position: 3, locationId: "US-lasvegas", provider: "protonvpn", hopId: "exit", deviceId: "device-exit-3", selection: "manual", onFailure: "blockAll" },
      },
    });
  });

  it("出口の提供元を省略すると選択中の提供元を使い、接続先を省略すると出口の接続先は未定（自動接続）になる", () => {
    const result = planChain({ exit: {}, hops: [] }, input({ exitProvider: "adguardvpn", candidates: [] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.exit.provider).toBe("adguardvpn");
    expect(result.value.exit.locationId).toBeUndefined();
  });

  it("提供元の exit の段は、指定された出口の提供元を使う", () => {
    const spec: ChainSpec = {
      exit: { provider: "adguardvpn" },
      hops: [{ selection: "provider", hopId: "entry", provider: "exit", onFailure: "blockAll" }],
    };
    const result = planChain(spec, input({ exitProvider: "protonvpn", candidates: [adguardHop] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.hops[0]).toMatchObject({ provider: "adguardvpn", locationId: "JP-tokyo" });
  });

  it("候補が無い段は、その段の位置（入口からの順番）つきの no-candidate を返す", () => {
    const spec: ChainSpec = {
      exit: { locationId: "US-seattle" },
      hops: [
        { selection: "random", hopId: "entry", provider: "protonvpn", onFailure: "blockAll" },
        { selection: "manual", hopId: "second", provider: "exit", manualLocationId: "DE-berlin", onFailure: "blockAll" },
      ],
    };
    expect(planChain(spec, input({ candidates: [protonHop, protonHop] }))).toEqual({ ok: false, error: { kind: "no-candidate", hopIndex: 1 } });
  });

  it("プランで利用できない提供元の段は、段の位置と plan の理由つきで plan-unavailable を返す", () => {
    const spec: ChainSpec = {
      exit: { locationId: "US-seattle" },
      hops: [{ selection: "random", hopId: "entry", provider: "adguardvpn", onFailure: "blockAll" }],
    };
    const result = planChain(spec, input({ supports: (provider) => provider !== "adguardvpn" }));
    expect(result).toEqual({ ok: false, error: { kind: "plan-unavailable", hopIndex: 0, reason: "plan" } });
  });

  it("選び方の規則が宣言されていない提供元の段は、rule-missing の理由つきで plan-unavailable を返す", () => {
    const spec: ChainSpec = {
      exit: { locationId: "US-seattle" },
      hops: [{ selection: "provider", hopId: "entry", provider: "protonvpn", onFailure: "blockAll" }],
    };
    const result = planChain(spec, input({ ruleFor: () => undefined }));
    expect(result).toEqual({ ok: false, error: { kind: "plan-unavailable", hopIndex: 0, reason: "rule-missing" } });
  });

  it("段のデバイスが無い、または同じデバイスを 2 回使う段は、device の理由つきで plan-unavailable を返す", () => {
    const spec: ChainSpec = {
      exit: { locationId: "US-seattle" },
      hops: [
        { selection: "random", hopId: "entry", provider: "protonvpn", onFailure: "blockAll" },
        { selection: "random", hopId: "second", provider: "protonvpn", onFailure: "blockAll" },
      ],
    };
    const candidates = [protonHop, protonHop];
    expect(planChain(spec, input({ candidates, deviceFor: () => undefined }))).toEqual({ ok: false, error: { kind: "plan-unavailable", hopIndex: 0, reason: "device" } });
    // 出口（位置 3）は別のデバイス、段は同じデバイス。2 つ目の段で重複する。
    expect(planChain(spec, input({ candidates, deviceFor: ({ position }) => (position === 3 ? "exit-device" : "same-device") }))).toEqual({ ok: false, error: { kind: "plan-unavailable", hopIndex: 1, reason: "device" } });
  });

  it("出口のデバイスが無いときは、出口の位置を指す plan-unavailable を返す", () => {
    const result = planChain({ exit: { locationId: "US-seattle" }, hops: [] }, input({ deviceFor: () => undefined }));
    expect(result).toEqual({ ok: false, error: { kind: "plan-unavailable", hopIndex: 0, reason: "device" } });
  });
});
