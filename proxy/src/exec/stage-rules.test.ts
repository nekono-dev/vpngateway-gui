// 責務: 段コンテナの規則適用（POST /stage-rules の中身）の形の検査・実状態との照合・適用の順序・遮断・直列化を試験する。
// 外部コマンドは偽段コンテナ（stage-fake-container.test-helper.ts）で模擬し、実機の nft・ip は実行しない。

import { afterEach, describe, expect, it, vi } from "vitest";
import { chmod, rm } from "node:fs/promises";
import { applyStageRules, findStateMismatch, isValidStageRules, parseStageRules, StageRulesApplyError, StageRulesRejectedError } from "./stage-rules.js";
import { readStageState } from "./stage-endpoints.js";
import { isStageCommandUnconfirmed, overrideGroupProbeForTest, runStageCommand, StageCommandUnconfirmedError } from "./stage-shared.js";
import { FakeStageContainer, generatedRules, isAllowScript, STAGE_SCENARIOS } from "./stage-fake-container.test-helper.js";

type Body = Record<string, unknown>;
const exitScenario = STAGE_SCENARIOS[6]!;
const exitBody = (): Body => JSON.parse(JSON.stringify(generatedRules(exitScenario))) as Body;
const withScript = (fn: (script: string) => string): Body => {
  const body = exitBody();
  body.nftScript = fn(body.nftScript as string);
  return body;
};
const dropLine = (pattern: string) => (script: string) => script.split("\n").filter((line) => !line.includes(pattern)).join("\n");
const swapLines = (a: number, b: number) => (script: string) => {
  const lines = script.split("\n");
  [lines[a], lines[b]] = [lines[b]!, lines[a]!];
  return lines.join("\n");
};

// 後始末: 試験で残した未確認の状態を、既定の確認（実プロセス）で解除してから、一時ディレクトリを戻して消す。
// 持ち越しを防ぐため、各試験の後に必ず既定の確認に戻す。
const lockedFakes: FakeStageContainer[] = [];
afterEach(async () => {
  const restore = overrideGroupProbeForTest(undefined);
  isStageCommandUnconfirmed();
  restore();
  for (const fake of lockedFakes.splice(0)) {
    for (const directory of fake.lockedDirectories) {
      await chmod(directory, 0o700).catch(() => undefined);
      await rm(directory, { recursive: true, force: true });
    }
  }
});

describe("形の検査（生成結果の受け付け）", () => {
  it.each(STAGE_SCENARIOS.map((scenario) => [scenario.name, scenario] as const))("%s の生成結果を受け付ける（2.6 の全 8 通り）", (_name, scenario) => {
    expect(isValidStageRules(generatedRules(scenario))).toBe(true);
  });

  it("API が JSON で送った形でも受け付ける", () => {
    expect(isValidStageRules(JSON.parse(JSON.stringify(generatedRules(exitScenario))))).toBe(true);
  });
});

