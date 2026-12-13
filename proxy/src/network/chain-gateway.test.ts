// 責務: ChainGateway（PUT /net/chain）の試験。入力検査・段の状態の照合・段の規則の生成・ホストの経路表・nft の組み立て・直列化・期限は本番のものを通し、
// 外部コマンド（ip・nft）と段コンテナの応答（UDS の先）だけを偽にする。期待する網の割り振りは設計（段数ごとの網のつなぎ方）から手で書く。

import { describe, expect, it } from "vitest";
import { CHAIN_TIMEOUTS, createChainGateway, exitBridgeNameFor, parseChainApplyRequest } from "./chain-gateway.js";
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
  // ゲートウェイの設定（透過ゲートウェイの有効・Kill Switch）。
  settings?: { transparentGatewayEnabled: boolean; killSwitch: boolean };
  // 段の適用の時点で、LAN の経路の設定を変える（試験の補助）。
}

interface Harness {
  gateway: ReturnType<typeof createChainGateway>;
  controller: GatewayController;
  events: string[];
  stages: FakeStage[];
  host: FakeHost;
  scripts: string[];
  timeouts: number[];
  setNftFailing(failing: boolean): void;
}

// 本番の組み立て（GatewayController・段コンテナのクライアント・ChainGateway）に、偽のコマンドと偽の段コンテナを差し込む。
function harness(specs: StageSpec[], options: HarnessOptions = {}): Harness {
  const events: string[] = [];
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
  let nftCalls = 0;
  const controller = new GatewayController(options.controllerLan === "unset" ? undefined : LAN, LAN, async (script): Promise<NftResult> => {
    nftCalls += 1;
    scripts.push(script);
    const delay = options.nftDelay?.(nftCalls, script) ?? 0;
    if (delay > 0) await sleep(delay);
    return nftFailing ? { exitCode: 1, stdout: "", stderr: "nft failed" } : { exitCode: 0, stdout: "", stderr: "" };
  });
  // nft の操作（モード）を観測するため、本番の setExitBridge を包んで記録する。
  const hostExit = {
    setExitBridge: (exit?: ExitBridgeInput) => {
      events.push(`nft:${exit?.mode ?? "none"}`);
      return controller.setExitBridge(exit);
    },
  };
  const gateway = createChainGateway({
    stageClient: createStageClient({ socketDir: "/sockets", transport, retryDelayMs: 0 }),
    hostExit,
    runIp: host.run,
    lanIface: LAN,
    lanSubnet: LAN_SUBNET,
    commandTimeoutMs: options.commandTimeoutMs ?? 5_000,
    requestTimeoutMs: options.requestTimeoutMs,
    cleanupGraceMs: options.cleanupGraceMs,
  });
  return {
    gateway,
    controller,
    events,
    stages,
    host,
    scripts,
    timeouts,
    setNftFailing: (failing) => {
      nftFailing = failing;
    },
  };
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
const blockedRequest = (specs: StageSpec[] = TWO_STAGES) => ({ stages: refs(specs), length: specs.length, traffic: "blocked" });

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
    const firstStagePost = changed.indexOf(`stage:${DEV_A}:rules`);
    expect(changed.indexOf("nft:blocked")).toBe(0);
    expect(changed.findIndex((event) => event.startsWith("ip -4 rule del"))).toBeLessThan(firstStagePost);
    expect(h.stages[0]!.applied.at(-1)!.nftScript).not.toContain('oifname "wg0"');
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

  it("遅い nft の遮断（猶予を超える）は確認できないので、blocked は false。LAN の撤去は試みられ、応答は 409 になる", async () => {
    // 2 回目の適用の open（4 番目）と、その後の遮断（5 番目）は、猶予を超えて止まる。
    const h = harness(TWO_STAGES, { requestTimeoutMs: 150, cleanupGraceMs: 100, nftDelay: (index) => (index >= 4 ? 10_000 : 0) });
    await h.gateway.apply(openRequest());
    h.stages[0]!.spec = { ...h.stages[0]!.spec, eth1: { address: "10.213.0.9", prefixLength: 28 } };

    const started = Date.now();
    const result = await h.gateway.apply(openRequest());

    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result).toEqual({ status: 409, body: { error: "chain_apply_failed", reason: "deadline_exceeded", blocked: false } });
    expect(h.events.some((event) => event.startsWith("ip -4 rule del"))).toBe(true);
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
