// 責務: 多段接続の規則生成関数が出口・中継・ホストの通信境界を守ることを検証する。

import { describe, expect, it } from "vitest";
import { buildExitContainerRules, buildExitGatewayRules, buildRelayRules } from "./multihop-rules.js";

describe("出口コンテナ規則", () => {
  it("転送通信をトンネルだけに許可してNATし、トンネル以外への外向きを許可しない", () => {
    const rules = buildExitContainerRules({ lanNet: "172.30.0.0/16", tunnelIface: "tun0", killSwitch: true });
    expect(rules.nftRules).toContain('oifname "tun0" masquerade');
    expect(rules.nftRules).toContain('oifname "tun0" accept');
    expect(rules.nftRules).toContain('iifname "tun0" ct state established,related accept');
    expect(rules.nftRules).toContain("policy drop");
    expect(rules.nftRules).not.toContain("policy accept");
    expect(rules.ipCommands).toEqual([]);
  });
});

describe("中継コンテナ規則", () => {
  const base = {
    chainId: "chain-1",
    failedHopPosition: 2,
    activeHops: [
      { position: 1, gateway: "172.30.0.2", tunnelIface: "tun1", ingressIface: "br-inner", innerNet: "10.1.0.0/16" },
      { position: 2, gateway: "172.31.0.2", tunnelIface: "tun2", ingressIface: "tun1", innerNet: "10.2.0.0/16" },
      { position: 3, gateway: "172.32.0.2", tunnelIface: "tun3", ingressIface: "br-inner", innerNet: "10.3.0.0/16" },
    ],
    onFailure: "dropHop" as const,
  };

  it("nft rulesetとipコマンドを分離し、段の連鎖をip出力に含める", () => {
    const output = buildRelayRules({ ...base, failedHopPosition: 99 });
    expect(output.nftRules).not.toMatch(/\bip (?:route|rule)\b/);
    expect(output.ipCommands).toContain("ip rule replace from 10.3.0.0/16 table 103");
    expect(output.ipCommands).toContain("ip route replace default via 172.32.0.2 dev tun3 table 103");
    expect(output.ipCommands).toContain("ip route replace default via 172.30.0.2 dev tun1 table 101");
  });

  it("dropHop後も残存段の連鎖だけをip出力に含める", () => {
    const output = buildRelayRules(base);
    expect(output.nftRules).not.toMatch(/\bip (?:route|rule)\b/);
    expect(output.ipCommands.join("\n")).not.toContain("10.2.0.0/16");
    expect(output.ipCommands).toContain("ip route replace default via 172.32.0.2 dev tun3 table 103");
    expect(output.ipCommands).toContain("ip route replace default via 172.30.0.2 dev tun1 table 101");
  });

  it("再生成前に全段を冪等に撤去し、再生成コマンドには残存段だけを残す", () => {
    const output = buildRelayRules(base);
    expect(output.teardownCommands).toEqual([
      "ip rule flush from 10.1.0.0/16",
      "ip route flush table 101",
      "ip rule flush from 10.2.0.0/16",
      "ip route flush table 102",
      "ip rule flush from 10.3.0.0/16",
      "ip route flush table 103",
    ]);
    expect(output.ipCommands.join("\n")).not.toContain("table 102");
    expect(output.ipCommands.join("\n")).not.toContain("10.2.0.0/16");
    expect(output.ipCommands.join("\n")).toContain("table 101");
    expect(output.ipCommands.join("\n")).toContain("table 103");
  });

  it("段ごとの経路を生成し、dropHopでは失敗段を除いた列で再生成する", () => {
    const rules = buildRelayRules(base);
    expect(rules.nftRules).toContain('ip saddr 10.1.0.0/16 oifname "tun1" masquerade');
    expect(rules.nftRules).toContain('ip saddr 10.3.0.0/16 oifname "tun3" masquerade');
    expect(rules.nftRules).not.toContain('ip saddr 10.2.0.0/16 oifname "tun2" masquerade');
    expect(rules.ipCommands).toContain("ip route replace default via 172.32.0.2 dev tun3 table 103");
    expect(rules.ipCommands).toContain("ip route replace default via 172.30.0.2 dev tun1 table 101");
  });

  it.each([1, 3])("段数 %i で nft の入出力許可と ip 経路が段ごとに一致する", (count) => {
    const activeHops = Array.from({ length: count }, (_, index) => ({
      position: count - index,
      gateway: `172.3${index}.0.2`,
      tunnelIface: `tun${index + 1}`,
      innerNet: `10.${index + 1}.0.0/16`,
      ingressIface: index === 0 ? "br-inner" : `tun${index}`,
    }));
    const rules = buildRelayRules({ ...base, failedHopPosition: 99, activeHops });
    const orderedHops = [...activeHops].sort((a, b) => b.position - a.position);
    for (const [index, hop] of orderedHops.entries()) {
      const ingressIface = index === 0 ? hop.ingressIface : orderedHops[index - 1].tunnelIface;
      const defaultRoute = rules.ipCommands.find((line) => line.includes(`default via ${hop.gateway} `));
      expect(rules.nftRules).toContain(`iifname "${ingressIface}" oifname "${hop.tunnelIface}" accept`);
      expect(rules.nftRules).toContain(`iifname "${hop.tunnelIface}" oifname "${ingressIface}" ct state established,related accept`);
      expect(rules.nftRules).toContain(`ip saddr ${hop.innerNet} oifname "${hop.tunnelIface}" masquerade`);
      expect(defaultRoute).toContain(`dev ${hop.tunnelIface}`);
    }
    expect(rules.ipCommands.filter((line) => line.includes("ip route replace default"))).toHaveLength(count);
  });

  it("dropHop後の再生成で残存段の既定経路も直列につなぐ", () => {
    const activeHops = [
      { position: 3, gateway: "172.30.0.2", tunnelIface: "tun1", innerNet: "10.1.0.0/16", ingressIface: "br-inner" },
      { position: 2, gateway: "172.31.0.2", tunnelIface: "tun2", innerNet: "10.2.0.0/16", ingressIface: "tun1" },
      { position: 1, gateway: "172.32.0.2", tunnelIface: "tun3", innerNet: "10.3.0.0/16", ingressIface: "tun2" },
    ];
    const rules = buildRelayRules({ ...base, activeHops });
    expect(rules.ipCommands.join("\n")).toContain("default via 172.30.0.2 dev tun1");
    expect(rules.ipCommands.join("\n")).not.toContain("default via 172.31.0.2 dev tun1");
    expect(rules.ipCommands.join("\n")).toContain("default via 172.32.0.2 dev tun3");
  });

  it("blockAllでは転送を遮断する", () => {
    const rules = buildRelayRules({ ...base, onFailure: "blockAll" });
    expect(rules.nftRules).toContain("policy drop");
    expect(rules.nftRules).not.toContain("masquerade");
    expect(rules.ipCommands).toEqual([]);
  });
});

describe("ホスト側出口転送規則", () => {
  const base = { lanIface: "eth0", exitBridgeIface: "br-exit", exitContainerAddress: "172.30.0.2" };

  it("blocked時はLAN発を全て落とし、通過時は出口コンテナだけへ転送する", () => {
    const blocked = buildExitGatewayRules({ ...base, blocked: true });
    expect(blocked.nftRules).toContain('iifname "eth0" drop');
    expect(blocked.ipCommands).toEqual([]);

    const open = buildExitGatewayRules({ ...base, blocked: false });
    expect(open.ipCommands).toContain("ip route replace default via 172.30.0.2 dev br-exit");
    expect(open.nftRules).toContain('iifname "eth0" oifname "br-exit" accept');
    expect(open.nftRules).toContain('iifname "br-exit" oifname "eth0" ct state established,related accept');
    expect(open.nftRules).toContain('iifname "eth0" drop');
    expect(open.nftRules).not.toContain('oifname "eth0" accept');
  });
});