describe("形の検査（形の違う行と値を拒否する）", () => {
  it.each<[string, unknown]>([
    ["表名が旧形式（vpngw_multihop）", withScript((s) => s.replaceAll("vpngw_stage", "vpngw_multihop_x"))],
    ["delete table の欠落", withScript(dropLine("delete table inet vpngw_stage"))],
    ["ヘッダの順序の入れ替え", withScript(swapLines(0, 1))],
    ["forward の policy が accept", withScript((s) => s.replace("policy drop", "policy accept"))],
    ["確立済みの戻りに related を追加", withScript((s) => s.replace("ct state established accept", "ct state established,related accept"))],
    ["MSS 調整の欠落", withScript(dropLine("maxseg size set rt mtu"))],
    ["accept の欠落", withScript(dropLine(" accept"))],
    ["masquerade の欠落", withScript(dropLine("masquerade"))],
    ["規則の順序の入れ替え", withScript(swapLines(5, 6))],
    ["eth1 からの通信に送信元の指定", withScript((s) => s.replace('iifname "eth0" ip saddr', 'iifname "eth1" ip saddr'))],
    ["MSS と accept で送信元の指定が不一致", withScript((s) => s.replace('iifname "eth0" ip saddr 10.213.0.17 oifname "wg0" tcp', 'iifname "eth0" oifname "wg0" tcp'))],
    ["accept 行だけ送信元の指定が別", withScript((s) => s.replace('ip saddr 10.213.0.17 oifname "wg0" accept', 'ip saddr 10.213.0.9 oifname "wg0" accept'))],
    ["accept 行だけトンネル名が別", withScript((s) => s.replace('oifname "wg0" accept', 'oifname "wg1" accept'))],
    ["masquerade のトンネルだけ別名", withScript((s) => s.replace('postrouting oifname "wg0"', 'postrouting oifname "wg9"'))],
    ["トンネル名に引用符と命令を注入", withScript((s) => s.replaceAll('"wg0"', '"x\\" accept; add rule x"'))],
    ["トンネル名が網の名前 eth0", withScript((s) => s.replaceAll("wg0", "eth0"))],
    ["トンネル名が - で始まる", withScript((s) => s.replaceAll("wg0", "-wg0"))],
    ["トンネル名に空白", withScript((s) => s.replaceAll("wg0", "wg 0"))],
    ["トンネル名が 16 文字", withScript((s) => s.replaceAll("wg0", "abcdefghijklmnop"))],
    ["nft の命令の注入（行の追加）", withScript((s) => `${s}flush ruleset\n`)],
    ["改行の後に空行", withScript((s) => s.replace("masquerade\n", "masquerade\n\n"))],
    ["末尾の改行なし", withScript((s) => s.slice(0, -1))],
    ["CR の混入", withScript((s) => s.replace("masquerade", "masquerade\r"))],
    ["空白の重複", withScript((s) => s.replace('oifname "wg0" masquerade', 'oifname "wg0"  masquerade'))],
    ["route が dev eth1", { ...exitBody(), routeCommands: ["ip route replace default via 10.213.0.18 dev eth1"] }],
    ["route に命令の連結", { ...exitBody(), routeCommands: ["ip route replace default via 10.213.0.18 dev eth0; id"] }],
    ["route が flush", { ...exitBody(), routeCommands: ["ip route flush table 200"] }],
    ["route にテーブル指定", { ...exitBody(), routeCommands: ["ip route replace default via 10.213.0.18 dev eth0 table 200"] }],
    ["route の先頭ゼロのアドレス", { ...exitBody(), routeCommands: ["ip route replace default via 10.213.0.018 dev eth0"] }],
    ["route の範囲外のアドレス", { ...exitBody(), routeCommands: ["ip route replace default via 10.213.0.256 dev eth0"] }],
    ["route の余分なオプション", { ...exitBody(), routeCommands: ["ip -force route replace default via 10.213.0.18 dev eth0"] }],
    ["route が 2 行", { ...exitBody(), routeCommands: ["ip route replace default via 10.213.0.18 dev eth0", "ip route replace default via 10.213.0.18 dev eth0"] }],
    ["出口に route がない", { ...exitBody(), routeCommands: [] }],
    ["先頭の中継に route がある", { ...generatedRules(STAGE_SCENARIOS[2]!), routeCommands: ["ip route replace default via 10.213.0.2 dev eth0"] }],
    ["kind と生成結果が不一致", { ...exitBody(), kind: "first-relay" }],
    ["kind が未知", { ...exitBody(), kind: "bogus" }],
    ["kind の欠落", (() => { const body = exitBody(); delete body.kind; return body; })()],
    ["旧形式の teardownCommands が残る", { ...exitBody(), teardownCommands: [] }],
    ["旧形式の ipCommands が残る", { ...exitBody(), ipCommands: [] }],
    ["routeCommands が文字列", { ...exitBody(), routeCommands: "ip route replace default via 10.213.0.18 dev eth0" }],
    ["routeCommands に数値", { ...exitBody(), routeCommands: [1] }],
    ["nftScript が配列", { ...exitBody(), nftScript: [] }],
    ["nftScript が欠落", (() => { const body = exitBody(); delete body.nftScript; return body; })()],
    ["nftScript が 64KB を超える", { ...exitBody(), nftScript: `${"x".repeat(64_001)}\n` }],
    ["本体が null", null],
    ["本体が配列", []],
    ["本体が文字列", "add table inet vpngw_stage"],
  ])("%s を拒否する", (_name, value) => {
    // 改変が効いていない（元の生成結果と同じ）まま拒否を確かめても意味がないので、先に差があることを確かめる。
    expect(JSON.stringify(value)).not.toBe(JSON.stringify(generatedRules(exitScenario)));
    expect(isValidStageRules(value)).toBe(false);
  });
});

