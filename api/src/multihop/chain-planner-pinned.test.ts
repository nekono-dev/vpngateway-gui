// 責務: 計画器に、変えない段の既存の接続先（pinned）を渡したとき、その段は再び選ばれず、残りの自動の段は pinned の接続先を候補から除くことを確かめる（選び方の変更で他の段を保つため）。
import { describe, expect, it } from "vitest";
import type { ChainSpec } from "./chain-spec.js";
import { planChain, type HopPlan, type PlanInput } from "./chain-planner.js";
import type { LocationCandidate } from "./hop-selector.js";

const cand = (locationId: string, ping: number): LocationCandidate => ({ locationId, provider: "adguardvpn", values: { ping }, name: locationId, country: "jp" });

const spec: ChainSpec = {
  exit: { locationId: "us-ny" },
  hops: [
    { selection: "provider", hopId: "hop1", provider: "exit", onFailure: "blockAll" },
    { selection: "provider", hopId: "hop2", provider: "exit", onFailure: "blockAll" },
  ],
};

// hop1 は既存の接続先として jp-tokyo（ping 5）を持つ。自動で選ぶなら最小の jp-osaka（ping 1）になるため、pinned でなければ結果が変わる。
const pinnedFirst: HopPlan = {
  position: 1, locationId: "jp-tokyo", name: "tokyo", country: "jp", provider: "adguardvpn", hopId: "hop1", deviceId: "device-hop1-1", selection: "provider", onFailure: "blockAll",
};

function input(overrides: Partial<PlanInput> = {}): PlanInput {
  return {
    exitProvider: "adguardvpn",
    // hop1 の候補は jp-osaka が最小、hop2 の候補も jp-osaka が最小。pinned の hop1 が jp-osaka を使うと、hop2 は次点へ回る。
    candidates: [[cand("jp-osaka", 1), cand("jp-tokyo", 5)], [cand("jp-osaka", 1), cand("sg", 9)]],
    rng: () => 0,
    ruleFor: () => ({ value: "ping" }),
    supports: () => true,
    deviceFor: ({ hopId, position }) => `device-${hopId}-${position}`,
    ...overrides,
  };
}

describe("計画器の pinned（変えない段の接続先を保つ）", () => {
  it("pinned の段は再び選ばず既存の接続先（jp-tokyo）を使い、残りの自動の段はその接続先を除いて次点（jp-osaka）を選ぶ", () => {
    const result = planChain(spec, input({ pinned: [pinnedFirst, undefined] }));
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.hops.map((hop) => hop.locationId)).toEqual(["jp-tokyo", "jp-osaka"]);
  });
});
