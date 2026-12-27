// 責務: 段コンテナへの規則適用要求（POST /stage-rules）を、段の生成結果の形と段コンテナ自身の実状態で照合してから適用する。
// 適用は段ごとに直列化し、先に既定拒否、次に経路、最後に許可規則を公開する。途中で失敗したら既定拒否を確かめて遮断する。

import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { logAuditEvent } from "../lib/audit-event.js";
import { isIpv4InCidr } from "../lib/ipv4-cidr.js";
import { readRequestBody, sendJson } from "../lib/http-json.js";
import type { StageKind } from "../network/chain-rules.js";
import { readStageState, type StageState } from "./stage-endpoints.js";
import {
  defaultIsRoot,
  INNER_IFACE,
  isStageCommandUnconfirmed,
  isStageInterfaceName,
  isStrictIpv4,
  OUTER_IFACE,
  runStageCommand,
  STAGE_TABLE,
  StageCommandUnconfirmedError,
  type StageCommandRunner,
} from "./stage-shared.js";

// 段の生成結果の形（chain-rules.ts の StageRules と同じ）。API 由来の値として扱い、検査を通すまで使わない。
export interface StageRulesRequest {
  kind: StageKind;
  routeCommands: string[];
  nftScript: string;
}

const ALLOWED_KEYS = new Set(["kind", "routeCommands", "nftScript"]);
const STAGE_KINDS: readonly StageKind[] = ["first-relay", "middle-relay", "exit", "single-exit"];
const MAX_SCRIPT_BYTES = 64_000;

// 表の作成・削除・既定拒否の chain は、段の生成結果（chain-rules.ts）と同じ順序だけを受け付ける。
const HEADER_LINES = [
  `add table inet ${STAGE_TABLE}`,
  `delete table inet ${STAGE_TABLE}`,
  `add table inet ${STAGE_TABLE}`,
  `add chain inet ${STAGE_TABLE} forward { type filter hook forward priority 0 ; policy drop ; }`,
  `add chain inet ${STAGE_TABLE} postrouting { type nat hook postrouting priority 100 ; }`,
];
// トンネル向けの規則（MSS 調整・出口の通信の許可・戻りの許可・NAT）。送信元の指定は外の網（eth0）からの出口の通信だけに付く。
const MSS_LINE = /^add rule inet vpngw_stage forward iifname "(eth[01])"(?: ip saddr (\S+))? oifname "([^"]*)" tcp flags syn tcp option maxseg size set rt mtu$/;
const ACCEPT_LINE = /^add rule inet vpngw_stage forward iifname "(eth[01])"(?: ip saddr (\S+))? oifname "([^"]*)" accept$/;
const RETURN_LINE = /^add rule inet vpngw_stage forward iifname "([^"]*)" oifname "(eth[01])" ct state established accept$/;
const NAT_LINE = /^add rule inet vpngw_stage postrouting oifname "([^"]*)" masquerade$/;
// 既定の経路の置き換え。外の網（eth0）の経由先だけを受け付ける。
const ROUTE_LINE = /^ip route replace default via (\S+) dev eth0$/;
// 遮断用のスクリプト。表を作り直し、forward を既定拒否にする（許可規則は入れない）。
const DENY_ALL_SCRIPT = `${HEADER_LINES.slice(0, 4).join("\n")}\n`;

// 検査を通った要求の内容（照合に使う）。
export interface ParsedStageRules {
  kind: StageKind;
  // 既定の経路の経由先。経路がなければ null。
  routeVia: string | null;
  // トンネル向けの規則の受信側（eth0 か eth1）。規則がなければ null。
  ingress: string | null;
  // 出口の送信元（ホスト側アドレス）。なければ null。
  source: string | null;
  // トンネル名。規則がなければ null。
  tunnel: string | null;
}

// 要求の形が違う（検査で拒否）。
export class StageRulesRejectedError extends Error {
  constructor(readonly reason: string) {
    super(`stage rules rejected: ${reason}`);
    this.name = "StageRulesRejectedError";
  }
}

// 適用の途中の失敗。blocked は、遮断（既定拒否）を確かめられたかどうか。original は元の失敗。
export class StageRulesApplyError extends Error {
  constructor(readonly blocked: boolean, readonly original: unknown) {
    const message = original instanceof Error ? original.message : String(original);
    super(`stage rules apply failed: ${message}`);
    this.name = "StageRulesApplyError";
  }
}

/**
 * 目的: nft スクリプトが段の生成結果の形か（ヘッダ、トンネル向けの 4 行の順序、区分と網の一致）を判定し、規則の内容を取り出す。
 * 入力: script(nft スクリプト), kind(段の区分。網の位置を決める)。
 * 出力: 形が正しければ { ingress, source, tunnel }（規則がなければ全部 null）。形が違えば undefined。
 */