describe("実状態との照合（変更せずに拒否する）", () => {
  // 段の実状態を読み、要求と照合する（適用はしない）。
  async function mismatchFor(body: unknown, fake: FakeStageContainer): Promise<string | undefined> {
    const parsed = parseStageRules(body);
    expect(parsed).toBeDefined();
    return findStateMismatch(parsed!, await readStageState(fake.run, () => true));
  }

  it("トンネル名が実在しないなら拒否する（存在しない名前）", async () => {
    const scenario = STAGE_SCENARIOS[6]!;
    const fake = new FakeStageContainer(scenario.container);
    expect(await mismatchFor(generatedRules({ ...scenario, input: { ...scenario.input, tunnelIface: "wg9" } }), fake)).toBe("tunnel_not_found");
  });

  it("通常のリンク（種類なし）をトンネルとして指定したら拒否する", async () => {
    const scenario = STAGE_SCENARIOS[6]!;
    const fake = new FakeStageContainer({ ...scenario.container, links: [{ name: "eth0" }, { name: "veth9" }] });
    expect(await mismatchFor(generatedRules({ ...scenario, input: { ...scenario.input, tunnelIface: "veth9" } }), fake)).toBe("tunnel_not_found");
  });

  it("経由先が eth0 の接続先の網の外なら拒否する", async () => {
    const scenario = STAGE_SCENARIOS[4]!;
    const fake = new FakeStageContainer(scenario.container);
    expect(await mismatchFor(generatedRules({ ...scenario, input: { ...scenario.input, previousStageAddress: "10.99.0.2" } }), fake)).toBe("route_via_not_connected");
  });

  it("経由先が自分の eth0 のアドレスなら拒否する", async () => {
    const scenario = STAGE_SCENARIOS[4]!;
    const fake = new FakeStageContainer(scenario.container);
    expect(await mismatchFor(generatedRules({ ...scenario, input: { ...scenario.input, previousStageAddress: "10.213.0.3" } }), fake)).toBe("route_via_is_self");
  });

  it("出口の送信元が eth0 の接続先の網の外なら拒否する", async () => {
    const scenario = STAGE_SCENARIOS[6]!;
    const fake = new FakeStageContainer(scenario.container);
    expect(await mismatchFor(generatedRules({ ...scenario, input: { ...scenario.input, hostSideAddress: "10.99.0.1" } }), fake)).toBe("source_not_connected");
  });

  it("出口の送信元が自分の eth0 のアドレスと同じなら拒否する", async () => {
    const scenario = STAGE_SCENARIOS[6]!;
    const fake = new FakeStageContainer(scenario.container);
    expect(await mismatchFor(generatedRules({ ...scenario, input: { ...scenario.input, hostSideAddress: "10.213.0.19" } }), fake)).toBe("source_not_connected");
  });

  it("受信側の eth1 が無いのに中継の規則を要求したら拒否する", async () => {
    const scenario = STAGE_SCENARIOS[4]!;
    const fake = new FakeStageContainer({ ...scenario.container, links: [{ name: "eth0" }, { name: "wg0", kind: "wireguard" }] });
    expect(await mismatchFor(generatedRules(scenario), fake)).toBe("inner_link_missing");
  });

  it("照合で拒否した要求は、段の表も経路も変えない（適用の前に止める）", async () => {
    const scenario = STAGE_SCENARIOS[4]!;
    const fake = new FakeStageContainer(scenario.container);
    const bad = generatedRules({ ...scenario, input: { ...scenario.input, previousStageAddress: "10.99.0.2" } });
    await expect(applyStageRules(bad, fake.run, () => true)).rejects.toBeInstanceOf(StageRulesRejectedError);
    expect(fake.events).toEqual([]);
    expect(fake.table()).toBeNull();
    expect(fake.route()).toEqual(scenario.container.route);
  });
});

