// 責務: 段コンテナの経路と nftables 規則、ホストの経路表の内容を、入力の検査のあとに純粋な文字列として生成する。

// 段コンテナの網のインターフェース名。作成時に固定し、位置から役割が決まる（外側は eth0、内側は eth1）。
const OUTER_IFACE = "eth0";
const INNER_IFACE = "eth1";
// 段コンテナ内の nftables 表の名前。削除と作成を 1 回の適用にまとめる。
const STAGE_TABLE = "vpngw_stage";

// ホストの出口の経路表。既存の除外ドメイン用の表（BYPASS_ROUTE_TABLE = 100）と衝突しない値にする。
// 設計に表番号の指定はないため、除外ドメイン用と別の番号を選んだ。
export const HOST_EXIT_TABLE = 200;
// ホストのルールの優先度。除外ドメイン用のルール（優先度 100、fwmark で先に評価される）より後ろに置く。
// LAN と DNS 中継で、LAN 宛て（または main 表の既定以外）を先に引き、次に出口の表を引く。
export const HOST_RULE_PRIORITY = { lanMain: 200, lanExit: 201, dnsLan: 202, dnsExit: 203 } as const;
// 出口が使えないときに返す到達不可の経路の大きさ（出口の既定経路より大きくする）。
export const HOST_UNREACHABLE_METRIC = 1000;
// LAN と DNS 中継の規則の優先度の一覧（ホストの経路表の規則を、この優先度で識別する）。
export const HOST_RULE_PRIORITIES: readonly number[] = Object.values(HOST_RULE_PRIORITY);
// 段数の上限。段の間の網は 10.213.0.0/16 を /28 に分けたもの（設計の「段数ごとの網のつなぎ方」）で、4096 本ある。
// 段数 n の経路には段の間の網が n−1 本要るため、n ≤ 4097。
export const MAX_STAGE_COUNT = 4097;

// Linux のインターフェース名（先頭は英数字、全体で 15 文字以内）。nft・ip の引数へ埋め込むため、この形式だけを通す。
const INTERFACE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,14}$/;
// 各オクテットは 0〜255、先頭ゼロ・前後の空白を許さない。
const IPV4_ADDRESS = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;
// LAN のサブネット（CIDR）。長さは 1〜32、先頭ゼロを許さない。
const IPV4_CIDR = /^([^/]+)\/(0|[1-9]\d?)$/;

export type StageKind = "first-relay" | "middle-relay" | "exit" | "single-exit";

export interface StageRulesInput {
  // 段の番号（外側を 1）と段数。位置は段数から、段 1・中段・出口・段数 1 の出口に決まる。
  position: number;
  stageCount: number;
  // トンネルのインターフェース名。null はトンネルがないことを表す（転送は全部拒否）。
  tunnelIface: string | null;
  // 段 2 以上で、前の段（位置 − 1）の段間の網でのアドレス。段 1 では null。
  previousStageAddress: string | null;
  // 出口（段数の最後）で、出口の網のホスト側アドレス。出口でなければ null。
  hostSideAddress: string | null;
}

export interface StageRules {
  kind: StageKind;
  // 既定の経路の置き換え。段 1 と段数 1 の出口は、既定の経路を変えないので空。
  routeCommands: string[];
  // nft に渡すスクリプト（表の削除と作成を含む）。
  nftScript: string;
}

export interface HostRulesInput {
  // LAN 側のインターフェース（LAN からの通信を出口へ送る入口）。
  lanIface: string;
  // 出口の網のホスト側のインターフェース（出口コンテナへの経路の出る先）。
  exitBridgeIface: string;
  // 出口コンテナの網のアドレス（既定の経路の次の中継先）。
  exitAddress: string;
  // 出口の網のホスト側アドレス（DNS 中継の送信元）。
  hostSideAddress: string;
  // LAN のサブネット（CIDR）。DNS 中継が LAN 内の上流へ直接届くための宛先。
  lanSubnet: string;
}

export interface HostRules {
  // ip コマンドの列（出口の表の内容と、ルールの追加）。main 表の既定経路は変えない。
  ipCommands: string[];
}

function requireString(value: unknown, label: string): string {
  if (typeof value !== "string") throw new Error(`${label} must be a string`);
  return value;
}

