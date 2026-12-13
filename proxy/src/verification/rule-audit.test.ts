// 責務: 構成の照合（rule-audit.ts）の単体テスト。実機のnftの出力形式（nft-listing.test.tsの抜粋）を用いる。

import { describe, expect, it } from "vitest";
import { parseTableListing } from "./nft-listing.js";
import { SAMPLE_LISTING } from "./test-fixtures.js";
import { auditDnsRedirectRules, auditGatewayRules, auditKillSwitchRules, hasBypassMarkRule } from "./rule-audit.js";
import { buildGatewayRuleset, GATEWAY_TABLE_NAME } from "../network/ruleset.js";

const chains = parseTableListing(SAMPLE_LISTING);

// 生成したnftスクリプトを、nftの一覧（チェーンごとのルール行）と同じ形に直す。監査が生成結果を照合できるようにするため。
function chainsFromScript(script: string): Map<string, string[]> {
  const result = new Map<string, string[]>();
  for (const line of script.trimEnd().split("\n")) {
    const chain = new RegExp(`^add chain inet ${GATEWAY_TABLE_NAME} (\\S+) `).exec(line);
    if (chain !== null) {
      result.set(chain[1], []);
      continue;
    }
    const rule = new RegExp(`^add rule inet ${GATEWAY_TABLE_NAME} (\\S+) (.*)$`).exec(line);
    if (rule !== null) result.get(rule[1])?.push(rule[2]);
  }
  return result;
}

// 1 つのチェーンの規則を、関数で書き換えた一覧を作る（元の一覧は変えない）。
function editChain(source: Map<string, string[]>, chain: string, edit: (rules: string[]) => string[]): Map<string, string[]> {
  return new Map([...source].map(([name, rules]) => [name, name === chain ? edit([...rules]) : rules]));
}

const exitBase = { lanIface: "eth0", wanIface: "eth0", vpnIface: undefined, killSwitch: true, ipForwardEnabled: true } as const;
const exitOpenChains = chainsFromScript(buildGatewayRuleset({ lanIface: "eth0", wanIface: "eth0", vpnIface: undefined, killSwitch: true, exitBridge: { mode: "open", bridgeIface: "exit0" } }));
const exitBlockedChains = chainsFromScript(buildGatewayRuleset({ lanIface: "eth0", wanIface: "eth0", vpnIface: undefined, killSwitch: true, exitBridge: { mode: "blocked", bridgeIface: "exit0" } }));
const exitOffChains = chainsFromScript(buildGatewayRuleset({ lanIface: "eth0", wanIface: "eth0", vpnIface: undefined, killSwitch: true, exitBridge: { mode: "off", bridgeIface: "exit0" } }));
const openInput = { ...exitBase, exitBridge: { mode: "open", bridgeIface: "exit0" } } as const;
const blockedInput = { ...exitBase, exitBridge: { mode: "blocked", bridgeIface: "exit0" } } as const;
const connected = { lanIface: "eth0", wanIface: "eth0", vpnIface: "tun0", killSwitch: true, ipForwardEnabled: true };

function without(line: string): Map<string, string[]> {
  return new Map([...chains].map(([name, rules]) => [name, rules.filter((rule) => !rule.includes(line))]));
}

describe("auditGatewayRules", () => {
  it("VPN接続中: トンネルへのNAT・転送許可・末尾のdrop・IPフォワーディングがあれば合格", () => {
    expect(auditGatewayRules(chains, connected).status).toBe("pass");
  });

  it("トンネルへの転送許可が無い、IPフォワーディングが無効なら不合格で、欠けているものを示す", () => {
    const outcome = auditGatewayRules(without('iifname "eth0" oifname "tun0" accept'), { ...connected, ipForwardEnabled: false });
    expect(outcome.status).toBe("fail");
    expect(outcome.observed).toContain("LANからVPNトンネル（tun0）への転送許可が無い");
    expect(outcome.observed).toContain("IPフォワーディングが無効");
    expect(outcome.hint).toContain("net.ipv4.ip_forward=1");
  });

  it("テーブルが無い、LAN側インターフェースが未設定なら不合格", () => {
    expect(auditGatewayRules(undefined, connected).status).toBe("fail");
    expect(auditGatewayRules(chains, { ...connected, lanIface: undefined }).observed).toBe("LAN側インターフェースが未設定");
  });

  it("VPN未接続: 末尾のdropがあれば合格（遮断中である旨を示す）", () => {
    const outcome = auditGatewayRules(chains, { ...connected, vpnIface: undefined });
    expect(outcome.status).toBe("pass");
    expect(outcome.observed).toContain("遮断中");
  });
});

