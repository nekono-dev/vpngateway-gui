// 責務: buildGatewayRuleset/buildTeardownScript（nftスクリプト文字列の組み立て）の単体テスト。
// 実nftバイナリには依存しない（純粋な文字列組み立てロジックのみを検証する）。

import { describe, expect, it } from "vitest";
import { buildGatewayRuleset, buildTeardownScript, GATEWAY_TABLE_NAME } from "./ruleset.js";

describe("buildTeardownScript", () => {
  it("専用テーブルを作ってから消す命令を生成する（テーブルが無くても失敗しない）", () => {
    expect(buildTeardownScript()).toBe(`add table inet ${GATEWAY_TABLE_NAME}\ndelete table inet ${GATEWAY_TABLE_NAME}\n`);
  });
});

describe("buildGatewayRuleset", () => {
  const T = GATEWAY_TABLE_NAME;

  it("VPN接続中: トンネル経由のmasquerade・LAN発のforward accept・トンネル側からの新規接続のdropを生成する", () => {
    const script = buildGatewayRuleset({ lanIface: "eth0", wanIface: "eth0", vpnIface: "tun0", killSwitch: true });

    expect(script).toContain(`add table inet ${T}`);
    // 既存テーブルの有無に関わらずエラーにならず原子的に置換できる（add→delete→addの順）。
    expect(script.split("\n").slice(0, 3)).toEqual([
      `add table inet ${T}`,
      `delete table inet ${T}`,
      `add table inet ${T}`,
    ]);
    expect(script).toContain('postrouting oifname "tun0" masquerade');
    expect(script).toContain('forward iifname "eth0" oifname "tun0" accept');
    expect(script).toContain('forward iifname "tun0" oifname "eth0" ct state established,related accept');
    expect(script).toContain('forward iifname "tun0" drop');
    // フェイルオープン用ルール（wanIface宛）は含まれない。
    expect(script).not.toContain('oifname "eth0" masquerade');
  });

  it("forwardチェーンはpolicy acceptで、LAN側から入る転送のみを末尾のdropで遮断する（他のDockerコンテナ等を巻き込まない）", () => {
    for (const input of [
      { vpnIface: "tun0", killSwitch: true },
      { vpnIface: undefined, killSwitch: true },
      { vpnIface: undefined, killSwitch: false },
    ]) {
      const script = buildGatewayRuleset({ lanIface: "eth0", wanIface: "eth0", ...input });
      expect(script).toContain("hook forward priority 0 ; policy accept ;");
      expect(script).not.toContain("policy drop");
      // 末尾（最後のルール）がLAN側発の転送のdropであること。
      const rules = script.trim().split("\n");
      expect(rules[rules.length - 1]).toBe(`add rule inet ${T} forward iifname "eth0" drop`);
    }
  });

  it("VPN未接続・killSwitch=true: LAN発のacceptを一切含まない（LAN発の転送は全てdropされる、フェイルクローズ）", () => {
    const script = buildGatewayRuleset({ lanIface: "eth0", wanIface: "eth0", vpnIface: undefined, killSwitch: true });

    // LAN側インターフェースを入口とするacceptルールが無いこと。
    expect(script).not.toMatch(/iifname "eth0" oifname .* accept/);
    expect(script).not.toContain("masquerade");
  });

  it("どの状態でも、Dockerの公開ポート（DNAT済み）と、同居コンテナ通信の応答方向の確立済み通信は許可する", () => {
    for (const input of [
      { vpnIface: "tun0", killSwitch: true },
      { vpnIface: undefined, killSwitch: true },
      { vpnIface: undefined, killSwitch: false },
    ]) {
      const script = buildGatewayRuleset({ lanIface: "eth0", wanIface: "eth0", ...input });
      expect(script).toContain(`add rule inet ${T} forward ct status dnat accept`);
      expect(script).toContain(
        `add rule inet ${T} forward oifname != "eth0" ct direction reply ct state established,related accept`,
      );
    }
  });

  it("VPN未接続・killSwitch=false: WAN側インターフェースへのフェイルオープンルールを生成する", () => {
    const script = buildGatewayRuleset({ lanIface: "eth0", wanIface: "eth0", vpnIface: undefined, killSwitch: false });

    expect(script).toContain('postrouting oifname "eth0" masquerade');
    expect(script).toContain('forward iifname "eth0" oifname "eth0" accept');
  });

  it("不正なインターフェース名（シェルメタ文字混入等）は例外を投げる", () => {
    expect(() =>
      buildGatewayRuleset({
        lanIface: "eth0; rm -rf /",
        wanIface: "eth0",
        vpnIface: undefined,
        killSwitch: false,
      }),
    ).toThrow(/invalid interface name/);
  });
});

