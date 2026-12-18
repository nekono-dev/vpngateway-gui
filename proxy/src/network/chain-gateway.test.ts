// 責務: ChainGateway（PUT /net/chain）の試験。入力検査・段の状態の照合・段の規則の生成・ホストの経路表・nft の組み立て・直列化・期限は本番のものを通し、
// 外部コマンド（ip・nft）と段コンテナの応答（UDS の先）だけを偽にする。期待する網の割り振りは設計（段数ごとの網のつなぎ方）から手で書く。

import { describe, expect, it, vi } from "vitest";
import { CHAIN_TIMEOUTS, createChainGateway, exitBridgeNameFor, parseChainApplyRequest, type ChainApplyResult, type ChainRouteSnapshot } from "./chain-gateway.js";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach } from "vitest";
import { BLOCKED_MARKER_FILE_NAME, createBlockedMarkerStore, type BlockedMarkerStore } from "./blocked-marker.js";

const chainWorkRoot = fileURLToPath(new URL("../../../.cc-sdd-bootstrap/tmp/", import.meta.url));
let chainBase: string;
beforeEach(() => {
  mkdirSync(chainWorkRoot, { recursive: true });
  chainBase = mkdtempSync(join(chainWorkRoot, "chain-marker-"));
});
afterEach(() => {
  rmSync(chainBase, { recursive: true, force: true });
});
import { createStageClient, type StageTransport } from "./stage-client.js";
import { GatewayController } from "./gateway-controller.js";
import type { ExitBridgeInput } from "./ruleset.js";
import type { NftResult } from "./nft-client.js";
import { toStageStatus, type StageLink, type StageState } from "../exec/stage-endpoints.js";
import { isValidStageRules } from "../exec/stage-rules.js";
import { runGatewayCheck, type GatewayCheckDependencies } from "../verification/gateway-checks.js";

const DEV_A = "0123456789a";
const DEV_B = "123456789ab";
const DEV_C = "23456789abc";
const LAN = "enp1s0";
const LAN_SUBNET = "192.168.3.0/24";
const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Address {
  address: string;
  prefixLength: number;
}

// 偽の段コンテナの配線（段の位置はこの並びの順、入口が位置 1）。
interface StageSpec {
  deviceId: string;
  provider: string;
  eth0: Address | null;
  eth1: Address | null;
  tunnel: string | null;
  defaultRoute: { via: string | null; dev: string } | null;
}

// 偽の段コンテナ。状態は stage-endpoints の toStageStatus で応答を作り、規則の形は本番の検査（isValidStageRules）で確かめる。
class FakeStage {
  readonly applied: Array<{ kind: string; routeCommands: string[]; nftScript: string }> = [];
  statusUnreachable = false;
  statusDelayMs = 0;
  applyDelayMs = 0;
  failApplyWith: { status: number; blocked: boolean } | undefined;
  // 分割禁止の ping が通る最大のペイロード（既定は MTU 1400 の経路に当たる 1372）。
  mtuMaxPayload = 1372;
  // 応答の状態コードの上書き（指定があれば、その状態コードで失敗させる）。
  mtuProbeStatus: number | undefined;
  mtuSetStatus: number | undefined;
  // 設定に成功した MTU の列（順に記録する）。
  readonly mtuSets: number[] = [];
  spec: StageSpec;
  private defaultRoute: StageSpec["defaultRoute"];
  private rulesPresent = false;

  constructor(
    spec: StageSpec,
    private readonly record: (event: string) => void,
  ) {
    this.spec = spec;
    this.defaultRoute = spec.defaultRoute;
  }

  handle(method: string, path: string, body: string | undefined): { status: number; body: string } {
    if (method === "GET" && path === "/stage/status") {
      const links: StageLink[] = [{ name: "eth0", kind: null }];
      const addresses = new Map<string, Address>();
      if (this.spec.eth0 !== null) addresses.set("eth0", this.spec.eth0);
      if (this.spec.eth1 !== null) {
        links.push({ name: "eth1", kind: null });
        addresses.set("eth1", this.spec.eth1);
      }
      if (this.spec.tunnel !== null) links.push({ name: this.spec.tunnel, kind: "wireguard" });
      const state: StageState = {
        links,
        tunnels: this.spec.tunnel === null ? [] : [this.spec.tunnel],
        addresses,
        defaultRoute: this.defaultRoute,
        rulesPresent: this.rulesPresent,
      };
      return { status: 200, body: JSON.stringify(toStageStatus(state)) };
    }
    if (method === "POST" && path === "/stage-rules") {
      const parsed: unknown = JSON.parse(body ?? "null");
      if (!isValidStageRules(parsed)) return { status: 400, body: '{"error":"invalid_stage_rules"}' };
      this.record(`stage:${this.spec.deviceId}:rules`);
      if (this.failApplyWith !== undefined) {
        return { status: this.failApplyWith.status, body: JSON.stringify({ error: "stage_rules_failed", blocked: this.failApplyWith.blocked }) };
      }
      this.applied.push(parsed);
      const route = /^ip route replace default via (\S+) dev (\S+)$/.exec(parsed.routeCommands[0] ?? "");
      if (route !== null) this.defaultRoute = { via: route[1]!, dev: route[2]! };
      this.rulesPresent = true;
      return { status: 200, body: '{"ok":true}' };
    }
    if (method === "POST" && path === "/stage/mtu-probe") {
      if (this.mtuProbeStatus !== undefined) return { status: this.mtuProbeStatus, body: "{}" };
      const payload = (JSON.parse(body ?? "null") as { payload: number }).payload;
      return { status: 200, body: JSON.stringify({ passed: payload <= this.mtuMaxPayload }) };
    }
    if (method === "POST" && path === "/stage/mtu") {
      if (this.mtuSetStatus !== undefined) return { status: this.mtuSetStatus, body: "{}" };
      const mtu = (JSON.parse(body ?? "null") as { mtu: number }).mtu;
      this.mtuSets.push(mtu);
      this.record(`stage:${this.spec.deviceId}:mtu:${mtu}`);
      return { status: 200, body: '{"ok":true}' };
    }
    return { status: 404, body: '{"error":"not_found"}' };
  }
}

// ---- 偽のホストの経路表 ----
// 規則の行は属性（from・to・iif・oif・lookup・suppress_prefixlength・priority）の組で持つ（カーネルの fib_rules と同じ見え方）。
// - 追加: 属性が完全に同じ行があれば「File exists」で拒否する。同じ優先度でも条件が違えば追加できる。
// - 削除: 引数に指定された属性だけを比べ、表示の順で最初に一致する 1 行だけを消す（指定のない属性は問わない）。
// - 表示: 優先度の昇順、同じ優先度は挿入順。
// - 表 200 が無いときの取得は、終了コード 2 と「FIB table does not exist」を返す（検証サーバの iproute2 で確認）。
const RULE_KEYS = ["from", "to", "iif", "oif", "fwmark", "lookup", "suppress_prefixlength"];

interface FakeRow {
  priority: number;
  attrs: Map<string, string>;
}

function parseAttrs(tokens: readonly string[]): Map<string, string> {
  const attrs = new Map<string, string>();
  for (let index = 0; index < tokens.length; index += 1) {
    const key = tokens[index]!;
    if (!RULE_KEYS.includes(key)) continue;
    const value = tokens[index + 1];
    index += 1;
    if (key === "from" && value === "all") continue;
    if (value !== undefined) attrs.set(key, value);
  }
  return attrs;
}

function sameAttrs(a: Map<string, string>, b: Map<string, string>): boolean {
  return a.size === b.size && [...a].every(([key, value]) => b.get(key) === value);
}

function rowText(row: FakeRow): string {
  const parts = [`from ${row.attrs.get("from") ?? "all"}`];
  for (const key of ["to", "iif", "oif", "fwmark", "lookup", "suppress_prefixlength"]) {
    const value = row.attrs.get(key);
    if (value !== undefined) parts.push(`${key === "from" ? "" : key} ${value}`.trim());
  }
  return parts.join(" ").replace(/\s+/g, " ");
}

class FakeHost {
  rows: FakeRow[] = [];
  table: string[] = [];
  created = false;
  readonly addresses = new Map<string, string>();
  // 指定の引数で終了コード 1（障害）にする。記録しない。
  failing: ((args: readonly string[]) => boolean) | undefined;
  // 指定の引数で例外にする。記録しない。
  throwing: ((args: readonly string[]) => boolean) | undefined;
  // 指定の引数の処理を、ms の後に「未確認」（停止を確認できない）として返す。確認待ちの時間を模擬する。
  slow: { match: (args: readonly string[]) => boolean; ms: number } | undefined;
  // 指定の引数の処理を、ms の後に「失敗」（確認済みの非 0 の終了）として返す。遅い撤去を模擬する。
  slowSettled: { match: (args: readonly string[]) => boolean; ms: number } | undefined;
  // 未確認を返した時点での、開始した呼び出しの件数（その後に起動が無いことを確かめるため）。
  slowReturnedAt: number | undefined;
  // 指定の引数の処理を、ms の後に例外にする（期限と競合する外部操作の失敗を模擬する）。
  throwAfter: { match: (args: readonly string[]) => boolean; ms: number } | undefined;
  readRulesFailing = false;
  readTableFailing = false;
  // 開始した ip の呼び出し（引数の並び）。後続の起動が無いことを確かめるために使う。
  startedCalls: string[] = [];
  active = 0;
  maxActive = 0;

  constructor(private readonly record: (event: string) => void) {}

  // 表示と同じ順の行（優先度の昇順・挿入順）。
  private sortedRows(): FakeRow[] {
    return this.rows.map((row, index) => ({ row, index })).sort((a, b) => a.row.priority - b.row.priority || a.index - b.index).map((entry) => entry.row);
  }

  ruleList(): Array<{ priority: number; text: string }> {
    return this.sortedRows().map((row) => ({ priority: row.priority, text: rowText(row) }));
  }

  showRules(): string[] {
    return this.ruleList().map((rule) => `${rule.priority}:\t${rule.text}`);
  }

  readonly run = async (args: readonly string[]): Promise<{ exitCode: number; stdout: string; stderr?: string; unconfirmed?: boolean }> => {
    this.active += 1;
    this.maxActive = Math.max(this.maxActive, this.active);
    this.startedCalls.push(args.join(" "));
    try {
      await tick();
      if (this.slow !== undefined && this.slow.match(args)) {
        await sleep(this.slow.ms);
        // 最初に未確認を返した時点だけを記録する（後の呼び出しで上書きしない）。
        if (this.slowReturnedAt === undefined) this.slowReturnedAt = this.startedCalls.length;
        return { exitCode: -1, stdout: "", stderr: "", unconfirmed: true };
      }
      if (this.slowSettled !== undefined && this.slowSettled.match(args)) {
        await sleep(this.slowSettled.ms);
        return { exitCode: 2, stdout: "", stderr: "No such file or directory" };
      }
      if (this.throwAfter !== undefined && this.throwAfter.match(args)) {
        await sleep(this.throwAfter.ms);
        throw new Error("host command failed");
      }
      return this.execute(args);
    } finally {
      this.active -= 1;
    }
  };

  private execute(args: readonly string[]): { exitCode: number; stdout: string; stderr?: string; unconfirmed?: boolean } {
    const joined = args.join(" ");
    if (args[0] === "-j") {
      const dev = args[args.indexOf("dev") + 1]!;
      const address = this.addresses.get(dev);
      const body = address === undefined ? [] : [{ ifname: dev, addr_info: [{ family: "inet", local: address, prefixlen: 24 }] }];
      return { exitCode: 0, stdout: JSON.stringify(body) };
    }
    if (joined === "-4 rule show") {
      if (this.readRulesFailing) return { exitCode: 1, stdout: "" };
      return { exitCode: 0, stdout: this.showRules().join("\n") };
    }
    if (joined === "-4 route show table 200") {
      if (this.readTableFailing) return { exitCode: 1, stdout: "", stderr: "permission denied" };
      if (this.table.length === 0 && !this.created) {
        return { exitCode: 2, stdout: "", stderr: "Error: ipv4: FIB table does not exist.\nDump terminated" };
      }
      return { exitCode: 0, stdout: this.table.join("\n") };
    }
    if (this.throwing?.(args) === true) throw new Error("host command timed out");
    if (this.failing?.(args) === true) return { exitCode: 1, stdout: "" };
    this.record(`ip ${joined}`);
    if (args[1] === "rule" && args[2] === "add") {
      const priority = Number(args[args.indexOf("priority") + 1]);
      const attrs = parseAttrs(args.slice(3, args.indexOf("priority")));
      if (this.rows.some((row) => row.priority === priority && sameAttrs(row.attrs, attrs))) {
        return { exitCode: 2, stdout: "", stderr: "File exists" };
      }
      this.rows.push({ priority, attrs });
      return { exitCode: 0, stdout: "" };
    }
    if (args[1] === "rule" && args[2] === "del") {
      const priority = Number(args[args.indexOf("priority") + 1]);
      const attrs = parseAttrs(args.slice(3, args.indexOf("priority")));
      const target = this.sortedRows().find(
        (row) => row.priority === priority && [...attrs].every(([key, value]) => row.attrs.get(key) === value),
      );
      if (target === undefined) return { exitCode: 2, stdout: "", stderr: "No such file or directory" };
      this.rows.splice(this.rows.indexOf(target), 1);
      return { exitCode: 0, stdout: "" };
    }
    if (args[1] === "route" && args[2] === "replace") {
      const unreachable = args.includes("unreachable");
      const line = unreachable
        ? "unreachable default metric 1000"
        : `default via ${args[args.indexOf("via") + 1]} dev ${args[args.indexOf("dev") + 1]}`;
      this.table = this.table.filter((existing) => !existing.startsWith(unreachable ? "unreachable" : "default via"));
      this.table.push(line);
      // 実物の表示は並びを規定しないため、表は文字順に保つ（比較は並びに依らない）。
      this.table.sort();
      this.created = true;
      return { exitCode: 0, stdout: "" };
    }
    if (args[1] === "route" && args[2] === "del") {
      const line = args.slice(3, args.indexOf("table")).join(" ");
      const index = this.table.indexOf(line);
      if (index < 0) return { exitCode: 2, stdout: "" };
      this.table.splice(index, 1);
      return { exitCode: 0, stdout: "" };
    }
    if (args[1] === "route" && args[2] === "flush") {
      this.table = [];
      this.created = false;
      return { exitCode: 0, stdout: "" };
    }
    return { exitCode: 2, stdout: "" };
  }
}

// 遅延の模擬: 遅延が期限より長ければ、期限で例外にする（UDS の期限と同じ振る舞い）。
function delayOrTimeout(delayMs: number, timeoutMs: number): Promise<void> {
  const expired = timeoutMs < delayMs;
  return new Promise((resolve, reject) => {
    setTimeout(() => (expired ? reject(new Error("stage request timed out")) : resolve()), expired ? timeoutMs : delayMs);
  });
}

