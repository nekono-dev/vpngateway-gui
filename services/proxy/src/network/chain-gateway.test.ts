// 責務: ChainGateway（PUT /net/chain）の動作確認。2 段の経路を開くと、外側の段から規則を送り、LAN の経路を揃え、最後に nft を開くことを確かめる。
// 外部コマンド（ip・nft）と段コンテナの応答だけを偽にする。

import { describe, expect, it } from "vitest";
import {  createChainGateway, type ChainApplyResult, type ChainRouteSnapshot } from "./chain-gateway.js";
import {  mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach } from "vitest";
import {  type BlockedMarkerStore } from "./blocked-marker.js";

const chainWorkRoot = join(tmpdir(), "vpngwgui-chain-test");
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
        const result = await gateway.apply(value, () => trace.push("before-change"));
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



const TWO_STAGES: StageSpec[] = [
  { deviceId: DEV_A, provider: "vendora", eth0: { address: "10.212.0.5", prefixLength: 16 }, eth1: { address: "10.213.0.2", prefixLength: 28 }, tunnel: "wg0", defaultRoute: { via: "10.212.0.1", dev: "eth0" } },
  { deviceId: DEV_B, provider: "vendorb", eth0: { address: "10.213.0.3", prefixLength: 28 }, eth1: null, tunnel: "wg1", defaultRoute: null },
];


const refs = (specs: StageSpec[]) => specs.map((spec) => ({ deviceId: spec.deviceId, provider: spec.provider }));
const openRequest = (specs: StageSpec[] = TWO_STAGES) => ({ stages: refs(specs), length: specs.length, traffic: "open" });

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

  it("途中の段からの open: つながった段の内側の網へ LAN の通信を送り、出口の段には中継させない。先の段を外しても続けられる", async () => {
    const [first, exit] = TWO_STAGES as [StageSpec, StageSpec];
    const specs = [first, { deviceId: DEV_C, provider: "vendora", eth0: { address: "10.213.0.3", prefixLength: 28 }, eth1: { address: "10.213.0.18", prefixLength: 28 }, tunnel: null, defaultRoute: null }, { ...exit, eth0: { address: "10.213.0.19", prefixLength: 28 }, tunnel: null }];
    const h = harness(specs, { bridgeAddresses: { "vgw-l1": "10.213.0.1", "vgw-l2": "10.213.0.17" } });

    expect((await h.gateway.apply({ stages: refs(specs), length: 3, traffic: "open", openTo: 1 })).status).toBe(200);
    expect(h.host.table).toEqual(["default via 10.213.0.2 dev vgw-l1", "unreachable default metric 1000"]);
    expect(h.scripts.at(-1)).toContain('iifname "enp1s0" oifname "vgw-l1" accept');
    expect(h.stages[1]!.applied[0]).toMatchObject({ kind: "middle-relay", routeCommands: ["ip route replace default via 10.213.0.2 dev eth0"] });
    expect(h.stages[2]!.applied[0]!.nftScript).not.toContain("accept");
    expect(h.gateway.currentRoute()).toMatchObject({ bridgeIface: "vgw-l1", hostSideAddress: "10.213.0.1" });

    expect((await h.gateway.apply({ stages: refs(specs.slice(0, 1)), length: 3, traffic: "open", openTo: 1 })).status).toBe(200);
    expect((await h.gateway.apply({ stages: refs(specs.slice(0, 1)), length: 3, traffic: "open" })).status).toBe(400);
    expect((await h.gateway.apply({ stages: refs(specs.slice(0, 1)), length: 3, traffic: "open", openTo: 2 })).status).toBe(400);

    // 出口の 1 つ手前の段から出すとき: 内側の網は出口の網と同じ名前だが、送り先はその段の内側の住所にする。
    const nearExit = specs.map((spec, index) => (index === 1 ? { ...spec, tunnel: "wg2" } : spec));
    const h2 = harness(nearExit, { bridgeAddresses: { "vgw-l1": "10.213.0.1", "vgw-l2": "10.213.0.17" } });
    expect((await h2.gateway.apply({ stages: refs(nearExit), length: 3, traffic: "open", openTo: 2 })).status).toBe(200);
    expect(h2.host.table).toEqual(["default via 10.213.0.18 dev vgw-l2", "unreachable default metric 1000"]);
  });

  it("同じ内容の送り直しでは、通信も DNS 中継も止めない。経路を変えるときと失敗のときは、先に知らせる", async () => {
    const h = harness(TWO_STAGES);
    const off = { stages: [], length: 1, traffic: "off" };
    for (const request of [openRequest(), off]) {
      h.trace.length = 0;
      expect((await h.gateway.apply(request)).status).toBe(200);
      expect(h.trace.indexOf("before-change")).toBeGreaterThan(0);
      expect(h.trace.indexOf("before-change")).toBeLessThan(h.trace.indexOf("issue:guard:hold"));

      h.trace.length = 0;
      expect((await h.gateway.apply(request)).status).toBe(200);
      expect(h.trace).toEqual(["req:begin"]);
    }

    expect((await h.gateway.apply(openRequest())).status).toBe(200);
    h.stages[1]!.spec.tunnel = null;
    h.trace.length = 0;
    expect((await h.gateway.apply(openRequest())).status).toBe(409);
    expect(h.trace[1]).toBe("before-change");
  });
});
