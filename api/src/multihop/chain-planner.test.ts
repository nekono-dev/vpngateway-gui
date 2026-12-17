// 責務: 経路の指定を、入口から出口の順に並んだ計画へ変換し、候補を段ごとに受け取って（接続名と国も引き継ぐ）、失敗を段の位置つきのエラーで返すことを確かめる。使用済みの接続先の除外、同じ接続先の隣り合わせの拒否、2 提供元が混ざる計画も含む。ログインは見ない。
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
// 出口（US-seattle）を除いても、同じ段の候補が 2 件残る広さ（段どうしが同じ提供元で続く試験に使う）。
const wideProtonHop: LocationCandidate[] = [
  ...protonHop,
  { locationId: "CH-geneva", provider: "protonvpn", values: { Score: 1.5 }, name: "Geneva", country: "CH" },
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
    const candidates = [wideProtonHop, wideProtonHop];
    expect(planChain(spec, input({ candidates, deviceFor: () => undefined }))).toEqual({ ok: false, error: { kind: "plan-unavailable", hopIndex: 0, reason: "device" } });
    // 出口（位置 3）は別のデバイス、段は同じデバイス。2 つ目の段で重複する。
    expect(planChain(spec, input({ candidates, deviceFor: ({ position }) => (position === 3 ? "exit-device" : "same-device") }))).toEqual({ ok: false, error: { kind: "plan-unavailable", hopIndex: 1, reason: "device" } });
  });

  it("未準備（段のデバイスが未登録）かつ候補が空の段は、no-candidate ではなく device の理由つきで plan-unavailable を返す", () => {
    const spec: ChainSpec = {
      exit: { locationId: "US-seattle" },
      hops: [{ selection: "random", hopId: "entry", provider: "protonvpn", onFailure: "blockAll" }],
    };
    expect(planChain(spec, input({ candidates: [[]], deviceFor: ({ position }) => (position === 2 ? "exit-device" : undefined) }))).toEqual({
      ok: false,
      error: { kind: "plan-unavailable", hopIndex: 0, reason: "device" },
    });
  });

  it("準備済みで候補が空の段は、従来どおり no-candidate を返す", () => {
    const spec: ChainSpec = {
      exit: { locationId: "US-seattle" },
      hops: [{ selection: "random", hopId: "entry", provider: "protonvpn", onFailure: "blockAll" }],
    };
    expect(planChain(spec, input({ candidates: [[]] }))).toEqual({ ok: false, error: { kind: "no-candidate", hopIndex: 0 } });
  });

  it("出口のデバイスが無いときは、出口の位置を指す plan-unavailable を返す", () => {
    const result = planChain({ exit: { locationId: "US-seattle" }, hops: [] }, input({ deviceFor: () => undefined }));
    expect(result).toEqual({ ok: false, error: { kind: "plan-unavailable", hopIndex: 0, reason: "device" } });
  });
});