describe("適用（順序・成功時の結果）", () => {
  it.each(STAGE_SCENARIOS.map((scenario) => [scenario.name, scenario] as const))("%s: 既定拒否 → 経路 → 許可規則の順で適用し、最後の表を生成結果と一致させる", async (_name, scenario) => {
    const fake = new FakeStageContainer(scenario.container);
    const request = generatedRules(scenario);
    await applyStageRules(request, fake.run, () => true);
    expect(fake.table()).toBe(request.nftScript);
    // 経路の行は「ip route replace default via <経由先> dev eth0」なので、経由先は 6 番目（添字 5）。
    const routeEvents = request.routeCommands.map((line) => `route:${line.split(" ")[5]}`);
    // 最初は既定拒否。許可規則の公開は最後だけ。経路の変更は、既定拒否の状態の中で行う。
    expect(fake.events[0]).toBe("nft:deny");
    expect(fake.events.at(-1)).toBe(isAllowScript(request.nftScript) ? "nft:publish" : "nft:deny");
    expect(fake.events.filter((event) => event.startsWith("route:"))).toEqual(routeEvents);
    expect(fake.events.some((event) => event.startsWith("VIOLATION"))).toBe(false);
  });

  it("非 root では sudo -n で nft と ip を実行する（root では直接実行する）", async () => {
    const scenario = STAGE_SCENARIOS[6]!;
    const fake = new FakeStageContainer(scenario.container);
    const calls: Array<{ binary: string; args: string[] }> = [];
    const recording = vi.fn(async (binary: string, args: string[]) => {
      calls.push({ binary, args });
      return fake.run(binary, args);
    });
    await applyStageRules(generatedRules(scenario), recording, () => false);
    expect(calls.filter((call) => call.binary === "sudo").every((call) => call.args[0] === "-n")).toBe(true);
    expect(calls.some((call) => call.binary === "sudo" && call.args[1] === "ip" && call.args.includes("replace"))).toBe(true);
    expect(calls.some((call) => call.binary === "sudo" && call.args[1] === "nft" && call.args[2] === "-f")).toBe(true);
    expect(fake.table()).toBe(generatedRules(scenario).nftScript);
  });

  it("形の違う要求は何も実行せずに拒否する", async () => {
    const run = vi.fn(async () => "");
    await expect(applyStageRules({ ...generatedRules(exitScenario), routeCommands: ["ip route flush table 200"] }, run, () => true)).rejects.toThrow("invalid_stage_rules");
    expect(run).not.toHaveBeenCalled();
  });
});

