// 責務: 多段カーネル検証用に、各段・ゲートウェイの規則と再適用コマンドを出力する。

import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import {
  buildDropHopRelayRules,
  buildExitContainerRules,
  buildExitGatewayRules,
  buildRelayRules,
  type RelayHop,
} from "../../proxy/src/network/multihop-rules.js";

const [countArg, outputArg] = process.argv.slice(2);
const count = Number(countArg);
if (!Number.isInteger(count) || count < 1 || count > 3 || !outputArg) {
  throw new Error("usage: tsx e2e/multihop-lab/emit-rules.ts <1..3> <output-directory>");
}

const out = resolve(outputArg);
await mkdir(out, { recursive: true });
const hops: RelayHop[] = Array.from({ length: count - 1 }, (_, index) => {
  const position = index + 2;
  return {
    position,
    address: `10.71.${position - 1}.2`,
    bridgeSubnet: "10.71.0.0/16",
    bridgeGateway: "10.71.0.1",
    gateway: `10.71.${position - 1}.1`,
    tunnelIface: `tun${position}`,
    ingressIface: "br0",
    innerNet: `10.71.${position - 1}.0/24`,
  };
});
const exit = buildExitContainerRules({ lanNet: "10.60.0.0/24", tunnelIface: "tun1", killSwitch: true });
const gateway = buildExitGatewayRules({ lanIface: "lan0", exitBridgeIface: "exit0", exitContainerAddress: "10.70.0.2", blocked: false });
const blocked = buildExitGatewayRules({ lanIface: "lan0", exitBridgeIface: "exit0", exitContainerAddress: "10.70.0.2", blocked: true });
const relays = hops.map((hop) => ({ hop, rules: buildRelayRules({ chainId: "labchain", hop }) }));
const failedHopPosition = count >= 2 ? 2 : null;
const dropped = failedHopPosition === null
  ? []
  : buildDropHopRelayRules({ chainId: "labchain", hops, failedHopPosition });

async function save(name: string, rules: { nftRules: string; ipCommands: string[]; teardownCommands?: string[] }): Promise<void> {
  await writeFile(resolve(out, `${name}.nft`), rules.nftRules, "utf8");
  await writeFile(resolve(out, `${name}.json`), `${JSON.stringify({ ipCommands: rules.ipCommands, teardownCommands: rules.teardownCommands ?? [] }, null, 2)}\n`, "utf8");
}

await save("exit", exit);
await save("gateway", gateway);
await save("gateway-blocked", blocked);
for (const { hop, rules } of relays) await save(`relay-${hop.position}`, rules);
for (const { hop, rules } of dropped) await save(`drop-${hop.position}`, rules);

const stages = [{
  position: 1,
  name: "exit",
  namespace: "stage1",
  ingress: { iface: "lan0", address: "10.70.0.2/24", peerAddress: "10.70.0.1" },
  tunnel: { iface: "tun1", address: count === 1 ? "10.90.0.1/24" : "10.71.1.1/24", peerAddress: count === 1 ? "10.90.0.2" : "10.71.1.2" },
  innerNet: "10.60.0.0/24",
}, ...hops.map((hop, index) => ({
  position: hop.position,
  name: `relay-${hop.position}`,
  namespace: `stage${hop.position}`,
  ingress: { iface: hop.ingressIface, address: `10.71.${hop.position - 1}.2/24`, peerAddress: `10.71.${hop.position - 1}.1` },
  tunnel: { iface: hop.tunnelIface, address: hop.position === count ? "10.90.0.1/24" : `10.71.${hop.position}.1/24`, peerAddress: hop.position === count ? "10.90.0.2" : `10.71.${hop.position}.2` },
  innerNet: hop.innerNet,
  nextHopIndex: index + 1,
}))];
await writeFile(resolve(out, "manifest.json"), `${JSON.stringify({
  count,
  failedHopPosition,
  client: { namespace: "client", iface: "c0", address: "10.60.0.2/24", gateway: "10.60.0.1" },
  gateway: { namespace: "gateway", lan: { iface: "lan0", address: "10.60.0.1/24" }, exit: { iface: "exit0", address: "10.70.0.1/24" } },
  external: { namespace: "external", iface: "srv0", address: "10.90.0.2/24", sourceAddress: count === 1 ? "10.90.0.1" : "10.90.0.1" },
  stages,
  generated: ["exit", "gateway", "gateway-blocked", ...relays.map(({ hop }) => `relay-${hop.position}`), ...dropped.map(({ hop }) => `drop-${hop.position}`)],
}, null, 2)}\n`, "utf8");
console.log(`Generated multihop rules: N=${count}, output=${out}`);
