// 責務: PUT /net/chain の受理の契約（段なし、または段の数が段数と一致）を、実物の parseChainApplyRequest で確かめる。API の経路の適用（RouteController）が送る形の要求（段数 1 と 3）が受理されることを含む。

import { describe, expect, it } from "vitest";
import { parseChainApplyRequest } from "./chain-gateway.js";

const stage = (deviceId: string) => ({ deviceId, provider: "vendora" });

describe("PUT /net/chain の受理の契約", () => {
  it("段数 1 の全段の要求（段を 1 件、段数 1）を受理する", () => {
    const request = { stages: [stage("aaaaaaaaaa1")], length: 1, traffic: "off" };
    expect(parseChainApplyRequest(request)).toEqual(request);
  });

  it("段数 3 の全段の要求（段を 3 件、段数 3）を受理する", () => {
    const request = { stages: [stage("aaaaaaaaaa1"), stage("aaaaaaaaaa2"), stage("aaaaaaaaaa3")], length: 3, traffic: "off" };
    expect(parseChainApplyRequest(request)).toEqual(request);
  });

  it("段なしの要求（段数 1）を受理する", () => {
    expect(parseChainApplyRequest({ stages: [], length: 1, traffic: "off" })).toEqual({ stages: [], length: 1, traffic: "off" });
  });

  it("段の数が段数と一致しない要求（段 1 件で段数 3）は拒否する", () => {
    expect(parseChainApplyRequest({ stages: [stage("aaaaaaaaaa1")], length: 3, traffic: "off" })).toBeUndefined();
  });
});
