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
  failedHopPosition: number;
  activeHops: ReadonlyArray<{
    position: number;
    gateway: string;
    tunnelIface: string;
    ingressIface: string;
    innerNet: string;
  }>;
  onFailure: "dropHop" | "blockAll";
}

/** 中継コンテナ内で残存段に沿うNAT・転送規則と既定経路を生成する。 */
export function buildRelayRules(input: RelayInput): AppliedRules {
  if (!/^[A-Za-z0-9_-]{1,20}$/.test(input.chainId)) throw new Error(`invalid chain id: ${input.chainId}`);
  if (!Number.isInteger(input.failedHopPosition) || input.failedHopPosition < 1) throw new Error("invalid failed hop position");
  for (const hop of input.activeHops) {
    if (!Number.isInteger(hop.position) || hop.position < 1 || !validAddress(hop.gateway) || !isIpv4Cidr(hop.innerNet)) throw new Error("invalid active hop");
    requireInterface(hop.tunnelIface);
    requireInterface(hop.ingressIface);
  }
  const activeHops = [...input.activeHops]
    .filter((hop) => input.onFailure !== "dropHop" || hop.position !== input.failedHopPosition)
    .sort((a, b) => b.position - a.position);
  const table = `${TABLE}_${input.chainId}`;
  if (input.onFailure === "blockAll" || activeHops.length === 0) {
    return { nftRules: script([
      `add table inet ${table}`,
      `add chain inet ${table} forward { type filter hook forward priority 0 ; policy drop ; }`,
    ]), ipCommands: [] };
  }
  const lines = [
    `add table inet ${table}`,
    `add chain inet ${table} forward { type filter hook forward priority 0 ; policy drop ; }`,
    `add chain inet ${table} postrouting { type nat hook postrouting priority 100 ; }`,
  ];
  const teardownCommands: string[] = [];
  for (const hop of input.activeHops) {
    teardownCommands.push(
      `ip rule flush from ${hop.innerNet}`,
      `ip route flush table ${100 + hop.position}`,
    );
  }
  const ipCommands: string[] = [];
  for (const [index, hop] of activeHops.entries()) {
    const ingressIface = index === 0 ? hop.ingressIface : activeHops[index - 1].tunnelIface;
    lines.push(
      `add rule inet ${table} forward iifname "${ingressIface}" oifname "${hop.tunnelIface}" accept`,
      `add rule inet ${table} forward iifname "${hop.tunnelIface}" oifname "${ingressIface}" ct state established,related accept`,
      `add rule inet ${table} postrouting ip saddr ${hop.innerNet} oifname "${hop.tunnelIface}" masquerade`,
    );
    ipCommands.push(
      `ip rule replace from ${hop.innerNet} table ${100 + hop.position}`,
      `ip route replace default via ${hop.gateway} dev ${hop.tunnelIface} table ${100 + hop.position}`,
    );
    // 各段のトンネル外側通信は、直近の外側段の入口ネットワークへ送る。
    const outer = activeHops[index - 1];
    if (outer !== undefined) {
      ipCommands.push(`ip route replace ${hop.gateway}/32 via ${outer.gateway} dev ${outer.tunnelIface} table ${100 + hop.position}`);
    }
  }
  return { nftRules: script(lines), teardownCommands, ipCommands };
}