describe("auditKillSwitchRules", () => {
  it("末尾のdropがあり、LANから実回線へ抜ける許可が無ければ合格", () => {
    expect(auditKillSwitchRules(chains, connected).status).toBe("pass");
  });

  it("末尾のdropが無ければ不合格", () => {
    expect(auditKillSwitchRules(without('iifname "eth0" drop'), connected).status).toBe("fail");
  });

  it("LANから実回線へ直接抜ける許可（フェイルオープン）があれば不合格", () => {
    const failOpen = new Map(chains);
    const forward = [...(chains.get("forward") ?? [])];
    forward.splice(forward.length - 1, 0, 'iifname "eth0" oifname "eth0" accept');
    failOpen.set("forward", forward);
    const outcome = auditKillSwitchRules(failOpen, connected);
    expect(outcome.status).toBe("fail");
    expect(outcome.observed).toContain("実回線へ直接抜ける許可がある");
  });
});

describe("auditDnsRedirectRules", () => {
  const input = {
    lanIface: "eth0",
    relayActive: true,
    redirect: { listenAddress: "192.168.3.240", port: 53, excludedCidrs: ["192.168.3.5/32"] },
  };

  it("誘導・記録・除外（nftが/32を省略した表記）を満たせば合格", () => {
    const outcome = auditDnsRedirectRules(chains, input);
    expect(outcome.status).toBe("pass");
    expect(outcome.observed).toBe("53番宛を 192.168.3.240:53 へ誘導（除外 1 件）");
  });

  it("除外が設定と異なる、誘導のルールが無い場合は不合格", () => {
    expect(auditDnsRedirectRules(chains, { ...input, redirect: { ...input.redirect, excludedCidrs: ["10.0.0.0/8"] } }).status).toBe("fail");
    expect(auditDnsRedirectRules(without("dnat ip to"), input).status).toBe("fail");
  });

  it("中継が待受していない、リダイレクトが構成されていない場合は不合格で理由を示す", () => {
    expect(auditDnsRedirectRules(chains, { ...input, relayActive: false }).observed).toContain("待受していない");
    expect(auditDnsRedirectRules(chains, { ...input, redirect: undefined }).observed).toBe("リダイレクトが構成されていない");
  });
});

describe("hasBypassMarkRule", () => {
  it("LAN発の迂回対象宛に印を付けるルールの有無", () => {
    expect(hasBypassMarkRule(chains, "eth0")).toBe(true);
    expect(hasBypassMarkRule(chains, "eth1")).toBe(false);
    expect(hasBypassMarkRule(undefined, "eth0")).toBe(false);
  });
});

