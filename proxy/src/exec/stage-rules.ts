// 責務: 段コンテナへの規則投入要求を厳格に検証し、失敗時は対象段を遮断する。

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { isValidInterfaceName } from "../lib/interface-name.js";
import { isIpv4Cidr } from "../lib/ipv4-cidr.js";

const execFileAsync = promisify(execFile);
export interface StageRulesRequest { teardownCommands: string[]; nftRules: string; ipCommands: string[] }
const tablePattern = /^vpngw_multihop(?:_[A-Za-z0-9-]{1,20}){0,2}$/;
const ipv4 = (value: string): boolean => value.split(".").length === 4 && value.split(".").every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255);
const tableNumber = (value: string): boolean => /^(?:1[0-9]{2})$/.test(value);
const cidrPattern = /^(?:\d{1,3}\.){3}\d{1,3}\/\d{1,2}$/;
const validCidr = (value: string): boolean => cidrPattern.test(value) && isIpv4Cidr(value);

function validIpCommand(line: string): boolean {
  if (line.includes("\n") || line.includes("\r")) return false;
  const routeFlush = /^ip route flush table (\d{1,3})$/.exec(line);
  if (routeFlush) return tableNumber(routeFlush[1]!);
  const ruleFlush = /^ip rule flush from (\S+)$/.exec(line);
  if (ruleFlush) return validCidr(ruleFlush[1]!);
  const ruleReplace = /^ip rule replace from (\S+)(?: table (\d{1,3}))?$/.exec(line);
  if (ruleReplace) return validCidr(ruleReplace[1]!) && (ruleReplace[2] === undefined || tableNumber(ruleReplace[2]));
  const route = /^ip route (replace|del) (default|((?:\d{1,3}\.){3}\d{1,3}\/32)) (via (\S+) )?dev (\S+)(?: table (\d{1,3}))?$/.exec(line);
  if (!route) return false;
  const [, action, destination, , , via, iface, table] = route;
  if (action === "del" && table !== undefined) return false;
  if (destination === "default" && via !== undefined && !ipv4(via)) return false;
  if (destination !== "default" && !ipv4(destination.slice(0, -3))) return false;
  return isValidInterfaceName(iface!) && (table === undefined || tableNumber(table));
}

function validNftLine(line: string): { table: string } | undefined {
  if (line.includes("\r") || line.startsWith("-") || line.trim() !== line) return undefined;
  const table = "([A-Za-z0-9_-]+)";
  let match = new RegExp(`^add table inet ${table}$`).exec(line);
  if (match && tablePattern.test(match[1]!)) return { table: match[1]! };
  match = new RegExp(`^add chain inet ${table} (?:forward \\{ type filter hook forward priority 0 ; policy drop ; \\}|forward \\{ type filter hook forward priority -10 ; policy accept ; \\}|postrouting \\{ type nat hook postrouting priority 100 ; \\})$`).exec(line);
  if (match && tablePattern.test(match[1]!)) return { table: match[1]! };
  match = new RegExp(`^add rule inet ${table} (?:forward iifname "([^"]+)" oifname "([^"]+)" (?:accept|drop)|forward iifname "([^"]+)" oifname "([^"]+)" ct state established,related accept|forward iifname "([^"]+)" ct state established,related accept|forward ip saddr (\\S+) oifname "([^"]+)" accept|postrouting ip saddr (\\S+) oifname "([^"]+)" masquerade)$`).exec(line);
  if (!match || !tablePattern.test(match[1]!)) return undefined;
  if (match[2] && (!isValidInterfaceName(match[2]) || !isValidInterfaceName(match[3]!))) return undefined;
  if (match[4] && (!isValidInterfaceName(match[4]) || !isValidInterfaceName(match[5]!))) return undefined;
  if (match[6] && !isValidInterfaceName(match[6])) return undefined;
  if (match[7] && (!validCidr(match[7]) || !isValidInterfaceName(match[8]!))) return undefined;
  if (match[9] && (!validCidr(match[9]) || !isValidInterfaceName(match[10]!))) return undefined;
  return { table: match[1]! };
}

