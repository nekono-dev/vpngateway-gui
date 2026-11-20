// 責務: 共有 bridge 上の段アドレスから dropHop 後の next hop を独立した期待値で検証する。

import { describe, expect, it } from "vitest";
import { buildDropHopRelayRules, buildExitContainerRules, buildExitGatewayRules, type RelayHop } from "./multihop-rules.js";

const hops: RelayHop[] = [
  { position: 1, address: "10.70.0.2", bridgeSubnet: "10.70.0.0/24", bridgeGateway: "10.70.0.1", gateway: "10.70.0.1", tunnelIface: "tun1", ingressIface: "br0", innerNet: "10.60.0.0/24" },
  { position: 2, address: "10.70.0.3", bridgeSubnet: "10.70.0.0/24", bridgeGateway: "10.70.0.1", gateway: "10.70.0.2", tunnelIface: "tun2", ingressIface: "br0", innerNet: "10.60.0.0/24" },
  { position: 3, address: "10.70.0.4", bridgeSubnet: "10.70.0.0/24", bridgeGateway: "10.70.0.1", gateway: "10.70.0.3", tunnelIface: "tun3", ingressIface: "br0", innerNet: "10.60.0.0/24" },
];

describe("共有 bridge の dropHop 再計算", () => {
  it("段数 1・2・3 の各失敗位置で残存列の直近外側 address を next hop にする", () => {
    for (const count of [1, 2, 3]) {
      for (let failedPosition = 1; failedPosition <= count; failedPosition += 1) {
        const input = hops.slice(0, count);
        const result = buildDropHopRelayRules({ chainId: "lab", hops: input, failedHopPosition: failedPosition });
        const survivors = input.filter(({ position }) => position !== failedPosition);
        expect(result.map(({ hop }) => hop.position)).toEqual(survivors.map(({ position }) => position));
        for (let index = 0; index < result.length; index += 1) {
          const { hop, rules } = result[index];
          const expectedGateway = survivors[index + 1]?.address ?? "10.70.0.1";
          expect(hop.gateway).toBe(expectedGateway);
          expect(hop.ingressIface).toBe("br0");
          expect(hop.innerNet).toBe("10.60.0.0/24");
          expect(hop.address).not.toBe(input[failedPosition - 1].address);
          expect(rules.ipCommands.join("\n")).toContain(`${expectedGateway}/32 dev br0`);
          expect(rules.ipCommands.join("\n")).not.toContain(input[failedPosition - 1].address);
          expect(rules.nftRules).toContain(`iifname "br0"`);
          expect(rules.teardownCommands).toEqual(input.flatMap((stage) => [`ip rule flush from ${stage.innerNet}`, `ip route flush table ${100 + stage.position}`]));
        }
      }
    }
  });
});

describe("受け入れ条件 4.1・4.3", () => {
  it("出口コンテナはトンネル以外への外向き許可を含めない", () => {
    const result = buildExitContainerRules({ lanNet: "10.60.0.0/24", tunnelIface: "tun1", killSwitch: true });
    expect(result.nftRules).toContain('oifname "tun1" accept');
    expect(result.nftRules).toContain('oifname "tun1" masquerade');
    expect(result.nftRules).toContain("policy drop");
    expect(result.nftRules).not.toMatch(/oifname\s+"(?!tun1)[^"]+"\s+accept/);
  });

  it("ExitGateway は blocked 時に全転送を落とし、open 時だけ出口への通過を許す", () => {
    const base = { lanIface: "lan0", exitBridgeIface: "exit0", exitContainerAddress: "10.70.0.2" };
    const blocked = buildExitGatewayRules({ ...base, blocked: true });
    expect(blocked.nftRules).toContain('iifname "lan0" drop');
    expect(blocked.nftRules).not.toContain('iifname "lan0" oifname "exit0" accept');
    expect(blocked.ipCommands).toEqual([]);
    const open = buildExitGatewayRules({ ...base, blocked: false });
    expect(open.nftRules).toContain('iifname "lan0" oifname "exit0" accept');
    expect(open.nftRules).toContain('iifname "lan0" drop');
    expect(open.ipCommands).toContain("ip route replace default via 10.70.0.2 dev exit0");
  });
});