describe("適用の失敗と遮断", () => {
  function deny(script: string | undefined): boolean {
    return script !== undefined && !isAllowScript(script);
  }

  it("許可規則の公開が失敗したら、既定拒否を確かめて blocked: true を返す（元の失敗は保持する）", async () => {
    const scenario = STAGE_SCENARIOS[6]!;
    const fake = new FakeStageContainer(scenario.container);
    fake.fail = (operation, script) => operation === "nft-apply" && !deny(script);
    const error = await applyStageRules(generatedRules(scenario), fake.run, () => true).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(StageRulesApplyError);
    expect((error as StageRulesApplyError).blocked).toBe(true);
    expect(((error as StageRulesApplyError).original as Error).message).toBe("injected nft failure");
    expect(isAllowScript(fake.table() ?? "")).toBe(false);
    expect(fake.table()).not.toBeNull();
  });

  it("経路の変更が失敗したら、既定拒否の表を残して blocked: true を返す", async () => {
    const scenario = STAGE_SCENARIOS[4]!;
    const fake = new FakeStageContainer(scenario.container);
    fake.fail = (operation) => operation === "route-replace";
    const error = (await applyStageRules(generatedRules(scenario), fake.run, () => true).catch((e: unknown) => e)) as StageRulesApplyError;
    expect(error.blocked).toBe(true);
    expect(isAllowScript(fake.table() ?? "")).toBe(false);
    expect(fake.events).toEqual(["nft:deny", "route:failed", "nft:deny"]);
  });

  it("既定拒否の最初の適用が失敗しても、再確認で遮断を確かめられれば blocked: true", async () => {
    const scenario = STAGE_SCENARIOS[4]!;
    const fake = new FakeStageContainer(scenario.container);
    let denyCalls = 0;
    fake.fail = (operation, script) => operation === "nft-apply" && deny(script) && ++denyCalls === 1;
    const error = (await applyStageRules(generatedRules(scenario), fake.run, () => true).catch((e: unknown) => e)) as StageRulesApplyError;
    expect(error.blocked).toBe(true);
    expect(fake.table()).not.toBeNull();
  });

  it("経路の変更と、その後の既定拒否の再確認がともに失敗したら blocked: false（元の失敗は保持する）", async () => {
    const scenario = STAGE_SCENARIOS[4]!;
    const fake = new FakeStageContainer(scenario.container);
    let denyCalls = 0;
    fake.fail = (operation, script) => operation === "route-replace" || (operation === "nft-apply" && deny(script) && ++denyCalls >= 2);
    const error = (await applyStageRules(generatedRules(scenario), fake.run, () => true).catch((e: unknown) => e)) as StageRulesApplyError;
    expect(error).toBeInstanceOf(StageRulesApplyError);
    expect(error.blocked).toBe(false);
    expect(((error.original as Error).message)).toBe("injected route failure");
  });

  it("実状態を読めず、遮断も確認できなければ blocked: false", async () => {
    const scenario = STAGE_SCENARIOS[4]!;
    const fake = new FakeStageContainer(scenario.container);
    fake.fail = (operation) => operation === "nft-list";
    const error = (await applyStageRules(generatedRules(scenario), fake.run, () => true).catch((e: unknown) => e)) as StageRulesApplyError;
    expect(error).toBeInstanceOf(StageRulesApplyError);
    expect(error.blocked).toBe(false);
  });

  it("後始末（一時ファイルの削除）が失敗しても、元の失敗を上書きしない", async () => {
    const scenario = STAGE_SCENARIOS[6]!;
    const fake = new FakeStageContainer(scenario.container);
    fake.lockDirectoryOnNft = true;
    lockedFakes.push(fake);
    fake.fail = (operation, script) => operation === "nft-apply" && !deny(script);
    const error = (await applyStageRules(generatedRules(scenario), fake.run, () => true).catch((e: unknown) => e)) as StageRulesApplyError;
    expect(error).toBeInstanceOf(StageRulesApplyError);
    expect(((error.original as Error).message)).toBe("injected nft failure");
    expect(fake.lockedDirectories.length).toBeGreaterThan(0);
  });
});

describe("同じ段への適用の直列化", () => {
  it("同時に来た 2 つの適用は、外部コマンドが重ならずに順に行われる", async () => {
    const scenario = STAGE_SCENARIOS[6]!;
    const fake = new FakeStageContainer(scenario.container);
    fake.delayMs = 10;
    const request = generatedRules(scenario);
    const results = await Promise.allSettled([applyStageRules(request, fake.run, () => true), applyStageRules(request, fake.run, () => true)]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "fulfilled"]);
    // 直列化していなければ、2 つの適用の外部コマンドが同時に走り、最大同時数が 2 になる。
    expect(fake.maxActive).toBe(1);
    expect(fake.table()).toBe(request.nftScript);
    // 各適用は既定拒否で始まり、許可規則の公開で終わる（途中で別の適用が割り込まない）。
    expect(fake.events).toEqual(["nft:deny", ...generatedRules(scenario).routeCommands.map(() => "route:10.213.0.18"), "nft:publish", "nft:deny", ...generatedRules(scenario).routeCommands.map(() => "route:10.213.0.18"), "nft:publish"]);
  });
});