function parseNftScript(script: unknown, kind: StageKind): Pick<ParsedStageRules, "ingress" | "source" | "tunnel"> | undefined {
  if (typeof script !== "string" || Buffer.byteLength(script) > MAX_SCRIPT_BYTES || !script.endsWith("\n")) return undefined;
  const lines = script.slice(0, -1).split("\n");
  if (lines.length !== HEADER_LINES.length && lines.length !== HEADER_LINES.length + 4) return undefined;
  if (HEADER_LINES.some((line, index) => lines[index] !== line)) return undefined;
  const rules = lines.slice(HEADER_LINES.length);
  if (rules.length === 0) return { ingress: null, source: null, tunnel: null };

  const mss = MSS_LINE.exec(rules[0]!);
  const accept = ACCEPT_LINE.exec(rules[1]!);
  const returned = RETURN_LINE.exec(rules[2]!);
  const nat = NAT_LINE.exec(rules[3]!);
  if (!mss || !accept || !returned || !nat) return undefined;
  const ingress = mss[1]!;
  const source = mss[2] ?? null;
  const tunnel = mss[3]!;
  if (accept[1] !== ingress || (accept[2] ?? null) !== source || accept[3] !== tunnel) return undefined;
  if (returned[1] !== tunnel || returned[2] !== ingress) return undefined;
  if (nat[1] !== tunnel) return undefined;
  if (!isStageInterfaceName(tunnel) || tunnel === OUTER_IFACE || tunnel === INNER_IFACE) return undefined;
  if (source !== null && !isStrictIpv4(source)) return undefined;
  // 送信元の指定は外の網（eth0）からの出口の通信だけに付く。
  if (ingress === OUTER_IFACE ? source === null : source !== null) return undefined;
  // 区分と網の位置を一致させる（出口は外の網、先頭と中段は段の間の網から受ける）。
  const exitLike = kind === "exit" || kind === "single-exit";
  if (exitLike ? ingress !== OUTER_IFACE : ingress !== INNER_IFACE) return undefined;
  return { ingress, source, tunnel };
}

/**
 * 目的: 規則の要求の形を検査し、内容を取り出す。受け付けるのは段の生成結果の形だけ（1 か所に集めた検査）。
 * 入力: value（JSON.parse の結果。任意の値）。
 * 出力: 形が正しければ ParsedStageRules。形が違えば undefined。
 * 期待する入力形状: { kind, routeCommands: 0〜1 行, nftScript }。経路は中段・出口だけ 1 行、先頭・単段の出口は 0 行。
 * 限界: 区分が段の実際の位置と合うかは段コンテナには分からないため、ここでは形（網の位置と経路の数）だけを見る。
 */
export function parseStageRules(value: unknown): ParsedStageRules | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const body = value as Record<string, unknown>;
  if (Object.keys(body).some((key) => !ALLOWED_KEYS.has(key))) return undefined;

  const kind = body.kind;
  if (typeof kind !== "string" || !STAGE_KINDS.includes(kind as StageKind)) return undefined;
  const stageKind = kind as StageKind;

  const routes = body.routeCommands;
  if (!Array.isArray(routes) || routes.length > 1) return undefined;
  let routeVia: string | null = null;
  for (const line of routes) {
    if (typeof line !== "string") return undefined;
    const match = ROUTE_LINE.exec(line);
    if (!match || !isStrictIpv4(match[1]!)) return undefined;
    routeVia = match[1]!;
  }
  const expectedRoutes = stageKind === "middle-relay" || stageKind === "exit" ? 1 : 0;
  if (routes.length !== expectedRoutes) return undefined;

  const nft = parseNftScript(body.nftScript, stageKind);
  if (nft === undefined) return undefined;
  return { kind: stageKind, routeVia, ...nft };
}

/**
 * 目的: 規則の要求の形が正しいかを判定する（型ガードとしても機能する）。
 * 入力: value（任意の値）。
 * 出力: 正しければ true。
 */
export function isValidStageRules(value: unknown): value is StageRulesRequest {
  return parseStageRules(value) !== undefined;
}

// 接続先の網（そのインターフェースのアドレスと網の大きさ）に、対象のアドレスが入っているか。
function isOnConnectedNetwork(target: string, iface: { address: string; prefixLength: number }): boolean {
  return isIpv4InCidr(target, `${iface.address}/${iface.prefixLength}`);
}