interface HarnessOptions {
  // 遮断中の印（保存先の偽物）。初期値と、保存・消去の失敗を切り替える。
  marker?: { blocked?: boolean; saveFails?: boolean; clearFails?: boolean };
  // 実際の印の保存先を使う（偽物の代わり）。操作ログには、同じく保存と消去を記録する。
  markerStore?: BlockedMarkerStore;
  // nft の操作の瞬間に呼ぶ（操作の時点の観測に使う）。
  onNft?: (mode: string) => void;
  // 印を消したあとの guard の再評価の成否（省略時は成功）。
  guardReconcileOk?: boolean;
  bridgeAddresses?: Record<string, string>;
  // "unset" は、ゲートウェイ（nft の組み立て）の LAN を未設定にする（インストールスクリプト未実行の環境）。
  controllerLan?: "unset";
  requestTimeoutMs?: number;
  commandTimeoutMs?: number;
  cleanupGraceMs?: number;
  // 段の遅延を、要求の期限に関わらず待つ（期限を超えても応答が続く状況を作る）。
  delayIgnoresTimeout?: boolean;
  // n 回目の nft の適用（1 始まり）の遅延（ミリ秒）。0 なら即座に反映する。
  nftDelay?: (index: number, script: string) => number;
  // ゲートウェイの設定（透過ゲートウェイの有効・Kill Switch）。印が無いときの guard の再評価の結果に使う。
  settings?: { transparentGatewayEnabled: boolean; killSwitch: boolean };
}

// 試験の途中で注入する障害（既定は全て成功）。試験は、準備の操作の後に値を変えてよい。
interface Faults {
  guardBlockFails: boolean;
  // guard の BLOCK を、応答しないまま待たせる（期限との競合を模擬する）。
  guardBlockHangs: boolean;
  guardReconcileOk: boolean;
  guardReconcileThrows: boolean;
  // モード（"blocked"・"open"・"off"・"none"）と、そのモードの n 回目（rearm の後から 1 始まり）の nft が失敗するか。
  nftFail: ((mode: string, nth: number) => boolean) | undefined;
  // 同じく、nft の応答の遅延（ミリ秒）。遅い nft は、後続の nft と同じ列に並ぶ（本番の直列化と同じ）。
  nftDelayFor: ((mode: string, nth: number) => number) | undefined;
  // 印の保存・消去・読み取りが、応答しないまま待つ（I/O の期限との競合を模擬する）。
  markerSaveHangs: boolean;
  markerClearHangs: boolean;
  markerReadHangs: boolean;
  // 印の読み取りを、次の 1 回だけ失敗させる（読み取りの失敗を模擬する）。
  markerReadFailsOnce: boolean;
  // guard の再評価を、この時間の後に返す（期限切れの後に遅れて成功する書き込みを模擬する）。
  guardReconcileDelayMs: number;
  // 印の保存を、この時間の後に完了させる（保存が遅い間の割り込みを模擬する）。
  markerSaveDelayMs: number;
  // 応答の直前の保持の確認を、偽にする（保持が下りていた場合を模擬する）。
  holdsBlockFalse: boolean;
  // 再評価が、OFF を書いたあとに false を返す（BLOCK の再適用が失敗した割り込みの模擬。保持は下りた状態で残る）。
  reconcileLeavesOff: boolean;
}

interface Harness {
  gateway: { apply(value: unknown): Promise<ChainApplyResult>; currentRoute(): ChainRouteSnapshot | undefined };
  controller: GatewayController;
  events: string[];
  // 操作の名前（印・guard・nft の結果の列。テストの順序の検査に使う。テストが空にすることがある）。
  order: string[];
  // 監視用の操作ログ（発行・成功・失敗を別々に記録する。テストが消すことはない）。
  trace: string[];
  marker: { blocked: boolean; saveFails: boolean; clearFails: boolean };
  stages: FakeStage[];
  host: FakeHost;
  scripts: string[];
  timeouts: number[];
  faults: Faults;
  initialMarked: boolean;
  // 応答と、その応答を返した時点の監視ログの長さ（その時点の状態を検査するため）。
  results: Array<{ result: ChainApplyResult; at: number }>;
  // 警告の記録（通信の最大サイズの測定失敗など）。
  warnings: Record<string, unknown>[];
  // 準備の操作の後に呼ぶ。nft のモードごとの回数を 0 に戻し、障害の n 回目を準備の後から数えさせる。
  rearm(): void;
  setNftFailing(failing: boolean): void;
}

// 試験の後始末の検査（T0）に使う、作った試験環境の一覧。afterEach で、全ての操作ログを検査する。
const monitored: Harness[] = [];

// 決して応答しない約束（停止・未解決の I/O を模擬する）。
const never = <T,>(): Promise<T> => new Promise<T>(() => undefined);

// 本番の組み立て（GatewayController・段コンテナのクライアント・ChainGateway）に、偽のコマンドと偽の段コンテナを差し込む。
function harness(specs: StageSpec[], options: HarnessOptions = {}): Harness {
  const events: string[] = [];
  const order: string[] = [];
  const trace: string[] = [];
  const scripts: string[] = [];
  const timeouts: number[] = [];
  let nftFailing = false;
  const stages = specs.map((spec) => new FakeStage(spec, (event) => events.push(event)));
  const host = new FakeHost((event) => events.push(event));
  const bridges = options.bridgeAddresses ?? { "vgw-l1": "10.213.0.1", "vgw-out": "10.212.0.1" };
  for (const [iface, address] of Object.entries(bridges)) host.addresses.set(iface, address);
  const transport: StageTransport = async (socketPath, method, path, body, timeoutMs) => {
    const stage = stages.find((candidate) => socketPath.endsWith(`/runner-${candidate.spec.provider}-${candidate.spec.deviceId}.sock`));
    if (stage === undefined) throw new Error("connect ENOENT");
    if (method === "POST") timeouts.push(timeoutMs);
    if (method === "GET" && stage.statusUnreachable) throw new Error("connect ENOENT");
    const delay = method === "GET" ? stage.statusDelayMs : stage.applyDelayMs;
    if (delay > 0) {
      if (options.delayIgnoresTimeout) await sleep(delay);
      else await delayOrTimeout(delay, timeoutMs);
    }
    return stage.handle(method, path, body);
  };
  const faults: Faults = {
    guardBlockFails: false,
    guardBlockHangs: false,
    guardReconcileOk: options.guardReconcileOk ?? true,
    guardReconcileThrows: false,
    nftFail: undefined,
    nftDelayFor: undefined,
    markerSaveHangs: false,
    markerClearHangs: false,
    markerReadHangs: false,
    markerReadFailsOnce: false,
    guardReconcileDelayMs: 0,
    markerSaveDelayMs: 0,
    holdsBlockFalse: false,
    reconcileLeavesOff: false,
  };
  let nftCalls = 0;
  const controller = new GatewayController(options.controllerLan === "unset" ? undefined : LAN, LAN, async (script): Promise<NftResult> => {
    nftCalls += 1;
    scripts.push(script);
    const delay = options.nftDelay?.(nftCalls, script) ?? 0;
    if (delay > 0) await sleep(delay);
    return nftFailing ? { exitCode: 1, stdout: "", stderr: "nft failed" } : { exitCode: 0, stdout: "", stderr: "" };
  });
  // 操作の種類ごとの回数（障害の注入と遅延は、モードの n 回目で切り替える）。
  const modeCount = new Map<string, number>();
  // nft の直列の列（本番の GatewayController と同じく、遅い操作は後続を待たせる）。
  let nftQueue: Promise<unknown> = Promise.resolve();
  // nft の操作（モード）を観測するため、本番の setExitBridge を包んで記録する。失敗・遅延の注入もここで行う。
  // "none" は出口の指定を外す操作（設定に従う形）。監視ログでは off と書く。
  const hostExit = {
    setExitBridge: (exit?: ExitBridgeInput): Promise<{ succeeded: boolean; applied: boolean }> => {
      const mode = exit?.mode ?? "none";
      const traceMode = mode === "none" ? "off" : mode;
      const nth = (modeCount.get(mode) ?? 0) + 1;
      modeCount.set(mode, nth);
      events.push(`nft:${mode}`);
      order.push(`nft:${mode}`);
      trace.push(`issue:nft:${traceMode}`);
      options.onNft?.(mode);
      const settle = (outcome: { succeeded: boolean; applied: boolean }) => {
        const ok = outcome.succeeded && (mode === "none" || outcome.applied);
        trace.push(ok ? `ok:nft:${traceMode}` : `fail:nft:${traceMode}`);
        return outcome;
      };
      if (faults.nftFail?.(mode, nth) === true) return Promise.resolve(settle({ succeeded: false, applied: false }));
      const delay = faults.nftDelayFor?.(mode, nth) ?? 0;
      const run = async () => {
        if (delay > 0) await sleep(delay);
        return controller.setExitBridge(exit);
      };
      const result = nftQueue.then(run, run);
      nftQueue = result.catch(() => undefined);
      return result.then(settle);
    },
  };
  // 印の保存先（偽物か実物）。発行・成功・失敗を監視ログに記録する。
  const marker = { blocked: options.marker?.blocked ?? false, saveFails: options.marker?.saveFails ?? false, clearFails: options.marker?.clearFails ?? false };
  const initialMarked = marker.blocked;
  const fakeStore: BlockedMarkerStore = {
    isBlocked: async () => marker.blocked,
    markBlocked: async () => {
      marker.blocked = true;
    },
    clear: async () => {
      marker.blocked = false;
    },
  };
  const store = options.markerStore ?? fakeStore;
  const blockedMarker: BlockedMarkerStore = {
    isBlocked: async () => {
      if (faults.markerReadHangs) return never<boolean>();
      if (faults.markerReadFailsOnce) {
        faults.markerReadFailsOnce = false;
        throw new Error("marker read failed");
      }
      return store.isBlocked();
    },
    markBlocked: async () => {
      order.push("marker:save");
      trace.push("issue:marker:save");
      if (faults.markerSaveHangs) return never<void>();
      try {
        if (marker.saveFails) throw new Error("save failed");
        if (faults.markerSaveDelayMs > 0) await sleep(faults.markerSaveDelayMs);
        await store.markBlocked();
      } catch (error) {
        trace.push("fail:marker:save");
        throw error;
      }
      trace.push("ok:marker:save");
    },
    clear: async () => {
      order.push("marker:clear");
      trace.push("issue:marker:clear");
      if (faults.markerClearHangs) return never<void>();
      try {
        if (marker.clearFails) throw new Error("clear failed");
        await store.clear();
      } catch (error) {
        trace.push("fail:marker:clear");
        throw error;
      }
      trace.push("ok:marker:clear");
    },
  };
  // guard の偽物。BLOCK の確認（発行と結果）と、印の消去後の再評価を記録する。
  let guardEpoch = 0;
  let guardHeld = false;
  const guardBlock = async (kind: "hold" | "force"): Promise<boolean> => {
    guardEpoch += 1;
    trace.push(`issue:guard:${kind}`);
    if (faults.guardBlockHangs) return never<boolean>();
    if (faults.guardBlockFails) {
      trace.push("fail:guard:BLOCK");
      return false;
    }
    order.push("guard:BLOCK");
    trace.push("ok:guard:BLOCK");
    guardHeld = true;
    return true;
  };
  const guard = {
    holdBlockedIfMarked: async (): Promise<boolean> => {
      if (!(await blockedMarker.isBlocked())) return false;
      return guardBlock("hold");
    },
    holdBlocked: (): Promise<boolean> => guardBlock("force"),
    invalidatePendingWrites: (): void => {
      guardEpoch += 1;
      trace.push("cancel:guard");
    },
    holdsBlock: (): boolean => guardHeld && !faults.holdsBlockFalse,
    reconcileBlockedMarker: async (): Promise<boolean> => {
      order.push("guard:reconcile");
      trace.push("issue:guard:reconcile");
      if (faults.guardReconcileThrows) {
        trace.push("fail:guard:reconcile");
        throw new Error("guard reconcile crashed");
      }
      if (!faults.guardReconcileOk) {
        trace.push("fail:guard:reconcile");
        return false;
      }
      if (faults.reconcileLeavesOff) {
        guardHeld = false;
        order.push("guard:OFF");
        trace.push("ok:guard:OFF");
        return false;
      }
      guardHeld = false;
      const epochAtStart = guardEpoch;
      if (faults.guardReconcileDelayMs > 0) await sleep(faults.guardReconcileDelayMs);
      if (guardEpoch !== epochAtStart) {
        // BLOCK の要求（または取り消し）が割り込んだ。OFF/LEASE は書かず、BLOCK に戻す。
        order.push("guard:BLOCK");
        trace.push("ok:guard:BLOCK");
        return false;
      }
      if (await blockedMarker.isBlocked()) {
        order.push("guard:BLOCK");
        trace.push("ok:guard:BLOCK");
        return false;
      }
      const lean = options.settings?.killSwitch === true && options.settings.transparentGatewayEnabled === true;
      order.push(lean ? "guard:LEASE" : "guard:OFF");
      trace.push(lean ? "ok:guard:LEASE" : "ok:guard:OFF");
      return true;
    },
  };
  const warnings: Record<string, unknown>[] = [];
  const gateway = createChainGateway({
    stageClient: createStageClient({ socketDir: "/sockets", transport, retryDelayMs: 0 }),
    hostExit,
    runIp: host.run,
    lanIface: LAN,
    lanSubnet: LAN_SUBNET,
    commandTimeoutMs: options.commandTimeoutMs ?? 5_000,
    requestTimeoutMs: options.requestTimeoutMs,
    cleanupGraceMs: options.cleanupGraceMs,
    blockedMarker,
    guard,
    warn: (event) => warnings.push(event),
  });
  const results: Array<{ result: ChainApplyResult; at: number }> = [];
  const modeCounts = modeCount;
  const harnessRef: Harness = {
    warnings,
    gateway: {
      apply: async (value: unknown) => {
        trace.push("req:begin");
        const result = await gateway.apply(value);
        results.push({ result, at: trace.length });
        return result;
      },
      currentRoute: () => gateway.currentRoute(),
    },
    controller,
    events,
    order,
    trace,
    marker,
    stages,
    host,
    scripts,
    timeouts,
    faults,
    initialMarked,
    results,
    rearm: () => {
      modeCounts.clear();
    },
    setNftFailing: (failing) => {
      nftFailing = failing;
    },
  };
  monitored.push(harnessRef);
  return harnessRef;
}

// 試験の補助: 規則の行の追加（本番と同じ引数の並び）。
async function injectRule(host: FakeHost, priority: number, tokens: string[]): Promise<void> {
  const result = await host.run(["-4", "rule", "add", ...tokens, "priority", String(priority)]);
  if (result.exitCode !== 0) throw new Error("inject failed");
}

// 試験の補助: 「ip -4 rule del」の行のうち、指定の優先度で終わるもの。
const delsAt = (events: string[], priority: number): string[] => events.filter((event) => event.startsWith("ip -4 rule del") && event.endsWith(`priority ${priority}`));
const texts200 = (host: FakeHost): string[] => host.ruleList().filter((rule) => rule.priority === 200).map((rule) => rule.text);