export function requireInterface(value: unknown): string {
  const name = requireString(value, "interface name");
  if (!INTERFACE_NAME.test(name)) throw new Error(`invalid interface name: ${JSON.stringify(name)}`);
  return name;
}

// 段コンテナの網（外側と内側）の名前は、トンネルには使わせない。
export function requireTunnel(value: unknown): string {
  const name = requireInterface(value);
  if (name === OUTER_IFACE || name === INNER_IFACE) throw new Error(`tunnel interface must not be a network interface: ${name}`);
  return name;
}

export function requireAddress(value: unknown): string {
  const address = requireString(value, "IPv4 address");
  if (!IPV4_ADDRESS.test(address)) throw new Error(`invalid IPv4 address: ${JSON.stringify(address)}`);
  if (address.split(".").some((octet) => Number(octet) > 255)) throw new Error(`invalid IPv4 address: ${address}`);
  if (address === "0.0.0.0" || address === "255.255.255.255") throw new Error(`unusable IPv4 address: ${address}`);
  return address;
}

function requireCidr(value: unknown): string {
  const cidr = requireString(value, "CIDR");
  const match = IPV4_CIDR.exec(cidr);
  if (match === null) throw new Error(`invalid CIDR: ${JSON.stringify(cidr)}`);
  requireAddress(match[1]);
  const prefix = Number(match[2]);
  if (prefix < 1 || prefix > 32) throw new Error(`invalid CIDR prefix length: ${cidr}`);
  return cidr;
}

function requireIntegerIn(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new Error(`invalid ${label}: ${String(value)}`);
  }
  return value;
}

function stageKind(position: number, stageCount: number): StageKind {
  if (stageCount === 1) return "single-exit";
  if (position === 1) return "first-relay";
  if (position === stageCount) return "exit";
  return "middle-relay";
}

// 段の入力の検査。生成の前にここで全部確かめ、不正なら例外にする（部分的な出力は返さない）。
function checkStageInput(input: StageRulesInput): {
  kind: StageKind;
  tunnelIface: string | null;
  ingressIface: string;
  previousVia: string | undefined;
  hostSide: string | undefined;
} {
  const stageCount = requireIntegerIn(input.stageCount, 1, MAX_STAGE_COUNT, "stage count");
  const position = requireIntegerIn(input.position, 1, stageCount, "stage position");
  const tunnelIface = input.tunnelIface === null ? null : requireTunnel(input.tunnelIface);
  const isExit = position === stageCount;
  // 受信側の網は位置から決まる。出口は外側の網（段数 1 は外の網、段数 2 以上は段の間の網）から受ける。
  const ingressIface = isExit ? OUTER_IFACE : INNER_IFACE;
  // 段 2 以上だけ、前の段のアドレスを持つ。
  const previousVia = position >= 2 ? requireAddress(input.previousStageAddress) : undefined;
  if (position < 2 && input.previousStageAddress !== null) throw new Error("previous stage address is only for stage 2 or later");
  // 出口（段数の最後）だけ、送信元のホスト側アドレスを持つ。
  const hostSide = isExit ? requireAddress(input.hostSideAddress) : undefined;
  if (!isExit && input.hostSideAddress !== null) throw new Error("host side address is only for the exit stage");
  return { kind: stageKind(position, stageCount), tunnelIface, ingressIface, previousVia, hostSide };
}

function checkHostInput(input: HostRulesInput): void {
  requireInterface(input.lanIface);
  requireInterface(input.exitBridgeIface);
  const exitAddress = requireAddress(input.exitAddress);
  const hostSide = requireAddress(input.hostSideAddress);
  if (exitAddress === hostSide) throw new Error("exit address must differ from the host side address");
  requireCidr(input.lanSubnet);
}

function script(lines: readonly string[]): string {
  return `${lines.join("\n")}\n`;
}

/**
 * 目的: 段コンテナの既定の経路と nftables 規則（転送は既定で拒否）を生成する。
 * 入力: 段の位置・段数、トンネル名（null はなし）、前の段と出口のアドレス。網の名前は位置から決まる（外側 eth0、内側 eth1）。
 * 出力: 既定の経路の置き換えと、nft スクリプト。トンネルがあるときだけ、受信側からトンネルへの中継・MSS 調整・NAT・確立済みの戻りの許可を置く。
 * 失敗時の方針: 入力が不正なら例外を投げ、何も返さない。
 * 例: buildStageRules({ position: 1, stageCount: 1, tunnelIface: null, previousStageAddress: null, hostSideAddress: "10.212.0.1" }).routeCommands // => []
 */