/**
 * 目的: 検査を通った要求が、段コンテナの実際の状態と合うかを確かめる（適用の前に、変更せずに判定する）。
 * 入力: parsed(parseStageRules の結果), state(readStageState の結果)。
 * 出力: 合わなければ理由の文字列（固定の語）。合えば undefined。
 * 確かめる内容: 経路の経由先は eth0 の接続先の網の中で、自分のアドレスではない。出口の送信元は eth0 の接続先の網の中で、
 *   自分の eth0 のアドレスではない（送信元はホスト側のアドレスで、コンテナ自身のアドレスではないため）。トンネル名は検出したトンネルである。
 *   規則の受信側の網（eth1）は、リンクとして存在する。
 * 限界: 段の位置や、前段・次段が実在するかは段コンテナからは確かめられない（ホスト側・API 側の責務）。
 */
export function findStateMismatch(parsed: ParsedStageRules, state: StageState): string | undefined {
  const outer = state.addresses.get(OUTER_IFACE);
  if (parsed.routeVia !== null) {
    if (outer === undefined) return "outer_address_missing";
    if (parsed.routeVia === outer.address) return "route_via_is_self";
    if (!isOnConnectedNetwork(parsed.routeVia, outer)) return "route_via_not_connected";
  }
  if (parsed.ingress === OUTER_IFACE && outer === undefined) return "outer_address_missing";
  if (parsed.ingress === INNER_IFACE && !state.links.some((link) => link.name === INNER_IFACE)) return "inner_link_missing";
  if (parsed.source !== null) {
    if (outer === undefined) return "outer_address_missing";
    if (parsed.source === outer.address || !isOnConnectedNetwork(parsed.source, outer)) return "source_not_connected";
  }
  if (parsed.tunnel !== null && !state.tunnels.includes(parsed.tunnel)) return "tunnel_not_found";
  return undefined;
}

// 段の適用は 1 つずつ行う（同じ段への要求が重なると、別の適用が遮断を上書きするため）。
let stageQueue: Promise<void> = Promise.resolve();

// 段の直列化の待ち行列の上限（実行中の 1 件を除き、待機は 4 件まで）。超えたら待たせずに拒否する（429）。
export const STAGE_QUEUE_MAX_WAITING = 4;
// 待ち行列が上限に達していて、待たずに拒否した。
export class StageQueueFullError extends Error {
  constructor() {
    super("stage queue is full");
    this.name = "StageQueueFullError";
  }
}

// 待機中（まだ始まっていない）の件数。
let waitingTasks = 0;

