// 責務: 段コンテナの外部コマンド（ip・nft・sudo）を、メモリ上の状態で模擬する試験用の実行関数。実機のコマンドは実行しない。
// 規則の公開と経路の変更の順序、遮断の確認、同時実行の重なりを、操作の記録（events）と最大同時数（maxActive）で観測する。

import { chmod, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { buildStageRules, type StageRulesInput } from "../network/chain-rules.js";
import { runStageCommand, StageCommandTimeoutError, StageCommandUnconfirmedError, type StageCommandRunner } from "./stage-shared.js";

// sudo の代わりに立てる模擬（実プロセス）。外側のシェルは SIGTERM を受けると配下を終わらせてから終わるが、
// SIGKILL では配下が残る（sudo が SIGKILL を配下へ中継できないのと同じ）。配下の sleep は SIGTERM でしか終わらない。
// 1 行目に配下の pid を出す（期限切れの後でも、残っているかを試験で確かめるため）。
export const SUDO_LIKE_SCRIPT = [
  "trap 'kill -TERM \"$child\" 2>/dev/null; wait \"$child\"; exit 143' TERM",
  "sleep 30 &",
  "child=$!",
  "echo \"$child\"",
  "wait \"$child\"",
].join("\n");

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

// 網の割り振り（設計どおり）: 外の網 10.212.0.0/16、段の間の網 k は 10.213.0.(16×(k−1))/28（ホスト .1、段 k が .2、段 k+1 が .3）。
// 2.6 の 4 種の段 × トンネル有無の 8 通り。入力は 2.6 の生成関数へ渡し、段の実状態は同じ網の割り振りに合わせる。
export interface StageScenario {
  name: string;
  input: StageRulesInput;
  container: FakeContainerSpec;
}

const WG = { name: "wg0", kind: "wireguard" };
const OUTER_ROUTE = { via: "10.212.0.1", dev: "eth0" };

export const STAGE_SCENARIOS: StageScenario[] = [
  {
    name: "単段の出口・トンネルあり",
    input: { position: 1, stageCount: 1, tunnelIface: "wg0", previousStageAddress: null, hostSideAddress: "10.212.0.1" },
    container: { links: [{ name: "eth0" }, WG], addresses: { eth0: { address: "10.212.0.5", prefixLength: 16 } }, route: OUTER_ROUTE },
  },
  {
    name: "単段の出口・トンネルなし",
    input: { position: 1, stageCount: 1, tunnelIface: null, previousStageAddress: null, hostSideAddress: "10.212.0.1" },
    container: { links: [{ name: "eth0" }], addresses: { eth0: { address: "10.212.0.5", prefixLength: 16 } }, route: OUTER_ROUTE },
  },
  {
    name: "先頭の中継・トンネルあり",
    input: { position: 1, stageCount: 3, tunnelIface: "wg0", previousStageAddress: null, hostSideAddress: null },
    container: {
      links: [{ name: "eth0" }, { name: "eth1" }, WG],
      addresses: { eth0: { address: "10.212.0.6", prefixLength: 16 }, eth1: { address: "10.213.0.2", prefixLength: 28 } },
      route: OUTER_ROUTE,
    },
  },
  {
    name: "先頭の中継・トンネルなし",
    input: { position: 1, stageCount: 3, tunnelIface: null, previousStageAddress: null, hostSideAddress: null },
    container: {
      links: [{ name: "eth0" }, { name: "eth1" }],
      addresses: { eth0: { address: "10.212.0.6", prefixLength: 16 }, eth1: { address: "10.213.0.2", prefixLength: 28 } },
      route: OUTER_ROUTE,
    },
  },
  {
    name: "中段の中継・トンネルあり",
    input: { position: 2, stageCount: 3, tunnelIface: "wg0", previousStageAddress: "10.213.0.2", hostSideAddress: null },
    container: {
      links: [{ name: "eth0" }, { name: "eth1" }, WG],
      addresses: { eth0: { address: "10.213.0.3", prefixLength: 28 }, eth1: { address: "10.213.0.18", prefixLength: 28 } },
      route: { via: "10.213.0.2", dev: "eth0" },
    },
  },
  {
    name: "中段の中継・トンネルなし",
    input: { position: 2, stageCount: 3, tunnelIface: null, previousStageAddress: "10.213.0.2", hostSideAddress: null },
    container: {
      links: [{ name: "eth0" }, { name: "eth1" }],
      addresses: { eth0: { address: "10.213.0.3", prefixLength: 28 }, eth1: { address: "10.213.0.18", prefixLength: 28 } },
      route: { via: "10.213.0.2", dev: "eth0" },
    },
  },
  {
    name: "多段の出口・トンネルあり",
    input: { position: 3, stageCount: 3, tunnelIface: "wg0", previousStageAddress: "10.213.0.18", hostSideAddress: "10.213.0.17" },
    container: {
      links: [{ name: "eth0" }, WG],
      addresses: { eth0: { address: "10.213.0.19", prefixLength: 28 } },
      route: { via: "10.213.0.18", dev: "eth0" },
    },
  },
  {
    name: "多段の出口・トンネルなし",
    input: { position: 3, stageCount: 3, tunnelIface: null, previousStageAddress: "10.213.0.18", hostSideAddress: "10.213.0.17" },
    container: {
      links: [{ name: "eth0" }],
      addresses: { eth0: { address: "10.213.0.19", prefixLength: 28 } },
      route: { via: "10.213.0.18", dev: "eth0" },
    },
  },
];

// 生成結果（2.6 の buildStageRules）を、そのまま段の要求の本体として使う。
export function generatedRules(scenario: StageScenario): ReturnType<typeof buildStageRules> {
  return buildStageRules(scenario.input);
}

export interface FakeLinkSpec {
  name: string;
  // 種類（tun・wireguard など）。通常のリンクは省略する。
  kind?: string;
  // 上がっているか（省略時は上がっている。false は flags に UP を付けない＝落ちたトンネル）。
  up?: boolean;
}

export interface FakeContainerSpec {
  links: FakeLinkSpec[];
  addresses: Record<string, { address: string; prefixLength: number }>;
  route: { via: string | null; dev: string } | null;
}

export type FakeOperation = "nft-apply" | "nft-list" | "route-replace";

// 許可規則（accept・masquerade）を含むか。含めば、遮断（既定拒否だけ）ではない。
export function isAllowScript(text: string): boolean {
  return /\b(accept|masquerade)\b/.test(text);
}

export class FakeStageContainer {
  // 操作の記録。"route:<経由先>"、"nft:deny"（既定拒否の適用）、"nft:publish"（許可規則の適用）、失敗の記録など。
  readonly events: string[] = [];
  // 各操作の前に待つ時間（ミリ秒）。同時実行の重なりを観測するために使う。
  delayMs = 0;
  // 同時に実行中のコマンドの最大数。直列化の確認に使う。
  maxActive = 0;
  // true なら nft -f の後に一時ディレクトリを読み取り専用にする（後始末の失敗を再現する）。
  lockDirectoryOnNft = false;
  readonly lockedDirectories: string[] = [];
  // 失敗の注入。true を返すと、その操作を失敗させる（nft-apply は適用するスクリプトを受け取る）。
  fail: (operation: FakeOperation, script?: string) => boolean = () => false;
  // 許可規則の公開を、実プロセス（SUDO_LIKE_SCRIPT）で期限切れにさせる（null なら何もしない）。
  hangPublish: { timeoutMs: number } | null = null;
  // 許可規則の公開で実行する模擬の中身（既定は期限切れにさせる SUDO_LIKE_SCRIPT）。
  publishScript: string = SUDO_LIKE_SCRIPT;
  // 経路の変更の直前に走るフック（並行する別の外部コマンドが未確認を作る状況を再現する）。
  beforeRoute: (() => Promise<void>) | null = null;
  // 表の読み取り（nft list）の待機の最中に走るフック。読み取りの結果が返る前に並行する外部コマンドを作るため。
  beforeList: (() => Promise<unknown>) | null = null;
  // beforeList を走らせる表の読み取りの番号（1 始まり）。既定の 2 は、適用の最初の状態読み取りの後の、遮断の確認での読み取り。
  beforeListOnCall = 2;
  private listCalls = 0;
  // 期限切れで残った可能性のある配下の pid（試験で、遮断の再適用の前に終わっていることを確かめる）。
  readonly hungPids: number[] = [];

  private active = 0;
  private readonly links: FakeLinkSpec[];
  private readonly addresses: FakeContainerSpec["addresses"];
  private routeState: { via: string | null; dev: string } | null;
  private tableText: string | null = null;

  constructor(spec: FakeContainerSpec) {
    this.links = spec.links;
    this.addresses = spec.addresses;
    this.routeState = spec.route;
  }

  // 外部コマンドの実行関数。sudo -n の付いた呼び出しも、そのまま解釈する。
  readonly run: StageCommandRunner = async (binary, args) => {
    let command = binary;
    let rest = args;
    if (command === "sudo") {
      if (rest[0] === "-n") rest = rest.slice(1);
      command = rest[0] ?? "";
      rest = rest.slice(1);
    }
    this.active++;
    this.maxActive = Math.max(this.maxActive, this.active);
    try {
      if (this.delayMs > 0) await new Promise((resolve) => setTimeout(resolve, this.delayMs));
      if (command === "ip" && rest.includes("replace") && this.beforeRoute !== null) await this.beforeRoute();
      if (command === "nft" && rest.includes("list")) {
        this.listCalls++;
        if (this.beforeList !== null && this.listCalls === this.beforeListOnCall) await this.beforeList();
      }
      if (command === "ip") return this.ip(rest);
      if (command === "nft") return await this.nft(rest);
      throw new Error(`unexpected command: ${command}`);
    } finally {
      this.active--;
    }
  };

  // 現在の表の内容（無ければ null）。
  table(): string | null {
    return this.tableText;
  }

  // 現在の既定の経路。
  route(): { via: string | null; dev: string } | null {
    return this.routeState;
  }

  private ip(rest: string[]): string {
    if (rest.includes("replace") && rest.includes("route")) {
      if (this.fail("route-replace")) {
        this.events.push("route:failed");
        throw new Error("injected route failure");
      }
      // 経路を変えるとき、許可規則が既に公開されていれば、既定拒否の前提が崩れている（記録する）。
      if (this.tableText !== null && isAllowScript(this.tableText)) this.events.push("VIOLATION:route-while-allow");
      const via = rest[rest.indexOf("via") + 1]!;
      const dev = rest[rest.indexOf("dev") + 1]!;
      this.routeState = { via, dev };
      this.events.push(`route:${via}`);
      return "";
    }
    if (rest.includes("route") && rest.includes("show")) {
      if (this.routeState === null) return "[]";
      const entry: Record<string, unknown> = { dst: "default", dev: this.routeState.dev };
      if (this.routeState.via !== null) entry.gateway = this.routeState.via;
      return JSON.stringify([entry]);
    }
    if (rest.includes("addr")) {
      return JSON.stringify(
        Object.entries(this.addresses).map(([ifname, a]) => ({
          ifname,
          addr_info: [{ family: "inet", local: a.address, prefixlen: a.prefixLength }],
        })),
      );
    }
    if (rest.includes("link")) {
      return JSON.stringify(this.links.map((link) => ({ ifname: link.name, flags: link.up === false ? ["POINTOPOINT", "NOARP"] : ["POINTOPOINT", "NOARP", "UP", "LOWER_UP"], ...(link.kind ? { linkinfo: { info_kind: link.kind } } : {}) })));
    }
    throw new Error(`unexpected ip arguments: ${rest.join(" ")}`);
  }

  private async nft(rest: string[]): Promise<string> {
    if (rest[0] === "-f") {
      const file = rest[1]!;
      const script = await readFile(file, "utf8");
      if (this.lockDirectoryOnNft) {
        const directory = dirname(file);
        await chmod(directory, 0o500);
        this.lockedDirectories.push(directory);
      }
      const allow = isAllowScript(script);
      if (allow && this.hangPublish !== null) {
        try {
          await runStageCommand("sh", ["-c", this.publishScript], this.hangPublish.timeoutMs, { graceMs: 200 });
        } catch (error) {
          if (error instanceof StageCommandTimeoutError) {
            this.hungPids.push(Number(error.stdout.split("\n")[0]));
            this.events.push("nft:publish:timeout");
          } else if (error instanceof StageCommandUnconfirmedError) {
            this.events.push("nft:publish:unconfirmed");
          } else {
            this.events.push("nft:publish:error");
          }
          throw error;
        }
      }
      if (this.fail("nft-apply", script)) {
        this.events.push(allow ? "nft:publish:failed" : "nft:deny:failed");
        throw new Error("injected nft failure");
      }
      // 遮断の再適用の前に、期限切れの配下が終わっていたかを記録する。
      if (!allow && this.hungPids.length > 0) {
        this.events.push(`deny-check:${this.hungPids.some(processAlive) ? "alive" : "gone"}`);
      }
      this.tableText = script;
      this.events.push(allow ? "nft:publish" : "nft:deny");
      return "";
    }
    if (rest.includes("list")) {
      if (this.fail("nft-list")) throw new Error("injected list failure");
      if (this.tableText === null) {
        throw Object.assign(new Error("Command failed"), { stderr: "Error: No such file or directory; did you mean table ...?\n" });
      }
      return this.tableText;
    }
    throw new Error(`unexpected nft arguments: ${rest.join(" ")}`);
  }
}
