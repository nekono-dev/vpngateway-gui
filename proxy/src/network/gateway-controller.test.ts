// 責務: GatewayController（設定・VPN接続状態の変化に応じたnft再構成の調停）の単体テスト。
// 実nftコマンドには依存せず、コンストラクタのrunNftフックにスタブ関数を注入して検証する。

import { describe, expect, it, vi } from "vitest";
import { GatewayController } from "./gateway-controller.js";
import { buildTeardownScript, GATEWAY_TABLE_NAME } from "./ruleset.js";
import type { NftResult } from "./nft-client.js";

function makeRecordingRunNft() {
  const scripts: string[] = [];
  const runNft = async (script: string): Promise<NftResult> => {
    scripts.push(script);
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  return { runNft, scripts };
}

describe("GatewayController", () => {
  it("削除済みの旧方式（exitGatewayState）を渡しても呼ばれず、出口の規則を足さない（出口は setExitBridge だけで決まる）", async () => {
    const { runNft, scripts } = makeRecordingRunNft();
    const exitGatewayState = vi.fn(async () => ({ connected: true, bridgeIface: "br-exit", address: "10.70.0.2" }));
    // 旧方式のオプションは型の上では存在しないため、キャストして渡す。
    const controller = new GatewayController("eth0", "eth0", runNft, { exitGatewayState } as never);
    await controller.applySettings({ transparentGatewayEnabled: true, killSwitch: true });
    expect(exitGatewayState).not.toHaveBeenCalled();
    expect(scripts.at(-1)).not.toContain("br-exit");
    const legacy = controller as unknown as Record<string, unknown>;
    expect(legacy.setExitProvider).toBeUndefined();
    expect(legacy.refreshExitGateway).toBeUndefined();
  });

  it("reapply は、設定が前回と同じでも nft を再適用し、結果を返す（API からの即時確認）", async () => {
    const { runNft, scripts } = makeRecordingRunNft();
    const controller = new GatewayController("eth0", "eth0", runNft);
    const settings = { transparentGatewayEnabled: true, killSwitch: true };
    await controller.applySettings(settings);
    scripts.length = 0;

    const outcome = await controller.reapply();

    expect(outcome.reconciled).toBe(true);
    expect(outcome.succeeded).toBe(true);
    expect(outcome.applied).toBe(true);
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain("add table");
  });

  it("reapply で nft が失敗したら succeeded=false を返し、次の通知で再試行できる状態にする", async () => {
    let call = 0;
    const scripts: string[] = [];
    const runNft = async (script: string): Promise<NftResult> => {
      scripts.push(script);
      call += 1;
      return { exitCode: call === 2 ? 1 : 0, stdout: "", stderr: "" };
    };
    const controller = new GatewayController("eth0", "eth0", runNft);
    const settings = { transparentGatewayEnabled: true, killSwitch: true };
    await controller.applySettings(settings);

    const failed = await controller.reapply();
    expect(failed.succeeded).toBe(false);
    expect(controller.getStatus().state).toBe("error");

    const retried = await controller.applySettings(settings);
    expect(retried.reconciled).toBe(true);
    expect(retried.succeeded).toBe(true);
    expect(scripts).toHaveLength(3);
  });

  it("transparentGatewayEnabled=falseの場合、撤去のみ行いapplyは実行しない", async () => {
    const { runNft, scripts } = makeRecordingRunNft();
    const controller = new GatewayController("eth0", "eth0", runNft);

    const outcome = await controller.applySettings({ transparentGatewayEnabled: false, killSwitch: true });

    expect(outcome.succeeded).toBe(true);
    expect(outcome.applied).toBe(false);
    expect(outcome.apply).toBeUndefined();
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toBe(buildTeardownScript());
  });

  it("lanIface未設定の場合、transparentGatewayEnabled=trueでも撤去のみで終える", async () => {
    const { runNft, scripts } = makeRecordingRunNft();
    const controller = new GatewayController(undefined, undefined, runNft);

    const outcome = await controller.applySettings({ transparentGatewayEnabled: true, killSwitch: true });

    expect(outcome.applied).toBe(false);
    expect(scripts).toHaveLength(1);
  });

  it("transparentGatewayEnabled=trueかつVPN未接続の場合、撤去と適用を1回のnft呼び出し（原子的置換）で行う", async () => {
    const { runNft, scripts } = makeRecordingRunNft();
    const controller = new GatewayController("eth0", "eth0", runNft);

    const outcome = await controller.applySettings({ transparentGatewayEnabled: true, killSwitch: true });

    expect(outcome.succeeded).toBe(true);
    expect(outcome.applied).toBe(true);
    expect(scripts).toHaveLength(1);
    // 同一スクリプト内で「add→delete→add」の順に並び、フィルタ不在の瞬間ができない。
    expect(scripts[0].indexOf("delete table")).toBeGreaterThan(scripts[0].indexOf("add table"));
    expect(scripts[0].lastIndexOf("add table")).toBeGreaterThan(scripts[0].indexOf("delete table"));
    // DNAT済み通信用のacceptを除き、インターフェース間転送のacceptルールが無いこと（フェイルクローズ）。
    expect(scripts[0]).not.toMatch(/iifname "eth0" oifname .* accept/);
  });

  it("VPNインターフェースが変化した場合のみ再構成し、同じ値の再通知は無視する", async () => {
    const { runNft, scripts } = makeRecordingRunNft();
    const controller = new GatewayController("eth0", "eth0", runNft);
    await controller.applySettings({ transparentGatewayEnabled: true, killSwitch: true });
    scripts.length = 0;

    await controller.updateVpnInterface("tun0");
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain('oifname "tun0" masquerade');

    scripts.length = 0;
    await controller.updateVpnInterface("tun0");
    expect(scripts).toHaveLength(0);
  });

  it("VPN切断検知（updateVpnInterface(undefined)）でacceptルールが撤去される（Kill Switch）", async () => {
    const { runNft, scripts } = makeRecordingRunNft();
    const controller = new GatewayController("eth0", "eth0", runNft);
    await controller.applySettings({ transparentGatewayEnabled: true, killSwitch: true });
    await controller.updateVpnInterface("tun0");
    scripts.length = 0;

    const outcome = await controller.updateVpnInterface(undefined);

    expect(outcome.apply?.exitCode).toBe(0);
    // DNAT済み通信用のacceptを除き、インターフェース間転送のacceptルールが無いこと（フェイルクローズ）。
    expect(scripts[0]).not.toMatch(/iifname "eth0" oifname .* accept/);
  });

  it("設定が前回成功した適用と同じ場合、定期再通知ではnftを触らない。最初の通知は必ず適用する", async () => {
    const { runNft, scripts } = makeRecordingRunNft();
    const controller = new GatewayController("eth0", "eth0", runNft);
    const settings = { transparentGatewayEnabled: true, killSwitch: true };

    const first = await controller.applySettings(settings);
    expect(first.reconciled).toBe(true);
    expect(scripts).toHaveLength(1);

    const second = await controller.applySettings({ ...settings });
    expect(second.reconciled).toBe(false);
    expect(second.applied).toBe(true);
    expect(scripts).toHaveLength(1);

    const third = await controller.applySettings({ ...settings, killSwitch: false });
    expect(third.reconciled).toBe(true);
    expect(scripts).toHaveLength(2);
  });

  it("前回のnft適用が失敗していれば、同じ設定の再通知でも再試行する", async () => {
    let call = 0;
    const scripts: string[] = [];
    const runNft = async (script: string): Promise<NftResult> => {
      scripts.push(script);
      call += 1;
      return { exitCode: call === 1 ? 1 : 0, stdout: "", stderr: "" };
    };
    const controller = new GatewayController("eth0", "eth0", runNft);
    const settings = { transparentGatewayEnabled: true, killSwitch: true };

    expect((await controller.applySettings(settings)).applied).toBe(false);
    expect((await controller.applySettings(settings)).applied).toBe(true);
    expect(scripts).toHaveLength(2);
  });

  describe("getStatus", () => {
    const enabledKs = { transparentGatewayEnabled: true, killSwitch: true };

    it("設定受信前（起動直後）は stopped を返す", () => {
      const controller = new GatewayController("eth0", "eth0", makeRecordingRunNft().runNft);
      expect(controller.getStatus()).toEqual({ state: "stopped", killSwitchBlocking: false });
    });

    it("transparentGatewayEnabled=false は stopped（VPN接続中ならIF名は返す）", async () => {
      const controller = new GatewayController("eth0", "eth0", makeRecordingRunNft().runNft);
      await controller.applySettings({ transparentGatewayEnabled: false, killSwitch: true });
      await controller.updateVpnInterface("tun0");
      expect(controller.getStatus()).toEqual({ state: "stopped", vpnInterface: "tun0", killSwitchBlocking: false });
    });

    it("有効設定でlanIface未設定は unconfigured", async () => {
      const controller = new GatewayController(undefined, undefined, makeRecordingRunNft().runNft);
      await controller.applySettings(enabledKs);
      expect(controller.getStatus().state).toBe("unconfigured");
    });

    it("有効・VPN未接続・killSwitch=true は active かつ killSwitchBlocking=true", async () => {
      const controller = new GatewayController("eth0", "eth0", makeRecordingRunNft().runNft);
      await controller.applySettings(enabledKs);
      expect(controller.getStatus()).toEqual({ state: "active", killSwitchBlocking: true });
    });

    it("有効・VPN未接続・killSwitch=false は active かつ遮断なし・WAN IF名を返す（フェイルオープン）", async () => {
      const controller = new GatewayController("eth0", "eth0", makeRecordingRunNft().runNft);
      await controller.applySettings({ transparentGatewayEnabled: true, killSwitch: false });
      expect(controller.getStatus()).toEqual({
        state: "active",
        wanInterface: "eth0",
        killSwitchBlocking: false,
      });
    });

    it("有効・VPN接続中は active・遮断なしでIF名を返し、切断すると遮断中になる", async () => {
      const controller = new GatewayController("eth0", "eth0", makeRecordingRunNft().runNft);
      await controller.applySettings(enabledKs);
      await controller.updateVpnInterface("tun0");
      expect(controller.getStatus()).toEqual({ state: "active", vpnInterface: "tun0", killSwitchBlocking: false });
      await controller.updateVpnInterface(undefined);
      expect(controller.getStatus()).toEqual({ state: "active", killSwitchBlocking: true });
    });

    it("直近のnft適用が失敗していれば error（activeと断定しない）", async () => {
      const runNft = async (): Promise<NftResult> => ({ exitCode: 1, stdout: "", stderr: "boom" });
      const controller = new GatewayController("eth0", "eth0", runNft);
      await controller.applySettings(enabledKs);
      expect(controller.getStatus().state).toBe("error");
    });
  });
});

describe("GatewayController: ドメイン迂回・DNSリダイレクト", () => {
  function setup(options: { policyOk?: boolean } = {}) {
    const scripts: string[] = [];
    const policyCalls: boolean[] = [];
    const events: Record<string, unknown>[] = [];
    const controller = new GatewayController(
      "eth0",
      "eth0",
      async (script) => {
        scripts.push(script);
        return { exitCode: 0, stdout: "", stderr: "" };
      },
      {
        policyRouting: {
          sync: async (active) => {
            policyCalls.push(active);
            return options.policyOk ?? true;
          },
        },
        explicitProxyUid: 10001,
        onEvent: (event) => events.push(event),
      },
    );
    return { controller, scripts, policyCalls, events };
  }

  it("透過ゲートウェイ無効でも、迂回が有効ならテーブル（迂回の要素のみ）とポリシールーティングを構成する", async () => {
    const { controller, scripts, policyCalls } = setup();
    await controller.applySettings({ transparentGatewayEnabled: false, killSwitch: true, dns: { bypassEnabled: true } });
    expect(scripts).toHaveLength(1);
    expect(scripts[0]).toContain("bypass_mark_output");
    expect(scripts[0]).not.toContain("forward");
    expect(policyCalls).toEqual([true]);
  });

  it("迂回もDNSリダイレクトも透過ゲートウェイも無効なら、テーブルを撤去しポリシールーティングも外す", async () => {
    const { controller, scripts, policyCalls } = setup();
    await controller.applySettings({ transparentGatewayEnabled: false, killSwitch: true, dns: { bypassEnabled: false } });
    expect(scripts).toEqual([buildTeardownScript()]);
    expect(policyCalls).toEqual([false]);
  });

  it("DNSリダイレクトだけ有効でも、テーブルを構成する", async () => {
    const { controller, scripts } = setup();
    await controller.applySettings({
      transparentGatewayEnabled: false,
      killSwitch: true,
      dns: { bypassEnabled: false, redirect: { listenAddress: "192.168.3.240", port: 53, excludedCidrs: [] } },
    });
    expect(scripts[0]).toContain("dns_redirect");
    expect(scripts[0]).not.toContain("bypass4");
  });

  it("迂回対象の登録: 適用済みならsetへ追加し、その後の再構成で引き継ぐ", async () => {
    const { controller, scripts } = setup();
    await controller.applySettings({ transparentGatewayEnabled: true, killSwitch: true, dns: { bypassEnabled: true } });
    await controller.addBypass([{ address: "192.0.2.1", ttl: 60 }]);
    expect(scripts.at(-1)).toBe("add element inet vpngwgui bypass4 { 192.0.2.1 timeout 120s }\n");
    expect(controller.bypassEntryCount()).toBe(1);

    await controller.updateVpnInterface("tun0");
    expect(scripts.at(-1)).toMatch(/add element inet vpngwgui bypass4 \{ 192\.0\.2\.1 timeout (119|120)s \}/);
  });

  it("迂回が無効なときの登録は、nftを触らない", async () => {
    const { controller, scripts } = setup();
    await controller.applySettings({ transparentGatewayEnabled: true, killSwitch: true });
    const before = scripts.length;
    await controller.addBypass([{ address: "192.0.2.1", ttl: 60 }]);
    expect(scripts).toHaveLength(before);
  });

  it("設定が同じなら再構成しない。迂回・リダイレクトの設定が変われば再構成する", async () => {
    const { controller, scripts } = setup();
    const settings = { transparentGatewayEnabled: true, killSwitch: true, dns: { bypassEnabled: true } };
    await controller.applySettings(settings);
    await controller.applySettings({ ...settings, dns: { bypassEnabled: true } });
    expect(scripts).toHaveLength(1);
    await controller.applySettings({ ...settings, dns: { bypassEnabled: false } });
    expect(scripts).toHaveLength(2);
  });

  it("ポリシールーティングを整えられなければ監査イベントを出す。再適用のたびに整え直す", async () => {
    const { controller, policyCalls, events } = setup({ policyOk: false });
    await controller.applySettings({ transparentGatewayEnabled: true, killSwitch: true, dns: { bypassEnabled: true } });
    await controller.reapply();
    expect(policyCalls).toEqual([true, true]);
    expect(events.some((event) => event.event === "bypass_routing_error")).toBe(true);
  });
});

describe("GatewayController の撤去のみの再適用（nft の撤去の結果）", () => {
  // 透過ゲートウェイも迂回も DNS リダイレクトも無い設定は、撤去のみの分岐に入る。
  const offSettings = { transparentGatewayEnabled: false, killSwitch: false } as const;

  // 撤去は add と delete を 1 つの命令にした原子的な形（テーブルが無くても delete の失敗にならない）。
  it("撤去の命令は、テーブルを作ってから消す形（テーブルが無くても失敗しない）", async () => {
    const scripts: string[] = [];
    const runNft = async (script: string): Promise<NftResult> => {
      scripts.push(script);
      return { exitCode: 0, stdout: "", stderr: "" };
    };
    const controller = new GatewayController("eth0", "eth0", runNft);

    await controller.applySettings(offSettings);

    expect(scripts).toEqual(["add table inet vpngwgui\ndelete table inet vpngwgui\n"]);
  });

  // 実物（検証サーバの nft の出力）: テーブルが無いときに delete だけを流すと、位置情報付きの失敗になる。
  const REAL_ABSENT = "/dev/stdin:1:19-35: Error: Could not process rule: No such file or directory\ndelete table inet vpngwgui\n                  ^^^^^^^^^^^^^^^^^\n";

  it("実物の文言（位置情報・Could not process rule 付き）の対象テーブルの不在は、撤去の成功として扱う", async () => {
    const runNft = async (): Promise<NftResult> => ({ exitCode: 1, stdout: "", stderr: REAL_ABSENT });
    const controller = new GatewayController("eth0", "eth0", runNft);

    const outcome = await controller.applySettings(offSettings);

    expect(outcome.succeeded).toBe(true);
  });

  it("テーブルが無い（No such file or directory）ときの撤去は正常として成功にする", async () => {
    const reconciled: Array<{ ok: boolean; error?: string }> = [];
    // nft が対象のテーブルの不在を報告するときの形（エラーの行と、失敗した命令の行）。
    const runNft = async (): Promise<NftResult> => ({ exitCode: 1, stdout: "", stderr: "Error: No such file or directory\ndelete table inet vpngwgui\n^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^\n" });
    const controller = new GatewayController("eth0", "eth0", runNft, { onReconcileResult: (result) => reconciled.push(result) });

    const outcome = await controller.applySettings(offSettings);

    expect(outcome.succeeded).toBe(true);
    expect(reconciled).toEqual([{ ok: true }]);
  });

  it("撤去が成功（終了コード 0・標準エラーなし）なら成功として返す", async () => {
    const runNft = async (): Promise<NftResult> => ({ exitCode: 0, stdout: "", stderr: "" });
    const controller = new GatewayController("eth0", "eth0", runNft);

    const outcome = await controller.applySettings(offSettings);

    expect(outcome.succeeded).toBe(true);
  });

  it("テーブルがあるのに撤去が失敗したら（権限などの理由）、失敗として返し、失敗を通知する", async () => {
    const reconciled: Array<{ ok: boolean; error?: string }> = [];
    const runNft = async (): Promise<NftResult> => ({ exitCode: 1, stdout: "", stderr: "Error: Could not process rule: Operation not permitted" });
    const controller = new GatewayController("eth0", "eth0", runNft, { onReconcileResult: (result) => reconciled.push(result) });

    const outcome = await controller.applySettings(offSettings);

    expect(outcome.succeeded).toBe(false);
    expect(outcome.applied).toBe(false);
    expect(reconciled).toEqual([{ ok: false }]);
  });

  it("撤去が失敗したあとの同じ設定の再通知は前回の成功扱いにせず、nft を再試行する", async () => {
    const scripts: string[] = [];
    const results: NftResult[] = [
      { exitCode: 1, stdout: "", stderr: "Error: Could not process rule: Operation not permitted" },
      { exitCode: 0, stdout: "", stderr: "" },
    ];
    const runNft = async (script: string): Promise<NftResult> => {
      scripts.push(script);
      return results.shift() ?? { exitCode: 0, stdout: "", stderr: "" };
    };
    const controller = new GatewayController("eth0", "eth0", runNft);

    await controller.applySettings(offSettings);
    const second = await controller.applySettings(offSettings);

    expect(scripts).toHaveLength(2);
    expect(second.succeeded).toBe(true);
    expect(second.reconciled).toBe(true);
  });

  it.each([
    ["別の理由の No such file or directory（sudo の失敗など）", "sudo: nft: No such file or directory"],
    ["別の表の不在（対象の表ではない）", "Error: No such file or directory\ndelete table inet other\n^^^^^^^^^^^^^^^^^^^^^^^^\n"],
    ["テーブル名を含まない不在の表示", "Error: No such file or directory\n"],
    ["権限の失敗（Operation not permitted）", "Error: Could not process rule: Operation not permitted"],
    ["実物の形だが、対象が類似名の別テーブル（vpngwgui_guard）", "/dev/stdin:1:1-36: Error: Could not process rule: No such file or directory\ndelete table inet vpngwgui_guard\n^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^\n"],
  ])("対象テーブルの不在でない %s は、失敗として返す", async (_label, stderr) => {
    const runNft = async (): Promise<NftResult> => ({ exitCode: 1, stdout: "", stderr });
    const controller = new GatewayController("eth0", "eth0", runNft);

    const outcome = await controller.applySettings(offSettings);

    expect(outcome.succeeded).toBe(false);
  });

  it("nft の実行ファイルや sudo が見つからない（起動に失敗）は、失敗として返す", async () => {
    const runNft = async (): Promise<NftResult> => ({ exitCode: -1, stdout: "", stderr: "spawn sudo ENOENT" });
    const controller = new GatewayController("eth0", "eth0", runNft);

    const outcome = await controller.applySettings(offSettings);

    expect(outcome.succeeded).toBe(false);
  });

  // 標準入力から読んだ命令の診断は、位置情報の接頭辞を持つ（/dev/stdin:行:列-列: ...）。
  const positioned = "/dev/stdin:1:1-29: Error: No such file or directory\ndelete table inet vpngwgui\n^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^\n";

  it("位置情報付きの対象テーブルの不在は、撤去も同じ設定の再送も成功にする", async () => {
    const scripts: string[] = [];
    const runNft = async (script: string): Promise<NftResult> => {
      scripts.push(script);
      return { exitCode: 1, stdout: "", stderr: positioned };
    };
    const controller = new GatewayController("eth0", "eth0", runNft);

    const first = await controller.applySettings(offSettings);
    const second = await controller.applySettings(offSettings);

    expect(first.succeeded).toBe(true);
    expect(second.succeeded).toBe(true);
    expect(scripts).toEqual(["add table inet vpngwgui\ndelete table inet vpngwgui\n"]);
  });

  it("類似名の別テーブル（vpngwgui_guard）の不在は、対象の不在として扱わず失敗にする（文言が位置情報付きでも）", async () => {
    const runNft = async (): Promise<NftResult> => ({
      exitCode: 1,
      stdout: "",
      stderr: "/dev/stdin:1:1-36: Error: No such file or directory\ndelete table inet vpngwgui_guard\n^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^^\n",
    });
    const controller = new GatewayController("eth0", "eth0", runNft);

    const outcome = await controller.applySettings(offSettings);

    expect(outcome.succeeded).toBe(false);
  });

  it("起動失敗（終了コード -1）は、文言が対象テーブルの不在に見えても失敗にする", async () => {
    const runNft = async (): Promise<NftResult> => ({ exitCode: -1, stdout: "", stderr: positioned });
    const controller = new GatewayController("eth0", "eth0", runNft);

    const outcome = await controller.applySettings(offSettings);

    expect(outcome.succeeded).toBe(false);
  });
});
