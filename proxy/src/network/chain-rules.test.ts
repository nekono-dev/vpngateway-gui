// 責務: 段コンテナの経路と nftables 規則、ホストの経路表の内容を、位置と通信の扱いの組ごとに期待値と照合する。

import { describe, expect, it } from "vitest";
import { BYPASS_RULE_PRIORITY } from "./policy-routing.js";
import { BYPASS_ROUTE_TABLE } from "./ruleset.js";
import { buildHostRules, buildStageRules, HOST_EXIT_TABLE, type HostRulesInput, type StageRulesInput } from "./chain-rules.js";

// 段コンテナの表の固定部分（削除と作成を 1 回の適用で行う）。
const TABLE_HEAD = [
  "add table inet vpngw_stage",
  "delete table inet vpngw_stage",
  "add table inet vpngw_stage",
  "add chain inet vpngw_stage forward { type filter hook forward priority 0 ; policy drop ; }",
  "add chain inet vpngw_stage postrouting { type nat hook postrouting priority 100 ; }",
];

// トンネルへ出る通信の中継行。送信元の絞り込み（出口だけ）、MSS 調整、許可、戻り（確立済みのみ）、NAT の順。
function tunnelLines(ingress: string, tunnel: string, source?: string): string[] {
  const from = `iifname "${ingress}" ${source === undefined ? "" : `ip saddr ${source} `}oifname "${tunnel}"`;
  return [
    `add rule inet vpngw_stage forward ${from} tcp flags syn tcp option maxseg size set rt mtu`,
    `add rule inet vpngw_stage forward ${from} accept`,
    `add rule inet vpngw_stage forward iifname "${tunnel}" oifname "${ingress}" ct state established accept`,
    `add rule inet vpngw_stage postrouting oifname "${tunnel}" masquerade`,
  ];
}

function script(lines: readonly string[]): string {
  return `${lines.join("\n")}\n`;
}

const EXIT_HOST_SIDE = "10.213.0.17";
const EXIT_PREVIOUS = "10.213.0.18";
const MIDDLE_PREVIOUS = "10.213.0.2";

const cases: Array<{ name: string; input: StageRulesInput; kind: string; routes: string[]; rules: string[] }> = [
  {
    name: "段数 1 の出口",
    input: { position: 1, stageCount: 1, tunnelIface: "tun0", previousStageAddress: null, hostSideAddress: "10.212.0.1" },
    kind: "single-exit",
    routes: [],
    rules: tunnelLines("eth0", "tun0", "10.212.0.1"),
  },
  {
    name: "段 1（段数 3）",
    input: { position: 1, stageCount: 3, tunnelIface: "tun0", previousStageAddress: null, hostSideAddress: null },
    kind: "first-relay",
    routes: [],
    rules: tunnelLines("eth1", "tun0"),
  },
  {
    name: "中段（段数 3 の段 2）",
    input: { position: 2, stageCount: 3, tunnelIface: "tun0", previousStageAddress: MIDDLE_PREVIOUS, hostSideAddress: null },
    kind: "middle-relay",
    routes: [`ip route replace default via ${MIDDLE_PREVIOUS} dev eth0`],
    rules: tunnelLines("eth1", "tun0"),
  },
  {
    name: "出口（段数 3 の段 3）",
    input: { position: 3, stageCount: 3, tunnelIface: "tun0", previousStageAddress: EXIT_PREVIOUS, hostSideAddress: EXIT_HOST_SIDE },
    kind: "exit",
    routes: [`ip route replace default via ${EXIT_PREVIOUS} dev eth0`],
    rules: tunnelLines("eth0", "tun0", EXIT_HOST_SIDE),
  },
];

// トンネルがないときは、既定の経路だけを置き、転送の許可は一つも置かない。
const noTunnelCases = cases.map((item) => ({ ...item, name: `${item.name}・トンネルなし`, input: { ...item.input, tunnelIface: null }, rules: [] as string[] }));

describe("段コンテナの規則（位置 × 通信の扱いの組ごとの完全一致）", () => {
  it.each([...cases, ...noTunnelCases])("$name の生成結果が期待値と一致する", ({ input, kind, routes, rules }) => {
    const result = buildStageRules(input);
    expect(result.kind).toBe(kind);
    expect(result.routeCommands).toEqual(routes);
    expect(result.nftScript).toBe(script([...TABLE_HEAD, ...rules]));
  });
});

