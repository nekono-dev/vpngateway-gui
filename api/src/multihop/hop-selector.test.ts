// 責務: 段ごとの接続先の選び方（ランダム・プロバイダ選択・手動選択）が、仕様どおりの接続先を返し、自動の選び方が使用済みの接続先を除くことを確かめる。
import { describe, expect, it } from "vitest";
import { destinationKey, resolveHop, type HopSelectionContext, type LocationCandidate } from "./hop-selector.js";

const pool: LocationCandidate[] = [
  { locationId: "JP-tokyo", provider: "adguardvpn", values: { ping: 4 } },
  { locationId: "US-lasvegas", provider: "adguardvpn", values: { ping: 153 } },
  { locationId: "CH-zurich", provider: "protonvpn", values: { Score: 0.8 } },
  { locationId: "US-seattle", provider: "protonvpn", values: { Score: 2.4 } },
];

// 提供元ごとの選ぶ規則（profile の hopSelection に相当）。ProtonVPN は Score、AdGuard VPN は ping の最小。
const ruleFor = (provider: string): { value: string } | undefined =>
  provider === "adguardvpn" ? { value: "ping" } : provider === "protonvpn" ? { value: "Score" } : undefined;

// used は使用済みの接続先（destinationKey の形）の並び。
function ctx(rng: () => number, exitProvider: string, candidates: LocationCandidate[] = pool, used: string[] = []): HopSelectionContext {
  return { exitProvider, candidates, rng, ruleFor, used: new Set(used) };
}

describe("resolveHop", () => {
  it("ランダムは出口と同じ提供元の候補から、乱数に従って 1 つ選ぶ", () => {
    const first = resolveHop({ selection: "random", hopId: "test-hop", provider: "exit", onFailure: "blockAll" }, ctx(() => 0, "protonvpn"));
    const last = resolveHop({ selection: "random", hopId: "test-hop", provider: "exit", onFailure: "blockAll" }, ctx(() => 0.999, "protonvpn"));
    expect(first).toEqual({ ok: true, value: pool[2] });
    expect(last).toEqual({ ok: true, value: pool[3] });
  });

  it("ランダムで提供元を明示すると、その提供元の候補だけから選ぶ", () => {
    const result = resolveHop({ selection: "random", hopId: "test-hop", provider: "adguardvpn", onFailure: "blockAll" }, ctx(() => 0.999, "protonvpn"));
    expect(result).toEqual({ ok: true, value: pool[1] });
  });

  it("プロバイダ選択で提供元が exit のときは、出口と同じ提供元の候補から規則で最小を選ぶ", () => {
    const result = resolveHop({ selection: "provider", hopId: "test-hop", provider: "exit", onFailure: "blockAll" }, ctx(() => 0, "protonvpn"));
    expect(result).toEqual({ ok: true, value: pool[2] }); // CH-zurich（Score 0.8）
  });

  it("プロバイダ選択で提供元を明示すると、その提供元の規則で選ぶ", () => {
    const result = resolveHop({ selection: "provider", hopId: "test-hop", provider: "adguardvpn", onFailure: "blockAll" }, ctx(() => 0, "protonvpn"));
    expect(result).toEqual({ ok: true, value: pool[0] }); // JP-tokyo（ping 4）
  });

  it("値なし候補を最小値選択から除外する", () => {
    const result = resolveHop(
      { selection: "provider", hopId: "test-hop", provider: "protonvpn", onFailure: "blockAll" },
      ctx(() => 0, "protonvpn", [
        { locationId: "missing", provider: "protonvpn", values: {} },
        { locationId: "valid", provider: "protonvpn", values: { Score: 4 } },
      ]),
    );
    expect(result).toEqual({ ok: true, value: { locationId: "valid", provider: "protonvpn", values: { Score: 4 } } });
  });

  it("手動選択は指定された接続先をそのまま返す", () => {
    const result = resolveHop(
      { selection: "manual", hopId: "test-hop", provider: "exit", manualLocationId: "US-lasvegas", onFailure: "dropHop" },
      ctx(() => 0, "protonvpn"),
    );
    expect(result).toEqual({ ok: true, value: pool[1] });
  });

  it("手動選択で指定先が候補に無ければ no-candidate を返す", () => {
    const result = resolveHop(
      { selection: "manual", hopId: "test-hop", provider: "exit", manualLocationId: "DE-berlin", onFailure: "blockAll" },
      ctx(() => 0, "protonvpn"),
    );
    expect(result).toEqual({ ok: false, error: { kind: "no-candidate" } });
  });

  it("候補が空なら no-candidate を返す", () => {
    const result = resolveHop(
      { selection: "random", hopId: "test-hop", provider: "exit", onFailure: "blockAll" },
      ctx(() => 0, "protonvpn", []),
    );
    expect(result).toEqual({ ok: false, error: { kind: "no-candidate" } });
  });

  it("プロバイダ選択の提供元に規則が無いなら rule-missing を返す", () => {
    const result = resolveHop({ selection: "provider", hopId: "test-hop", provider: "unknownvpn", onFailure: "blockAll" }, ctx(() => 0, "protonvpn"));
    expect(result).toEqual({ ok: false, error: { kind: "rule-missing", provider: "unknownvpn" } });
  });
});