export function buildStageRules(input: StageRulesInput): StageRules {
  const checked = checkStageInput(input);
  const routeCommands =
    checked.previousVia === undefined ? [] : [`ip route replace default via ${checked.previousVia} dev ${OUTER_IFACE}`];

  const table = STAGE_TABLE;
  const lines = [
    `add table inet ${table}`,
    `delete table inet ${table}`,
    `add table inet ${table}`,
    `add chain inet ${table} forward { type filter hook forward priority 0 ; policy drop ; }`,
    `add chain inet ${table} postrouting { type nat hook postrouting priority 100 ; }`,
  ];
  if (checked.tunnelIface !== null) {
    const tunnel = checked.tunnelIface;
    const ingress = checked.ingressIface;
    // 出口（段数 1 の出口を含む）だけ、送信元がホスト側アドレスの通信に限る。
    const source = checked.hostSide === undefined ? "" : `ip saddr ${checked.hostSide} `;
    const from = `iifname "${ingress}" ${source}oifname "${tunnel}"`;
    lines.push(
      `add rule inet ${table} forward ${from} tcp flags syn tcp option maxseg size set rt mtu`,
      `add rule inet ${table} forward ${from} accept`,
      `add rule inet ${table} forward iifname "${tunnel}" oifname "${ingress}" ct state established accept`,
      `add rule inet ${table} postrouting oifname "${tunnel}" masquerade`,
    );
  }
  return { kind: checked.kind, routeCommands, nftScript: script(lines) };
}

/**
 * 目的: LAN と DNS 中継を出口の表へ送る、ホストの経路表の内容を生成する。
 * 入力: LAN 側と出口の網のインターフェース、出口コンテナのアドレス、ホスト側アドレス、LAN のサブネット。
 * 出力: ip コマンドの列。出口の表（HOST_EXIT_TABLE）には既定経路と到達不可の予備を置き、main 表の既定経路は変えない。
 * 失敗時の方針: 入力が不正なら例外を投げ、何も返さない。
 * 例: buildHostRules({ lanIface: "lan0", exitBridgeIface: "exit0", exitAddress: "10.70.0.2", hostSideAddress: "10.70.0.1", lanSubnet: "10.70.0.0/24" }).ipCommands[0]
 *     // => "ip route replace default via 10.70.0.2 dev exit0 table 200"
 */
export function buildHostRules(input: HostRulesInput): HostRules {
  checkHostInput(input);
  const table = HOST_EXIT_TABLE;
  const hostSide = input.hostSideAddress;
  return {
    ipCommands: [
      `ip route replace default via ${input.exitAddress} dev ${input.exitBridgeIface} table ${table}`,
      `ip route replace unreachable default metric ${HOST_UNREACHABLE_METRIC} table ${table}`,
      `ip rule add iif ${input.lanIface} lookup main suppress_prefixlength 0 priority ${HOST_RULE_PRIORITY.lanMain}`,
      `ip rule add iif ${input.lanIface} lookup ${table} priority ${HOST_RULE_PRIORITY.lanExit}`,
      `ip rule add from ${hostSide} to ${input.lanSubnet} lookup main suppress_prefixlength 0 priority ${HOST_RULE_PRIORITY.dnsLan}`,
      `ip rule add from ${hostSide} lookup ${table} priority ${HOST_RULE_PRIORITY.dnsExit}`,
    ],
  };
}

/**
 * 目的: buildHostRules が入れた LAN と DNS 中継の規則と出口の表の内容を外す ip コマンドの列を生成する（LAN の経路を外すとき）。
 * 入力: なし（固定の優先度と表の番号から決まる）。
 * 出力: 規則の削除（4 つの優先度）と、出口の表の消去。存在しない規則の削除は失敗するため、呼び出し側は現在の状態を読み、
 *      消えたことを読み直して確かめる。main 表の既定経路は変えない。
 * 例: buildHostRemoval()[0] // => "ip rule del priority 200"
 */
export function buildHostRemoval(): string[] {
  return [...Object.values(HOST_RULE_PRIORITY).map((priority) => `ip rule del priority ${priority}`), `ip route flush table ${HOST_EXIT_TABLE}`];
}