describe("監査: 出口が仮想ネットワーク（bridge）の場合（通す・遮断・設定に従う）", () => {
  it("3 通りの生成結果は、同じ入力の監査で合格する（設定に従うは Kill Switch の設定どおり）", () => {
    expect(auditGatewayRules(exitOpenChains, openInput).status).toBe("pass");
    expect(auditKillSwitchRules(exitOpenChains, openInput).status).toBe("pass");
    expect(auditGatewayRules(exitBlockedChains, blockedInput).status).toBe("pass");
    expect(auditKillSwitchRules(exitBlockedChains, blockedInput).status).toBe("pass");
    // 遮断は Kill Switch を強制するため、Kill Switch の設定が切でも合格する。
    expect(auditGatewayRules(exitBlockedChains, { ...blockedInput, killSwitch: false }).status).toBe("pass");
    // 設定に従う（Kill Switch 入）は、出口の指定を省いた監査と同じく合格する。
    const off = { ...exitBase, exitBridge: { mode: "off", bridgeIface: "exit0" } } as const;
    expect(auditGatewayRules(exitOffChains, off).status).toBe("pass");
    expect(auditKillSwitchRules(exitOffChains, off).status).toBe("pass");
    // 設定に従う（Kill Switch 切）は、従来どおり WAN への直接転送を示し、Kill Switch の監査では不合格。
    const offFailOpen = chainsFromScript(buildGatewayRuleset({ lanIface: "eth0", wanIface: "eth0", vpnIface: undefined, killSwitch: false, exitBridge: { mode: "off", bridgeIface: "exit0" } }));
    expect(auditGatewayRules(offFailOpen, { ...off, killSwitch: false }).status).toBe("pass");
    expect(auditKillSwitchRules(offFailOpen, { ...off, killSwitch: false }).status).toBe("fail");
  });

  it("通す: 期待する形（LAN→出口の網の NAT・許可、戻り、末尾の遮断）は合格し、出口の網からの破棄の行は無い", () => {
    const outcome = auditGatewayRules(exitOpenChains, openInput);
    expect(outcome.status).toBe("pass");
    expect(outcome.observed).toContain("LAN（eth0）→ 出口の網（exit0）の転送とNATを確認");
    expect(exitOpenChains.get("forward")).toEqual([
      "ct status dnat accept",
      'oifname != "eth0" ct direction reply ct state established,related accept',
      'iifname "eth0" oifname "exit0" accept',
      'iifname "exit0" oifname "eth0" ct state established accept',
      'iifname "eth0" drop',
    ]);
  });

  it("通す: 期待する形からずれると不合格（許可・NAT・戻り・末尾の遮断のどれが欠けても、転送・NATの規則の食い違いを示す）", () => {
    const noAccept = editChain(exitOpenChains, "forward", (rules) => rules.filter((rule) => rule !== 'iifname "eth0" oifname "exit0" accept'));
    expect(auditGatewayRules(noAccept, openInput).observed).toContain("forward の規則が期待する形と一致しない");

    const noNat = editChain(exitOpenChains, "postrouting", () => []);
    expect(auditGatewayRules(noNat, openInput).observed).toContain("postrouting の規則が期待する形と一致しない");

    const noReturn = editChain(exitOpenChains, "forward", (rules) => rules.filter((rule) => !rule.startsWith('iifname "exit0"')));
    expect(auditGatewayRules(noReturn, openInput).observed).toContain("forward の規則が期待する形と一致しない");

    const noTail = editChain(exitOpenChains, "forward", (rules) => rules.slice(0, -1));
    expect(auditGatewayRules(noTail, openInput).status).toBe("fail");
  });

  it("通す: 出口の網から入る通信を一律に破棄する行を置くと不合格（別の拒否が残る形と区別する）", () => {
    const withBridgeDrop = editChain(exitOpenChains, "forward", (rules) => [...rules.slice(0, -1), 'iifname "exit0" drop', rules[rules.length - 1]]);
    const outcome = auditGatewayRules(withBridgeDrop, openInput);
    expect(outcome.status).toBe("fail");
    expect(outcome.observed).toContain("forward の規則が期待する形と一致しない");
    expect(auditKillSwitchRules(withBridgeDrop, openInput).status).toBe("fail");
  });

  it("通す: LAN から出口の網以外（実回線など）へ抜ける許可を置くと不合格", () => {
    const leak = editChain(exitOpenChains, "forward", (rules) => [...rules.slice(0, -1), 'iifname "eth0" oifname "eth0" accept', rules[rules.length - 1]]);
    expect(auditGatewayRules(leak, openInput).observed).toContain("forward の規則が期待する形と一致しない");
    expect(auditKillSwitchRules(leak, openInput).status).toBe("fail");
  });

  it("通す: 転送の許可のうち、インターフェース指定で始まらない許可（余分な accept）を置くと不合格", () => {
    const genericAccept = editChain(exitOpenChains, "forward", (rules) => [...rules.slice(0, -1), "ct state established,related accept", rules[rules.length - 1]]);
    expect(auditGatewayRules(genericAccept, openInput).status).toBe("fail");
    expect(auditKillSwitchRules(genericAccept, openInput).status).toBe("fail");
  });

  it("通す: 出口への余分なNAT（LAN発以外、または別の規則）を置くと不合格", () => {
    const extraNat = editChain(exitOpenChains, "postrouting", (rules) => [...rules, 'oifname "exit0" masquerade']);
    expect(auditGatewayRules(extraNat, openInput).observed).toContain("postrouting の規則が期待する形と一致しない");
    const otherNat = editChain(exitOpenChains, "postrouting", (rules) => [...rules, 'iifname "eth0" oifname "exit0" masquerade']);
    expect(auditGatewayRules(otherNat, openInput).status).toBe("fail");
  });

  it("通す: LAN の遮断（drop）が許可より前にあると不合格（許可より前に遮断があれば、許可が働かない）", () => {
    const early = editChain(exitOpenChains, "forward", (rules) => ['iifname "eth0" drop', ...rules]);
    expect(auditGatewayRules(early, openInput).status).toBe("fail");
  });

  it("通す: 出口の名前が LAN または WAN と同じなら不合格（同じ NIC の構成で WAN への直接転送を作らない）", () => {
    const sameLan = { ...openInput, exitBridge: { mode: "open", bridgeIface: "eth0" } } as const;
    expect(auditGatewayRules(exitOpenChains, sameLan).observed).toContain("出口の網の名前が LAN または WAN と同じ");
    expect(auditKillSwitchRules(exitOpenChains, sameLan).status).toBe("fail");
    const sameWan = { ...openInput, wanIface: "exit0", exitBridge: { mode: "open", bridgeIface: "exit0" } } as const;
    expect(auditGatewayRules(exitOpenChains, sameWan).status).toBe("fail");
  });

  it("戻り: 確立済みの通信（established）だけの形を期待し、関連（related）を含む戻りは不合格", () => {
    const relatedReturn = editChain(exitOpenChains, "forward", (rules) =>
      rules.map((rule) => (rule.startsWith('iifname "exit0"') ? 'iifname "exit0" oifname "eth0" ct state established,related accept' : rule)),
    );
    expect(auditGatewayRules(relatedReturn, openInput).status).toBe("fail");
  });

  it("設定に従う（off）: 出口の規則（LAN→出口の許可・NAT・出口からの戻り）が残っていると不合格", () => {
    const off = { ...exitBase, exitBridge: { mode: "off", bridgeIface: "exit0" } } as const;
    const leftover = editChain(exitOffChains, "forward", (rules) => [...rules.slice(0, -1), 'iifname "eth0" oifname "exit0" accept', rules[rules.length - 1]]);
    expect(auditGatewayRules(leftover, off).status).toBe("fail");
    const leftoverNat = editChain(exitOffChains, "postrouting", (rules) => [...rules, 'iifname "eth0" oifname "exit0" masquerade']);
    expect(auditGatewayRules(leftoverNat, off).status).toBe("fail");
  });

  it("設定に従う（off）・Kill Switch 無効: 必要な WAN への許可と NAT が欠けていると不合格、そろっていれば合格", () => {
    const offFailOpenInput = { ...exitBase, killSwitch: false, exitBridge: { mode: "off", bridgeIface: "exit0" } } as const;
    const failOpen = chainsFromScript(buildGatewayRuleset({ lanIface: "eth0", wanIface: "eth0", vpnIface: undefined, killSwitch: false, exitBridge: { mode: "off", bridgeIface: "exit0" } }));
    // Kill Switch 有効の形（遮断）のままで、設定が無効なら、必要な WAN への許可と NAT が欠けているため不合格。
    expect(auditGatewayRules(exitOffChains, offFailOpenInput).status).toBe("fail");
    // Kill Switch の監査は、無効の形（WAN への許可）を Kill Switch 違反として不合格にする。
    expect(auditKillSwitchRules(failOpen, offFailOpenInput).status).toBe("fail");
    expect(auditGatewayRules(failOpen, offFailOpenInput).status).toBe("pass");
    const noWanNat = editChain(failOpen, "postrouting", () => []);
    expect(auditGatewayRules(noWanNat, offFailOpenInput).status).toBe("fail");
  });

  it("遮断: 出口への通過の許可・NAT・出口の網からの規則が1つでもあれば不合格（遮断中なのに通している）", () => {
    expect(auditGatewayRules(exitBlockedChains, blockedInput).status).toBe("pass");
    const leakAccept = editChain(exitBlockedChains, "forward", (rules) => [...rules.slice(0, -1), 'iifname "eth0" oifname "exit0" accept', rules[rules.length - 1]]);
    expect(auditGatewayRules(leakAccept, blockedInput).observed).toContain("forward の規則が期待する形と一致しない");
    const leakNat = editChain(exitBlockedChains, "postrouting", (rules) => [...rules, 'iifname "eth0" oifname "exit0" masquerade']);
    expect(auditGatewayRules(leakNat, blockedInput).status).toBe("fail");
    const leakReturn = editChain(exitBlockedChains, "forward", (rules) => [...rules.slice(0, -1), 'iifname "exit0" oifname "eth0" ct state established,related accept', rules[rules.length - 1]]);
    expect(auditKillSwitchRules(leakReturn, blockedInput).status).toBe("fail");
  });

  it("形の違いは不一致: 通すの生成結果を遮断として、遮断の生成結果を通すとして監査すると、いずれも不合格", () => {
    expect(auditGatewayRules(exitOpenChains, blockedInput).status).toBe("fail");
    expect(auditGatewayRules(exitBlockedChains, openInput).status).toBe("fail");
  });

  it("IPフォワーディングが無効なら、出口の形でも不合格で手がかりを示す", () => {
    const outcome = auditGatewayRules(exitOpenChains, { ...openInput, ipForwardEnabled: false });
    expect(outcome.status).toBe("fail");
    expect(outcome.hint).toContain("net.ipv4.ip_forward=1");
  });

  it("迂回の印を付けた通信（ct mark の許可）が末尾の遮断より前にあっても、出口の形の照合は合格する", () => {
    const withBypass = chainsFromScript(
      buildGatewayRuleset({
        lanIface: "eth0",
        wanIface: "eth0",
        vpnIface: undefined,
        killSwitch: true,
        bypass: { entries: [{ address: "192.0.2.1", timeoutSeconds: 120 }], explicitProxyUid: undefined },
        exitBridge: { mode: "open", bridgeIface: "exit0" },
      }),
    );
    expect(auditGatewayRules(withBypass, openInput).status).toBe("pass");
    expect(hasBypassMarkRule(withBypass, "eth0")).toBe(true);
  });
});