describe("buildGatewayRuleset: ドメイン迂回・DNSリダイレクト", () => {
  const T = GATEWAY_TABLE_NAME;
  const base = { lanIface: "eth0", wanIface: "eth0", vpnIface: "tun0", killSwitch: true } as const;

  it("迂回: setとfwmarkのチェーンを作り、既存要素を同じスクリプトで入れる（再構成で失われない）", () => {
    const script = buildGatewayRuleset({
      ...base,
      bypass: { entries: [{ address: "192.0.2.1", timeoutSeconds: 120 }, { address: "192.0.2.2", timeoutSeconds: 61 }], explicitProxyUid: undefined },
    });
    expect(script).toContain(`add set inet ${T} bypass4 { type ipv4_addr ; flags timeout ; }`);
    expect(script).toContain(`add element inet ${T} bypass4 { 192.0.2.1 timeout 120s, 192.0.2.2 timeout 61s }`);
    expect(script).toContain(`bypass_mark iifname "eth0" ip daddr @bypass4 meta mark set 256 ct mark set 256`);
    // 明示的プロキシ用のoutputチェーンはUID未指定なら作らない。
    expect(script).not.toContain("bypass_mark_output");
  });

  it("迂回: マーク付きの通信は、Kill Switch ONでも末尾のdropより前で許可し、実回線側でマスカレードする", () => {
    const lines = buildGatewayRuleset({ ...base, vpnIface: undefined, bypass: { entries: [], explicitProxyUid: undefined } }).split("\n");
    const accept = lines.indexOf(`add rule inet ${T} forward ct mark 256 accept`);
    const drop = lines.indexOf(`add rule inet ${T} forward iifname "eth0" drop`);
    expect(accept).toBeGreaterThan(-1);
    expect(accept).toBeLessThan(drop);
    expect(lines).toContain(`add rule inet ${T} postrouting meta mark 256 oifname "eth0" masquerade`);
  });

  it("迂回: 明示的プロキシのUIDを指定すると、ホスト自身の発信（output）にもマークを付ける", () => {
    const script = buildGatewayRuleset({ ...base, bypass: { entries: [], explicitProxyUid: 10001 } });
    expect(script).toContain(`add chain inet ${T} bypass_mark_output { type route hook output priority -150 ; }`);
    expect(script).toContain("bypass_mark_output meta skuid 10001 ip daddr @bypass4 meta mark set 256");
  });

  it("迂回を指定しなければ、setもマークも作らない（従来のルールセットと同一）", () => {
    const script = buildGatewayRuleset(base);
    expect(script).not.toContain("bypass");
    expect(script).not.toContain("ct mark");
  });

  it("透過ゲートウェイ無効: 転送・Kill Switchのチェーンを作らず、迂回の要素だけを持つテーブルにする", () => {
    const script = buildGatewayRuleset({
      ...base,
      transparentGateway: false,
      bypass: { entries: [], explicitProxyUid: 10001 },
    });
    expect(script).toContain("bypass_mark_output");
    expect(script).not.toContain("forward");
    // 実回線側でのマスカレードは、迂回する通信（マーク付き）のみ。トンネル・WAN向けのマスカレードは作らない。
    const masquerades = script.split("\n").filter((line) => line.includes("masquerade"));
    expect(masquerades).toEqual([`add rule inet ${T} postrouting meta mark 256 oifname "eth0" masquerade`]);
  });

  it("DNSリダイレクト: 宛先53番（UDP/TCP）を中継リゾルバへDNATし、ゲートウェイ自身と除外CIDR宛は対象外にする", () => {
    const script = buildGatewayRuleset({
      ...base,
      dnsRedirect: { listenAddress: "192.168.3.240", port: 53, excludedCidrs: ["192.168.3.5/32", "10.0.0.0/8"] },
    });
    expect(script).toContain(`add chain inet ${T} dns_redirect { type nat hook prerouting priority -100 ; }`);
    expect(script).toContain(
      `dns_redirect iifname "eth0" meta l4proto { udp, tcp } th dport 53 ip daddr != { 192.168.3.240, 192.168.3.5/32, 10.0.0.0/8 } update @redirected4 { ip saddr timeout 600s } dnat ip to 192.168.3.240:53`,
    );
    // 誘導した送信元の記録用set（設定の動作検証が使う）。
    expect(script).toContain(`add set inet ${T} redirected4 { type ipv4_addr ; flags dynamic,timeout ; timeout 600s ; }`);
  });

  it("不正な値（アドレス・期限・CIDR・UID・ポート）は、ルール文字列へ埋め込まず例外にする", () => {
    const build = (extra: object) => () => buildGatewayRuleset({ ...base, ...extra });
    expect(build({ bypass: { entries: [{ address: "1.2.3.4 }; flush ruleset", timeoutSeconds: 10 }], explicitProxyUid: undefined } })).toThrow(/invalid bypass entry/);
    expect(build({ bypass: { entries: [{ address: "1.2.3.4", timeoutSeconds: 0 }], explicitProxyUid: undefined } })).toThrow(/invalid bypass entry/);
    expect(build({ bypass: { entries: [], explicitProxyUid: -1 } })).toThrow(/invalid uid/);
    expect(build({ dnsRedirect: { listenAddress: "1.2.3.4", port: 0, excludedCidrs: [] } })).toThrow(/invalid port/);
    expect(build({ dnsRedirect: { listenAddress: "1.2.3.4", port: 53, excludedCidrs: ["10.0.0.0/8\nflush ruleset"] } })).toThrow(/invalid CIDR/);
    expect(build({ dnsRedirect: { listenAddress: "x", port: 53, excludedCidrs: [] } })).toThrow(/invalid listen address/);
  });
});

