// 責務: 経路の内容（段の一覧・段数・通信の扱い）を受け取り、段コンテナの規則とホストの LAN の経路・出口の nft を実物に合わせる（PUT /net/chain）。
// 入力はここで 1 か所にまとめて検査し、住所は実物（段の /stage/status とホストの ip）から読む。差分だけを書き換える。
// 外部操作（ip・nft）の結果は OpResult で表し、完了を確認できないもの（未確認）は後続の変更を起動しない。
// 期限の打ち切りは外部操作（ランナー）が行い、消滅を確認してから結果が返る。遮断は、期限切れの後も必ず試し、順序を保つ。

import { HOST_EXIT_TABLE, HOST_RULE_PRIORITIES, MAX_STAGE_COUNT, buildHostRules, buildStageRules, requireAddress, type StageRules } from "./chain-rules.js";
import type { StageClient, TimeBudget } from "./stage-client.js";
import type { IpCommandResult, IpRunner } from "./policy-routing.js";
import type { ExitMode } from "./ruleset.js";
import type { StageStatus } from "../exec/stage-endpoints.js";
import { STAGE_TERMINATE_GRACE_MS } from "../exec/stage-shared.js";

// 通信の扱い。open は LAN を出口へ通す、blocked は遮断、off は出口を使わず全体の Kill Switch の設定に従う。
const TRAFFIC_MODES = ["open", "blocked", "off"] as const;
export type ChainTraffic = (typeof TRAFFIC_MODES)[number];

// 段の識別子の形式（段コンテナの名前・ソケットに使う値。ソケットのパスを外へ出さないため、ここで限定する）。
const DEVICE_ID_PATTERN = /^[0-9a-f]{11}$/;
// 提供元の ID の形式（API の経路の指定と同じ）。
const PROVIDER_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;

// 操作の待ち行列: 実行中の 1 件と待機の 4 件まで。超えたら本文も見ずに 429 を返す（段コンテナの待機の上限と同じ）。
const QUEUE_MAX_PENDING = 5;

// 期限の見積もり（API の待ち 30 秒に収める）:
// - requestMs: 要求全体の期限。
// - commandMs: 1 回の外部操作（ip）の期限。期限を超えたら、ランナーが止めて消滅を確認してから返る。
// - overrunMs: 期限のあとに、消滅の確認（SIGTERM の猶予と SIGKILL の猶予）で延びる最大時間（stage-shared の猶予 2 秒 × 2）。
// - cleanupGraceMs: 失敗のあとの遮断と撤去に与える、別の猶予（要求の期限が尽きていても試せるように）。
// 最悪: requestMs + overrunMs（最後の 1 件）+ cleanupGraceMs + overrunMs = 15 + 4 + 5 + 4 = 28 秒（API の待ち 30 秒以内）。
export const CHAIN_TIMEOUTS = {
  requestMs: 15_000,
  commandMs: 5_000,
  cleanupGraceMs: 5_000,
  overrunMs: 2 * STAGE_TERMINATE_GRACE_MS,
} as const;

// ホストの ip コマンドの形（chain-rules.ts が作る文字列だけを通す。引数へ空白や記号を埋め込ませない）。
const HOST_COMMAND_PATTERN = /^ip [-A-Za-z0-9._:/ ]+$/;
// 表 200 の取得が「存在しない」と言っているときの標準エラー（iproute2 の出力。ほかの失敗と区別するためだけに使う）。
const TABLE_ABSENT_PATTERN = /FIB table does not exist/;
// 同じ優先度の行を消す反復の上限（読み直しながら消す。上限を超えたら失敗にする）。
const MAX_DELETE_STEPS = 8;
const MAX_REPAIR_STEPS = 12;

export interface ChainStageRef {
  deviceId: string;
  provider: string;
}

export interface ChainApplyRequest {
  // 段の一覧。入口から出口の順（配列の n 番目が段の位置 n）。
  stages: ChainStageRef[];
  // 経路の段数 n（出口の網を決める）。stages が空でないときは stages.length と一致する。
  length: number;
  traffic: ChainTraffic;
}

export interface ChainApplyResponse {
  stages: Array<{ deviceId: string; tunnelInterface: string | null }>;
  traffic: ChainTraffic;
}

export interface ChainErrorBody {
  error: string;
  // 失敗の理由（固定の語）。
  reason?: string;
  // 失敗のあとで、ホストを遮断できたことを確認できたか（nft の遮断と LAN の撤去の両方）。確認できなければ false。
  blocked?: boolean;
}

export type ChainApplyResult = { status: 200; body: ChainApplyResponse } | { status: 400 | 409 | 429; body: ChainErrorBody };

// 外部操作の結果。settled は完了（成否は value に入る）、unconfirmed は停止や完了を確認できなかったこと（後続の変更は起動しない）。
export type OpResult<T> = { state: "settled"; value: T } | { state: "unconfirmed"; op: "ip" | "nft" };

