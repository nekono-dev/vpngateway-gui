// 責務: 経路の指定（ChainSpec）のスキーマが、有効な指定を通し、無効な指定を拒否することを確かめる。
import { describe, expect, it } from "vitest";
import { Value } from "@sinclair/typebox/value";
import { ChainSpecSchema } from "./chain-spec.js";

const exitOnly = { exit: { locationId: "JP-tokyo" }, hops: [] };
const hop = (overrides: Record<string, unknown> = {}) => ({ selection: "random", hopId: "test-hop", provider: "exit", onFailure: "blockAll", ...overrides });

describe("ChainSpecSchema", () => {
  it("段数 1（出口だけ）の指定を通す", () => {
    expect(Value.Check(ChainSpecSchema, exitOnly)).toBe(true);
  });

  it("段ごとの選び方・提供元・切断時の動作を持つ指定を通す", () => {
    const spec = {
      exit: { locationId: "US-seattle" },
      hops: [
        { selection: "random", hopId: "test-hop", provider: "exit", onFailure: "blockAll" },
        { selection: "manual", hopId: "other-hop", provider: "adguardvpn", manualLocationId: "DE-berlin", onFailure: "dropHop" },
      ],
    };
    expect(Value.Check(ChainSpecSchema, spec)).toBe(true);
  });

  it("手動選択なのに接続先の指定がない段を拒否する", () => {
    const spec = {
      exit: { locationId: "US-seattle" },
      hops: [{ selection: "manual", hopId: "test-hop", provider: "exit", onFailure: "blockAll" }],
    };
    expect(Value.Check(ChainSpecSchema, spec)).toBe(false);
  });

  it("手動選択以外に接続先を指定した段を拒否する", () => {
    const spec = {
      exit: { locationId: "US-seattle" },
      hops: [{ selection: "random", hopId: "test-hop", provider: "exit", manualLocationId: "DE-berlin", onFailure: "blockAll" }],
    };
    expect(Value.Check(ChainSpecSchema, spec)).toBe(false);
  });

  it("切断時の動作が既定の範囲外なら拒否する", () => {
    const spec = {
      exit: { locationId: "US-seattle" },
      hops: [{ selection: "random", hopId: "test-hop", provider: "exit", onFailure: "ignore" }],
    };
    expect(Value.Check(ChainSpecSchema, spec)).toBe(false);
  });

  it("経路内で重複する hopId を拒否する", () => {
    const spec = { exit: { locationId: "US-seattle" }, hops: [
      { selection: "random", hopId: "same", provider: "exit", onFailure: "blockAll" },
      { selection: "manual", hopId: "same", provider: "exit", manualLocationId: "DE-berlin", onFailure: "dropHop" },
    ] };
    expect(Value.Check(ChainSpecSchema, spec)).toBe(false);
  });

  it("出口の提供元と接続先を省略した指定を通す", () => {
    expect(Value.Check(ChainSpecSchema, { exit: {}, hops: [] })).toBe(true);
    expect(Value.Check(ChainSpecSchema, { exit: { provider: "adguardvpn" }, hops: [] })).toBe(true);
  });

  it("提供元の指定 any を段と出口のどちらでも拒否する", () => {
    expect(Value.Check(ChainSpecSchema, { exit: {}, hops: [hop({ provider: "any" })] })).toBe(false);
    expect(Value.Check(ChainSpecSchema, { exit: { provider: "any" }, hops: [] })).toBe(false);
  });

  it("段数の上限を設けない", () => {
    const hops = Array.from({ length: 65 }, (_, index) => hop({ hopId: `hop-${index}` }));
    expect(Value.Check(ChainSpecSchema, { exit: {}, hops })).toBe(true);
  });

  it.each(["Hop", "hop 1", "hop/1", "exit", "", "1hop", "a".repeat(65)])("hopId %j を拒否する", (hopId) => {
    expect(Value.Check(ChainSpecSchema, { exit: {}, hops: [hop({ hopId })] })).toBe(false);
  });

  it("hopId の英小文字・数字・ハイフンを通す", () => {
    expect(Value.Check(ChainSpecSchema, { exit: {}, hops: [hop({ hopId: "hop-1" })] })).toBe(true);
  });
});
