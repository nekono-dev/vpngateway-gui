// 責務: profile の gatewayNetwork と段位置から、多段経路の段別ネットワーク値を決定する。

import type { HopPlan } from "./chain-planner.js";

export interface StageNetworkProfile { bridgeIface: string; runnerAddress: string }
export interface StageNetwork { address: string; bridgeSubnet: string; bridgeGateway: string; tunnelIface: string; ingressIface: string }

/** 共有 bridge 上の段アドレスと runner 内の入口を、入力だけから決定する。 */
export function assignStageNetwork(hop: Pick<HopPlan, "position" | "provider">, profile: StageNetworkProfile): StageNetwork {
  if (!Number.isInteger(hop.position) || hop.position < 0) throw new Error("invalid hop position");
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(profile.runnerAddress);
  if (!m || m.slice(1).some((octet) => Number(octet) > 255)) throw new Error("invalid runner address");
  if (!/^[a-zA-Z0-9_.-]{1,15}$/.test(profile.bridgeIface)) throw new Error("invalid bridge interface");
  const octets = m.slice(1).map(Number);
  const address = `${octets[0]}.${octets[1]}.${octets[2]}.${Math.min(250, 10 + hop.position)}`;
  return { address, bridgeSubnet: `${octets[0]}.${octets[1]}.${octets[2]}.0/24`, bridgeGateway: `${octets[0]}.${octets[1]}.${octets[2]}.1`, tunnelIface: `tun${hop.position}`, ingressIface: `eth${hop.position}` };
}