const TWO_STAGES: StageSpec[] = [
  { deviceId: DEV_A, provider: "vendora", eth0: { address: "10.212.0.5", prefixLength: 16 }, eth1: { address: "10.213.0.2", prefixLength: 28 }, tunnel: "wg0", defaultRoute: { via: "10.212.0.1", dev: "eth0" } },
  { deviceId: DEV_B, provider: "vendorb", eth0: { address: "10.213.0.3", prefixLength: 28 }, eth1: null, tunnel: "wg1", defaultRoute: null },
];

const GOOD_200 = "from all iif enp1s0 lookup main suppress_prefixlength 0";
const WRONG_200 = "from all iif enp1s0 lookup main";

const refs = (specs: StageSpec[]) => specs.map((spec) => ({ deviceId: spec.deviceId, provider: spec.provider }));
const openRequest = (specs: StageSpec[] = TWO_STAGES) => ({ stages: refs(specs), length: specs.length, traffic: "open" });
// 段なしの要求は、段数 2（外の網と段の間の網の既定）として送る（段数 0 は形として不正）。
const blockedRequest = (specs: StageSpec[] = TWO_STAGES) => ({ stages: refs(specs), length: specs.length || 2, traffic: "blocked" });

describe("parseChainApplyRequest（入力の検査）", () => {
  const valid = openRequest();
  it("正しい形を受け付ける", () => {
    expect(parseChainApplyRequest(valid)).toEqual(valid);
    expect(parseChainApplyRequest({ stages: [], length: 1, traffic: "blocked" })).toEqual({ stages: [], length: 1, traffic: "blocked" });
    expect(parseChainApplyRequest({ stages: [], length: 3, traffic: "off" })).toEqual({ stages: [], length: 3, traffic: "off" });
  });
  it("段なしの open は、形としては受け付け、適用で遮断付きの 409 にする（事前条件）", () => {
    expect(parseChainApplyRequest({ stages: [], length: 2, traffic: "open" })).toEqual({ stages: [], length: 2, traffic: "open" });
  });
  it("実行時の型が違う値・余分な項目・欠けを拒否する", () => {
    for (const value of [null, [], "x", 1, { ...valid, extra: 1 }, { stages: [], length: 1 }, { ...valid, traffic: "on" }]) {
      expect(parseChainApplyRequest(value)).toBeUndefined();
    }
    for (const length of [0, -1, 1.5, "2", null, NaN, 1e10]) {
      expect(parseChainApplyRequest({ ...valid, length })).toBeUndefined();
    }
    for (const stages of ["x", null, {}]) {
      expect(parseChainApplyRequest({ ...valid, stages })).toBeUndefined();
    }
  });
  it("段の項目の形式（16 進の 11 桁、提供元の ID）を拒否する", () => {
    const withStage = (stage: unknown) => ({ stages: [stage], length: 1, traffic: "blocked" });
    for (const stage of [
      null,
      { deviceId: DEV_A },
      { deviceId: DEV_A, provider: "vendora", extra: 1 },
      { deviceId: "0123456789A", provider: "vendora" },
      { deviceId: "0123456789", provider: "vendora" },
      { deviceId: "0123456789g", provider: "vendora" },
      { deviceId: DEV_A, provider: "" },
      { deviceId: DEV_A, provider: "Vendor" },
      { deviceId: DEV_A, provider: "1vendor" },
      { deviceId: DEV_A, provider: "vendor_a" },
      { deviceId: DEV_A, provider: "a".repeat(33) },
    ]) {
      expect(parseChainApplyRequest(withStage(stage))).toBeUndefined();
    }
  });
  it("段数の整合と重複を拒否する", () => {
    expect(parseChainApplyRequest({ ...valid, length: 3 })).toBeUndefined();
    expect(parseChainApplyRequest({ stages: [refs(TWO_STAGES)[0]], length: 2, traffic: "blocked" })).toBeUndefined();
    expect(parseChainApplyRequest({ stages: [refs(TWO_STAGES)[0], refs(TWO_STAGES)[0]], length: 2, traffic: "open" })).toBeUndefined();
  });
  it("段数の上限は 4097（段の間の網が 4096 本＝10.213.0.0/16 の /28 の数）。それを超える段数は拒否する", () => {
    expect(parseChainApplyRequest({ stages: [], length: 4097, traffic: "blocked" })).toEqual({ stages: [], length: 4097, traffic: "blocked" });
    expect(parseChainApplyRequest({ stages: [], length: 4098, traffic: "blocked" })).toBeUndefined();
  });
  it("配列の長さを、要素の走査の前に検査する（要素には触れない）", () => {
    let touched = 0;
    const stages: unknown[] = [];
    for (let index = 0; index < 5000; index += 1) {
      Object.defineProperty(stages, index, {
        enumerable: true,
        get: () => {
          touched += 1;
          return { deviceId: DEV_A, provider: "vendora" };
        },
      });
    }
    expect(parseChainApplyRequest({ stages, length: 2, traffic: "open" })).toBeUndefined();
    expect(touched).toBe(0);
  });
});

describe("ChainGateway の通信の最大サイズ（2.14: 出口の段コンテナから測り、トンネルに設定する）", () => {
  // 出口は位置 2（DEV_B）。測定は段コンテナの ping で行い、設定の列（1500 → 測定値）を段ごとに記録する。
  it("open の成功は、出口のトンネルを 1500 にしてから測った値（1400）を設定し、応答の mtu に含める", async () => {
    const h = harness(TWO_STAGES);
    const result = await h.gateway.apply(openRequest());

    expect(result).toMatchObject({ status: 200, body: { traffic: "open", mtu: 1400 } });
    expect(h.stages[1]!.mtuSets).toEqual([1500, 1400]);
    expect(h.stages[0]!.mtuSets).toEqual([]);
    expect(h.warnings).toEqual([]);
  });

  it("MTU の設定は、出口の段の規則の後・LAN の経路の前に置き、nft を開く前に終える", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply(openRequest());

    const at = (event: string) => h.events.indexOf(event);
    const mtuAt = at(`stage:${DEV_B}:mtu:1400`);
    const lanAt = h.events.findIndex((event) => event.startsWith("ip -4 rule add"));
    expect(at(`stage:${DEV_B}:rules`)).toBeLessThan(at(`stage:${DEV_B}:mtu:1500`));
    expect(at(`stage:${DEV_B}:mtu:1500`)).toBeLessThan(mtuAt);
    expect(mtuAt).toBeLessThan(lanAt);
    expect(mtuAt).toBeLessThan(at("nft:open"));
  });

  it("測定できなければ（ping が通らない）open は失敗にせず、1280 を設定して警告を記録する", async () => {
    const h = harness(TWO_STAGES);
    h.stages[1]!.mtuMaxPayload = 1000;
    const result = await h.gateway.apply(openRequest());

    expect(result).toMatchObject({ status: 200, body: { traffic: "open", mtu: 1280 } });
    expect(h.stages[1]!.mtuSets).toEqual([1500, 1280]);
    expect(h.warnings).toEqual([expect.objectContaining({ event: "path_mtu_fallback", mtu: 1280 })]);
  });

  it("段コンテナの ping の応答が失敗しても、open は成功し 1280 にする（測定の失敗は全体の失敗にしない）", async () => {
    const h = harness(TWO_STAGES);
    h.stages[1]!.mtuProbeStatus = 500;
    const result = await h.gateway.apply(openRequest());

    expect(result).toMatchObject({ status: 200, body: { mtu: 1280 } });
    expect(h.stages[1]!.mtuSets).toEqual([1500, 1280]);
  });

  it("測定値の設定（最後の mtu 設定）が失敗したら、open は 409 にする（適用の失敗）", async () => {
    const h = harness(TWO_STAGES);
    h.stages[1]!.mtuSetStatus = 500;
    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(409);
    expect(h.events).not.toContain("nft:open");
  });

  it("同じ内容の open は測り直さず、前回の mtu を返す（段にも MTU の設定を送らない）", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply(openRequest());
    const sets = h.stages[1]!.mtuSets.length;

    const result = await h.gateway.apply(openRequest());

    expect(result).toMatchObject({ status: 200, body: { mtu: 1400 } });
    expect(h.stages[1]!.mtuSets).toHaveLength(sets);
  });

  it("blocked の応答には mtu を含めない（open の成功だけが設定値を返す）", async () => {
    const h = harness(TWO_STAGES);
    const result = await h.gateway.apply(blockedRequest());

    expect(result.status).toBe(200);
    expect(result.status === 200 && "mtu" in result.body).toBe(false);
  });
});

describe("exitBridgeNameFor（出口の網の名前は段数で決まる）", () => {
  it("段数 1 は外の網、段数 2 以上は段の間の網 n−1", () => {
    expect(exitBridgeNameFor(1)).toBe("vgw-out");
    expect(exitBridgeNameFor(2)).toBe("vgw-l1");
    expect(exitBridgeNameFor(4)).toBe("vgw-l3");
  });
});

describe("偽のホストの規則（Linux の照合と同じ形）", () => {
  it("削除は指定された属性だけを比べ、表示の順で最初に一致する 1 行を消す（同じ優先度の別行を消し得る）", async () => {
    const host = new FakeHost(() => undefined);
    await injectRule(host, 200, ["iif", LAN, "lookup", "main", "suppress_prefixlength", "0"]);
    await injectRule(host, 200, ["iif", LAN, "lookup", "main"]);
    expect(host.showRules()).toEqual([`200:\t${GOOD_200}`, `200:\t${WRONG_200}`]);
    const result = await host.run(["-4", "rule", "del", "iif", LAN, "lookup", "main", "priority", "200"]);
    expect(result.exitCode).toBe(0);
    // 属性を指定しなかった suppress は問わないため、先頭の正常な行が消える。
    expect(host.showRules()).toEqual([`200:\t${WRONG_200}`]);
  });
  it("同じ属性の行は、追加を「File exists」で拒否する", async () => {
    const host = new FakeHost(() => undefined);
    await injectRule(host, 200, ["iif", LAN, "lookup", "main"]);
    const result = await host.run(["-4", "rule", "add", "iif", LAN, "lookup", "main", "priority", "200"]);
    expect(result.exitCode).toBe(2);
  });
});