describe("許可規則の公開の期限切れ（配下の終了の確認と遮断）", () => {
  const scenario = STAGE_SCENARIOS[6]!;
  const processAlive = (pid: number): boolean => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("公開が期限切れになっても、配下（sudo の下の sleep）の終了を確認してから遮断を再適用し、blocked: true を返す", async () => {
    const fake = new FakeStageContainer(scenario.container);
    fake.hangPublish = { timeoutMs: 500 };
    const error = (await applyStageRules(generatedRules(scenario), fake.run, () => true).catch((e: unknown) => e)) as StageRulesApplyError;
    expect(error).toBeInstanceOf(StageRulesApplyError);
    expect(error.blocked).toBe(true);
    expect(fake.hungPids).toHaveLength(1);
    // 配下は、遮断の再適用が行われた時点で終わっている（回帰: SIGKILL だけでは残っていた）。
    expect(processAlive(fake.hungPids[0]!)).toBe(false);
    const timeoutAt = fake.events.indexOf("nft:publish:timeout");
    expect(fake.events.slice(timeoutAt + 1)).toEqual(["deny-check:gone", "nft:deny"]);
    expect(isAllowScript(fake.table() ?? "")).toBe(false);
  });

  it("配下の終了を確認できなければ blocked: false。遮断の再適用はせず、確認が取れるまで以後の適用を拒否する（確認後は処理できる）", async () => {
    const fake = new FakeStageContainer(scenario.container);
    fake.hangPublish = { timeoutMs: 500 };
    const restore = overrideGroupProbeForTest(() => true);
    try {
      const error = (await applyStageRules(generatedRules(scenario), fake.run, () => true).catch((e: unknown) => e)) as StageRulesApplyError;
      expect(error).toBeInstanceOf(StageRulesApplyError);
      expect(error.blocked).toBe(false);
      expect(error.original).toBeInstanceOf(StageCommandUnconfirmedError);
      // 確認できなかった後は、遮断の再適用（nft:deny）をしていない。
      expect(fake.events.slice(fake.events.indexOf("nft:publish:unconfirmed") + 1)).toEqual([]);

      const eventsBefore = fake.events.length;
      const rejected = (await applyStageRules(generatedRules(scenario), fake.run, () => true).catch((e: unknown) => e)) as StageRulesRejectedError;
      expect(rejected).toBeInstanceOf(StageRulesRejectedError);
      expect(rejected.reason).toBe("command_unconfirmed");
      expect(fake.events.length).toBe(eventsBefore);
    } finally {
      restore();
    }
    // 確認が取れた後は、次の要求を処理できる。
    fake.hangPublish = null;
    await applyStageRules(generatedRules(scenario), fake.run, () => true);
    expect(fake.table()).toBe(generatedRules(scenario).nftScript);
  });
});

describe("未確認のコマンドが残るときの適用（遮断の再適用をせず、公開もしない）", () => {
  const scenario = STAGE_SCENARIOS[6]!;

  it("公開コマンドが異常終了し、配下のグループが残るとき、blocked: false で遮断を再適用しない", async () => {
    const fake = new FakeStageContainer(scenario.container);
    fake.hangPublish = { timeoutMs: 5000 };
    fake.publishScript = "sleep 30 >/dev/null 2>&1 & exit 3";
    // 配下の消滅を確認できない状態を、適用の全体で保つ（確認できなかった後の挙動を見るため）。
    const restore = overrideGroupProbeForTest(() => true);
    try {
      const error = (await applyStageRules(generatedRules(scenario), fake.run, () => true).catch((e: unknown) => e)) as StageRulesApplyError;
      expect(error).toBeInstanceOf(StageRulesApplyError);
      expect(error.blocked).toBe(false);
      expect(error.original).toBeInstanceOf(StageCommandUnconfirmedError);
      // 公開の失敗の後に、遮断の再適用（nft:deny）も、再確認も行われない。
      expect(fake.events.slice(fake.events.indexOf("nft:publish:unconfirmed") + 1)).toEqual([]);
    } finally {
      restore();
    }
    // 実際の確認に戻すと、残ったグループは消えているので未確認は解除される（後の試験に持ち越さない）。
    expect(isStageCommandUnconfirmed()).toBe(false);
  });

  it("適用の途中で並行する別の外部コマンドが未確認を作ったとき、許可規則は公開されず、blocked: false になる", async () => {
    const fake = new FakeStageContainer(scenario.container);
    // 経路の変更の直前に、別の外部コマンド（並行する status などを想定）が配下を残して未確認を作る。
    fake.beforeRoute = async () => {
      await runStageCommand("sh", ["-c", "sleep 30 >/dev/null 2>&1 & exit 0"], 5000, { graceMs: 100 }).catch(() => undefined);
    };
    const restore = overrideGroupProbeForTest(() => true);
    try {
      const error = (await applyStageRules(generatedRules(scenario), fake.run, () => true).catch((e: unknown) => e)) as StageRulesApplyError;
      expect(error).toBeInstanceOf(StageRulesApplyError);
      expect(error.blocked).toBe(false);
      expect(error.original).toBeInstanceOf(StageRulesRejectedError);
      expect((error.original as StageRulesRejectedError).reason).toBe("command_unconfirmed");
      // 許可規則は公開されていない。表は既定拒否のままである。
      expect(fake.events).not.toContain("nft:publish");
      expect(isAllowScript(fake.table() ?? "")).toBe(false);
    } finally {
      restore();
    }
  });
});