describe("段コンテナの規則の不変条件", () => {
  const grid: StageRulesInput[] = [];
  for (let count = 1; count <= 4; count += 1) {
    for (let position = 1; position <= count; position += 1) {
      const isExit = position === count;
      grid.push({
        position,
        stageCount: count,
        tunnelIface: "tun0",
        previousStageAddress: position === 1 ? null : "10.213.0.2",
        hostSideAddress: isExit ? "10.213.0.1" : null,
      });
    }
  }

  it("転送の既定は拒否（forward チェーンの policy が drop）", () => {
    for (const input of grid) {
      for (const tunnelIface of ["tun0", null]) {
        const result = buildStageRules({ ...input, tunnelIface });
        const forwardLine = result.nftScript.split("\n").find((line) => line.includes("hook forward"));
        expect(forwardLine).toContain("policy drop");
      }
    }
  });

  it("許可（accept）は、必ずトンネル側の入出力インターフェースを含む", () => {
    for (const input of grid) {
      const acceptLines = buildStageRules(input).nftScript.split("\n").filter((line) => / accept$/.test(line));
      expect(acceptLines.length).toBeGreaterThan(0);
      for (const line of acceptLines) {
        expect(line).toMatch(new RegExp(`(iifname|oifname) "${input.tunnelIface}"`));
      }
    }
  });

  it("戻りの許可は確立済みの通信だけ（related を含めない）", () => {
    for (const input of grid) {
      expect(buildStageRules(input).nftScript).not.toContain("related");
    }
  });

  it("トンネルがないとき、許可・NAT・MSS 調整を一つも含まない", () => {
    for (const input of grid) {
      const text = buildStageRules({ ...input, tunnelIface: null }).nftScript;
      expect(text).not.toContain("accept");
      expect(text).not.toContain("masquerade");
      expect(text).not.toContain("maxseg");
    }
  });

  it("経路の置き換えは外側の網（eth0）の default 経路だけを対象にする", () => {
    for (const input of grid) {
      for (const command of buildStageRules(input).routeCommands) {
        expect(command).toMatch(/^ip route replace default via \d+\.\d+\.\d+\.\d+ dev eth0$/);
      }
    }
  });
});

describe("段コンテナの規則の入力検査", () => {
  const valid: StageRulesInput = { position: 2, stageCount: 3, tunnelIface: "tun0", previousStageAddress: MIDDLE_PREVIOUS, hostSideAddress: null };

  it.each([
    ["トンネル名に規則の断片", 'tun0" accept; add rule'],
    ["トンネル名が空", ""],
    ["先頭がハイフン", "-tun0"],
    ["先頭がドット", ".tun0"],
    ["先頭がアンダースコア", "_tun0"],
    ["16 文字", "abcdefghijklmnop"],
    ["空白を含む", "tun 0"],
    ["改行を含む", "tun0\n"],
    ["外側の網 eth0 と同じ名前", "eth0"],
    ["内側の網 eth1 と同じ名前", "eth1"],
  ])("トンネル名の不正（%s）は例外で拒否する", (_label, tunnelIface) => {
    expect(() => buildStageRules({ ...valid, tunnelIface })).toThrow();
  });

  it.each([
    ["文字列の配列（暗黙変換で通るもの）", ["tun0"]],
    ["文字列の配列で網の名前", ["eth0"]],
    ["数値", 5],
    ["オブジェクト", { toString: () => "tun0" }],
  ])("トンネル名の型の不正（%s）は例外で拒否する", (_label, tunnelIface) => {
    expect(() => buildStageRules({ ...valid, tunnelIface: tunnelIface as unknown as string })).toThrow();
  });

  it.each([
    ["先頭ゼロ", "010.213.0.2"],
    ["オクテットが 256", "10.213.0.256"],
    ["オクテットが不足", "10.213.0"],
    ["CIDR 表記", "10.213.0.2/28"],
    ["前後の空白", " 10.213.0.2"],
    ["改行の注入", "10.213.0.2\n; flush"],
    ["未指定アドレス", "0.0.0.0"],
    ["ブロードキャスト", "255.255.255.255"],
    ["文字列の配列", ["10.213.0.2"]],
  ])("段の前の段のアドレスの不正（%s）は拒否する", (_label, address) => {
    expect(() => buildStageRules({ ...valid, previousStageAddress: address as unknown as string })).toThrow();
  });

  it.each([
    ["位置が 0", { position: 0 }],
    ["位置が段数を超える", { position: 4 }],
    ["位置が小数", { position: 1.5 }],
    ["位置が文字列", { position: "2" }],
    ["段数が 0", { stageCount: 0, position: 0 }],
    ["段数が 10 桁", { stageCount: 1000000000, position: 2 }],
    ["位置が NaN", { position: Number.NaN }],
  ])("位置と段数の不正（%s）は拒否する", (_label, patch) => {
    expect(() => buildStageRules({ ...valid, ...patch } as StageRulesInput)).toThrow();
  });

  it("段 2 以上で前の段のアドレスがないと拒否し、段 1 で与えると拒否する", () => {
    expect(() => buildStageRules({ ...valid, previousStageAddress: null })).toThrow();
    expect(() => buildStageRules({ ...valid, position: 1, previousStageAddress: MIDDLE_PREVIOUS })).toThrow();
  });

  it("出口だけ送信元のホスト側アドレスを要求し、出口以外では拒否する", () => {
    expect(() => buildStageRules({ ...valid, position: 3, stageCount: 3, hostSideAddress: null, previousStageAddress: EXIT_PREVIOUS })).toThrow();
    expect(() => buildStageRules({ ...valid, hostSideAddress: EXIT_HOST_SIDE })).toThrow();
  });

  it("不正な入力では部分的な出力を返さない（例外のみ）", () => {
    expect(() => buildStageRules({ ...valid, tunnelIface: "tun0", previousStageAddress: "bad" })).toThrow();
  });
});