describe("buildGatewayRuleset: 出口が仮想ネットワーク（bridge）の場合", () => {
  const T = GATEWAY_TABLE_NAME;
  // 出口の網のホスト側 bridge は exit0、LAN は eth0、WAN も eth0（単一 NIC 構成）。
  const base = { lanIface: "eth0", wanIface: "eth0", vpnIface: undefined, killSwitch: true } as const;
  // 3 通りに共通する先頭（テーブルの作り直し、チェーン、同居コンテナの応答・公開ポートの許可）。
  const head = [
    `add table inet ${T}`,
    `delete table inet ${T}`,
    `add table inet ${T}`,
    `add chain inet ${T} postrouting { type nat hook postrouting priority 100 ; }`,
    `add chain inet ${T} forward { type filter hook forward priority 0 ; policy accept ; }`,
    `add rule inet ${T} forward ct status dnat accept`,
    `add rule inet ${T} forward oifname != "eth0" ct direction reply ct state established,related accept`,
  ];
  const lanDrop = `add rule inet ${T} forward iifname "eth0" drop`;
  const lines = (script: string): string[] => script.trimEnd().split("\n");

  it("通す（open）: LAN から出口の網への NAT・許可と、その戻りだけを置き、末尾で LAN のそれ以外の転送を破棄する", () => {
    const script = buildGatewayRuleset({ ...base, exitBridge: { mode: "open", bridgeIface: "exit0" } });
    expect(lines(script)).toEqual([
      ...head,
      `add rule inet ${T} postrouting iifname "eth0" oifname "exit0" masquerade`,
      `add rule inet ${T} forward iifname "eth0" oifname "exit0" accept`,
      `add rule inet ${T} forward iifname "exit0" oifname "eth0" ct state established accept`,
      lanDrop,
    ]);
  });

  it("通す（open）: 戻りは確立済みの通信（established）だけを許可し、関連（related）は含めない", () => {
    const script = buildGatewayRuleset({ ...base, exitBridge: { mode: "open", bridgeIface: "exit0" } });
    expect(script).toContain(`add rule inet ${T} forward iifname "exit0" oifname "eth0" ct state established accept`);
    expect(script).not.toMatch(/iifname "exit0" oifname "eth0" ct state established,related/);
  });

  it("出口の網の名前が LAN または WAN と同じなら、生成を拒否する（同じ NIC の構成で WAN への直接転送を作らない）", () => {
    const exitBridge = (bridgeIface: string) => ({ mode: "open" as const, bridgeIface });
    expect(() => buildGatewayRuleset({ lanIface: "eth0", wanIface: "eth0", vpnIface: undefined, killSwitch: true, exitBridge: exitBridge("eth0") })).toThrow(/must differ/);
    expect(() => buildGatewayRuleset({ lanIface: "eth1", wanIface: "eth0", vpnIface: undefined, killSwitch: true, exitBridge: exitBridge("eth0") })).toThrow(/must differ/);
    expect(() => buildGatewayRuleset({ lanIface: "eth0", wanIface: "eth1", vpnIface: undefined, killSwitch: true, exitBridge: exitBridge("eth1") })).toThrow(/must differ/);
    // 同名でも遮断・設定に従うは、出口の規則を作らないため、ここでも拒否する（指定の誤りを早く見つける）。
    expect(() => buildGatewayRuleset({ lanIface: "eth0", wanIface: "eth0", vpnIface: undefined, killSwitch: true, exitBridge: { mode: "blocked", bridgeIface: "eth0" } })).toThrow(/must differ/);
  });

  it("通す（open）: Kill Switch の設定に関わらず、WAN への抜け道を作らず、出口の網から入る通信を破棄する行も置かない", () => {
    for (const killSwitch of [true, false]) {
      const script = buildGatewayRuleset({ ...base, killSwitch, exitBridge: { mode: "open", bridgeIface: "exit0" } });
      expect(script).not.toContain('oifname "eth0" masquerade');
      expect(script).not.toMatch(/iifname "eth0" oifname "eth0" accept/);
      expect(script).not.toMatch(/iifname "exit0" drop/);
    }
  });

  it("遮断（blocked）: 出口への規則を一切置かず、LAN の転送を末尾で遮断する（Kill Switch の設定に関わらず強制）", () => {
    for (const killSwitch of [true, false]) {
      const script = buildGatewayRuleset({ ...base, killSwitch, exitBridge: { mode: "blocked", bridgeIface: "exit0" } });
      expect(lines(script)).toEqual([...head, lanDrop]);
    }
  });

  it("設定に従う（off）: 出口の網の規則を足さず、全体の Kill Switch の設定どおりの形になる", () => {
    // Kill Switch 入: 遮断と同じ形。
    expect(lines(buildGatewayRuleset({ ...base, exitBridge: { mode: "off", bridgeIface: "exit0" } }))).toEqual([...head, lanDrop]);
    // Kill Switch 切: 従来どおり、WAN へのフェイルオープンの規則を置く。
    expect(lines(buildGatewayRuleset({ ...base, killSwitch: false, exitBridge: { mode: "off", bridgeIface: "exit0" } }))).toEqual([
      ...head,
      `add rule inet ${T} postrouting oifname "eth0" masquerade`,
      `add rule inet ${T} forward iifname "eth0" oifname "eth0" accept`,
      `add rule inet ${T} forward iifname "eth0" oifname "eth0" ct state established,related accept`,
      lanDrop,
    ]);
  });

  it("設定に従う（off）は、出口の指定を省いた場合と同一の文字列になる", () => {
    for (const killSwitch of [true, false]) {
      expect(buildGatewayRuleset({ ...base, killSwitch, exitBridge: { mode: "off", bridgeIface: "exit0" } })).toBe(
        buildGatewayRuleset({ ...base, killSwitch }),
      );
    }
  });

  it("ドメイン迂回・DNS 誘導の規則は、3 通りのどれでも今のまま残る（同じ文字列を同じ順で含む）", () => {
    const bypass = {
      entries: [{ address: "192.0.2.1", timeoutSeconds: 120 }],
      explicitProxyUid: 10001,
    };
    const dnsRedirect = { listenAddress: "192.168.3.240", port: 53, excludedCidrs: ["192.168.3.5/32"] };
    // 迂回とDNS誘導の行（出口の形の有無に関わらず、この順で並ぶ）。
    const expected = [
      `add set inet ${T} bypass4 { type ipv4_addr ; flags timeout ; }`,
      `add element inet ${T} bypass4 { 192.0.2.1 timeout 120s }`,
      `add chain inet ${T} bypass_mark { type filter hook prerouting priority -150 ; }`,
      `add rule inet ${T} bypass_mark iifname "eth0" ip daddr @bypass4 meta mark set 256 ct mark set 256`,
      `add chain inet ${T} bypass_mark_output { type route hook output priority -150 ; }`,
      `add rule inet ${T} bypass_mark_output meta skuid 10001 ip daddr @bypass4 meta mark set 256`,
      `add rule inet ${T} postrouting meta mark 256 oifname "eth0" masquerade`,
      `add set inet ${T} redirected4 { type ipv4_addr ; flags dynamic,timeout ; timeout 600s ; }`,
      `add chain inet ${T} dns_redirect { type nat hook prerouting priority -100 ; }`,
      `add rule inet ${T} dns_redirect iifname "eth0" meta l4proto { udp, tcp } th dport 53 ip daddr != { 192.168.3.240, 192.168.3.5/32 } update @redirected4 { ip saddr timeout 600s } dnat ip to 192.168.3.240:53`,
      `add rule inet ${T} forward ct mark 256 accept`,
    ];
    const isBypassOrDns = (line: string): boolean => /bypass|mark 256|dns_redirect|redirected4|dnat ip to/.test(line);
    for (const exitBridge of [{ mode: "open", bridgeIface: "exit0" }, { mode: "blocked", bridgeIface: "exit0" }, { mode: "off", bridgeIface: "exit0" }] as const) {
      const script = buildGatewayRuleset({ ...base, bypass, dnsRedirect, exitBridge });
      expect(lines(script).filter(isBypassOrDns)).toEqual(expected);
      // 迂回の印を付けた通信は、LAN の遮断より前で許可される。
      const all = lines(script);
      expect(all.indexOf(`add rule inet ${T} forward ct mark 256 accept`)).toBeLessThan(all.indexOf(lanDrop));
    }
  });

  it("不正な出口の指定（インターフェース名・型・モード・VPN との併用・透過ゲートウェイ無効）は、ルール文字列へ埋め込まず例外にする", () => {
    const build = (exitBridge: unknown, extra: object = {}) => () =>
      buildGatewayRuleset({ ...base, ...extra, exitBridge: exitBridge as never });
    expect(build({ mode: "open", bridgeIface: "exit0; flush ruleset" })).toThrow(/invalid interface name/);
    expect(build({ mode: "open", bridgeIface: undefined })).toThrow(/invalid/);
    expect(build({ mode: "open", bridgeIface: 123 })).toThrow(/invalid/);
    expect(build({ mode: "open\nflush ruleset", bridgeIface: "exit0" })).toThrow(/invalid exit mode/);
    expect(build({ mode: "bogus", bridgeIface: "exit0" })).toThrow(/invalid exit mode/);
    expect(build({ mode: "open", bridgeIface: "exit0" }, { vpnIface: "tun0" })).toThrow(/exclusive/);
    expect(build({ mode: "open", bridgeIface: "exit0" }, { transparentGateway: false })).toThrow(/transparent gateway/);
  });
});
