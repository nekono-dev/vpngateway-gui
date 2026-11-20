// 責務: 出口・中継コンテナとホストの多段接続用nftables規則文字列を純粋に生成する。

import { isValidInterfaceName } from "../lib/interface-name.js";
import { isIpv4Cidr } from "../lib/ipv4-cidr.js";

const TABLE = "vpngw_multihop";
const IPV4_ADDRESS = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

function validAddress(value: string): boolean {
  const match = IPV4_ADDRESS.exec(value);
  return match !== null && match.slice(1).every((octet) => Number(octet) <= 255);
}

function requireInterface(value: string): void {
  if (!isValidInterfaceName(value)) throw new Error(`invalid interface name: ${value}`);
}

function script(lines: readonly string[]): string {
  return `${lines.join("\n")}\n`;
}

export interface ExitContainerInput {
  lanNet: string;
  tunnelIface: string;
  killSwitch: true;
}

export interface AppliedRules {
  nftRules: string;
  ipCommands: string[];
  teardownCommands?: string[];
}

/** 出口コンテナ内でトンネル経由だけを許可するNAT・Kill Switch規則を生成する。 */
export function buildExitContainerRules(input: ExitContainerInput): AppliedRules {
  if (!isIpv4Cidr(input.lanNet)) throw new Error(`invalid CIDR: ${input.lanNet}`);
  requireInterface(input.tunnelIface);
  const lines = [
    `add table inet ${TABLE}`,
    `add chain inet ${TABLE} forward { type filter hook forward priority 0 ; policy drop ; }`,
    `add chain inet ${TABLE} postrouting { type nat hook postrouting priority 100 ; }`,
    `add rule inet ${TABLE} postrouting ip saddr ${input.lanNet} oifname "${input.tunnelIface}" masquerade`,
    `add rule inet ${TABLE} forward ip saddr ${input.lanNet} oifname "${input.tunnelIface}" accept`,
    `add rule inet ${TABLE} forward iifname "${input.tunnelIface}" ct state established,related accept`,
  ];
  return { nftRules: script(lines), ipCommands: [] };
}

export interface ExitGatewayInput {
  lanIface: string;
  exitBridgeIface: string;
  exitContainerAddress: string;
  blocked: boolean;
}

/** ホストでLAN転送を出口コンテナへ通すか、fail closedで遮断する規則を生成する。 */
export function buildExitGatewayRules(input: ExitGatewayInput): AppliedRules {
  requireInterface(input.lanIface);
  requireInterface(input.exitBridgeIface);
  if (!validAddress(input.exitContainerAddress)) throw new Error(`invalid IPv4 address: ${input.exitContainerAddress}`);
  const lines = [
    `add table inet ${TABLE}`,
    `add chain inet ${TABLE} forward { type filter hook forward priority -10 ; policy accept ; }`,
  ];
  if (!input.blocked) {
    lines.push(
      `add rule inet ${TABLE} forward iifname "${input.lanIface}" oifname "${input.exitBridgeIface}" accept`,
      `add rule inet ${TABLE} forward iifname "${input.exitBridgeIface}" oifname "${input.lanIface}" ct state established,related accept`,
    );
  }
  lines.push(`add rule inet ${TABLE} forward iifname "${input.lanIface}" drop`);
  return {
    nftRules: script(lines),
    ipCommands: input.blocked ? [] : [`ip route replace default via ${input.exitContainerAddress} dev ${input.exitBridgeIface}`],
  };
}

export interface RelayInput {
  chainId: string;
  hop: RelayHop;
}

export interface RelayHop {
  position: number;
  address: string;
  bridgeSubnet: string;
  bridgeGateway: string;
  gateway: string;
  tunnelIface: string;
  ingressIface: string;
  innerNet: string;
}

export interface RelayChainInput {
  chainId: string;
  hops: ReadonlyArray<RelayHop>;
}

export interface RelayStageRules {
  hop: RelayHop;
  rules: AppliedRules;
}

/** 段ごとの設定から規則を組み立てる。 */
export function buildRelayRules(input: RelayInput): AppliedRules {
  if (!/^[A-Za-z0-9_-]{1,20}$/.test(input.chainId)) throw new Error(`invalid chain id: ${input.chainId}`);
  const hop = input.hop;
  if (!Number.isInteger(hop.position) || hop.position < 1 || !validAddress(hop.gateway) || !isIpv4Cidr(hop.innerNet)) throw new Error("invalid relay hop");
  requireInterface(hop.tunnelIface);
  requireInterface(hop.ingressIface);
  const table = `${TABLE}_${input.chainId}_${hop.position}`;
  const lines = [
    `add table inet ${table}`,
    `add chain inet ${table} forward { type filter hook forward priority 0 ; policy drop ; }`,
    `add chain inet ${table} postrouting { type nat hook postrouting priority 100 ; }`,
    `add rule inet ${table} forward iifname "${hop.ingressIface}" oifname "${hop.tunnelIface}" accept`,
    `add rule inet ${table} forward iifname "${hop.tunnelIface}" oifname "${hop.ingressIface}" ct state established,related accept`,
    `add rule inet ${table} postrouting ip saddr ${hop.innerNet} oifname "${hop.tunnelIface}" masquerade`,
  ];
  return {
    nftRules: script(lines),
    ipCommands: [
      `ip route replace ${hop.gateway}/32 dev ${hop.ingressIface}`,
      `ip route replace default dev ${hop.tunnelIface}`,
    ],
    teardownCommands: [`ip route del default dev ${hop.tunnelIface}`, `ip route del ${hop.gateway}/32 dev ${hop.ingressIface}`],
  };
}

/** 失敗段を外した列で入口 IF をつなぎ直し、段ごとの規則を返す。 */
export function buildDropHopRelayRules(input: RelayChainInput & { failedHopPosition: number }): RelayStageRules[] {
  if (!/^[A-Za-z0-9_-]{1,20}$/.test(input.chainId)) throw new Error(`invalid chain id: ${input.chainId}`);
  if (!Number.isInteger(input.failedHopPosition) || input.failedHopPosition < 1) throw new Error("invalid failed hop position");
  const ordered = [...input.hops].sort((a, b) => a.position - b.position);
  for (const hop of ordered) {
    if (!validAddress(hop.address) || !validAddress(hop.bridgeGateway) || !isIpv4Cidr(hop.bridgeSubnet)) throw new Error("invalid relay bridge address");
    requireInterface(hop.ingressIface);
  }
  const remaining = ordered.filter((hop) => hop.position !== input.failedHopPosition);
  const bridgeSubnet = ordered[0]?.bridgeSubnet;
  if (ordered.some((hop) => hop.bridgeSubnet !== bridgeSubnet || hop.ingressIface !== ordered[0]?.ingressIface)) {
    throw new Error("relay hops must share one bridge network");
  }
  return remaining.map((hop, index) => {
    const outer = remaining[index + 1];
    const adjusted = { ...hop, gateway: outer?.address ?? hop.bridgeGateway, innerNet: hop.innerNet };
    const rules = buildRelayRules({ chainId: input.chainId, hop: adjusted });
    rules.teardownCommands = ordered.flatMap((stage) => [
      `ip rule flush from ${stage.innerNet}`,
      `ip route flush table ${100 + stage.position}`,
    ]);
    return { hop: adjusted, rules };
  });
}
