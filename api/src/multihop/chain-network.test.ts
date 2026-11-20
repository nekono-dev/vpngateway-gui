// 責務: profile 宣言と段位置からのネットワーク割当が決定的であることを確かめる。

import { describe, expect, it } from "vitest";
import { assignStageNetwork } from "./chain-network.js";

describe("assignStageNetwork", () => {
  it("同じ宣言と段位置には同じ値を割り当て、段位置でアドレスと IF を分ける", () => {
    const profile = { bridgeIface: "br-vgw", runnerAddress: "172.31.40.2" };
    expect(assignStageNetwork({ position: 1, provider: "p" }, profile)).toEqual(assignStageNetwork({ position: 1, provider: "p" }, profile));
    expect(assignStageNetwork({ position: 1, provider: "p" }, profile)).toMatchObject({ address: "172.31.40.11", bridgeSubnet: "172.31.40.0/24", bridgeGateway: "172.31.40.1", tunnelIface: "tun1", ingressIface: "eth1" });
    expect(assignStageNetwork({ position: 2, provider: "p" }, profile).address).not.toBe("172.31.40.11");
  });
});