describe("resolveHop の使用済みの接続先の除外（決定 20、要件 2.8）", () => {
  it("ランダムは、使用済みの接続先を候補から除いてから選ぶ", () => {
    // 乱数 0 なら本来は JP-tokyo。使用済みなので残りの US-lasvegas になる。
    const result = resolveHop(
      { selection: "random", hopId: "test-hop", provider: "adguardvpn", onFailure: "blockAll" },
      ctx(() => 0, "protonvpn", pool, [destinationKey("adguardvpn", "JP-tokyo")]),
    );
    expect(result).toEqual({ ok: true, value: pool[1] });
  });

  it("プロバイダ選択は、使用済みの接続先を除いて規則で最小を選ぶ", () => {
    // JP-tokyo（ping 4）が使用済みなので、次に小さい US-lasvegas（ping 153）になる。
    const result = resolveHop(
      { selection: "provider", hopId: "test-hop", provider: "adguardvpn", onFailure: "blockAll" },
      ctx(() => 0, "protonvpn", pool, [destinationKey("adguardvpn", "JP-tokyo")]),
    );
    expect(result).toEqual({ ok: true, value: pool[1] });
  });

  it("除く対象は提供元ごとの接続先で、同じ接続名でも別の提供元なら除かない", () => {
    // protonvpn 側に JP-tokyo という候補はないが、adguardvpn の JP-tokyo が使用済みでも proton の選択には影響しない。
    const result = resolveHop(
      { selection: "provider", hopId: "test-hop", provider: "protonvpn", onFailure: "blockAll" },
      ctx(() => 0, "protonvpn", pool, [destinationKey("adguardvpn", "CH-zurich")]),
    );
    expect(result).toEqual({ ok: true, value: pool[2] });
  });

  it("使用済みの接続先しか残らないなら no-candidate を返す", () => {
    const result = resolveHop(
      { selection: "random", hopId: "test-hop", provider: "adguardvpn", onFailure: "blockAll" },
      ctx(() => 0, "protonvpn", pool, [destinationKey("adguardvpn", "JP-tokyo"), destinationKey("adguardvpn", "US-lasvegas")]),
    );
    expect(result).toEqual({ ok: false, error: { kind: "no-candidate" } });
  });

  it("手動選択は使用済みの接続先でも、指定どおりに返す（除外の対象は自動の選び方だけ）", () => {
    const result = resolveHop(
      { selection: "manual", hopId: "test-hop", provider: "adguardvpn", manualLocationId: "JP-tokyo", onFailure: "blockAll" },
      ctx(() => 0, "protonvpn", pool, [destinationKey("adguardvpn", "JP-tokyo")]),
    );
    expect(result).toEqual({ ok: true, value: pool[0] });
  });
});
