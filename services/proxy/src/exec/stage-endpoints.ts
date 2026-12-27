// 責務: 段コンテナの状態（リンク・アドレス・トンネル・既定の経路・規則の表）を読み取りだけで取得し、GET /stage/status の応答を作る。
// 規則適用の照合（stage-rules.ts）も同じ readStageState を使い、読み取りの経路を 1 つにする。副作用はない。

import type { ServerResponse } from "node:http";
import { sendJson } from "../lib/http-json.js";
import {
  defaultIsRoot,
  INNER_IFACE,
  isStageInterfaceName,
  isStrictIpv4,
  OUTER_IFACE,
  runStageCommand,
  STAGE_TABLE,
  type StageCommandRunner,
} from "./stage-shared.js";

// トンネル用のリンクの種類（ip -j -d link の info_kind）。通常のリンク（veth など）はここに含まれない。
const TUNNEL_KINDS = new Set(["tun", "wireguard"]);

export interface StageAddress {
  address: string;
  prefixLength: number;
}

export interface StageLink {
  name: string;
  kind: string | null;
  // リンクが上がっているか（flags に UP がある）。落ちたトンネルは段の状態のトンネルに数えない。
  up?: boolean;
}

export interface StageState {
  // 存在するリンク（名前の形式が正しいものだけ）。
  links: StageLink[];
  // トンネル用のリンクの名前（種類が tun・wireguard のもの。網の名前は含まない）。
  tunnels: string[];
  // インターフェース名 → 最初の IPv4 アドレス（接続先の網の大きさを含む）。
  addresses: Map<string, StageAddress>;
  defaultRoute: { via: string | null; dev: string } | null;
  // 段の規則の表（vpngw_stage）が存在するか。
  rulesPresent: boolean;
}

export interface StageStatus {
  eth0Address: string | null;
  eth1Address: string | null;
  // トンネルの名前。候補が 1 つでなければ（無い・複数）null。曖昧なときは閉じる側（トンネルなし）に倒す。
  tunnelIface: string | null;
  defaultRoute: { via: string | null; dev: string } | null;
  rulesPresent: boolean;
}