describe("ChainGateway（PUT /net/chain）", () => {
  it("2 段の open: 外側（位置 1）から段の規則を送り、LAN の経路を揃え、最後に nft を開く", async () => {
    const h = harness(TWO_STAGES);
    const result = await h.gateway.apply(openRequest());

    expect(result).toEqual({
      status: 200,
      body: {
        stages: [
          { deviceId: DEV_A, tunnelInterface: "wg0" },
          { deviceId: DEV_B, tunnelInterface: "wg1" },
        ],
        traffic: "open",
        mtu: 1400,
      },
    });
    expect(h.stages[0]!.applied[0]).toMatchObject({ kind: "first-relay", routeCommands: [] });
    expect(h.stages[0]!.applied[0]!.nftScript).toContain('oifname "wg0" masquerade');
    expect(h.stages[1]!.applied[0]).toMatchObject({ kind: "exit", routeCommands: ["ip route replace default via 10.213.0.2 dev eth0"] });
    expect(h.stages[1]!.applied[0]!.nftScript).toContain('ip saddr 10.213.0.1 oifname "wg1"');
    const order = h.events;
    expect(order.indexOf(`stage:${DEV_A}:rules`)).toBeLessThan(order.indexOf(`stage:${DEV_B}:rules`));
    expect(order.indexOf(`stage:${DEV_B}:rules`)).toBeLessThan(order.indexOf("nft:open"));
    expect(order.findIndex((event) => event.startsWith("ip -4 route replace"))).toBeLessThan(order.indexOf("nft:open"));
    expect(h.host.table).toEqual(["default via 10.213.0.3 dev vgw-l1", "unreachable default metric 1000"]);
    expect(h.host.ruleList().map((rule) => rule.priority)).toEqual([200, 201, 202, 203]);
    expect(h.scripts.at(-1)).toContain('iifname "enp1s0" oifname "vgw-l1" accept');
  });

  it("currentRoute は、適用に成功した経路（段数・通信の扱い・出口の網・ホスト側アドレス）を返し、失敗のあとは undefined（未確認）にする", async () => {
    const h = harness(TWO_STAGES);
    expect(h.gateway.currentRoute()).toBeUndefined();

    await h.gateway.apply(openRequest());
    expect(h.gateway.currentRoute()).toEqual({ length: 2, traffic: "open", bridgeIface: "vgw-l1", hostSideAddress: "10.213.0.1" });

    // 段なしの open は事前条件違反（stage_missing）で失敗させる。
    expect((await h.gateway.apply({ stages: [], length: 1, traffic: "open" })).status).toBe(409);
    expect(h.gateway.currentRoute()).toBeUndefined();

    // 段数 1（出口だけ）の接続中は、出口の網（vgw-out）のホスト側アドレスを記録する（動作検証はこの住所を送信元にする）。
    const single: StageSpec[] = [
      { deviceId: DEV_C, provider: "vendorc", eth0: { address: "10.212.0.7", prefixLength: 16 }, eth1: null, tunnel: "wg2", defaultRoute: { via: "10.212.0.1", dev: "eth0" } },
    ];
    const one = harness(single);
    await one.gateway.apply(openRequest(single));
    expect(one.gateway.currentRoute()).toEqual({ length: 1, traffic: "open", bridgeIface: "vgw-out", hostSideAddress: "10.212.0.1" });
  });

  it("段が 1 つ（出口だけ）の open は外の網の bridge を使い、既定の経路を変えない", async () => {
    const single: StageSpec[] = [
      { deviceId: DEV_C, provider: "vendorc", eth0: { address: "10.212.0.7", prefixLength: 16 }, eth1: null, tunnel: "wg2", defaultRoute: { via: "10.212.0.1", dev: "eth0" } },
    ];
    const h = harness(single);
    const result = await h.gateway.apply(openRequest(single));

    expect(result.status).toBe(200);
    expect(h.stages[0]!.applied[0]).toMatchObject({ kind: "single-exit", routeCommands: [] });
    expect(h.stages[0]!.applied[0]!.nftScript).toContain('ip saddr 10.212.0.1 oifname "wg2"');
    expect(h.host.table).toEqual(["default via 10.212.0.7 dev vgw-out", "unreachable default metric 1000"]);
    expect(h.scripts.at(-1)).toContain('iifname "enp1s0" oifname "vgw-out" accept');
  });

  it("同じ内容を 2 回送ると、2 回目は段にも経路表にも nft の適用にも変更を送らず、遮断もしない", async () => {
    const h = harness(TWO_STAGES);
    const first = await h.gateway.apply(openRequest());
    const eventsBefore = h.events.length;
    const scriptsBefore = h.scripts.length;

    const second = await h.gateway.apply(openRequest());

    expect(second).toEqual(first);
    expect(h.events.slice(eventsBefore)).toEqual([]);
    expect(h.scripts).toHaveLength(scriptsBefore);
  });

  it("段の住所が変わったら、経路が変わる段だけ規則を送り直す（LAN は一時的に遮断してから開く）", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply(openRequest());
    const eventsBefore = h.events.length;
    h.stages[0]!.spec = { ...h.stages[0]!.spec, eth1: { address: "10.213.0.9", prefixLength: 28 } };

    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(200);
    const changed = h.events.slice(eventsBefore);
    expect(changed.filter((event) => event.includes(":rules"))).toEqual([`stage:${DEV_B}:rules`]);
    expect(h.stages[1]!.applied.at(-1)!.routeCommands).toEqual(["ip route replace default via 10.213.0.9 dev eth0"]);
    expect(changed[0]).toBe("nft:blocked");
    expect(changed.at(-1)).toBe("nft:open");
  });

  it("経路表の内容（転送先）だけが違えば、規則には触らず、既定の経路だけを差し替える（flush しない）", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply(openRequest());
    h.host.table = ["default via 10.213.0.99 dev vgw-l1", "unreachable default metric 1000"];
    const eventsBefore = h.events.length;

    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(200);
    expect(h.host.table).toEqual(["default via 10.213.0.3 dev vgw-l1", "unreachable default metric 1000"]);
    const changed = h.events.slice(eventsBefore);
    expect(changed.some((event) => event.startsWith("ip -4 rule"))).toBe(false);
    expect(changed.includes("ip -4 route flush table 200")).toBe(false);
    expect(changed).toContain("ip -4 route replace default via 10.213.0.3 dev vgw-l1 table 200");
  });

  it("出口の次の中継先だけが変わったら、規則は消さず、既定の経路だけを差し替える", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply(openRequest());
    h.stages[1]!.spec = { ...h.stages[1]!.spec, eth0: { address: "10.213.0.4", prefixLength: 28 } };
    const eventsBefore = h.events.length;

    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(200);
    const changed = h.events.slice(eventsBefore);
    expect(changed.some((event) => event.startsWith("ip -4 rule del"))).toBe(false);
    expect(h.host.table).toEqual(["default via 10.213.0.4 dev vgw-l1", "unreachable default metric 1000"]);
  });

  it("規則 1 件の差分では、正常な規則は消さず、新しい規則を先に入れてから旧い規則を 1 行だけ消す", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply(openRequest());
    // 優先度 201 の規則を、条件の違う行に差し替える（正常な 201 は消す対象）。
    h.host.rows = h.host.rows.filter((row) => row.priority !== 201);
    await injectRule(h.host, 201, ["iif", LAN, "lookup", "201"]);
    const eventsBefore = h.events.length;

    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(200);
    const changed = h.events.slice(eventsBefore);
    expect(changed.filter((event) => event.startsWith("ip -4 rule del"))).toEqual(["ip -4 rule del iif enp1s0 lookup 201 priority 201"]);
    expect(changed.some((event) => event.endsWith("priority 200") || event.endsWith("priority 202") || event.endsWith("priority 203"))).toBe(false);
    expect(changed.includes("ip -4 route flush table 200")).toBe(false);
    const addIndex = changed.indexOf("ip -4 rule add iif enp1s0 lookup 200 priority 201");
    expect(addIndex).toBeGreaterThanOrEqual(0);
    expect(addIndex).toBeLessThan(changed.indexOf("ip -4 rule del iif enp1s0 lookup 201 priority 201"));
    expect(h.host.ruleList().filter((rule) => rule.priority === 201).map((rule) => rule.text)).toEqual(["from all iif enp1s0 lookup 200"]);
  });

  it("優先度 200 に「正常な行 → 余分な行」の順で並んでも、「余分な行 → 正常な行」の順でも、適用後は正常な 1 行だけになる（条件の曖昧な削除を避ける）", async () => {
    // 順序 1: 正常な行が先（余分な行を、その属性で指定すると先頭の正常な行に一致する）。
    const first = harness(TWO_STAGES);
    await first.gateway.apply(openRequest());
    first.host.rows = first.host.rows.filter((row) => row.priority !== 200);
    await injectRule(first.host, 200, ["iif", LAN, "lookup", "main", "suppress_prefixlength", "0"]);
    await injectRule(first.host, 200, ["iif", LAN, "lookup", "main"]);
    const firstEvents = first.events.length;
    expect((await first.gateway.apply(openRequest())).status).toBe(200);
    expect(texts200(first.host)).toEqual([GOOD_200]);
    expect(first.events.slice(firstEvents).some((event) => event.startsWith("ip -4 rule del iif enp1s0 lookup main priority 200"))).toBe(false);

    // 順序 2: 余分な行が先。その属性で指定すると、先頭の余分な行だけに一致する。
    const second = harness(TWO_STAGES);
    await second.gateway.apply(openRequest());
    second.host.rows = second.host.rows.filter((row) => row.priority !== 200);
    await injectRule(second.host, 200, ["iif", LAN, "lookup", "main"]);
    await injectRule(second.host, 200, ["iif", LAN, "lookup", "main", "suppress_prefixlength", "0"]);
    expect((await second.gateway.apply(openRequest())).status).toBe(200);
    expect(texts200(second.host)).toEqual([GOOD_200]);
  });

  it("重複した規則（同じ条件の行が 2 つ）があれば、余分な 1 行だけを消す", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply(openRequest());
    // カーネルは同じ条件の追加を拒否するため、重複は外から入った状態として、直接並べる。
    h.host.rows.push({ priority: 202, attrs: new Map([["from", "10.213.0.1"], ["to", LAN_SUBNET], ["lookup", "main"], ["suppress_prefixlength", "0"]]) });

    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(200);
    expect(h.host.ruleList().filter((rule) => rule.priority === 202)).toHaveLength(1);
    expect(h.host.ruleList().map((rule) => rule.priority).sort()).toEqual([200, 201, 202, 203]);
  });

  it("出口の表を参照する余分な規則があれば、差分ありとして取り除く", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply(openRequest());
    await injectRule(h.host, 204, ["lookup", "200"]);

    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(200);
    expect(h.host.ruleList().map((rule) => rule.priority)).toEqual([200, 201, 202, 203]);
  });

  it("段の規則の適用が失敗したら、ホストを遮断して 409 を返す", async () => {
    const h = harness(TWO_STAGES);
    h.stages[1]!.failApplyWith = { status: 500, blocked: true };

    const result = await h.gateway.apply(openRequest());

    expect(result).toEqual({ status: 409, body: { error: "chain_apply_failed", reason: "stage_rules_failed", blocked: true } });
    expect(h.events).toContain("nft:blocked");
    expect(h.scripts.at(-1)).not.toContain('oifname "vgw-l1" accept');
    expect(h.host.ruleList()).toEqual([]);
  });

  it("ホストの経路の追加が途中で失敗したら、nft を遮断し LAN の経路を外して 409 を返す（blocked は遮断を確認できたことを示す）", async () => {
    const h = harness(TWO_STAGES);
    // 既定の経路の追加は通すが、unreachable の予備の追加で失敗させる。途中まで入った経路は遮断の中で外す。
    h.host.failing = (args) => args.includes("unreachable");

    const result = await h.gateway.apply(openRequest());

    expect(result).toEqual({ status: 409, body: { error: "chain_apply_failed", reason: "host_route_failed", blocked: true } });
    expect(h.scripts.at(-1)).not.toContain('oifname "vgw-l1" accept');
    expect(h.events.indexOf("nft:open")).toBe(-1);
    expect(h.host.ruleList()).toEqual([]);
    expect(h.host.table).toEqual([]);
  });

  it("遮断の適用自体が失敗したら、blocked は false として区別する", async () => {
    const h = harness(TWO_STAGES);
    h.setNftFailing(true);

    const result = await h.gateway.apply(openRequest());

    expect(result).toEqual({ status: 409, body: { error: "chain_apply_failed", reason: "nft_apply_failed", blocked: false } });
  });

  it("LAN 未設定（nft の遮断規則を入れられない）のときは、遮断を確認できないので blocked を false にする", async () => {
    const h = harness(TWO_STAGES, { controllerLan: "unset" });

    const result = await h.gateway.apply(openRequest());

    expect(result).toEqual({ status: 409, body: { error: "chain_apply_failed", reason: "nft_apply_failed", blocked: false } });
    expect(h.events.filter((event) => event.includes(":rules"))).toEqual([]);
  });

  it("失敗のあとは、同じ内容でも段の規則を送り直す（失敗時は段の状態を信じない）", async () => {
    const h = harness(TWO_STAGES);
    h.stages[1]!.failApplyWith = { status: 500, blocked: true };
    await h.gateway.apply(openRequest());
    h.stages[1]!.failApplyWith = undefined;

    const retry = await h.gateway.apply(openRequest());

    expect(retry.status).toBe(200);
    expect(h.events.filter((event) => event === `stage:${DEV_A}:rules`)).toHaveLength(2);
  });

  it("段の状態を読めなければ、どの段にも規則を送らずに遮断して 409 を返す", async () => {
    const h = harness(TWO_STAGES);
    h.stages[1]!.statusUnreachable = true;

    const result = await h.gateway.apply(openRequest());

    expect(result).toEqual({ status: 409, body: { error: "chain_apply_failed", reason: "stage_unavailable", blocked: true } });
    expect(h.events.filter((event) => event.includes(":rules"))).toEqual([]);
  });

  it("open で、トンネルのない段があれば、規則を送らずに遮断して 409 を返す", async () => {
    const specs = TWO_STAGES.map((spec, index) => (index === 1 ? { ...spec, tunnel: null } : spec));
    const h = harness(specs);

    const result = await h.gateway.apply(openRequest(specs));

    expect(result).toEqual({ status: 409, body: { error: "chain_apply_failed", reason: "tunnel_missing", blocked: true } });
    expect(h.events.filter((event) => event.includes(":rules"))).toEqual([]);
    expect(h.host.ruleList()).toEqual([]);
  });

  it("段なしの open は、遮断して 409 を返す（事前条件違反。LAN は通さない）", async () => {
    const h = harness(TWO_STAGES);

    const result = await h.gateway.apply({ stages: [], length: 2, traffic: "open" });

    expect(result).toEqual({ status: 409, body: { error: "chain_apply_failed", reason: "stage_missing", blocked: true } });
    expect(h.events).toContain("nft:blocked");
    expect(h.events).not.toContain("nft:open");
    expect(h.scripts.at(-1)).not.toContain('oifname "vgw-l1" accept');
  });

  it("切断中（段なし・blocked）を受け付け、段には触らずに nft を遮断にし、LAN の経路を外す", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply(openRequest());
    const eventsBefore = h.events.length;

    const result = await h.gateway.apply({ stages: [], length: 2, traffic: "blocked" });

    expect(result).toEqual({ status: 200, body: { stages: [], traffic: "blocked" } });
    const changed = h.events.slice(eventsBefore);
    expect(changed[0]).toBe("nft:blocked");
    expect(h.host.ruleList()).toEqual([]);
    expect(changed).toContain("ip -4 route flush table 200");
    expect(h.scripts.at(-1)).not.toContain('oifname "vgw-l1" accept');
  });

  it("切断後の遮断中（段あり・blocked）は、nft を遮断にし、LAN の経路を外してから段の規則を外す", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply(openRequest());
    const eventsBefore = h.events.length;

    const result = await h.gateway.apply(blockedRequest());

    expect(result.status).toBe(200);
    const changed = h.events.slice(eventsBefore);
    // 位置 1（出口でない段）は up のトンネルの転送を保つため規則は変わらず、出口（DEV_B）の規則だけを外す。
    const firstStagePost = changed.indexOf(`stage:${DEV_B}:rules`);
    expect(changed.indexOf("nft:blocked")).toBe(0);
    expect(changed.findIndex((event) => event.startsWith("ip -4 rule del"))).toBeLessThan(firstStagePost);
    // 段間のトンネル転送は、位置 1（出口でない段）の up のトンネルだけ許可する。出口（位置 n）はトンネルもホスト側の転送も開かない。
    expect(h.stages[0]!.applied.at(-1)!.nftScript).toContain('oifname "wg0"');
    expect(h.stages[0]!.applied.at(-1)!.nftScript).not.toContain("ip saddr");
    expect(h.stages[1]!.applied.at(-1)!.nftScript).not.toContain('oifname "wg1"');
  });

  it("off（段なし）は、出口の指定を外して（nft:none）設定に従う形に戻し、LAN の経路を外す", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply(openRequest());
    const eventsBefore = h.events.length;

    const result = await h.gateway.apply({ stages: [], length: 2, traffic: "off" });

    expect(result).toEqual({ status: 200, body: { stages: [], traffic: "off" } });
    expect(h.events.slice(eventsBefore).at(-1)).toBe("nft:none");
    expect(h.scripts.at(-1)).not.toContain("vgw-l1");
    expect(h.host.ruleList()).toEqual([]);
    expect(h.host.table).toEqual([]);
  });

  it("fail-open 設定の 2 段の off は、LAN の経路と段の後処理が済むまで転送を再開せず、最後に設定に従う形へ戻す（順序を記録で確かめる）", async () => {
    const h = harness(TWO_STAGES, { settings: { transparentGatewayEnabled: true, killSwitch: false } });
    await h.controller.applySettings({ transparentGatewayEnabled: true, killSwitch: false });
    await h.gateway.apply(openRequest());
    const eventsBefore = h.events.length;
    const scriptsBefore = h.scripts.length;
    // 実回線（WAN）への転送を許す規則。WAN と LAN が同じ名前なので、LAN から LAN 側（WAN）への許可で表す。
    const failOpen = 'forward iifname "enp1s0" oifname "enp1s0" accept';

    const result = await h.gateway.apply({ stages: refs(TWO_STAGES), length: 2, traffic: "off" });

    expect(result.status).toBe(200);
    const changed = h.events.slice(eventsBefore);
    expect(changed[0]).toBe("nft:blocked");
    const firstDel = changed.findIndex((event) => event.startsWith("ip -4 rule del"));
    const firstStagePost = changed.findIndex((event) => event.includes(":rules"));
    expect(firstDel).toBeGreaterThan(0);
    expect(firstStagePost).toBeGreaterThan(firstDel);
    expect(changed.at(-1)).toBe("nft:none");
    const scriptsDuring = h.scripts.slice(scriptsBefore);
    expect(scriptsDuring.slice(0, -1).some((script) => script.includes(failOpen))).toBe(false);
    expect(scriptsDuring.at(-1)).toContain(failOpen);
  });

  it("曖昧な削除（余分な行を指定すると正常な行に一致する）では、その優先度を全て消してから、期待の行を入れ直す（撤去も同じ）", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply(openRequest());
    h.host.rows = h.host.rows.filter((row) => row.priority !== 200);
    await injectRule(h.host, 200, ["iif", LAN, "lookup", "main", "suppress_prefixlength", "0"]);
    await injectRule(h.host, 200, ["iif", LAN, "lookup", "main"]);
    // 切断後の遮断: 2 つの行を消す（片方の削除で、もう片方が意図せず消えないこと）。
    const result = await h.gateway.apply({ stages: [], length: 2, traffic: "blocked" });

    expect(result.status).toBe(200);
    expect(texts200(h.host)).toEqual([]);
  });

  it("撤去の途中で 1 件が例外になっても、残りを試し、消えたことを読み直して確かめる（確認できなければ blocked は false）", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply(openRequest());
    let thrown = false;
    h.host.throwing = (args) => {
      if (!thrown && args[1] === "rule" && args[2] === "del" && args[args.indexOf("priority") + 1] === "201") {
        thrown = true;
        return true;
      }
      return false;
    };
    h.stages[1]!.failApplyWith = { status: 500, blocked: true };
    h.stages[0]!.spec = { ...h.stages[0]!.spec, eth1: { address: "10.213.0.9", prefixLength: 28 } };

    const result = await h.gateway.apply(openRequest());

    expect(result).toEqual({ status: 409, body: { error: "chain_apply_failed", reason: "stage_rules_failed", blocked: false } });
    expect(delsAt(h.events, 202).length).toBeGreaterThan(0);
    expect(delsAt(h.events, 203).length).toBeGreaterThan(0);
    expect(h.events).toContain("ip -4 route flush table 200");
    expect(h.host.ruleList().map((rule) => rule.priority)).toEqual([201]);
  });

  it("初回の経路の読み取りに失敗しても、撤去を試み、確認できたときだけ blocked を true にする（読み取りは撤去の確認に使えない）", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply(openRequest());
    h.stages[0]!.spec = { ...h.stages[0]!.spec, eth1: { address: "10.213.0.9", prefixLength: 28 } };
    h.host.readRulesFailing = true;

    const result = await h.gateway.apply(openRequest());

    expect(result).toEqual({ status: 409, body: { error: "chain_apply_failed", reason: "host_unreadable", blocked: false } });
    expect(h.events).toContain("ip -4 rule del priority 200");
    expect(h.events).toContain("ip -4 route flush table 200");
    expect(h.host.ruleList()).toEqual([]);
    expect(h.scripts.at(-1)).not.toContain('oifname "vgw-l1" accept');
  });

  it("撤去のあと、表 200 に経路が残り、表の消去と取得が失敗すれば、ルールが消えていても blocked は false", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply(openRequest());
    h.host.failing = (args) => args[1] === "route" && args[2] === "flush";
    h.host.readTableFailing = true;

    const result = await h.gateway.apply(blockedRequest());

    expect(result).toEqual({ status: 409, body: { error: "chain_apply_failed", reason: "host_route_remove_failed", blocked: false } });
    expect(h.host.ruleList()).toEqual([]);
  });

  it("撤去後の表が「未作成」と確認できれば blocked は true（取得の障害とは区別する）", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply(openRequest());

    const result = await h.gateway.apply(blockedRequest());

    expect(result.status).toBe(200);
    expect(h.host.table).toEqual([]);
  });

  it("出口の表がまだ無いホストでも、初回の open が成功する（未作成と取得の障害を区別する）", async () => {
    const h = harness(TWO_STAGES);
    expect(h.host.created).toBe(false);

    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(200);
    expect(h.host.table).toEqual(["default via 10.213.0.3 dev vgw-l1", "unreachable default metric 1000"]);
  });

  it("出口の表がまだ無いホストでも、段なしの blocked と off は成功する", async () => {
    const h = harness(TWO_STAGES);
    expect((await h.gateway.apply({ stages: [], length: 2, traffic: "blocked" })).status).toBe(200);
    expect((await h.gateway.apply({ stages: [], length: 2, traffic: "off" })).status).toBe(200);
  });

  it("表の取得が未作成以外の理由で失敗したら、差分ありとして扱い、適用の確認で失敗させる（安全側）", async () => {
    const h = harness(TWO_STAGES);
    h.host.readTableFailing = true;

    const result = await h.gateway.apply(openRequest());

    // 表の状態が読めないため、撤去を確認できない（安全側）。遮断の確認は blocked を偽にする。
    expect(result).toEqual({ status: 409, body: { error: "chain_apply_failed", reason: "host_route_failed", blocked: false } });
  });

  // ---- 冪等（状態が揃った同一の要求は、nft も ip の変更も起こさない） ----

  it("同一の blocked を 2 回送ると、2 回目は nft も ip の変更も起こさない", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply(openRequest());
    await h.gateway.apply(blockedRequest());
    const eventsBefore = h.events.length;
    const scriptsBefore = h.scripts.length;

    const result = await h.gateway.apply(blockedRequest());

    expect(result.status).toBe(200);
    expect(h.events.slice(eventsBefore)).toEqual([]);
    expect(h.scripts).toHaveLength(scriptsBefore);
  });

  it("同一の off を 2 回送ると、2 回目は nft も ip の変更も起こさない", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply(openRequest());
    await h.gateway.apply({ stages: [], length: 2, traffic: "off" });
    const eventsBefore = h.events.length;
    const scriptsBefore = h.scripts.length;

    const result = await h.gateway.apply({ stages: [], length: 2, traffic: "off" });

    expect(result.status).toBe(200);
    expect(h.events.slice(eventsBefore)).toEqual([]);
    expect(h.scripts).toHaveLength(scriptsBefore);
  });

  it("LAN が空で、前回の形（blocked）と違う off を送るときは、中間の遮断を挟まず、最終の形だけを設定する", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply({ stages: [], length: 2, traffic: "blocked" });
    const eventsBefore = h.events.length;

    const result = await h.gateway.apply({ stages: [], length: 2, traffic: "off" });

    expect(result.status).toBe(200);
    expect(h.events.slice(eventsBefore)).toEqual(["nft:none"]);
  });

  it("open の同一要求は、nft の再適用も ip の変更もない（段の規則も送らない）", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply(openRequest());
    const eventsBefore = h.events.length;
    const scriptsBefore = h.scripts.length;

    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(200);
    expect(h.events.slice(eventsBefore)).toEqual([]);
    expect(h.scripts).toHaveLength(scriptsBefore);
  });

  // ---- 期限・未確認・後始末（ip の打ち切りは、外側ではなくランナーが行い、確認できるまで待つ） ----

  it("先行する削除の停止の確認が戻るまで、後続の ip は 1 件も起動しない。猶予内に確認できなければ blocked は false、次の要求は進む", async () => {
    const h = harness(TWO_STAGES, { commandTimeoutMs: 50 });
    await h.gateway.apply(openRequest());
    // 削除の停止の確認に 300 ミリ秒かかり、そのあと未確認が返る（外側が先に切れると、後続が起動してしまう）。
    h.host.slow = { match: (args) => args[1] === "rule" && args[2] === "del", ms: 300 };

    const result = await h.gateway.apply(blockedRequest());

    expect(result).toEqual({ status: 409, body: { error: "chain_apply_failed", reason: "ip_unconfirmed", blocked: false } });
    // 未確認を返した時点より後に、ip は 1 件も起動されていない（後始末も含めて）。
    expect(h.host.slowReturnedAt).toBeDefined();
    expect(h.host.startedCalls.length).toBe(h.host.slowReturnedAt);
    expect(h.host.startedCalls[h.host.slowReturnedAt! - 1]).toMatch(/^-4 rule del /);
    const startedAfterUnconfirmed = h.host.startedCalls.length;
    // 確認が戻れば、次の要求は進む。
    h.host.slow = undefined;
    const next = await h.gateway.apply(openRequest());
    expect(next.status).toBe(200);
    expect(h.host.startedCalls.length).toBeGreaterThan(startedAfterUnconfirmed);
  });

  it("後始末の猶予が尽きても、apply は reject せず、要求の期限と猶予の時間内に 409 を返す（遅い撤去は猶予で止まる）", async () => {
    const h = harness(TWO_STAGES, { requestTimeoutMs: 300, cleanupGraceMs: 100, commandTimeoutMs: 100 });
    await h.gateway.apply(openRequest());
    // 削除の 1 件ごとに 800 ミリ秒かかり、失敗で返る（確認は得られない）。
    h.host.slowSettled = { match: (args) => args[1] === "rule" && args[2] === "del", ms: 800 };
    const started = Date.now();

    const result = await h.gateway.apply(blockedRequest());

    expect(Date.now() - started).toBeLessThan(2_500);
    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ error: "chain_apply_failed", blocked: false });
  });

  it("遅い nft（open だけ遅い）では、期限切れの後の遮断は open の後に起動し、LAN の撤去は遮断の確認の後にだけ起動する", async () => {
    // nft の適用の番号: 1 回目の適用は 1（遮断）・2（open）。2 回目の適用の open は 4 番目なので、それだけを遅らせる。
    const h = harness(TWO_STAGES, { requestTimeoutMs: 150, nftDelay: (index) => (index === 4 ? 300 : 0) });
    await h.gateway.apply(openRequest());
    // ホストの経路には差分がないよう、段の規則だけを変える（段の適用の後に、最後の open を送る）。
    h.stages[0]!.spec = { ...h.stages[0]!.spec, eth1: { address: "10.213.0.9", prefixLength: 28 } };
    const eventsBefore = h.events.length;
    const scriptsBefore = h.scripts.length;

    const result = await h.gateway.apply(openRequest());

    expect(result).toEqual({ status: 409, body: { error: "chain_apply_failed", reason: "deadline_exceeded", blocked: true } });
    const changed = h.events.slice(eventsBefore);
    const openIndex = changed.indexOf("nft:open");
    const lastBlocked = changed.lastIndexOf("nft:blocked");
    expect(openIndex).toBeGreaterThan(0);
    expect(lastBlocked).toBeGreaterThan(openIndex);
    const firstLanChangeAfterBlocked = changed.findIndex((event, index) => index > lastBlocked && event.startsWith("ip -4 "));
    expect(firstLanChangeAfterBlocked).toBeGreaterThan(lastBlocked);
    // 実際の適用の順序（nft のスクリプト）でも、遅い open の後に、遮断が適用されている。
    const newScripts = h.scripts.slice(scriptsBefore);
    expect(newScripts.at(-1)).not.toContain('oifname "vgw-l1" accept');
  });

  it("遅い nft の遮断（猶予を超える）は確認できないので、blocked は false。遮断と LAN の撤去は同じ絶対期限を使い、猶予を使い切ったあとで LAN の撤去は始めない（応答は 409）", async () => {
    // 2 回目の適用の open（4 番目）と、その後の遮断（5 番目）は、猶予を超えて止まる。
    const h = harness(TWO_STAGES, { requestTimeoutMs: 150, cleanupGraceMs: 100, nftDelay: (index) => (index >= 4 ? 10_000 : 0) });
    await h.gateway.apply(openRequest());
    h.stages[0]!.spec = { ...h.stages[0]!.spec, eth1: { address: "10.213.0.9", prefixLength: 28 } };

    const started = Date.now();
    const eventsBefore = h.events.length;
    const result = await h.gateway.apply(openRequest());

    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result).toEqual({ status: 409, body: { error: "chain_apply_failed", reason: "deadline_exceeded", blocked: false } });
    // 遮断の猶予を使い切ったあとに、LAN の撤去を新しい猶予で始めない（最悪時間を 30 秒以内に保つ）。
    expect(h.events.slice(eventsBefore).some((event) => event.startsWith("ip -4 rule del"))).toBe(false);
  });

  it("要求全体の期限を過ぎたら、次の段へ要求を送らずに遮断して失敗にする", async () => {
    const h = harness(TWO_STAGES, { requestTimeoutMs: 50, delayIgnoresTimeout: true });
    // 段 1 の適用が期限を超えて終わる。その後の段 2 には送らない。
    h.stages[0]!.applyDelayMs = 80;

    const result = await h.gateway.apply(openRequest());

    expect(result).toEqual({ status: 409, body: { error: "chain_apply_failed", reason: "deadline_exceeded", blocked: true } });
    expect(h.events.filter((event) => event === `stage:${DEV_B}:rules`)).toEqual([]);
    expect(h.scripts.at(-1)).not.toContain('oifname "vgw-l1" accept');
  });

  it("期限が切れた後の最後の open は行わず、遮断して 409 を返す（期限の確認は成功応答の前）", async () => {
    const h = harness(TWO_STAGES, { requestTimeoutMs: 50, delayIgnoresTimeout: true });
    await h.gateway.apply(openRequest());
    // 段 1 の規則の変更（経路が変わる段 2 の適用）が、期限を超えて終わる。ホストの経路には差分がない。
    h.stages[0]!.spec = { ...h.stages[0]!.spec, eth1: { address: "10.213.0.9", prefixLength: 28 } };
    h.stages[1]!.applyDelayMs = 80;
    const eventsBefore = h.events.length;

    const result = await h.gateway.apply(openRequest());

    expect(result).toEqual({ status: 409, body: { error: "chain_apply_failed", reason: "deadline_exceeded", blocked: true } });
    const changed = h.events.slice(eventsBefore);
    expect(changed).not.toContain("nft:open");
    expect(changed.filter((event) => event.startsWith("nft:")).every((event) => event === "nft:blocked")).toBe(true);
    expect(h.scripts.at(-1)).not.toContain('oifname "vgw-l1" accept');
  });

  it("外部操作が例外で失敗して期限を過ぎても、apply は reject せず、409 と blocked を返す", async () => {
    const h = harness(TWO_STAGES, { requestTimeoutMs: 80 });
    await h.gateway.apply(openRequest());
    h.host.throwAfter = { match: (args) => args[1] === "rule" && args[2] === "del", ms: 150 };
    h.stages[0]!.spec = { ...h.stages[0]!.spec, eth1: { address: "10.213.0.9", prefixLength: 28 } };

    const result = await h.gateway.apply(blockedRequest());

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ error: "chain_apply_failed", reason: "deadline_exceeded" });
    expect(typeof (result.body as { blocked?: unknown }).blocked).toBe("boolean");
  });

  it("外部操作の失敗が期限切れと重なっても、内部の例外名（internal_error）は出さず、期限切れは deadline_exceeded に統一する", async () => {
    const h = harness(TWO_STAGES, { requestTimeoutMs: 60 });
    h.host.throwAfter = { match: (args) => args[1] === "rule" && args[2] === "show", ms: 150 };

    const result = await h.gateway.apply(openRequest());

    expect(result).toEqual({ status: 409, body: { error: "chain_apply_failed", reason: "deadline_exceeded", blocked: false } });
  });

  // 遮断と LAN の撤去は、失敗のあとの同じ絶対期限（cleanupGraceMs）を共用する（猶予を二度使わない。上の見積もりの前提）。
  it("期限の見積もり: 最後の 1 件の超過（最大 4 秒）と後始末を含めても、API の待ち 30 秒を超えない", () => {
    const worst = CHAIN_TIMEOUTS.requestMs + CHAIN_TIMEOUTS.overrunMs + CHAIN_TIMEOUTS.cleanupGraceMs + CHAIN_TIMEOUTS.overrunMs;
    expect(CHAIN_TIMEOUTS.overrunMs).toBe(4_000);
    expect(worst).toBeLessThanOrEqual(30_000);
    expect(CHAIN_TIMEOUTS.commandMs).toBeLessThanOrEqual(CHAIN_TIMEOUTS.requestMs);
  });

  it("同時に来た要求は 1 件ずつ直列に処理する（ホストのコマンドが重ならない）", async () => {
    const h = harness(TWO_STAGES);
    const results = await Promise.all([
      h.gateway.apply(openRequest()),
      h.gateway.apply(blockedRequest()),
      h.gateway.apply(openRequest()),
    ]);

    expect(results.map((result) => result.status)).toEqual([200, 200, 200]);
    expect(h.host.maxActive).toBe(1);
  });

  it("待ちが上限（実行中 1 件と待機 4 件）を超えたら、本文を検査する前に 429 を返す", async () => {
    const h = harness(TWO_STAGES);
    const bodies: unknown[] = [blockedRequest(), blockedRequest(), blockedRequest(), blockedRequest(), blockedRequest(), { stages: "x" }];
    const results = await Promise.all(bodies.map((body) => h.gateway.apply(body)));

    expect(results[5]).toEqual({ status: 429, body: { error: "chain_busy" } });
    expect(results.slice(0, 5).map((result) => result.status)).toEqual([200, 200, 200, 200, 200]);
  });

  it("不正な入力は 400 を返し、段にもホストにも nft にも触らない", async () => {
    const h = harness(TWO_STAGES);
    for (const value of [null, { ...openRequest(), traffic: "any" }, { ...openRequest(), length: 3 }]) {
      const result = await h.gateway.apply(value);
      expect(result).toEqual({ status: 400, body: { error: "invalid_request_shape" } });
    }
    expect(h.events).toEqual([]);
  });
});