const hostValid: HostRulesInput = {
  lanIface: "lan0",
  exitBridgeIface: "exit0",
  exitAddress: "10.70.0.2",
  hostSideAddress: "10.70.0.1",
  lanSubnet: "10.70.0.0/24",
};

describe("ホストの経路表の内容", () => {
  it("LAN と DNS 中継を出口の表へ送り、予備に到達不可を置く（完全一致）", () => {
    expect(buildHostRules(hostValid).ipCommands).toEqual([
      "ip route replace default via 10.70.0.2 dev exit0 table 200",
      "ip route replace unreachable default metric 1000 table 200",
      "ip rule add iif lan0 lookup main suppress_prefixlength 0 priority 200",
      "ip rule add iif lan0 lookup 200 priority 201",
      "ip rule add from 10.70.0.1 to 10.70.0.0/24 lookup main suppress_prefixlength 0 priority 202",
      "ip rule add from 10.70.0.1 lookup 200 priority 203",
    ]);
  });

  it("既存の除外ドメイン用の表・優先度と衝突せず、後ろの優先度に置く", () => {
    expect(HOST_EXIT_TABLE).not.toBe(BYPASS_ROUTE_TABLE);
    for (const command of buildHostRules(hostValid).ipCommands.filter((line) => line.startsWith("ip rule"))) {
      const priority = Number(/priority (\d+)$/.exec(command)?.[1]);
      expect(priority).toBeGreaterThan(BYPASS_RULE_PRIORITY);
      expect(command).not.toMatch(/lookup (100)\b/);
    }
  });

  it("main 表の既定経路を変えず、経路の変更はすべて出口の表に限る", () => {
    for (const command of buildHostRules(hostValid).ipCommands.filter((line) => line.startsWith("ip route"))) {
      expect(command).toMatch(new RegExp(`table ${HOST_EXIT_TABLE}$`));
    }
  });

  it("DNS 中継の main 表の参照は LAN 宛てに限り、既定経路を除外する", () => {
    const mainLookups = buildHostRules(hostValid).ipCommands.filter((line) => /from 10\.70\.0\.1 .*lookup main/.test(line));
    expect(mainLookups).toHaveLength(1);
    for (const command of mainLookups) {
      expect(command).toContain("to 10.70.0.0/24");
      expect(command).toContain("suppress_prefixlength 0");
    }
  });

  it("LAN 宛てで main 表が既定経路しか返さないときも出口の表へ進む（main は既定以外だけを使い、出口の表は後の優先度）", () => {
    const commands = buildHostRules(hostValid).ipCommands;
    const priorityOf = (line: string): number => Number(/priority (\d+)$/.exec(line)?.[1]);
    const dnsMain = commands.find((line) => line.includes("from 10.70.0.1 to 10.70.0.0/24 lookup main"));
    const dnsExit = commands.find((line) => line.startsWith("ip rule add from 10.70.0.1 lookup "));
    expect(dnsMain).toBeDefined();
    expect(dnsExit).toBeDefined();
    expect(dnsMain).toContain("suppress_prefixlength 0");
    expect(priorityOf(dnsMain ?? "")).toBeLessThan(priorityOf(dnsExit ?? ""));
  });

  it("main 表を引くすべての規則は suppress_prefixlength 0 を付ける（既定経路を出口の表より先に使わない）", () => {
    for (const command of buildHostRules(hostValid).ipCommands.filter((line) => /lookup main/.test(line))) {
      expect(command).toContain("suppress_prefixlength 0");
    }
  });

  it.each([
    ["LAN 名に規則の断片", { lanIface: "lan0; flush" }],
    ["LAN 名が配列", { lanIface: ["lan0"] }],
    ["出口の橋名が空", { exitBridgeIface: "" }],
    ["出口のアドレスが不正", { exitAddress: "10.70.0.256" }],
    ["出口のアドレスが配列", { exitAddress: ["10.70.0.2"] }],
    ["ホスト側アドレスが CIDR", { hostSideAddress: "10.70.0.1/24" }],
    ["出口とホスト側が同じ", { exitAddress: "10.70.0.1" }],
    ["LAN サブネットが CIDR でない", { lanSubnet: "10.70.0.0" }],
    ["LAN サブネットが /0", { lanSubnet: "0.0.0.0/0" }],
    ["LAN サブネットの長さが範囲外", { lanSubnet: "10.70.0.0/33" }],
    ["LAN サブネットの長さが先頭ゼロ", { lanSubnet: "10.70.0.0/024" }],
    ["LAN サブネットが配列", { lanSubnet: ["10.70.0.0/24"] }],
  ])("入力の不正（%s）は例外で拒否する", (_label, patch) => {
    expect(() => buildHostRules({ ...hostValid, ...patch } as HostRulesInput)).toThrow();
  });
});