// nft の適用の結果。timed_out は応答を待つのをやめたこと（操作そのものは後から効きうる）。
type NftOutcome = { kind: "confirmed" } | { kind: "failed" } | { kind: "timed_out" };

// 要求ごとの文脈。未確認になった操作を覚え、後続の起動を止めるために使う。
interface RequestCtx {
  deadlineAt: number;
  ipUnconfirmed: boolean;
  nftUnsettled: boolean;
}

// 「blocked の適用が確認できた」という証拠。LAN の経路を書き換える関数は、この証拠を受け取ってから動く。
interface BlockedProof {
  readonly bridge: string;
}

// 出口の網（ホスト側の bridge）の名前。段数 1 は外の網、段数 2 以上は段の間の網 n−1。
export function exitBridgeNameFor(length: number): string {
  return length === 1 ? "vgw-out" : `vgw-l${length - 1}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// 余分な項目も欠けた項目も拒否する（キーの集合が一致すること）。
function hasExactKeys(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return isRecord(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function parseStageRef(value: unknown): ChainStageRef | undefined {
  if (!hasExactKeys(value, ["deviceId", "provider"])) return undefined;
  const { deviceId, provider } = value;
  if (typeof deviceId !== "string" || !DEVICE_ID_PATTERN.test(deviceId)) return undefined;
  if (typeof provider !== "string" || !PROVIDER_PATTERN.test(provider)) return undefined;
  return { deviceId, provider };
}

/**
 * 目的: PUT /net/chain の本文を検査する。API 由来の値は信用せず、ここで型・範囲・形式・整合を全部確かめる（入力検査の 1 か所）。
 * 入力: value（JSON.parse の結果。任意の値）。
 * 出力: 形が正しければ ChainApplyRequest、違えば undefined。
 *      段数は 1〜MAX_STAGE_COUNT（4097）の安全な整数。配列の長さは要素に触れる前に検査する。stages が空でなければ
 *      stages.length と一致し、deviceId は重複しない。段なしの open は形としては正しい（適用で 409 にする）。
 * 例: parseChainApplyRequest({ stages: [], length: 1, traffic: "blocked" }) // => { stages: [], length: 1, traffic: "blocked" }
 */
export function parseChainApplyRequest(value: unknown): ChainApplyRequest | undefined {
  if (!hasExactKeys(value, ["stages", "length", "traffic"])) return undefined;
  const { stages: rawStages, length, traffic } = value;
  if (typeof traffic !== "string" || !(TRAFFIC_MODES as readonly string[]).includes(traffic)) return undefined;
  if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 1 || length > MAX_STAGE_COUNT) return undefined;
  // 配列の長さは、要素の複製や走査より前に検査する（大きな配列で処理を重くしないため）。
  if (!Array.isArray(rawStages) || rawStages.length > MAX_STAGE_COUNT) return undefined;
  if (rawStages.length > 0 && rawStages.length !== length) return undefined;
  const stages: ChainStageRef[] = [];
  for (const raw of rawStages) {
    const ref = parseStageRef(raw);
    if (ref === undefined) return undefined;
    stages.push(ref);
  }
  if (new Set(stages.map((stage) => stage.deviceId)).size !== stages.length) return undefined;
  return { stages, length, traffic: traffic as ChainTraffic };
}

// 処理の途中の失敗（理由の語を持つ）。捕まえて遮断に移る。
class ChainStepError extends Error {
  constructor(readonly reason: string) {
    super(reason);
    this.name = "ChainStepError";
  }
}

// 外部操作が未確認（停止を確認できなかった）。後続の変更は起動しない。
class ChainUnconfirmedError extends ChainStepError {
  constructor() {
    super("ip_unconfirmed");
    this.name = "ChainUnconfirmedError";
  }
}

function step(reason: string): ChainStepError {
  return new ChainStepError(reason);
}

// 未確認を、例外として上へ伝える（確認できない結果を、読めない・失敗のどちらにも畳まない）。
function must<T>(result: OpResult<T>): T {
  if (result.state === "unconfirmed") throw new ChainUnconfirmedError();
  return result.value;
}

// 期限の予算。残りが無ければ deadline_exceeded を投げる（呼び出し側は、その時点で次の操作を起動しない）。
function deadlineBudget(deadlineAt: number): TimeBudget {
  return {
    ms: () => {
      const left = deadlineAt - Date.now();
      if (left <= 0) throw step("deadline_exceeded");
      return left;
    },
  };
}

// chain-rules.ts の ip コマンドの文字列を、ip に渡す引数へ直す（IPv4 の表として -4 を付ける）。
function toIpArgs(command: string): string[] {
  if (!HOST_COMMAND_PATTERN.test(command)) throw new Error("unexpected host command");
  return ["-4", ...command.split(" ").slice(1)];
}

function normalize(text: string): string {
  return text.trim().replace(/\s+/g, " ");
}

type TableState = "routes" | "empty" | "absent" | "unknown";

// ホストの経路の読み取り結果。tableState は、表が空・未作成（明確に存在しないと分かる）・経路あり・取得の障害（不明）のいずれか。
interface HostRaw {
  rules: string;
  table: string;
  tableState: TableState;
}

interface ObservedRule {
  priority: number;
  text: string;
}

function ruleKey(rule: ObservedRule): string {
  return `${rule.priority}|${rule.text}`;
}

// 読み取った規則の行（表示の順。同じ条件の行が複数あれば、その数だけ並ぶ）。
function observedRules(raw: HostRaw): ObservedRule[] {
  const rules: ObservedRule[] = [];
  for (const line of raw.rules.split("\n")) {
    const match = /^(\d+):\s*(.*)$/.exec(line);
    if (match !== null) rules.push({ priority: Number(match[1]), text: normalize(match[2]!) });
  }
  return rules;
}

// LAN の経路に関わる規則: 自分の優先度の規則と、表 200 を参照する規則（余分なものも含む。見つけたら差分ありとする）。
function relevantRules(raw: HostRaw): ObservedRule[] {
  return observedRules(raw).filter((rule) => HOST_RULE_PRIORITIES.includes(rule.priority) || /(^| )lookup 200( |$)/.test(rule.text));
}

function observedRouteLines(raw: HostRaw): string[] {
  return raw.table.split("\n").map(normalize).filter((line) => line !== "");
}

// LAN の経路が、何か 1 つでも残っているか。表の取得の障害は「残っているかもしれない」として数える（確認できないため）。
function hostPresent(raw: HostRaw): boolean {
  return relevantRules(raw).length > 0 || raw.tableState === "routes" || raw.tableState === "unknown";
}

// LAN の経路が消えたことを確認できるか（規則が無く、表が空か未作成と確認できること）。取得の障害は確認できない。
function confirmedEmpty(raw: HostRaw): boolean {
  return relevantRules(raw).length === 0 && (raw.tableState === "empty" || raw.tableState === "absent");
}

// chain-rules.ts が作る期待の形（規則の行と、表 200 の内容）。期待の形は生成関数の出力から作り、二重に定義しない。
interface HostExpect {
  rules: ObservedRule[];
  routes: string[];
}

function expectedHost(commands: readonly string[]): HostExpect {
  const rules: ObservedRule[] = [];
  const routes: string[] = [];
  for (const command of commands) {
    const rule = /^ip rule add (.+) priority (\d+)$/.exec(command);
    if (rule !== null) {
      const text = normalize(rule[1]!);
      // 読み取りの表記（送信元の省略を "from all" で示す）に合わせる。
      rules.push({ priority: Number(rule[2]), text: text.startsWith("from ") ? text : `from all ${text}` });
      continue;
    }
    const route = /^ip route replace (.+) table \d+$/.exec(command);
    if (route !== null) {
      routes.push(normalize(route[1]!));
      continue;
    }
    throw new Error("unexpected host command in the host rules");
  }
  return { rules, routes };
}

// 2 つの並びの差（a にあって b に無い分。同じ条件の行は数で数える）。
function multisetDiff(a: ObservedRule[], b: ObservedRule[]): ObservedRule[] {
  const counts = new Map<string, number>();
  for (const rule of b) counts.set(ruleKey(rule), (counts.get(ruleKey(rule)) ?? 0) + 1);
  const rest: ObservedRule[] = [];
  for (const rule of a) {
    const count = counts.get(ruleKey(rule)) ?? 0;
    if (count > 0) counts.set(ruleKey(rule), count - 1);
    else rest.push(rule);
  }
  return rest;
}

// 規則が期待どおりか（余分な規則もなく、条件まで一致し、同じ条件の重複もないこと）。
function rulesMatch(raw: HostRaw, want: HostExpect): boolean {
  return multisetDiff(relevantRules(raw), want.rules).length === 0 && multisetDiff(want.rules, relevantRules(raw)).length === 0;
}

// 表 200 の内容が期待どおりか（読み取れていて、余分な経路がないこと）。
function routesMatch(raw: HostRaw, want: HostExpect): boolean {
  if (raw.tableState !== "routes" && raw.tableState !== "empty") return false;
  const observed = observedRouteLines(raw);
  return observed.length === want.routes.length && want.routes.every((line) => observed.includes(line)) && observed.every((line) => want.routes.includes(line));
}

// 規則の本文を、属性の組（送信元が all のものは省く。カーネルの表示の属性と同じ）にする。
const RULE_ATTR_KEYS = ["from", "to", "iif", "oif", "fwmark", "lookup", "suppress_prefixlength"];
function ruleAttrs(rule: ObservedRule): Array<[string, string]> {
  const tokens = normalize(rule.text).split(" ");
  const attrs: Array<[string, string]> = [];
  for (let index = 0; index < tokens.length; index += 1) {
    const key = tokens[index]!;
    if (!RULE_ATTR_KEYS.includes(key)) continue;
    const value = tokens[index + 1];
    index += 1;
    if (key === "from" && value === "all") continue;
    if (value !== undefined) attrs.push([key, value]);
  }
  return attrs;
}

// 削除の引数: 行の属性と優先度（属性は、この行の全ての属性）。
function ruleDeleteArgs(rule: ObservedRule): string[] {
  return ["-4", "rule", "del", ...ruleAttrs(rule).flat(), "priority", String(rule.priority)];
}

// 削除の引数（属性の組）が、行に一致するか。引数に無い属性は問わない（カーネルの照合と同じ）。
function matchesDeleteAttrs(rule: ObservedRule, want: Array<[string, string]>): boolean {
  const attrs = new Map(ruleAttrs(rule));
  return want.every(([key, value]) => attrs.get(key) === value);
}

function priorityOfCommand(command: string): number | undefined {
  const match = /priority (\d+)$/.exec(command);
  return match === null ? undefined : Number(match[1]);
}

interface HostWant {
  lanIface: string;
  lanSubnet: string;
  bridge: string;
  exitAddress: string;
  hostSide: string;
}

// 応答の本文の IPv4 アドレスを、`ip -j addr` の出力（配列の addr_info）から取り出す。形が違えば undefined。
function ipv4FromAddressJson(stdout: string): string | undefined {
  try {
    const value: unknown = JSON.parse(stdout);
    if (!Array.isArray(value)) return undefined;
    for (const item of value) {
      if (!isRecord(item) || !Array.isArray(item.addr_info)) continue;
      for (const info of item.addr_info) {
        if (!isRecord(info) || info.family !== "inet" || typeof info.local !== "string") continue;
        try {
          return requireAddress(info.local);
        } catch {
          // 形が違えば次の候補を見る。
        }
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

// 段の 1 つ分の計画（読み取った実物と、そこへ送る規則）。
interface PlannedStage {
  ref: { deviceId: string; provider: string };
  status: StageStatus;
  rules: StageRules;
  // 経路の経由先（位置 2 以上は前の段の段間の網のアドレス、位置 1 は null）。
  previousVia: string | null;
}

export interface ChainGatewayDependencies {
  stageClient: StageClient;
  // 出口の nft の形を設定する（GatewayController.setExitBridge）。succeeded は反映の成否、applied は遮断などの規則が実際に入ったか。
  hostExit: {
    setExitBridge(exit: { mode: ExitMode; bridgeIface: string } | undefined): Promise<{ succeeded: boolean; applied: boolean }>;
  };
  // ホストの ip の実行。changesRouting は変更を伴うときに true（sudo を付ける）。timeoutMs は、ランナーが止める期限（消滅を確認してから返る）。
  runIp: IpRunner;
  // LAN 側のインターフェースと LAN のサブネット（CIDR）。
  lanIface: string;
  lanSubnet: string;
  // 期限（省略時は CHAIN_TIMEOUTS の値）。
  commandTimeoutMs?: number;
  requestTimeoutMs?: number;
  cleanupGraceMs?: number;
}

export interface ChainGateway {
  // 本文（未検査の値）を受け取り、経路の内容に実物を合わせる。検査は内部で行う。例外は投げない。
  apply(value: unknown): Promise<ChainApplyResult>;
}

/**
 * 目的: 経路の内容に段コンテナとホストの実物を合わせる ChainGateway を作る。
 * 入力: deps（段のクライアント・nft の形の設定・ip の実行・LAN の情報・期限）。
 * 出力: ChainGateway。
 * 失敗時の方針: 途中で失敗・期限切れ・未確認になったら、nft の遮断を先に試し、その完了を待ってから LAN の撤去を試す。
 *   どちらも確認できたときだけ blocked を true にする。例外は投げず、必ず 409 か 200 を返す。
 *   生成時に LAN の設定が不正なら例外を投げる。
 */
export function createChainGateway(deps: ChainGatewayDependencies): ChainGateway {
  // LAN の設定の検査（不正なら生成時に例外）。ホストの経路の内容を作る関数の検査を流用する。
  buildHostRules({ lanIface: deps.lanIface, exitBridgeIface: "vgw-out", exitAddress: "10.212.0.2", hostSideAddress: "10.212.0.1", lanSubnet: deps.lanSubnet });
  const commandTimeoutMs = deps.commandTimeoutMs ?? CHAIN_TIMEOUTS.commandMs;
  const requestTimeoutMs = deps.requestTimeoutMs ?? CHAIN_TIMEOUTS.requestMs;
  const cleanupGraceMs = deps.cleanupGraceMs ?? CHAIN_TIMEOUTS.cleanupGraceMs;
  // 段ごとに、最後に適用が成功した規則の内容（同じ内容なら送り直さない）。失敗のときは捨てる。
  const recorded = new Map<string, string>();
  // nft に最後に確認できた形（"モード:bridge"）。変更の要否の判定に使う。確認できなかったときは捨てる。
  let lastExit: string | undefined;
  let tail: Promise<void> = Promise.resolve();
  let pending = 0;

  // ip の 1 回の操作。未確認の後は、起動せずに未確認を返す（後続の変更を起動しない）。期限は、1 回の上限と残りの予算の小さいほう。
  const ipOp = async (ctx: RequestCtx, budget: TimeBudget, args: string[], changesRouting: boolean): Promise<OpResult<IpCommandResult>> => {
    if (ctx.ipUnconfirmed) return { state: "unconfirmed", op: "ip" };
    const timeoutMs = Math.min(commandTimeoutMs, budget.ms());
    const result = await deps.runIp(args, changesRouting, timeoutMs);
    if (result.unconfirmed === true) {
      ctx.ipUnconfirmed = true;
      return { state: "unconfirmed", op: "ip" };
    }
    return { state: "settled", value: result };
  };
  const ipRun = async (ctx: RequestCtx, budget: TimeBudget, args: string[], changesRouting: boolean): Promise<IpCommandResult> =>
    must(await ipOp(ctx, budget, args, changesRouting));

  // 経路の読み取り。規則の読み取りに失敗したら undefined。表の読み取りの結果は tableState に残す（取得の障害は「不明」）。
  const readHost = async (ctx: RequestCtx, budget: TimeBudget): Promise<HostRaw | undefined> => {
    const rule = await ipRun(ctx, budget, ["-4", "rule", "show"], false);
    if (rule.exitCode !== 0) return undefined;
    const table = await ipRun(ctx, budget, ["-4", "route", "show", "table", String(HOST_EXIT_TABLE)], false);
    let tableState: TableState;
    if (table.exitCode === 0) tableState = table.stdout.trim() === "" ? "empty" : "routes";
    else if (TABLE_ABSENT_PATTERN.test(table.stderr ?? "")) tableState = "absent";
    else tableState = "unknown";
    return { rules: rule.stdout, table: table.exitCode === 0 ? table.stdout : "", tableState };
  };

  // 同じ優先度の行を、読み直しながら全て消す。消えたことを確かめてから true。
  const wipePriority = async (ctx: RequestCtx, budget: TimeBudget, priority: number): Promise<boolean> => {
    for (let attempt = 0; attempt < MAX_DELETE_STEPS; attempt += 1) {
      const raw = await readHost(ctx, budget);
      if (raw === undefined) throw step("host_unreadable");
      if (!observedRules(raw).some((rule) => rule.priority === priority)) return true;
      const result = await ipRun(ctx, budget, ["-4", "rule", "del", "priority", String(priority)], true);
      if (result.exitCode !== 0) return false;
    }
    return false;
  };

  // 1 行を消す。表示の順で最初に一致する行が、消したい行と同じなら、その行だけを指定して消す。
  // 別の行（正常な行など）が先に一致するなら、曖昧なので、その優先度を全て消す（呼び出し側が、期待の行を入れ直す）。
  const deleteRule = async (ctx: RequestCtx, budget: TimeBudget, rows: ObservedRule[], index: number): Promise<boolean> => {
    const target = rows[index]!;
    const want = ruleAttrs(target);
    const predicted = rows.findIndex((rule) => rule.priority === target.priority && matchesDeleteAttrs(rule, want));
    if (predicted === index) {
      const result = await ipRun(ctx, budget, ruleDeleteArgs(target), true);
      return result.exitCode === 0;
    }
    return wipePriority(ctx, budget, target.priority);
  };

  // LAN の経路を全て外す。規則は 1 行ずつ、表の内容は消去する。停止を確認できない操作があれば、そこで止めて例外にする。
  // 消えたことを読み直して確かめ、確認できたときだけ true。
  const clearLanRoutes = async (ctx: RequestCtx, budget: TimeBudget): Promise<boolean> => {
    const start = await readHost(ctx, budget);
    if (start !== undefined && !hostPresent(start)) return true;
    if (start === undefined) {
      // 規則が読めない: 自分の優先度を指定して消す（読めなくても撤去は試す）。
      for (const priority of HOST_RULE_PRIORITIES) {
        for (let attempt = 0; attempt < 3; attempt += 1) await ipRun(ctx, budget, ["-4", "rule", "del", "priority", String(priority)], true);
      }
    } else {
      // 最初に読んだ行を 1 件ずつ消す（同じ行を繰り返さない）。1 件の失敗・例外では残りを省略しない（未確認と期限は例外として止める）。
      for (const row of relevantRules(start)) {
        const raw = await readHost(ctx, budget);
        if (raw === undefined) return false;
        const rows = relevantRules(raw);
        const index = rows.findIndex((rule) => ruleKey(rule) === ruleKey(row));
        if (index < 0) continue;
        try {
          await deleteRule(ctx, budget, rows, index);
        } catch (error) {
          if (error instanceof ChainStepError) throw error;
        }
      }
    }
    await ipRun(ctx, budget, ["-4", "route", "flush", "table", String(HOST_EXIT_TABLE)], true);
    const after = await readHost(ctx, budget);
    return after !== undefined && confirmedEmpty(after);
  };

  // ホストの経路の期待の形を作る（chain-rules.ts の生成結果を使う）。
  const expectedFor = (want: HostWant): { commands: string[]; expected: HostExpect } => {
    let commands: string[];
    try {
      commands = buildHostRules({
        lanIface: want.lanIface,
        exitBridgeIface: want.bridge,
        exitAddress: want.exitAddress,
        hostSideAddress: want.hostSide,
        lanSubnet: want.lanSubnet,
      }).ipCommands;
    } catch {
      throw step("stage_state_invalid");
    }
    return { commands, expected: expectedHost(commands) };
  };

  // LAN の経路を期待どおりにする。遮断の確認（proof）の後にだけ呼べる。変更対象だけを、安全な順序で直す:
  // 表は replace で置き換える（flush しない。到達不可の予備を消さない）。規則は、足りないものを先に入れ、余分なものを 1 行ずつ後で消す。
  const applyLanRoutes = async (ctx: RequestCtx, want: HostWant, budget: TimeBudget, _proof: BlockedProof): Promise<void> => {
    const { commands, expected } = expectedFor(want);
    let raw = await readHost(ctx, budget);
    if (raw === undefined) throw step("host_unreadable");
    if (!routesMatch(raw, expected)) {
      // 到達不可の予備を先に置き、既定の経路を置き換える。
      const replaces = commands.filter((command) => command.startsWith("ip route replace ")).sort((a, b) => Number(!a.includes("unreachable")) - Number(!b.includes("unreachable")));
      for (const command of replaces) {
        const result = await ipRun(ctx, budget, toIpArgs(command), true);
        if (result.exitCode !== 0) throw step("host_route_failed");
      }
      raw = await readHost(ctx, budget);
      if (raw === undefined) throw step("host_unreadable");
      // 期待にない経路の行だけを、その行を指定して消す（残りの行には触らない）。
      const wanted = [...expected.routes];
      for (const line of observedRouteLines(raw)) {
        const index = wanted.indexOf(line);
        if (index >= 0) {
          wanted.splice(index, 1);
          continue;
        }
        const result = await ipRun(ctx, budget, ["-4", "route", "del", ...line.split(" "), "table", String(HOST_EXIT_TABLE)], true);
        if (result.exitCode !== 0) throw step("host_route_failed");
      }
      raw = await readHost(ctx, budget);
      if (raw === undefined) throw step("host_unreadable");
    }
    for (let attempt = 0; attempt < MAX_REPAIR_STEPS; attempt += 1) {
      raw = await readHost(ctx, budget);
      if (raw === undefined) throw step("host_unreadable");
      const rows = relevantRules(raw);
      const missing = multisetDiff(expected.rules, rows);
      if (missing.length > 0) {
        // 足りない規則を先に入れる（同じ優先度でも条件が違えば入る）。
        const command = commands.find((line) => line.startsWith("ip rule add ") && priorityOfCommand(line) === missing[0]!.priority);
        if (command === undefined) throw step("stage_state_invalid");
        const result = await ipRun(ctx, budget, toIpArgs(command), true);
        if (result.exitCode !== 0) throw step("host_route_failed");
        continue;
      }
      const extra = multisetDiff(rows, expected.rules);
      if (extra.length === 0) break;
      const index = rows.findIndex((rule) => ruleKey(rule) === ruleKey(extra[0]!));
      if (!(await deleteRule(ctx, budget, rows, index))) throw step("host_route_failed");
    }
    const after = await readHost(ctx, budget);
    if (after === undefined || !rulesMatch(after, expected) || !routesMatch(after, expected)) throw step("host_route_failed");
  };

  const readBridgeAddress = async (ctx: RequestCtx, bridge: string, budget: TimeBudget): Promise<string | undefined> => {
    const result = await ipRun(ctx, budget, ["-j", "-4", "addr", "show", "dev", bridge], false);
    return result.exitCode === 0 ? ipv4FromAddressJson(result.stdout) : undefined;
  };

  // nft の形を設定し、結果を区別して返す。timeoutMs を超えたら応答を待つのをやめる（操作は後から効きうるため、結果は未確定として記録する）。
  // off は設定に従うため、反映だけでよい。
  const setExit = async (ctx: RequestCtx, mode: ExitMode, bridge: string, timeoutMs: number): Promise<NftOutcome> => {
    const key = `${mode}:${bridge}`;
    let call: Promise<{ succeeded: boolean; applied: boolean }>;
    try {
      call = deps.hostExit.setExitBridge(mode === "off" ? undefined : { mode, bridgeIface: bridge });
    } catch {
      lastExit = undefined;
      return { kind: "failed" };
    }
    const done = call.then(
      (outcome) => outcome.succeeded && (mode === "off" || outcome.applied),
      () => false,
    );
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expired = new Promise<"expired">((resolve) => {
      timer = setTimeout(() => resolve("expired"), Math.max(0, timeoutMs));
    });
    const first = await Promise.race([done.then((ok) => (ok ? "ok" : "failed")), expired]);
    clearTimeout(timer);
    if (first === "expired") {
      // 応答を待つのをやめただけで、操作は後から効く。結果が届いたら、その形を記録する。
      ctx.nftUnsettled = true;
      void done.then((ok) => {
        lastExit = ok ? key : undefined;
      });
      return { kind: "timed_out" };
    }
    lastExit = first === "ok" ? key : undefined;
    return { kind: first === "ok" ? "confirmed" : "failed" };
  };

  // nft の適用が確認できなければ、理由の語で失敗にする（期限切れなら deadline_exceeded）。
  const requireNft = (ctx: RequestCtx, outcome: NftOutcome): void => {
    if (outcome.kind === "confirmed") return;
    if (outcome.kind === "timed_out") throw step(ctx.deadlineAt <= Date.now() ? "deadline_exceeded" : "nft_unsettled");
    throw step("nft_apply_failed");
  };

  const planStages = (req: ChainApplyRequest, statuses: StageStatus[], bridgeAddress: string | undefined): PlannedStage[] =>
    statuses.map((status, index) => {
      const position = index + 1;
      const isExit = position === statuses.length;
      const tunnelIface = req.traffic === "open" ? status.tunnelIface : null;
      if (req.traffic === "open" && tunnelIface === null) throw step("tunnel_missing");
      const previousVia = position >= 2 ? (statuses[index - 1]?.eth1Address ?? null) : null;
      let rules: StageRules;
      try {
        rules = buildStageRules({
          position,
          stageCount: statuses.length,
          tunnelIface,
          previousStageAddress: previousVia,
          hostSideAddress: isExit ? (bridgeAddress ?? null) : null,
        });
      } catch {
        throw step("stage_state_invalid");
      }
      return { ref: req.stages[index]!, status, rules, previousVia };
    });

  // 段の規則が、実物と記録の両方で合っているか。読めない項目（規則の中身）は、適用の記録との比較で確かめる。
  const stageSynced = (planned: PlannedStage): boolean => {
    if (recorded.get(planned.ref.deviceId) !== JSON.stringify(planned.rules)) return false;
    if (!planned.status.rulesPresent) return false;
    if (planned.rules.routeCommands.length === 0) return true;
    const route = planned.status.defaultRoute;
    return route !== null && route.via === planned.previousVia && route.dev === "eth0";
  };

  const applyStage = async (planned: PlannedStage, budget: TimeBudget): Promise<void> => {
    if (stageSynced(planned)) return;
    const outcome = await deps.stageClient.applyRules(planned.ref, planned.rules, budget);
    if (!outcome.ok) throw step("stage_rules_failed");
    recorded.set(planned.ref.deviceId, JSON.stringify(planned.rules));
  };

  // 失敗の後の遮断と撤去。段の記録を捨て、nft の遮断を先に試し、その結果を待ってから LAN の撤去を試す（順序を保つ）。
  // 未確認の後は撤去を起動しない。例外は投げず、必ず 409 を返す。blocked は、遮断と撤去の両方を確認できたときだけ真。
  const failClosed = async (req: ChainApplyRequest, reason: string, ctx: RequestCtx): Promise<ChainApplyResult> => {
    try {
      for (const stage of req.stages) recorded.delete(stage.deviceId);
      const bridge = exitBridgeNameFor(req.length);
      const nft = await setExit(ctx, "blocked", bridge, cleanupGraceMs);
      let lanCleared = false;
      try {
        lanCleared = await clearLanRoutes(ctx, deadlineBudget(Date.now() + cleanupGraceMs));
      } catch {
        lanCleared = false;
      }
      return { status: 409, body: { error: "chain_apply_failed", reason, blocked: nft.kind === "confirmed" && lanCleared } };
    } catch {
      return { status: 409, body: { error: "chain_apply_failed", reason, blocked: false } };
    }
  };

  const run = async (req: ChainApplyRequest, ctx: RequestCtx, budget: TimeBudget): Promise<ChainApplyResult> => {
    const bridge = exitBridgeNameFor(req.length);
    // 実物の読み取り（変更はしない）。段の状態が読めなければ、規則には触らずに失敗にする。
    const statuses: StageStatus[] = [];
    for (const ref of req.stages) {
      const read = await deps.stageClient.readStatus(ref, budget);
      if (!read.ok) throw step("stage_unavailable");
      statuses.push(read.status);
    }
    let bridgeAddress: string | undefined;
    if (statuses.length > 0) {
      bridgeAddress = await readBridgeAddress(ctx, bridge, budget);
      if (bridgeAddress === undefined) throw step("bridge_address_missing");
    }
    const planned = planStages(req, statuses, bridgeAddress);

    if (req.traffic === "open") {
      if (planned.length === 0) throw step("stage_missing");
      const exit = planned[planned.length - 1]!;
      if (exit.status.eth0Address === null) throw step("stage_state_invalid");
      const want: HostWant = {
        lanIface: deps.lanIface,
        lanSubnet: deps.lanSubnet,
        bridge,
        exitAddress: exit.status.eth0Address,
        hostSide: bridgeAddress!,
      };
      const { expected } = expectedFor(want);
      const host = await readHost(ctx, budget);
      const stagesChanged = planned.some((stage) => !stageSynced(stage));
      const hostChanged = host === undefined || !rulesMatch(host, expected) || !routesMatch(host, expected);
      const exitChanged = lastExit !== `open:${bridge}`;
      const changed = stagesChanged || hostChanged || exitChanged;
      // 変更がないときは何もしない（冪等）。変更があるときは、まず nft で LAN を遮断する（経路が途中で開いたままにならないように）。
      let proof: BlockedProof | undefined;
      if (changed) {
        requireNft(ctx, await setExit(ctx, "blocked", bridge, budget.ms()));
        proof = { bridge };
      }
      for (const stage of planned) await applyStage(stage, budget);
      if (hostChanged) {
        if (proof === undefined) throw step("stage_state_invalid");
        await applyLanRoutes(ctx, want, budget, proof);
      }
      // 全段とホストの経路が揃ってから、最後に開く。開く前と、成功を返す前に、期限を確認する。
      if (changed) requireNft(ctx, await setExit(ctx, "open", bridge, budget.ms()));
      budget.ms();
    } else {
      // 外すとき: 形が揃っていれば何もしない。撤去が要るときは、nft を遮断にしてから LAN の経路と段の規則を外す。
      // off は、そのあと設定に従う形へ戻す（撤去の間は転送を再開しない）。撤去が要らず形だけが違うときは、最終の形だけを設定する。
      const target = req.traffic;
      const host = await readHost(ctx, budget);
      const stagesNeed = planned.some((stage) => !stageSynced(stage));
      const needsTeardown = host === undefined ? true : hostPresent(host) || stagesNeed;
      const needsExit = lastExit !== `${target}:${bridge}`;
      if (!needsTeardown) {
        if (needsExit) requireNft(ctx, await setExit(ctx, target, bridge, budget.ms()));
        budget.ms();
      } else {
        requireNft(ctx, await setExit(ctx, "blocked", bridge, budget.ms()));
        if (!(await clearLanRoutes(ctx, budget))) throw step("host_route_remove_failed");
        for (const stage of planned) await applyStage(stage, budget);
        if (target === "off") requireNft(ctx, await setExit(ctx, "off", bridge, budget.ms()));
        budget.ms();
      }
    }
    return {
      status: 200,
      body: {
        stages: req.stages.map((ref, index) => ({ deviceId: ref.deviceId, tunnelInterface: statuses[index]!.tunnelIface })),
        traffic: req.traffic,
      },
    };
  };

  // 1 件の処理は、例外を含めて必ず結果を返す（次の要求の待ちを止めないため）。要求全体の期限を、この処理の開始から数える。
  const execute = async (req: ChainApplyRequest): Promise<ChainApplyResult> => {
    const ctx: RequestCtx = { deadlineAt: Date.now() + requestTimeoutMs, ipUnconfirmed: false, nftUnsettled: false };
    try {
      return await run(req, ctx, deadlineBudget(ctx.deadlineAt));
    } catch (error) {
      const expired = ctx.deadlineAt <= Date.now();
      let reason: string;
      if (error instanceof ChainUnconfirmedError) reason = error.reason;
      else if (error instanceof ChainStepError) reason = expired ? "deadline_exceeded" : error.reason;
      else reason = expired ? "deadline_exceeded" : "internal_error";
      return failClosed(req, reason, ctx);
    }
  };

  return {
    apply(value: unknown): Promise<ChainApplyResult> {
      // 待ちの上限は、本文の検査より前に判定する（満杯のときに、大きな本文を検査させないため）。
      if (pending >= QUEUE_MAX_PENDING) return Promise.resolve({ status: 429, body: { error: "chain_busy" } });
      const parsed = parseChainApplyRequest(value);
      if (parsed === undefined) return Promise.resolve({ status: 400, body: { error: "invalid_request_shape" } });
      pending += 1;
      const result = tail.then(() => execute(parsed));
      tail = result.then(
        () => undefined,
        () => undefined,
      );
      return result.finally(() => {
        pending -= 1;
      });
    },
  };
}