describe("planChain の接続先の選び方（使用済みの除外、決定 20）", () => {
  it("出口で指定した接続先は、自動の段の候補から除かれる", () => {
    // 乱数 0 なら本来は CH-zurich。出口が CH-zurich なので US-seattle になる。
    const spec: ChainSpec = {
      exit: { provider: "protonvpn", locationId: "CH-zurich" },
      hops: [{ selection: "random", hopId: "entry", provider: "protonvpn", onFailure: "blockAll" }],
    };
    const result = planChain(spec, input({ candidates: [protonHop] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.hops[0].locationId).toBe("US-seattle");
  });

  it("手動の段の接続先は、外側の自動の段の候補から除かれる", () => {
    const spec: ChainSpec = {
      exit: { provider: "protonvpn", locationId: "US-seattle" },
      hops: [
        { selection: "random", hopId: "entry", provider: "adguardvpn", onFailure: "blockAll" },
        { selection: "manual", hopId: "second", provider: "adguardvpn", manualLocationId: "JP-tokyo", onFailure: "blockAll" },
      ],
    };
    const result = planChain(spec, input({ candidates: [adguardHop, adguardHop] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.hops.map((hop) => hop.locationId)).toEqual(["US-lasvegas", "JP-tokyo"]);
  });

  it("同じ提供元の「プロバイダ選択」2 段は、別の接続先になる", () => {
    const spec: ChainSpec = {
      exit: { provider: "protonvpn", locationId: "US-seattle" },
      hops: [
        { selection: "provider", hopId: "entry", provider: "adguardvpn", onFailure: "blockAll" },
        { selection: "provider", hopId: "middle", provider: "adguardvpn", onFailure: "blockAll" },
      ],
    };
    const result = planChain(spec, input({ candidates: [adguardHop, adguardHop] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // 1 段目は ping が最小の JP-tokyo、2 段目は残りの US-lasvegas。
    expect(result.value.hops.map((hop) => hop.locationId)).toEqual(["JP-tokyo", "US-lasvegas"]);
  });
});

describe("planChain の 2 提供元が混ざる計画", () => {
  it("段ごとに違う提供元を、段ごとの規則と候補で計画する", () => {
    const spec: ChainSpec = {
      exit: { locationId: "US-seattle" },
      hops: [
        { selection: "random", hopId: "entry", provider: "adguardvpn", onFailure: "blockAll" },
        { selection: "provider", hopId: "middle", provider: "exit", onFailure: "blockAll" },
      ],
    };
    const result = planChain(spec, input({ candidates: [adguardHop, protonHop] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.hops.map((hop) => [hop.position, hop.provider, hop.locationId])).toEqual([
      [1, "adguardvpn", "JP-tokyo"],
      [2, "protonvpn", "CH-zurich"],
    ]);
    expect(result.value.exit.provider).toBe("protonvpn");
  });

  it("混ざる提供元のうち一方がプランで使えないと、その段の位置で plan-unavailable を返す", () => {
    const spec: ChainSpec = {
      exit: { locationId: "US-seattle" },
      hops: [
        { selection: "random", hopId: "entry", provider: "protonvpn", onFailure: "blockAll" },
        { selection: "random", hopId: "middle", provider: "adguardvpn", onFailure: "blockAll" },
      ],
    };
    const result = planChain(spec, input({ candidates: [protonHop, adguardHop], supports: (provider) => provider !== "adguardvpn" }));
    expect(result).toEqual({ ok: false, error: { kind: "plan-unavailable", hopIndex: 1, reason: "plan" } });
  });
});

describe("planChain の同じ接続先の隣り合わせ（5.4 の実測）", () => {
  it("手動で隣り合う段が同じ接続先なら、内側の段の位置で拒否する", () => {
    const spec: ChainSpec = {
      exit: { provider: "protonvpn", locationId: "US-seattle" },
      hops: [
        { selection: "manual", hopId: "entry", provider: "adguardvpn", manualLocationId: "JP-tokyo", onFailure: "blockAll" },
        { selection: "manual", hopId: "second", provider: "adguardvpn", manualLocationId: "JP-tokyo", onFailure: "blockAll" },
      ],
    };
    expect(planChain(spec, input())).toEqual({ ok: false, error: { kind: "adjacent-same-location", hopIndex: 1 } });
  });

  it("出口と隣り合う手動の段が同じ接続先なら、出口の位置（段数）で拒否する", () => {
    const spec: ChainSpec = {
      exit: { provider: "adguardvpn", locationId: "JP-tokyo" },
      hops: [{ selection: "manual", hopId: "entry", provider: "adguardvpn", manualLocationId: "JP-tokyo", onFailure: "blockAll" }],
    };
    expect(planChain(spec, input())).toEqual({ ok: false, error: { kind: "adjacent-same-location", hopIndex: 1 } });
  });

  it("隣り合わない手動の段が同じ接続先なら、拒否しない", () => {
    const spec: ChainSpec = {
      exit: { provider: "protonvpn", locationId: "US-seattle" },
      hops: [
        { selection: "manual", hopId: "entry", provider: "adguardvpn", manualLocationId: "JP-tokyo", onFailure: "blockAll" },
        { selection: "manual", hopId: "middle", provider: "adguardvpn", manualLocationId: "US-lasvegas", onFailure: "blockAll" },
        { selection: "manual", hopId: "last", provider: "adguardvpn", manualLocationId: "JP-tokyo", onFailure: "blockAll" },
      ],
    };
    // 段ごとに候補を渡す（3 段とも adguard の候補を持つ）。
    const result = planChain(spec, input({ candidates: [adguardHop, adguardHop, adguardHop] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.hops.map((hop) => hop.locationId)).toEqual(["JP-tokyo", "US-lasvegas", "JP-tokyo"]);
  });
});