describe("未確認が待機の最中に作られる順序（書き込み・表の読み取り・遮断の再適用）", () => {
  const scenario = STAGE_SCENARIOS[6]!;
  // 別の外部コマンドを、配下を残す形で走らせ、未確認を作る（確認できない状態のまま、適用の全体を通す）。
  const createUnconfirmed = () =>
    runStageCommand("sh", ["-c", "sleep 30 >/dev/null 2>&1 & exit 0"], 5000, { graceMs: 100 }).catch(() => undefined);

  it("許可規則の書き込みの待機の最中に未確認が作られたら、公開されず、blocked: false になる", async () => {
    const fake = new FakeStageContainer(scenario.container);
    const restore = overrideGroupProbeForTest(() => true);
    try {
      // 書き込みが終わった直後（起動の確認の前）に、許可規則のスクリプトの書き込みで割り込む。
      const hooks = { afterPrepare: async (script: string) => { if (isAllowScript(script)) await createUnconfirmed(); } };
      const error = (await applyStageRules(generatedRules(scenario), fake.run, () => true, hooks).catch((e: unknown) => e)) as StageRulesApplyError;
      expect(error).toBeInstanceOf(StageRulesApplyError);
      expect(error.blocked).toBe(false);
      expect((error.original as StageRulesRejectedError).reason).toBe("command_unconfirmed");
      expect(fake.events).not.toContain("nft:publish");
      expect(isAllowScript(fake.table() ?? "")).toBe(false);
    } finally {
      restore();
    }
    expect(isStageCommandUnconfirmed()).toBe(false);
  });

  it("表の読み取り（nft list）の最中に未確認が作られたら、blocked: false になる（blocked: true を返さない）", async () => {
    const fake = new FakeStageContainer(scenario.container);
    // 公開を失敗させ、遮断の確認に入る。確認では表を読むので、その読み取りの最中に未確認を作る。
    fake.fail = (operation, script) => operation === "nft-apply" && isAllowScript(script ?? "");
    fake.beforeList = createUnconfirmed;
    const restore = overrideGroupProbeForTest(() => true);
    try {
      const error = (await applyStageRules(generatedRules(scenario), fake.run, () => true).catch((e: unknown) => e)) as StageRulesApplyError;
      expect(error).toBeInstanceOf(StageRulesApplyError);
      expect(error.blocked).toBe(false);
      expect(error.original).toBeInstanceOf(Error);
    } finally {
      restore();
    }
    expect(isStageCommandUnconfirmed()).toBe(false);
  });

  it("遮断の再適用の書き込みの待機の最中に未確認が作られたら、再適用せず blocked: false になる", async () => {
    const fake = new FakeStageContainer(scenario.container);
    fake.fail = (operation, script) => operation === "nft-apply" && isAllowScript(script ?? "");
    const restore = overrideGroupProbeForTest(() => true);
    try {
      // 1 回目の既定拒否（適用の前）は通す。遮断の確認の既定拒否の書き込みで割り込む。
      let denyWrites = 0;
      const hooks = {
        afterPrepare: async (script: string) => {
          if (isAllowScript(script)) return;
          denyWrites++;
          if (denyWrites === 2) await createUnconfirmed();
        },
      };
      const error = (await applyStageRules(generatedRules(scenario), fake.run, () => true, hooks).catch((e: unknown) => e)) as StageRulesApplyError;
      expect(error).toBeInstanceOf(StageRulesApplyError);
      expect(error.blocked).toBe(false);
      // 再適用は起動されていない（確認の既定拒否は、起動の確認で止まる）。
      expect(fake.events.filter((event) => event === "nft:deny")).toHaveLength(1);
    } finally {
      restore();
    }
    expect(isStageCommandUnconfirmed()).toBe(false);
  });
});

describe("失敗時の既定拒否の型", () => {
  it("StageRulesApplyError は失敗の原因と遮断の結果を型で持つ", () => {
    const error = new StageRulesApplyError(true, new Error("boom"));
    expect(error.blocked).toBe(true);
    expect(error.message).toContain("boom");
  });
});