describe("ChainGateway と遮断中の印（再起動後も遮断を保つための保存）", () => {
  it("blocked を受けると、nft の遮断より先に印を保存する", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply(openRequest());
    h.order.length = 0;

    const result = await h.gateway.apply(blockedRequest());

    expect(result.status).toBe(200);
    expect(h.order.indexOf("marker:save")).toBeGreaterThanOrEqual(0);
    expect(h.order.indexOf("marker:save")).toBeLessThan(h.order.indexOf("nft:blocked"));
    expect(h.marker.blocked).toBe(true);
  });

  it("切断中（段なし）の blocked でも、印を先に保存する", async () => {
    const h = harness(TWO_STAGES);

    await h.gateway.apply({ stages: [], length: 2, traffic: "blocked" });

    expect(h.order[0]).toBe("marker:save");
    expect(h.marker.blocked).toBe(true);
  });

  it("open の適用が成功したら印を消し、印があったときだけ guard を再評価する（nft の開放のあと）", async () => {
    const h = harness(TWO_STAGES, { marker: { blocked: true } });

    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(200);
    expect(h.marker.blocked).toBe(false);
    // 開く nft の前に、印の消去と guard の再評価が済んでいる（I1）。
    const lastOpen = h.order.lastIndexOf("nft:open");
    expect(h.order.indexOf("marker:clear")).toBeGreaterThanOrEqual(0);
    expect(lastOpen).toBeLessThan(h.order.indexOf("marker:clear"));
    expect(h.order.indexOf("marker:clear")).toBeLessThan(h.order.indexOf("guard:reconcile"));
  });

  it("印が無い open の成功（変更なし）では、印の消去のあとも guard を再評価しない", async () => {
    const h = harness(TWO_STAGES, { marker: { blocked: false } });
    await h.gateway.apply(openRequest());
    h.order.length = 0;

    await h.gateway.apply(openRequest());

    expect(h.order).not.toContain("guard:reconcile");
    expect(h.marker.blocked).toBe(false);
  });

  it("off の適用が成功したら、印を消す（設定に従う形へ戻る）", async () => {
    const h = harness(TWO_STAGES, { marker: { blocked: true } });

    const result = await h.gateway.apply({ stages: [], length: 2, traffic: "off" });

    expect(result.status).toBe(200);
    expect(h.marker.blocked).toBe(false);
  });

  it("印の保存に失敗した blocked は、遮断を適用して 409 を返し、理由を marker_save_failed にする", async () => {
    const h = harness(TWO_STAGES, { marker: { saveFails: true } });
    await h.gateway.apply(openRequest());
    h.order.length = 0;

    const result = await h.gateway.apply(blockedRequest());

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ error: "chain_apply_failed", reason: "marker_save_failed" });
    // failClosed は guard の BLOCK と nft の遮断を並行に出す（最後の 2 件。順序は問わない）。
    expect(h.order.slice(-3).sort()).toEqual(["guard:BLOCK", "marker:save", "nft:blocked"]);
  });

  it("印の消去に失敗した open は、遮断を適用して 409 を返し、印を残す（理由は marker_clear_failed）", async () => {
    const h = harness(TWO_STAGES, { marker: { blocked: true, clearFails: true } });

    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ error: "chain_apply_failed", reason: "marker_clear_failed" });
    expect(h.order.slice(-3).sort()).toEqual(["guard:BLOCK", "marker:save", "nft:blocked"]);
    expect(h.marker.blocked).toBe(true);
  });

  it("guard の再評価に失敗した open は、遮断を適用して 409 を返す（理由は guard_reconcile_failed）", async () => {
    const h = harness(TWO_STAGES, { marker: { blocked: true }, guardReconcileOk: false });

    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ error: "chain_apply_failed", reason: "guard_reconcile_failed" });
    expect(h.order.slice(-3).sort()).toEqual(["guard:BLOCK", "marker:save", "nft:blocked"]);
  });
});