// 段の直列化（規則の適用と MTU の設定が、同じ段で重ならないようにする）。待機は上限まで。
export function withStageLock<T>(task: () => Promise<T>): Promise<T> {
  if (waitingTasks >= STAGE_QUEUE_MAX_WAITING) return Promise.reject(new StageQueueFullError());
  waitingTasks++;
  const result = stageQueue.then(() => {
    waitingTasks--;
    return task();
  });
  stageQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

// 遮断できているかの判定: 表があり、既定拒否で、許可規則（accept・masquerade）が無いこと。
function isDenyOnly(listing: string): boolean {
  return /policy drop/.test(listing) && !/\baccept\b|masquerade/.test(listing);
}

/**
 * 目的: 検査を通った段の規則を適用する。順序は「既定拒否 → 経路 → 許可規則（nftScript の 1 回の適用）」。
 *   許可規則は最後に、全部成功したときだけ公開される。
 * 入力: request(検査前でもよい。ここで検査する), run(外部コマンドの実行), isRoot(root かどうか)。
 * 出力: 成功なら解決する。
 * 失敗時の方針: 検査で不一致なら何も変えずに StageRulesRejectedError を投げる。適用の途中で失敗したら、既定拒否を
 *   もう一度適用して確かめ、結果を blocked として StageRulesApplyError に入れて投げる（元の失敗も保持する）。
 */
export interface StageApplyHooks {
  // スクリプトの一時ファイルを書いた後、起動の確認の前に呼ばれる（試験で、書き込みの待機の最中に並行する外部コマンドを作るため）。
  afterPrepare?: (script: string) => Promise<void>;
}

export async function applyStageRules(
  request: unknown,
  run: StageCommandRunner = runStageCommand,
  isRoot: () => boolean = defaultIsRoot,
  hooks: StageApplyHooks = {},
): Promise<void> {
  const parsed = parseStageRules(request);
  if (parsed === undefined) throw new StageRulesRejectedError("invalid_stage_rules");
  const body = request as StageRulesRequest;

  await withStageLock(async () => {
    // 終了を確認できなかったコマンドが残っている間は、段の状態が分からないため適用を拒否する（確認が取れるまで）。
    if (isStageCommandUnconfirmed()) throw new StageRulesRejectedError("command_unconfirmed");
    const root = isRoot();

    // 起動は、未確認の有無を確かめた直後に同じ同期の流れで行う（確認と起動の間に await を挟まない）。
    // 未確認が残っていれば、何も起動せずに拒否する。
    const launch = (command: "nft" | "ip", args: string[]): Promise<string> => {
      if (isStageCommandUnconfirmed()) return Promise.reject(new StageRulesRejectedError("command_unconfirmed"));
      return root ? run(command, args) : run("sudo", ["-n", command, ...args]);
    };

    // nft スクリプトは一時ファイル（所有者だけが読める）に書き、読ませてから消す。後始末の失敗は元の失敗を上書きしない。
    // action は、ファイルを書いた後に、起動の確認と起動を行う（待機の間に別のコマンドが未確認を作れるのは、この書き込みの待機だけ）。
    const withNftFile = async (script: string, action: (file: string) => Promise<void>): Promise<void> => {
      const directory = await mkdtemp(join(tmpdir(), "vpngw-nft-"));
      const file = join(directory, "rules.nft");
      try {
        await writeFile(file, script, { mode: 0o600 });
        await hooks.afterPrepare?.(script);
        await action(file);
      } finally {
        await rm(directory, { recursive: true, force: true }).catch(() => undefined);
      }
    };
    const runNft = (script: string): Promise<void> => withNftFile(script, (file) => launch("nft", ["-f", file]).then(() => undefined));

    // 遮断の確認: 既定拒否をもう一度適用し、表を読み直して確かめる。確かめられなければ false。
    // 期限切れのコマンドの終了を確認できなかった場合は、残っているコマンドと競合するので再適用しない（false）。
    const confirmBlocked = async (failure: unknown): Promise<boolean> => {
      if (failure instanceof StageCommandUnconfirmedError || isStageCommandUnconfirmed()) return false;
      try {
        // 再適用の起動の前にも未確認を確かめる（launch が同じ確認を行う）。
        await runNft(DENY_ALL_SCRIPT);
        const listing = await launch("nft", ["list", "table", "inet", STAGE_TABLE]);
        // 表の読み取りが終わった後にも確認する。読み取りの待機の間に未確認が作られていれば、遮断は確かめられない。
        if (isStageCommandUnconfirmed()) return false;
        return isDenyOnly(listing);
      } catch {
        return false;
      }
    };

    let state: StageState;
    try {
      state = await readStageState(run, isRoot);
    } catch (error) {
      throw new StageRulesApplyError(await confirmBlocked(error), error);
    }
    const mismatch = findStateMismatch(parsed, state);
    if (mismatch !== undefined) throw new StageRulesRejectedError(mismatch);

    try {
      // どの起動（既定拒否・経路・公開）も、launch が未確認の有無を確かめてから起動する。公開の直前だけの確認では、
      // 途中の書き込みの待機の間に作られた未確認を見逃すため。
      await runNft(DENY_ALL_SCRIPT);
      for (const line of body.routeCommands) {
        const args = line.split(" ").slice(1);
        await launch("ip", args);
      }
      await runNft(body.nftScript);
    } catch (error) {
      throw new StageRulesApplyError(await confirmBlocked(error), error);
    }
  });
}

/**
 * 目的: POST /stage-rules の要求を読み、検査して適用し、結果を JSON で返す。
 * 入力: req(受信リクエスト。本体は JSON の規則), res(応答先), run(外部コマンドの実行), isRoot(root かどうか)。
 * 出力: なし（副作用として応答を書く）。400: 本体の形が違う、409: 未確認のコマンドが残る、429: 待ち行列が上限、422: 実状態と合わない（何も変えていない）、
 *   500: 適用に失敗（blocked で遮断を確かめられたかを返す）。
 */
export async function handleStageRules(
  req: IncomingMessage,
  res: ServerResponse,
  run: StageCommandRunner = runStageCommand,
  isRoot: () => boolean = defaultIsRoot,
): Promise<void> {
  let body: unknown;
  try { body = JSON.parse(await readRequestBody(req)); } catch { sendJson(res, 400, { error: "invalid_json" }); return; }
  if (!isValidStageRules(body)) { sendJson(res, 400, { error: "invalid_stage_rules" }); return; }
  try {
    await applyStageRules(body, run, isRoot);
    sendJson(res, 200, { ok: true });
  } catch (error) {
    if (error instanceof StageQueueFullError) {
      sendJson(res, 429, { error: "stage_busy" });
      return;
    }
    if (error instanceof StageRulesRejectedError) {
      if (error.reason === "command_unconfirmed") {
        sendJson(res, 409, { error: "stage_command_unconfirmed" });
        return;
      }
      sendJson(res, 422, { error: "stage_rules_mismatch", reason: error.reason });
      return;
    }
    const blocked = error instanceof StageRulesApplyError ? error.blocked : false;
    const original = error instanceof StageRulesApplyError ? error.original : error;
    logAuditEvent({ event: "stage_rules_failed", blocked, message: original instanceof Error ? original.message : String(original) });
    sendJson(res, 500, { error: "stage_rules_failed", blocked });
  }
}