export function isValidStageRules(value: unknown): value is StageRulesRequest {
  if (!value || typeof value !== "object") return false;
  const body = value as Record<string, unknown>;
  if (!Array.isArray(body.teardownCommands) || !body.teardownCommands.every((line) => typeof line === "string" && validIpCommand(line))) return false;
  if (!Array.isArray(body.ipCommands) || !body.ipCommands.every((line) => typeof line === "string" && validIpCommand(line))) return false;
  if (typeof body.nftRules !== "string" || Buffer.byteLength(body.nftRules) > 64_000 || !body.nftRules.endsWith("\n")) return false;
  const lines = body.nftRules.slice(0, -1).split("\n");
  if (lines.length === 0 || lines.some((line) => !line)) return false;
  if (!/^add table inet vpngw_multihop(?:_[A-Za-z0-9-]{1,20}){0,2}$/.test(lines[0]!)) return false;
  if (lines.filter((line) => line.startsWith("add table ")).length !== 1) return false;
  const parsed = lines.map(validNftLine);
  return parsed.every(Boolean) && new Set(parsed.map((item) => item!.table)).size === 1;
}

export async function handleStageRules(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): Promise<void> {
  const { readRequestBody, sendJson } = await import("../lib/http-json.js");
  let body: unknown;
  try { body = JSON.parse(await readRequestBody(req)); } catch { sendJson(res, 400, { error: "invalid_json" }); return; }
  if (!isValidStageRules(body)) { sendJson(res, 400, { error: "invalid_stage_rules" }); return; }
  try { await applyStageRules(body); sendJson(res, 200, { ok: true }); }
  catch { sendJson(res, 500, { error: "stage_rules_failed" }); }
}

const executeStageCommand = async (binary: string, args: string[]): Promise<unknown> => {
  return execFileAsync(binary, args);
};

export async function applyStageRules(request: StageRulesRequest, run: (binary: string, args: string[], input?: string) => Promise<unknown> = executeStageCommand, isRoot: () => boolean = () => process.getuid?.() === 0): Promise<void> {
  if (!isValidStageRules(request)) throw new Error("invalid stage rules");
  const prefix = isRoot() ? [] : ["-n"];
  const runIp = async (line: string): Promise<void> => { const args = line.split(" ").slice(1); await run(isRoot() ? "ip" : "sudo", [...prefix, ...(isRoot() ? args : ["ip", ...args])]); };
  const missingTarget = (error: unknown): boolean => {
    const value = error as { code?: unknown; stderr?: unknown; message?: unknown };
    const detail = [value?.stderr, value?.message].filter((item): item is string => typeof item === "string").join(" ");
    return /No such process|Cannot find device|No such file or directory/i.test(detail) || value?.code === "ESRCH" || value?.code === "ENODEV";
  };
  const runNft = async (script: string): Promise<unknown> => {
    const directory = await mkdtemp(join(tmpdir(), "vpngw-nft-"));
    const file = join(directory, "rules.nft");
    try {
      await writeFile(file, script, { mode: 0o600 });
      return await run(isRoot() ? "nft" : "sudo", [...prefix, ...(isRoot() ? ["-f", file] : ["nft", "-f", file])]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  };
  const table = validNftLine(request.nftRules.trimEnd().split("\n")[0]!)!.table;
  const denyAllStart = `add table inet ${table}\n`;
  const denyAllDrop = `add table inet ${table}\nadd chain inet ${table} forward { type filter hook forward priority 0 ; policy drop ; }\n`;
  try {
    for (const line of request.teardownCommands) {
      try { await runIp(line); } catch (error) { if (!missingTarget(error)) throw error; }
    }
    await runNft(request.nftRules);
    for (const line of request.ipCommands) await runIp(line);
  } catch (error) {
    try { await runNft(denyAllStart); } catch { /* 既存 table がある場合も delete へ進む。 */ }
    try { await runNft(`delete table inet ${table}\n`); } catch { /* 存在しない table の削除失敗は無視する。 */ }
    try { await runNft(denyAllDrop); } catch { /* 失敗原因を保持して応答する。 */ }
    throw error;
  }
}