describe("ChainGateway: 一時遮断（変更の途中で挟む遮断）の前にも印を保存する", () => {
  it("変更を検出した open は、一時遮断の nft の前に印を保存する", async () => {
    const h = harness(TWO_STAGES);

    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(200);
    const save = h.order.indexOf("marker:save");
    expect(save).toBeGreaterThanOrEqual(0);
    expect(save).toBeLessThan(h.order.indexOf("nft:blocked"));
  });

  it("印を保存できないときは、一時遮断の前に失敗する（遮断の適用は fail-closed で試みる）", async () => {
    const h = harness(TWO_STAGES, { marker: { saveFails: true } });

    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ reason: "marker_save_failed" });
    // 一時遮断より前に、段の規則もホストの経路も変えていない。
    const firstBlock = h.events.indexOf("nft:blocked");
    const before = h.events.slice(0, firstBlock);
    expect(before.some((event) => event.startsWith("stage:") || event.startsWith("ip "))).toBe(false);
  });

  it("一時遮断の nft を適用した時点で、実際の印ストアに印がある（その後に途中で失敗しても、再起動後も読める）", async () => {
    const dir = join(chainBase, "state");
    mkdirSync(dir);
    const store = createBlockedMarkerStore(dir);
    let markerAtTemporaryBlock: boolean | undefined;
    const h = harness(TWO_STAGES, {
      markerStore: store,
      onNft: (mode) => {
        if (mode === "blocked" && markerAtTemporaryBlock === undefined) {
          markerAtTemporaryBlock = existsSync(join(dir, BLOCKED_MARKER_FILE_NAME));
        }
      },
    });
    h.setNftFailing(true);

    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(409);
    expect(markerAtTemporaryBlock).toBe(true);
    // 別の保存先（再起動後の proxy）から読んでも、遮断中のまま。
    await expect(createBlockedMarkerStore(dir).isBlocked()).resolves.toBe(true);
  });

  it("通す（open）の適用が成功すると、実際の印ストアの印は消える", async () => {
    const dir = join(chainBase, "state-open");
    mkdirSync(dir);
    const store = createBlockedMarkerStore(dir);
    await store.markBlocked();
    const h = harness(TWO_STAGES, { markerStore: store });

    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(200);
    await expect(store.isBlocked()).resolves.toBe(false);
  });
});

describe("ChainGateway: nft を遮断にする経路ごとに、最初の遮断の時点で印がある（実際の印ストア）", () => {
  // 各経路の「最初の遮断（nft:blocked）」の瞬間に、印の実際の保存先にファイルがあったかを記録する。
  function recordingHarness(specs: StageSpec[], name: string) {
    const dir = join(chainBase, name);
    mkdirSync(dir);
    const markerPath = join(dir, BLOCKED_MARKER_FILE_NAME);
    const seen: Array<{ mode: string; marker: boolean }> = [];
    const store = createBlockedMarkerStore(dir);
    const h = harness(specs, {
      markerStore: store,
      onNft: (mode) => seen.push({ mode, marker: existsSync(markerPath) }),
    });
    return { h, seen };
  }
  const firstBlocked = (seen: Array<{ mode: string; marker: boolean }>) => seen.find((entry) => entry.mode === "blocked");

  it("変更を検出した open（一時遮断）: 最初の遮断の時点で印がある", async () => {
    const { h, seen } = recordingHarness(TWO_STAGES, "open-changed");

    await h.gateway.apply(openRequest());

    expect(firstBlocked(seen)).toEqual({ mode: "blocked", marker: true });
  });

  it("off（LAN の経路の撤去が必要）: 最初の遮断の時点で印がある", async () => {
    const { h, seen } = recordingHarness(TWO_STAGES, "off-teardown");
    await h.gateway.apply(openRequest());
    seen.length = 0;

    const result = await h.gateway.apply({ stages: [], length: 2, traffic: "off" });

    expect(result.status).toBe(200);
    expect(firstBlocked(seen)).toEqual({ mode: "blocked", marker: true });
  });

  it("blocked（切断後の遮断中）: 最初の遮断の時点で印がある", async () => {
    const { h, seen } = recordingHarness(TWO_STAGES, "blocked-after-open");
    await h.gateway.apply(openRequest());
    seen.length = 0;

    await h.gateway.apply(blockedRequest());

    expect(firstBlocked(seen)).toEqual({ mode: "blocked", marker: true });
  });

  it("blocked（切断中・段なし）: 最初の遮断の時点で印がある", async () => {
    const { h, seen } = recordingHarness(TWO_STAGES, "blocked-empty");
    await h.gateway.apply(openRequest());
    seen.length = 0;

    await h.gateway.apply({ stages: [], length: 2, traffic: "blocked" });

    expect(firstBlocked(seen)).toEqual({ mode: "blocked", marker: true });
  });

  // failClosed は印の保存と nft の遮断を並行に始める（保存の完了を待たない）。そのため、最初の遮断の時点の印は保証しない。
  // 代わりに、blocked:true を返すときは印の保存を確認済み（応答の時点で印がある）ことを確かめる。
  it("失敗の後の遮断（failClosed: 段の状態を読めない）: blocked:true を返すなら、応答の時点で印がある", async () => {
    const { h, seen } = recordingHarness(TWO_STAGES, "fail-closed");
    h.stages[0]!.statusUnreachable = true;

    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(409);
    expect(seen.length).toBeGreaterThan(0);
    if ((result.body as { blocked?: boolean }).blocked === true) expect(existsSync(join(chainBase, "fail-closed", BLOCKED_MARKER_FILE_NAME))).toBe(true);
  });
});

// ---- T0: 不変条件の監視（操作ログの各接頭辞で検査する）----
// 監視ログは「発行」と「成功・失敗」を別々に記録する。再生は成功した操作だけを状態に反映する（失敗・未完了は状態にしない）。
// 印（M）・guard（G）・ホストの nft（N）を先頭から再生し、各接頭辞で次を検査する:
//  - 到達可能（G≠BLOCK かつ N≠blocked）なら、印は無い。
//  - 印を消す（成功）のは、開く・設定に従う nft が成功したあと（host が open/off）。
//  - 開く・設定に従う nft の発行は、印があるなら guard が BLOCK のときだけ。
//  - nft の遮断の発行は、guard の BLOCK の確認（成功）のあと、または同じ要求の強制 BLOCK の発行のあと。
//  - guard の解除（LEASE・OFF の成功）は、印が無いときだけ。
// 例外（窓）: 印の保存が成功した直後の接頭辞は、guard の BLOCK がこれから続くため、到達可能の検査から外す。
interface Replay {
  marked: boolean;
  guard: string;
  host: string;
  // 印を保存してから、guard の BLOCK が成功したか。
  guardOkSinceSave: boolean;
  violations: string[];
}

// 同じ要求（次の req:begin まで）の中に、強制の BLOCK の発行があるか。失敗の後の遮断は、保存と並行に強制の BLOCK を発行する。
function forceIssuedInRequest(log: readonly string[], from: number): boolean {
  for (let j = from; j < log.length && log[j] !== "req:begin"; j += 1) {
    if (log[j] === "issue:guard:force") return true;
  }
  return false;
}

function replay(log: readonly string[], initialMarked: boolean, upto: number = log.length): Replay {
  const r: Replay = {
    marked: initialMarked,
    guard: initialMarked ? "BLOCK" : "OFF",
    host: initialMarked ? "blocked" : "off",
    guardOkSinceSave: false,
    violations: [],
  };
  for (let i = 0; i < upto; i += 1) {
    const event = log[i]!;
    const violate = (text: string): void => {
      r.violations.push(`${i} (${event}): ${text}`);
    };
    switch (event) {
      case "ok:marker:save":
        r.marked = true;
        r.guardOkSinceSave = false;
        break;
      case "ok:marker:clear":
        if (r.host !== "open" && r.host !== "off") violate("the marker was cleared before the nft was opened");
        r.marked = false;
        r.guardOkSinceSave = false;
        break;
      case "ok:guard:BLOCK":
        r.guard = "BLOCK";
        if (r.marked) r.guardOkSinceSave = true;
        break;
      case "ok:guard:LEASE":
      case "ok:guard:OFF":
        if (r.marked) violate("the guard was released while the marker is present");
        r.guard = event.slice("ok:guard:".length);
        break;
      case "issue:nft:blocked":
        // 強制の BLOCK は、同じ要求の中で（並行に）発行されていればよい（失敗の後の遮断）。
        if (!(r.guardOkSinceSave || forceIssuedInRequest(log, i))) violate("nft blocked was issued before the guard BLOCK was confirmed");
        break;
      case "ok:nft:blocked":
        r.host = "blocked";
        break;
      case "issue:nft:open":
      case "issue:nft:off":
        if (r.marked && r.guard !== "BLOCK") violate("open/off was issued while the marker is present and the guard is not BLOCK");
        break;
      case "ok:nft:open":
      case "ok:nft:off":
        r.host = event.slice("ok:nft:".length);
        break;
      default:
        break;
    }
    const reachable = r.guard !== "BLOCK" && r.host !== "blocked";
    if (reachable && r.marked && !r.guardOkSinceSave) {
      // 窓: 印を保存したあと、guard の BLOCK が確認されるまで。遷移の途中なので、到達可能の検査から外す（終了時の状態は応答の検査で見る）。
    } else if (reachable && r.marked) violate("reachable while the marker is present");
  }
  return r;
}