// JSON の配列を読む。配列でなければ例外（出力の形が想定と違うときは状態を確かめられないので失敗にする）。
function parseJsonArray(output: string): unknown[] {
  const value: unknown = JSON.parse(output);
  if (!Array.isArray(value)) throw new Error("expected a JSON array");
  return value;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/**
 * 目的: `ip -j -d link show` の出力から、リンクの名前と種類（info_kind）を取り出す。
 * 入力: output(標準出力の JSON 配列)。
 * 出力: 名前の形式が正しいリンクの一覧。種類は無ければ null。
 * 失敗時の方針: JSON が配列でなければ例外。個々の要素の欠けは、そのリンクを無視する。
 */
export function parseLinkList(output: string): StageLink[] {
  const links: StageLink[] = [];
  for (const item of parseJsonArray(output)) {
    const record = asRecord(item);
    const name = record.ifname;
    if (typeof name !== "string" || !isStageInterfaceName(name)) continue;
    const kind = asRecord(record.linkinfo).info_kind;
    const flags: unknown = record.flags;
    const up = Array.isArray(flags) && flags.includes("UP");
    links.push({ name, kind: typeof kind === "string" ? kind : null, up });
  }
  return links;
}

/**
 * 目的: リンクの一覧から、トンネル用のリンクの名前を取り出す。通常のリンク（種類なし、網の名前）は含めない。
 * 入力: links(parseLinkList の結果)。
 * 出力: 種類が tun・wireguard で、網の名前（lo・eth0・eth1）でないものの名前。
 * 例: tunnelNames([{ name: "eth0", kind: null }, { name: "wg0", kind: "wireguard" }]) // => ["wg0"]
 */
export function tunnelNames(links: StageLink[]): string[] {
  const names = new Set<string>();
  for (const link of links) {
    if (link.name === "lo" || link.name === OUTER_IFACE || link.name === INNER_IFACE) continue;
    // 上がっていないトンネル（UP でない）は、経路に使えないため数えない（落ちたトンネルを接続中と見ないため）
    if (link.up === false) continue;
    if (link.kind !== null && TUNNEL_KINDS.has(link.kind)) names.add(link.name);
  }
  return [...names];
}

/**
 * 目的: `ip -j -4 addr show` の出力から、インターフェース名ごとの最初の IPv4 アドレスと接続先の網の大きさを取り出す。
 * 入力: output(標準出力の JSON 配列)。
 * 出力: 名前 → { address, prefixLength } の対応表。形式の不正なものは含めない。
 */
export function parseAddressList(output: string): Map<string, StageAddress> {
  const result = new Map<string, StageAddress>();
  for (const item of parseJsonArray(output)) {
    const record = asRecord(item);
    const name = record.ifname;
    if (typeof name !== "string" || !isStageInterfaceName(name) || result.has(name)) continue;
    const infos = Array.isArray(record.addr_info) ? record.addr_info : [];
    for (const info of infos) {
      const entry = asRecord(info);
      const local = entry.local;
      const prefixLength = entry.prefixlen;
      if (entry.family !== "inet" || typeof local !== "string" || !isStrictIpv4(local)) continue;
      if (typeof prefixLength !== "number" || !Number.isInteger(prefixLength) || prefixLength < 0 || prefixLength > 32) continue;
      result.set(name, { address: local, prefixLength });
      break;
    }
  }
  return result;
}

/**
 * 目的: `ip -j -4 route show default` の出力から、既定の経路（経由先と出るインターフェース）を取り出す。
 * 入力: output(標準出力の JSON 配列)。
 * 出力: { via（経由先。直結なら null）, dev } または、既定の経路が無いか形式が不正なら null。
 */
export function parseDefaultRouteList(output: string): { via: string | null; dev: string } | null {
  for (const item of parseJsonArray(output)) {
    const record = asRecord(item);
    if (record.dst !== "default") continue;
    const dev = record.dev;
    if (typeof dev !== "string" || !isStageInterfaceName(dev)) continue;
    const gateway = record.gateway;
    if (gateway !== undefined && (typeof gateway !== "string" || !isStrictIpv4(gateway))) continue;
    return { via: typeof gateway === "string" ? gateway : null, dev };
  }
  return null;
}

// 表が無いときの nft の失敗（stderr に No such file or directory）。それ以外の失敗は状態を確かめられないので例外にする。
function isMissingTable(error: unknown): boolean {
  const stderr = (error as { stderr?: unknown } | null)?.stderr;
  return typeof stderr === "string" && /No such file or directory/.test(stderr);
}

/**
 * 目的: 段コンテナの実状態を、読み取りの呼び出しだけで組み立てる（規則や経路の変更は行わない）。状態取得と適用の照合で共有する。
 * 入力: run(読み取りの実行), isRoot(root かどうか。非 root では nft を sudo -n で読む)。
 * 出力: StageState。
 * 失敗時の方針: 出力の形が想定と違う・表の有無を確かめられない失敗は例外にする。
 */
export async function readStageState(run: StageCommandRunner = runStageCommand, isRoot: () => boolean = defaultIsRoot): Promise<StageState> {
  const links = parseLinkList(await run("ip", ["-j", "-d", "link", "show"]));
  const addresses = parseAddressList(await run("ip", ["-j", "-4", "addr", "show"]));
  const defaultRoute = parseDefaultRouteList(await run("ip", ["-j", "-4", "route", "show", "default"]));

  let rulesPresent: boolean;
  try {
    await (isRoot() ? run("nft", ["list", "table", "inet", STAGE_TABLE]) : run("sudo", ["-n", "nft", "list", "table", "inet", STAGE_TABLE]));
    rulesPresent = true;
  } catch (error) {
    if (!isMissingTable(error)) throw error;
    rulesPresent = false;
  }

  return { links, tunnels: tunnelNames(links), addresses, defaultRoute, rulesPresent };
}

/**
 * 目的: 実状態から GET /stage/status の応答の形を作る。
 * 入力: state(readStageState の結果)。
 * 出力: StageStatus。トンネルの候補が 1 つのときだけ名前を返す。
 */
export function toStageStatus(state: StageState): StageStatus {
  return {
    eth0Address: state.addresses.get(OUTER_IFACE)?.address ?? null,
    eth1Address: state.addresses.get(INNER_IFACE)?.address ?? null,
    tunnelIface: state.tunnels.length === 1 ? state.tunnels[0]! : null,
    defaultRoute: state.defaultRoute,
    rulesPresent: state.rulesPresent,
  };
}

/**
 * 目的: 段コンテナの状態を取得する（GET /stage/status の中身）。
 * 入力: run(読み取りの実行。既定は期限つきの実行), isRoot(root かどうか)。
 * 出力: StageStatus。
 */
export async function readStageStatus(run: StageCommandRunner = runStageCommand, isRoot: () => boolean = defaultIsRoot): Promise<StageStatus> {
  return toStageStatus(await readStageState(run, isRoot));
}

/**
 * 目的: GET /stage/status の応答を書く。
 * 入力: res(応答先), run(読み取りの実行), isRoot(root かどうか)。
 * 出力: なし（副作用として応答を書く）。
 * 失敗時の方針: 読み取りに失敗したら 500 を返し、詳細（コマンドの出力など）は応答に出さない。
 */
export async function handleStageStatus(res: ServerResponse, run: StageCommandRunner = runStageCommand, isRoot: () => boolean = defaultIsRoot): Promise<void> {
  try {
    sendJson(res, 200, await readStageStatus(run, isRoot));
  } catch {
    sendJson(res, 500, { error: "stage_status_failed" });
  }
}
