// 責務: 段数 3 の実カーネル検査で使う網の番号を決め、段とホストの規則（chain-rules.ts の生成結果）を検査用のファイルへ書き出す。

import { mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { buildHostRules, buildStageRules, type StageRules } from "../../proxy/src/network/chain-rules.js";

const [outputArg] = process.argv.slice(2);
if (!outputArg) {
  throw new Error("usage: tsx e2e/multihop-lab/emit-rules.ts <output-directory>");
}
const out = resolve(outputArg);

// 網の番号。外の網は 10.212.0.0/16、段の間の網 k は 10.213.0.0/16 の k 番目の /28（ホスト .1、段 k が .2、段 k+1 が .3）。
// 段 3 は出口。LAN は 10.60.0.0/24、外の接続先 X は 10.90.0.0/24（封筒の受け口 REMOTE_k）、宛先は 10.90.1.0/24。
const net = {
  outerHost: "10.212.0.1",
  outerStage1: "10.212.0.2",
  link1Stage1: "10.213.0.2",
  link1Stage2: "10.213.0.3",
  link2Host: "10.213.0.17",
  link2Stage2: "10.213.0.18",
  link2Stage3: "10.213.0.19",
  lanHost: "10.60.0.1",
  client: "10.60.0.2",
  hostWan: "10.90.0.1",
  xWan: "10.90.0.2",
  xTarget: "10.90.1.1",
  target: "10.90.1.2",
  remote: ["10.90.0.11", "10.90.0.12", "10.90.0.13"],
  tunnel: ["10.99.1.1", "10.99.2.1", "10.99.3.1"],
};
const STAGE_COUNT = 3;
const LAN_SUBNET = "10.60.0.0/24";

const stageInputs = [
  { position: 1, tunnelIface: "tun1", previousStageAddress: null, hostSideAddress: null },
  { position: 2, tunnelIface: "tun2", previousStageAddress: net.link1Stage1, hostSideAddress: null },
  { position: 3, tunnelIface: "tun3", previousStageAddress: net.link2Stage2, hostSideAddress: net.link2Host },
];

const stages: { position: number; rules: StageRules }[] = stageInputs.map((input) => ({
  position: input.position,
  rules: buildStageRules({ stageCount: STAGE_COUNT, ...input }),
}));

const host = buildHostRules({
  lanIface: "lan0",
  exitBridgeIface: "vgw-l2",
  exitAddress: net.link2Stage3,
  hostSideAddress: net.link2Host,
  lanSubnet: LAN_SUBNET,
});

const topology = [
  `OUTER_HOST=${net.outerHost}`,
  `OUTER_S1=${net.outerStage1}`,
  `LINK1_S1=${net.link1Stage1}`,
  `LINK1_S2=${net.link1Stage2}`,
  `LINK2_HOST=${net.link2Host}`,
  `LINK2_S2=${net.link2Stage2}`,
  `LINK2_S3=${net.link2Stage3}`,
  `LAN_HOST=${net.lanHost}`,
  `CLIENT=${net.client}`,
  `HOST_WAN=${net.hostWan}`,
  `X_WAN=${net.xWan}`,
  `X_TGT=${net.xTarget}`,
  `TARGET=${net.target}`,
  `REMOTE_1=${net.remote[0]}`,
  `REMOTE_2=${net.remote[1]}`,
  `REMOTE_3=${net.remote[2]}`,
  `TUNNEL_ADDR_1=${net.tunnel[0]}`,
  `TUNNEL_ADDR_2=${net.tunnel[1]}`,
  `TUNNEL_ADDR_3=${net.tunnel[2]}`,
];

await mkdir(out, { recursive: true });
await writeFile(resolve(out, "topology.env"), `${topology.join("\n")}\n`, "utf8");
for (const { position, rules } of stages) {
  await writeFile(resolve(out, `stage-${position}.nft`), rules.nftScript, "utf8");
  await writeFile(resolve(out, `stage-${position}.routes`), rules.routeCommands.map((line) => `${line}\n`).join(""), "utf8");
}
await writeFile(resolve(out, "host.ip"), `${host.ipCommands.join("\n")}\n`, "utf8");
console.log(`Generated multihop kernel-check rules: stages=${STAGE_COUNT}, output=${out}`);