describe("監査: 迂回の規則の除外は迂回の印の規則だけに限る（名前の衝突・余分なマーク規則・形の不正）", () => {
  const modes = [
    { mode: "open", bridgeIface: "exit0" },
    { mode: "blocked", bridgeIface: "exit0" },
    { mode: "off", bridgeIface: "exit0" },
  ] as const;

  for (const lanIface of ["mark", "mark0"]) {
    for (const exitBridge of modes) {
      it(`LAN 名が ${lanIface}・${exitBridge.mode} の正しい生成結果は合格する（名前に mark を含んでも除外されない）`, () => {
        const script = buildGatewayRuleset({ lanIface, wanIface: "eth0", vpnIface: undefined, killSwitch: true, exitBridge });
        const input = { lanIface, wanIface: "eth0", vpnIface: undefined, killSwitch: true, ipForwardEnabled: true, exitBridge } as const;
        expect(auditGatewayRules(chainsFromScript(script), input).status).toBe("pass");
        expect(auditKillSwitchRules(chainsFromScript(script), input).status).toBe("pass");
      });
    }
  }

  it("迂回の印の規則（10 進・nft の 0x 表記）は、照合の対象外として除外され、合格する", () => {
    const script = buildGatewayRuleset({
      lanIface: "mark",
      wanIface: "eth0",
      vpnIface: undefined,
      killSwitch: true,
      bypass: { entries: [], explicitProxyUid: undefined },
      exitBridge: { mode: "open", bridgeIface: "exit0" },
    });
    const input = { lanIface: "mark", wanIface: "eth0", vpnIface: undefined, killSwitch: true, ipForwardEnabled: true, exitBridge: { mode: "open", bridgeIface: "exit0" } } as const;
    // 生成結果そのもの（10 進）と、nft が一覧で表記する形（0x の 8 桁）の両方を合格させる。
    const decimal = chainsFromScript(script);
    expect(auditGatewayRules(decimal, input).status).toBe("pass");
    const hex = editChain(
      editChain(decimal, "forward", (rules) => rules.map((rule) => rule.replace("ct mark 256 accept", "ct mark 0x00000100 accept"))),
      "postrouting",
      (rules) => rules.map((rule) => rule.replace("meta mark 256 oifname", "meta mark 0x00000100 oifname")),
    );
    expect(auditGatewayRules(hex, input).status).toBe("pass");
  });

  it("迂回以外のマーク規則（ct mark 0 drop・meta mark 0 の masquerade）を追加すると、除外されず不合格", () => {
    const script = buildGatewayRuleset({
      lanIface: "eth0",
      wanIface: "eth0",
      vpnIface: undefined,
      killSwitch: true,
      bypass: { entries: [], explicitProxyUid: undefined },
      exitBridge: { mode: "open", bridgeIface: "exit0" },
    });
    const input = { lanIface: "eth0", wanIface: "eth0", vpnIface: undefined, killSwitch: true, ipForwardEnabled: true, exitBridge: { mode: "open", bridgeIface: "exit0" } } as const;
    const base = chainsFromScript(script);
    expect(auditGatewayRules(base, input).status).toBe("pass");
    const extraForward = editChain(base, "forward", (rules) => ["ct mark 0 drop", ...rules]);
    expect(auditGatewayRules(extraForward, input).status).toBe("fail");
    const extraNat = editChain(base, "postrouting", (rules) => [...rules, 'meta mark 0 oifname "eth0" masquerade']);
    expect(auditGatewayRules(extraNat, input).status).toBe("fail");
    expect(auditKillSwitchRules(extraForward, input).status).toBe("fail");
  });

  // 迂回の規則は、生成器が出すチェーンでだけ除外する（別のチェーンに同じ行があれば、余分な規則として不合格）。
  const bypassBase = chainsFromScript(
    buildGatewayRuleset({
      lanIface: "eth0",
      wanIface: "eth0",
      vpnIface: undefined,
      killSwitch: true,
      bypass: { entries: [], explicitProxyUid: undefined },
      exitBridge: { mode: "open", bridgeIface: "exit0" },
    }),
  );
  const bypassInput = { lanIface: "eth0", wanIface: "eth0", vpnIface: undefined, killSwitch: true, ipForwardEnabled: true, exitBridge: { mode: "open", bridgeIface: "exit0" } } as const;

  it("正しい生成結果（迂回あり）は、引き続き両監査が合格する", () => {
    expect(auditGatewayRules(bypassBase, bypassInput).status).toBe("pass");
    expect(auditKillSwitchRules(bypassBase, bypassInput).status).toBe("pass");
  });

  for (const mark of ["256", "0x00000100"]) {
    it(`postrouting に余分な迂回の転送許可（ct mark ${mark} accept）があると、両監査が不合格（forward にだけ出す行の別チェーンへの混入）`, () => {
      const bad = editChain(bypassBase, "postrouting", (rules) => [`ct mark ${mark} accept`, ...rules]);
      expect(auditGatewayRules(bad, bypassInput).status).toBe("fail");
      expect(auditKillSwitchRules(bad, bypassInput).status).toBe("fail");
    });

    it(`forward に余分な迂回の NAT（meta mark ${mark} の masquerade）があると、両監査が不合格（postrouting にだけ出す行の別チェーンへの混入）`, () => {
      const bad = editChain(bypassBase, "forward", (rules) => [...rules.slice(0, -1), `meta mark ${mark} oifname "eth0" masquerade`, rules[rules.length - 1]]);
      expect(auditGatewayRules(bad, bypassInput).status).toBe("fail");
      expect(auditKillSwitchRules(bad, bypassInput).status).toBe("fail");
    });
  }

  const badShapes: Array<[string, unknown]> = [
    ["null", null],
    ["配列", []],
    ["文字列", "open"],
    ["数値", 1],
    ["mode の欠落", { bridgeIface: "exit0" }],
    ["bridgeIface の欠落", { mode: "open" }],
    ["mode の型違い", { mode: 1, bridgeIface: "exit0" }],
    ["bridgeIface の型違い", { mode: "open", bridgeIface: 3 }],
  ];
  for (const [label, value] of badShapes) {
    it(`exitBridge が ${label} のときは例外にせず、両監査とも不合格を返す`, () => {
      const input = { ...openInput, exitBridge: value } as never;
      expect(() => auditGatewayRules(exitOpenChains, input)).not.toThrow();
      expect(() => auditKillSwitchRules(exitOpenChains, input)).not.toThrow();
      expect(auditGatewayRules(exitOpenChains, input).status).toBe("fail");
      expect(auditKillSwitchRules(exitOpenChains, input).status).toBe("fail");
    });
  }
});