// 応答の検査: 409 で blocked:true なら、その時点で 印あり・G=BLOCK・N=blocked。200 の open/off なら、印なし・G≠BLOCK・N=その形。
function responseViolations(h: Harness): string[] {
  const out: string[] = [];
  for (const { result, at } of h.results) {
    const r = replay(h.trace, h.initialMarked, at);
    if (result.status === 409 && result.body.blocked === true) {
      if (!r.marked) out.push(`409 blocked:true without the marker (at ${at})`);
      if (r.guard !== "BLOCK") out.push(`409 blocked:true without guard BLOCK (at ${at})`);
      if (r.host !== "blocked") out.push(`409 blocked:true without nft blocked (at ${at})`);
    }
    if (result.status === 200 && result.body.traffic !== "blocked") {
      const host = result.body.traffic === "open" ? "open" : "off";
      if (r.marked) out.push(`200 ${result.body.traffic} while the marker is present (at ${at})`);
      if (r.guard === "BLOCK") out.push(`200 ${result.body.traffic} while the guard is BLOCK (at ${at})`);
      if (r.host !== host) out.push(`200 ${result.body.traffic} but nft is ${r.host} (at ${at})`);
    }
  }
  return out;
}

// 各試験のあとに、作った全ての環境の操作ログを検査する（偽物が何でも通さないための後始末）。
afterEach(() => {
  const violations = monitored.flatMap((h, index) => [
    ...replay(h.trace, h.initialMarked).violations.map((v) => `environment ${index}: ${v}`),
    ...responseViolations(h).map((v) => `environment ${index}: ${v}`),
  ]);
  monitored.length = 0;
  expect(violations).toEqual([]);
});

// ---- T1: 遷移ごとの失敗点 ----
const REQ_MS = 400;
const GRACE_MS = 200;
const TIMEOUT_REASONS = ["deadline_exceeded", "nft_unsettled"];
// guard の確認が期限までに返らないとき。要求の期限を過ぎていれば、理由は期限切れになる（既存の優先の規則）。
const HANG_REASONS = ["deadline_exceeded", "guard_block_failed"];
const shortOptions: HarnessOptions = { requestTimeoutMs: REQ_MS, cleanupGraceMs: GRACE_MS };
const offRequest = (specs: StageSpec[] = TWO_STAGES) => ({ stages: refs(specs), length: specs.length || 2, traffic: "off" });

// 試験の準備（遷移の前の状態を作る）。準備の nft の回数は数えない（障害は、遷移の操作から数える）。
const SCENARIOS: Record<string, () => Promise<{ h: Harness; request: unknown }>> = {
  "blocked（撤去不要）": async () => ({ h: harness([], shortOptions), request: blockedRequest([]) }),
  "blocked（撤去要）": async () => {
    const h = harness(TWO_STAGES, shortOptions);
    await h.gateway.apply(openRequest());
    h.rearm();
    return { h, request: blockedRequest() };
  },
  "open（変更あり）": async () => ({ h: harness(TWO_STAGES, shortOptions), request: openRequest() }),
  "off（撤去不要）": async () => ({ h: harness([], shortOptions), request: offRequest([]) }),
  "off（撤去要）": async () => {
    const h = harness(TWO_STAGES, shortOptions);
    await h.gateway.apply(openRequest());
    h.rearm();
    return { h, request: offRequest() };
  },
};

// 失敗点（準備の後に注入する）。
const FAULTS: Record<string, (h: Harness) => void> = {
  "印の保存": (h) => {
    h.marker.saveFails = true;
  },
  "guard の BLOCK": (h) => {
    h.faults.guardBlockFails = true;
  },
  "guard の BLOCK のハング": (h) => {
    h.faults.guardBlockHangs = true;
  },
  "遮断の nft（1 回目）の失敗": (h) => {
    h.faults.nftFail = (mode, nth) => mode === "blocked" && nth === 1;
  },
  "遮断の nft（1 回目）の期限超え": (h) => {
    h.faults.nftDelayFor = (mode, nth) => (mode === "blocked" && nth === 1 ? REQ_MS * 3 : 0);
  },
  "LAN の撤去（1 回目の削除）": (h) => {
    let calls = 0;
    h.host.failing = (args) => {
      if (args[1] === "rule" && args[2] === "del") {
        calls += 1;
        return calls === 1;
      }
      return false;
    };
  },
  "段の規則": (h) => {
    // 出口（最後の段）の規則は open と off・blocked で必ず変わるため、ここで失敗させる（入口の規則は off でも open と同じになり、送られない）
    h.stages[1]!.failApplyWith = { status: 500, blocked: false };
  },
  "LAN の経路（1 回目の置き換え）": (h) => {
    let calls = 0;
    h.host.failing = (args) => {
      if (args[1] === "route" && args[2] === "replace") {
        calls += 1;
        return calls === 1;
      }
      return false;
    };
  },
  "印の消去": (h) => {
    h.marker.clearFails = true;
  },
  "guard の再評価（false）": (h) => {
    h.faults.guardReconcileOk = false;
  },
  "guard の再評価（例外）": (h) => {
    h.faults.guardReconcileThrows = true;
  },
  "開く・設定の nft の失敗": (h) => {
    // 設定に従う形（off）は、nft の操作名が "none"（出口の指定を外す）で記録される。
    h.faults.nftFail = (mode) => mode === "open" || mode === "none";
  },
  "開く・設定の nft の期限超え": (h) => {
    h.faults.nftDelayFor = (mode) => (mode === "open" || mode === "none" ? REQ_MS * 3 : 0);
  },
};

// 遷移ごとに、起こりうる失敗と、その期待（理由・blocked）。blocked は、遮断と撤去を確認できたときだけ true。
const MATRIX: Array<[scenario: string, fault: string, reasons: readonly string[], blocked: boolean]> = [
  ["blocked（撤去不要）", "印の保存", ["marker_save_failed"], false],
  ["blocked（撤去不要）", "guard の BLOCK", ["guard_block_failed"], false],
  ["blocked（撤去不要）", "guard の BLOCK のハング", HANG_REASONS, false],
  ["blocked（撤去不要）", "遮断の nft（1 回目）の失敗", ["nft_apply_failed"], true],
  ["blocked（撤去不要）", "遮断の nft（1 回目）の期限超え", TIMEOUT_REASONS, false],

  ["blocked（撤去要）", "印の保存", ["marker_save_failed"], false],
  ["blocked（撤去要）", "guard の BLOCK", ["guard_block_failed"], false],
  ["blocked（撤去要）", "guard の BLOCK のハング", HANG_REASONS, false],
  ["blocked（撤去要）", "遮断の nft（1 回目）の失敗", ["nft_apply_failed"], true],
  ["blocked（撤去要）", "遮断の nft（1 回目）の期限超え", TIMEOUT_REASONS, false],
  ["blocked（撤去要）", "LAN の撤去（1 回目の削除）", ["host_route_remove_failed"], true],
  ["blocked（撤去要）", "段の規則", ["stage_rules_failed"], true],

  ["open（変更あり）", "印の保存", ["marker_save_failed"], false],
  ["open（変更あり）", "guard の BLOCK", ["guard_block_failed"], false],
  ["open（変更あり）", "guard の BLOCK のハング", HANG_REASONS, false],
  ["open（変更あり）", "遮断の nft（1 回目）の失敗", ["nft_apply_failed"], true],
  ["open（変更あり）", "遮断の nft（1 回目）の期限超え", TIMEOUT_REASONS, false],
  ["open（変更あり）", "段の規則", ["stage_rules_failed"], true],
  ["open（変更あり）", "LAN の経路（1 回目の置き換え）", ["host_route_failed"], true],
  ["open（変更あり）", "印の消去", ["marker_clear_failed"], true],
  ["open（変更あり）", "guard の再評価（false）", ["guard_reconcile_failed"], true],
  ["open（変更あり）", "guard の再評価（例外）", ["guard_reconcile_failed"], true],
  ["open（変更あり）", "開く・設定の nft の失敗", ["nft_apply_failed"], true],
  ["open（変更あり）", "開く・設定の nft の期限超え", TIMEOUT_REASONS, false],

  ["off（撤去不要）", "印の消去", ["marker_clear_failed"], true],
  ["off（撤去不要）", "guard の再評価（false）", ["guard_reconcile_failed"], true],
  ["off（撤去不要）", "guard の再評価（例外）", ["guard_reconcile_failed"], true],
  ["off（撤去不要）", "開く・設定の nft の失敗", ["nft_apply_failed"], true],
  ["off（撤去不要）", "開く・設定の nft の期限超え", TIMEOUT_REASONS, false],

  ["off（撤去要）", "印の保存", ["marker_save_failed"], false],
  ["off（撤去要）", "guard の BLOCK", ["guard_block_failed"], false],
  ["off（撤去要）", "guard の BLOCK のハング", HANG_REASONS, false],
  ["off（撤去要）", "遮断の nft（1 回目）の失敗", ["nft_apply_failed"], true],
  ["off（撤去要）", "遮断の nft（1 回目）の期限超え", TIMEOUT_REASONS, false],
  ["off（撤去要）", "LAN の撤去（1 回目の削除）", ["host_route_remove_failed"], true],
  ["off（撤去要）", "段の規則", ["stage_rules_failed"], true],
  ["off（撤去要）", "印の消去", ["marker_clear_failed"], true],
  ["off（撤去要）", "guard の再評価（false）", ["guard_reconcile_failed"], true],
  ["off（撤去要）", "guard の再評価（例外）", ["guard_reconcile_failed"], true],
  ["off（撤去要）", "開く・設定の nft の失敗", ["nft_apply_failed"], true],
  ["off（撤去要）", "開く・設定の nft の期限超え", TIMEOUT_REASONS, false],
];

describe("ChainGateway: 遷移ごとの失敗点（不変条件を保つ。T1）", () => {
  it.each(MATRIX)("%s × %s: 409 で、理由と blocked の値が期待どおり（blocked は遮断と撤去を確認できたときだけ）", async (scenario, fault, reasons, blocked) => {
    const { h, request } = await SCENARIOS[scenario]!();
    FAULTS[fault]!(h);

    const result = await h.gateway.apply(request);

    expect(result.status).toBe(409);
    expect(result.body).toMatchObject({ error: "chain_apply_failed", blocked });
    expect(reasons).toContain((result.body as { reason?: string }).reason);
  });

  it("空のホストからの blocked（実印ストア）: ip の変更系は 0 件、順序は [印の保存 → guard の BLOCK → nft の遮断]、印が残る", async () => {
    const store = createBlockedMarkerStore(chainBase);
    const h = harness([], { markerStore: store, ...shortOptions });

    const result = await h.gateway.apply(blockedRequest([]));

    expect(result.status).toBe(200);
    const changes = h.host.startedCalls.filter((call) => /^-4 rule (add|del)|^-4 route (replace|del|flush)/.test(call));
    expect(changes).toEqual([]);
    expect(h.order).toEqual(["marker:save", "guard:BLOCK", "nft:blocked"]);
    expect(await store.isBlocked()).toBe(true);
  });

  it("空のホストの 2 回目の blocked は nft を再適用せず、印と guard を再確認する", async () => {
    const store = createBlockedMarkerStore(chainBase);
    const h = harness([], { markerStore: store, ...shortOptions });
    await h.gateway.apply(blockedRequest([]));
    h.order.length = 0;

    const result = await h.gateway.apply(blockedRequest([]));

    expect(result.status).toBe(200);
    expect(h.order).toEqual(["marker:save", "guard:BLOCK"]);
    expect(await store.isBlocked()).toBe(true);
  });

  it("open（変更あり）の順序は [印の保存 → guard の BLOCK → nft の遮断 → 段の規則と LAN の経路 → 印の消去 → guard の再評価 → nft の開放]", async () => {
    const h = harness(TWO_STAGES);

    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(200);
    expect(h.order).toEqual(["marker:save", "guard:BLOCK", "nft:blocked", "nft:open", "marker:clear", "guard:reconcile", "guard:OFF"]);
    // 遮断と開放のあいだに、段の規則と LAN の経路が入る（遮断の確認のあとにだけ変更する）。
    const blockedAt = h.events.indexOf("nft:blocked");
    const openAt = h.events.indexOf("nft:open");
    const changeAt = h.events.findIndex((event, index) => index > blockedAt && (event.startsWith("stage:") || event.startsWith("ip -4 route replace")));
    expect(changeAt).toBeGreaterThan(blockedAt);
    expect(changeAt).toBeLessThan(openAt);
  });

  it("open の最終の nft がタイムアウトしたら、failClosed が印を保存し直し、guard を BLOCK にし、nft の遮断を出す", async () => {
    const h = harness(TWO_STAGES, shortOptions);
    h.faults.nftDelayFor = (mode) => (mode === "open" ? REQ_MS * 3 : 0);

    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(409);
    const openAt = h.order.indexOf("nft:open");
    expect(openAt).toBeGreaterThanOrEqual(0);
    expect(h.order.slice(openAt + 1)).toEqual(expect.arrayContaining(["marker:save", "guard:BLOCK", "nft:blocked"]));
  });

  it("blocked から off（guard OFF）へ: 最後の nft の開放の前に、印の消去と guard の再評価が出る", async () => {
    const h = harness(TWO_STAGES, { ...shortOptions, settings: { transparentGatewayEnabled: true, killSwitch: false } });
    await h.gateway.apply(openRequest());
    await h.gateway.apply(blockedRequest());
    h.order.length = 0;

    const result = await h.gateway.apply(offRequest());

    expect(result.status).toBe(200);
    const lastOff = h.order.lastIndexOf("nft:none");
    expect(h.order.indexOf("marker:clear")).toBeGreaterThanOrEqual(0);
    expect(lastOff).toBeLessThan(h.order.indexOf("marker:clear"));
    expect(h.order.indexOf("marker:clear")).toBeLessThan(h.order.indexOf("guard:OFF"));
  });

  it("open（変更なし）は nft も印の消去も guard の再評価も起こさない", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply(openRequest());
    h.order.length = 0;
    const eventsBefore = h.events.length;

    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(200);
    expect(h.order).toEqual([]);
    expect(h.events.slice(eventsBefore).filter((event) => event.startsWith("ip ") && !event.includes(" show ") && !event.includes(" -j "))).toEqual([]);
  });
});

describe("ChainGateway: 印の保存・読み取り・消去が返らなくても、期限内に応答し、guard の BLOCK と nft の遮断を発行する（T2）", () => {
  it("印の保存が返らなくても、期限内に 409 を返し、guard の BLOCK と nft の遮断を発行する（保存は並行の一つ）", async () => {
    const h = harness([], shortOptions);
    h.faults.markerSaveHangs = true;
    const started = Date.now();

    const result = await h.gateway.apply(blockedRequest([]));

    expect(Date.now() - started).toBeLessThan(3000);
    expect(result.status).toBe(409);
    expect((result.body as { blocked?: boolean }).blocked).toBe(false);
    expect(["marker_save_failed", "deadline_exceeded"]).toContain((result.body as { reason?: string }).reason);
    expect(h.trace).toContain("issue:guard:force");
    expect(h.trace).toContain("issue:nft:blocked");
  });

  it("印の消去が返らないまま開く nft が成功したら、期限内に 409 を返し、guard の BLOCK と nft の遮断を発行する", async () => {
    const h = harness(TWO_STAGES, shortOptions);
    h.faults.markerClearHangs = true;
    const started = Date.now();

    const result = await h.gateway.apply(openRequest());

    expect(Date.now() - started).toBeLessThan(3000);
    expect(result.status).toBe(409);
    expect((result.body as { blocked?: boolean }).blocked).toBe(false);
    const openedAt = h.trace.indexOf("ok:nft:open");
    expect(openedAt).toBeGreaterThanOrEqual(0);
    expect(h.trace.indexOf("issue:guard:force", openedAt)).toBeGreaterThan(openedAt);
    expect(h.trace.indexOf("issue:nft:blocked", openedAt)).toBeGreaterThan(openedAt);
  });

  it("印の読み取りが返らなくても、期限内に応答し、印の保存が残ったまま blocked を確認して返す", async () => {
    const h = harness([], shortOptions);
    h.faults.markerReadHangs = true;

    const result = await h.gateway.apply(blockedRequest([]));

    expect(result.status).toBe(409);
    expect((result.body as { blocked?: boolean }).blocked).toBe(true);
    expect(h.trace).toContain("ok:marker:save");
    expect(h.trace).toContain("issue:guard:force");
    expect(h.trace).toContain("ok:nft:blocked");
  });

  it("変更なしの open で印の読み取りが返らなければ、期限内に応答する（期限切れは失敗として、遮断を発行する）", async () => {
    const h = harness(TWO_STAGES, shortOptions);
    await h.gateway.apply(openRequest());
    h.faults.markerReadHangs = true;
    const started = Date.now();

    const result = await h.gateway.apply(openRequest());

    expect(Date.now() - started).toBeLessThan(3000);
    expect([200, 409]).toContain(result.status);
  });
});

describe("ChainGateway: 開く側の nft の前提（P2）・要求より前の書き込みの無効化（P1）・遮断と撤去の共通の期限（項目 4）", () => {
  it("P2 の再現: blocked で印の保存とホストの遮断が成功し guard の BLOCK が失敗したあとの off は、BLOCK を確認するまで開く nft を発行せず 409 を返す", async () => {
    const h = harness([], shortOptions);
    h.faults.guardBlockFails = true;
    const first = await h.gateway.apply(blockedRequest([]));
    expect(first.status).toBe(409);

    const result = await h.gateway.apply(offRequest([]));

    expect(result.status).toBe(409);
    expect((result.body as { blocked?: boolean }).blocked).toBe(false);
    const second = h.trace.lastIndexOf("req:begin");
    expect(h.trace.slice(second).includes("issue:nft:off")).toBe(false);
  });

  it("P2: 撤去不要の off も、開く nft の前に印を保存し guard の BLOCK を確認する（確認できたら開いてよい）", async () => {
    const h = harness([], shortOptions);

    const result = await h.gateway.apply(offRequest([]));

    expect(result.status).toBe(200);
    const second = h.trace.lastIndexOf("req:begin");
    const tail = h.trace.slice(second);
    expect(tail.indexOf("ok:guard:BLOCK")).toBeGreaterThanOrEqual(0);
    expect(tail.indexOf("ok:guard:BLOCK")).toBeLessThan(tail.indexOf("issue:nft:off"));
  });

  it("P1 の再現: 再評価が期限切れになったあとに遅れて成功する OFF は残らず、取り消しのあと BLOCK に戻る", async () => {
    const h = harness(TWO_STAGES, { ...shortOptions, settings: { transparentGatewayEnabled: true, killSwitch: true } });
    h.faults.guardReconcileDelayMs = REQ_MS * 3;

    const result = await h.gateway.apply(openRequest());
    expect(result.status).toBe(409);
    await sleep(REQ_MS * 3 + 100);

    expect(h.trace).toContain("cancel:guard");
    const lastSave = h.trace.lastIndexOf("ok:marker:save");
    expect(lastSave).toBeGreaterThanOrEqual(0);
    expect(h.trace.slice(lastSave).some((event) => event === "ok:guard:OFF" || event === "ok:guard:LEASE")).toBe(false);
  });

  it("項目 4: 遮断と LAN の撤去は同じ絶対期限を使い、応答は 要求の期限 + 猶予 を超えない（猶予を二度使わない）", async () => {
    const h = harness(TWO_STAGES, { requestTimeoutMs: REQ_MS, cleanupGraceMs: GRACE_MS });
    await h.gateway.apply(openRequest());
    // 段の住所を変えて、次の開く要求を「変更あり」にする（LAN の経路が残っている状態で、開く nft が期限を超える）。
    h.stages[0]!.spec = { ...h.stages[0]!.spec, eth1: { address: "10.213.0.9", prefixLength: 28 } };
    h.faults.nftDelayFor = (mode) => (mode === "open" ? REQ_MS * 3 : 0);
    // LAN の撤去の 1 回ごとに 100 ミリ秒かかる（停止の確認の遅れの模擬）。猶予を二度使うと、この時間が延びる。
    h.host.slowSettled = { match: (args) => args[1] === "rule" && args[2] === "del", ms: 100 };
    h.rearm();

    const started = Date.now();
    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(409);
    // 要求の期限 + 猶予 + 途中の 1 回の遅れ（100）+ 余裕。猶予を二度使うと、これを超える。
    expect(Date.now() - started).toBeLessThan(REQ_MS + GRACE_MS + 150);
  });

  it.each([
    ["印の保存", (h: Harness) => { h.marker.saveFails = true; }, ["marker_save_failed"], false],
    ["guard の BLOCK", (h: Harness) => { h.faults.guardBlockFails = true; }, ["guard_block_failed"], false],
    ["guard の BLOCK のハング", (h: Harness) => { h.faults.guardBlockHangs = true; }, HANG_REASONS, false],
  ] as Array<[string, (h: Harness) => void, readonly string[], boolean]>)("撤去不要の off × %s: 開く nft の前の遮断の確認が失敗したら、開かずに 409 を返す", async (_label, fault, reasons, blocked) => {
    const h = harness([], shortOptions);
    fault(h);

    const result = await h.gateway.apply(offRequest([]));

    expect(result.status).toBe(409);
    expect(reasons).toContain((result.body as { reason?: string }).reason);
    expect((result.body as { blocked?: boolean }).blocked).toBe(blocked);
    const second = h.trace.lastIndexOf("req:begin");
    expect(h.trace.slice(second).includes("issue:nft:off")).toBe(false);
  });
});

describe("ChainGateway: 保持中の BLOCK と、応答の直前の確認（blocked は、保存・BLOCK・nft・LAN 撤去を応答の時点で確かめたときだけ真）", () => {
  it("印の保存が猶予を超えるなら、guard の BLOCK と nft の遮断が確認できても blocked は false（応答は 409）", async () => {
    const h = harness(TWO_STAGES, shortOptions);
    await h.gateway.apply(openRequest());
    h.stages[0]!.spec = { ...h.stages[0]!.spec, eth1: { address: "10.213.0.9", prefixLength: 28 } };
    h.faults.nftDelayFor = (mode) => (mode === "open" ? REQ_MS * 3 : 0);
    h.faults.markerSaveDelayMs = GRACE_MS * 3;

    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(409);
    expect((result.body as { blocked?: boolean }).blocked).toBe(false);
  });
});

describe("ChainGateway: 応答の直前の保持の確認", () => {
  it("応答の直前に guard が BLOCK を保持していなければ、他の確認が揃っていても blocked は false", async () => {
    const h = harness(TWO_STAGES, shortOptions);
    await h.gateway.apply(openRequest());
    h.stages[0]!.spec = { ...h.stages[0]!.spec, eth1: { address: "10.213.0.9", prefixLength: 28 } };
    h.faults.nftFail = (mode) => mode === "open";
    h.faults.holdsBlockFalse = true;

    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(409);
    expect((result.body as { blocked?: boolean }).blocked).toBe(false);
  });
});

describe("ChainGateway: 再評価が OFF を書いたあとに保持が下りた場合（8 回目 2）", () => {
  it("再評価が OFF を書いて false を返したら、failClosed は独自の BLOCK の確認（holdBlocked）に従い、応答の blocked も現に BLOCK の確認に従う", async () => {
    const h = harness(TWO_STAGES, { ...shortOptions, settings: { transparentGatewayEnabled: true, killSwitch: true } });
    h.faults.reconcileLeavesOff = true;

    const result = await h.gateway.apply(openRequest());

    expect(result.status).toBe(409);
    expect(h.trace).toContain("ok:guard:OFF");
    const offAt = h.trace.indexOf("ok:guard:OFF");
    expect(h.trace.slice(offAt).includes("ok:guard:BLOCK")).toBe(true);
    expect(h.trace.slice(offAt).includes("ok:nft:blocked")).toBe(true);
    expect((result.body as { blocked?: boolean }).blocked).toBe(true);
  });
});

describe("段の転送の規則（off でも、立っている外側のトンネルへの内側の段の制御通信を通す）", () => {
  // 案 (a): off の段でも、その段のトンネルが既に立っていれば、内側の段（eth1）→ トンネルの転送を許す。
  // 出口（最後の段）は off ではトンネルを渡さず、LAN からの転送口（ホスト側アドレス）も許さない。blocked では、どの段もトンネルの転送を許さない。
  it("off: 入口（内側の段）の転送は、既に立っているトンネルへ許す（内側の段の制御通信が外側のトンネルを通る）", async () => {
    const h = harness(TWO_STAGES);
    const result = await h.gateway.apply({ stages: refs(TWO_STAGES), length: 2, traffic: "off" });

    expect(result.status).toBe(200);
    expect(h.stages[0]!.applied[0]!.nftScript).toContain('iifname "eth1" oifname "wg0" accept');
  });

  it("off: 出口は LAN 側の転送口を許さず、トンネルの転送も作らない", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply({ stages: refs(TWO_STAGES), length: 2, traffic: "off" });

    expect(h.stages[1]!.applied[0]!.nftScript).not.toContain('oifname "wg1"');
    expect(h.stages[1]!.applied[0]!.nftScript).not.toContain("ip saddr 10.213.0.1");
  });

  it("blocked: 出口でない段だけ up のトンネルの転送を許し、出口はトンネルもホスト側の転送も開けない（LAN の遮断は今までどおり）", async () => {
    const h = harness(TWO_STAGES);
    await h.gateway.apply(blockedRequest());

    expect(h.stages[0]!.applied[0]!.nftScript).toContain('oifname "wg0"');
    expect(h.stages[0]!.applied[0]!.nftScript).not.toContain("ip saddr");
    expect(h.stages[1]!.applied[0]!.nftScript).not.toContain('oifname "wg1"');
    expect(h.stages[1]!.applied[0]!.nftScript).not.toContain("ip saddr");
  });
});

// 段数 3 の経路（位置 1・2 が中継、位置 3 が出口）。段の間の網は vgw-l1（10.213.0.0/28、ホスト側 .1）と vgw-l2（10.213.0.16/28、ホスト側 .17）。
const THREE_STAGES: StageSpec[] = [
  { deviceId: DEV_A, provider: "vendora", eth0: { address: "10.212.0.5", prefixLength: 16 }, eth1: { address: "10.213.0.2", prefixLength: 28 }, tunnel: "wg0", defaultRoute: { via: "10.212.0.1", dev: "eth0" } },
  { deviceId: DEV_B, provider: "vendorb", eth0: { address: "10.213.0.3", prefixLength: 28 }, eth1: { address: "10.213.0.18", prefixLength: 28 }, tunnel: "wg1", defaultRoute: null },
  { deviceId: DEV_C, provider: "vendorc", eth0: { address: "10.213.0.19", prefixLength: 28 }, eth1: null, tunnel: "wg2", defaultRoute: null },
];
const THREE_BRIDGES = { "vgw-out": "10.212.0.1", "vgw-l1": "10.213.0.1", "vgw-l2": "10.213.0.17" };

// 動作検証の点検（出口の項目）が使う依存のうち、この試験が参照するものだけを持つ。
function exitCheckDeps(chainRoute: () => ChainRouteSnapshot | undefined, fetchEgress: GatewayCheckDependencies["fetchEgress"]): GatewayCheckDependencies {
  return { chainRoute, fetchEgress } as unknown as GatewayCheckDependencies;
}

describe("段数 3 の経路で、出口の点検が接続中と遮断中の結果どおりになる（task 7）", () => {
  it("接続中は出口（位置 3）の網のホスト側アドレスを送信元に出口IPを取得して合格し、切断後の遮断中・適用失敗後は未確認（取得しない）", async () => {
    const h = harness(THREE_STAGES, { bridgeAddresses: THREE_BRIDGES });
    expect((await h.gateway.apply(openRequest(THREE_STAGES))).status).toBe(200);
    expect(h.gateway.currentRoute()).toEqual({ length: 3, traffic: "open", bridgeIface: "vgw-l2", hostSideAddress: "10.213.0.17" });

    const fetchEgress = vi.fn(async () => ({ ok: true as const, ip: "198.51.100.7" }));
    const deps = exitCheckDeps(() => h.gateway.currentRoute(), fetchEgress);
    const connected = await runGatewayCheck({ check: "tunnel-egress", echoUrl: "https://api.ipify.org" }, deps);
    expect(connected).toMatchObject({ status: "pass", value: "198.51.100.7" });
    expect(connected.observed).toBe("198.51.100.7（段数 3、出口は位置 3。出口の網 vgw-l2 経由）");
    expect(fetchEgress).toHaveBeenCalledTimes(1);
    expect(fetchEgress).toHaveBeenCalledWith("https://api.ipify.org", { sourceAddress: "10.213.0.17" });

    // 切断後の遮断中: 経路は blocked として残るが、出口に接続していないので未確認で、取得は行わない。
    expect((await h.gateway.apply(blockedRequest(THREE_STAGES))).status).toBe(200);
    expect(h.gateway.currentRoute()).toEqual({ length: 3, traffic: "blocked", bridgeIface: "vgw-l2", hostSideAddress: "10.213.0.17" });
    const blocked = await runGatewayCheck({ check: "tunnel-egress", echoUrl: "https://api.ipify.org" }, deps);
    expect(blocked.status).toBe("unconfirmed");
    expect(fetchEgress).toHaveBeenCalledTimes(1);
    const proxyBlocked = await runGatewayCheck({ check: "explicit-proxy-egress", echoUrl: "https://api.ipify.org", expectedEgressIp: "198.51.100.7" }, deps);
    expect(proxyBlocked.status).toBe("unconfirmed");

    // 適用が失敗すると経路は未確認に戻り、点検も未確認になる（段なしの open は事前条件違反で 409）。
    expect((await h.gateway.apply({ stages: [], length: 1, traffic: "open" })).status).toBe(409);
    expect(h.gateway.currentRoute()).toBeUndefined();
    expect((await runGatewayCheck({ check: "tunnel-egress", echoUrl: "https://api.ipify.org" }, deps)).status).toBe("unconfirmed");
    expect(fetchEgress).toHaveBeenCalledTimes(1);
  });
});
