// 責務: GatewayController の出口の形（setExitBridge、仮想ネットワークの出口）の試験。nft は偽の実行関数で受け、生成されたスクリプトを確かめる。
// 既存の出口の経路（exitGatewayState）との併用はしない（出口の形を指定したら、そちらは使わない）。

import { describe, expect, it, vi } from "vitest";
import { GatewayController } from "./gateway-controller.js";
import { GATEWAY_TABLE_NAME } from "./ruleset.js";
import type { NftResult } from "./nft-client.js";

function recording() {
  const scripts: string[] = [];
  const runNft = async (script: string): Promise<NftResult> => {
    scripts.push(script);
    return { exitCode: 0, stdout: "", stderr: "" };
  };
  return { runNft, scripts };
}

describe("GatewayController.setExitBridge（出口の網の形）", () => {
  it("open を指定すると、LAN から出口の網への通信だけを通すスクリプトを適用する", async () => {
    const { runNft, scripts } = recording();
    const controller = new GatewayController("enp1s0", "enp1s0", runNft);

    const outcome = await controller.setExitBridge({ mode: "open", bridgeIface: "vgw-l1" });

    expect(outcome.succeeded).toBe(true);
    expect(outcome.applied).toBe(true);
    expect(scripts.at(-1)).toContain('add rule inet vpngwgui forward iifname "enp1s0" oifname "vgw-l1" accept');
    expect(scripts.at(-1)).toContain(`add rule inet ${GATEWAY_TABLE_NAME} forward iifname "enp1s0" drop`);
  });

  it("透過ゲートウェイの設定が無効でも、出口の形を指定すれば出口の規則を適用する（transparentGateway を強制する）", async () => {
    const { runNft, scripts } = recording();
    const controller = new GatewayController("enp1s0", "enp1s0", runNft);
    await controller.applySettings({ transparentGatewayEnabled: false, killSwitch: true });

    const outcome = await controller.setExitBridge({ mode: "open", bridgeIface: "vgw-out" });

    expect(outcome.succeeded).toBe(true);
    expect(scripts.at(-1)).toContain('oifname "vgw-out" accept');
  });

  it("出口の形を指定すると、既存の出口の経路（exitGatewayState）は呼ばず、旧形式の規則も足さない", async () => {
    const { runNft, scripts } = recording();
    const exitGatewayState = vi.fn(async () => ({ connected: true, bridgeIface: "br-old", address: "10.70.0.2" }));
    const controller = new GatewayController("enp1s0", "enp1s0", runNft, { exitGatewayState });

    await controller.setExitBridge({ mode: "blocked", bridgeIface: "vgw-l1" });

    expect(exitGatewayState).not.toHaveBeenCalled();
    expect(scripts.at(-1)).not.toContain("br-old");
    expect(scripts.at(-1)).not.toContain("vpngw_multihop");
  });

  it("VPN トンネルが接続中でも、出口の形の規則には VPN の規則を混ぜない（併用しない）", async () => {
    const { runNft, scripts } = recording();
    const controller = new GatewayController("enp1s0", "enp1s0", runNft);
    await controller.updateVpnInterface("tun0");

    const outcome = await controller.setExitBridge({ mode: "open", bridgeIface: "vgw-l1" });

    expect(outcome.succeeded).toBe(true);
    expect(scripts.at(-1)).not.toContain("tun0");
    expect(scripts.at(-1)).toContain('oifname "vgw-l1" accept');
  });

  it("同じ出口の形を続けて指定しても、nft を再適用しない", async () => {
    const { runNft, scripts } = recording();
    const controller = new GatewayController("enp1s0", "enp1s0", runNft);
    await controller.setExitBridge({ mode: "open", bridgeIface: "vgw-l1" });
    const count = scripts.length;

    const outcome = await controller.setExitBridge({ mode: "open", bridgeIface: "vgw-l1" });

    expect(outcome.reconciled).toBe(false);
    expect(scripts).toHaveLength(count);
  });

  it("出口の形を undefined に戻すと、出口の規則が消える", async () => {
    const { runNft, scripts } = recording();
    const controller = new GatewayController("enp1s0", "enp1s0", runNft);
    await controller.setExitBridge({ mode: "open", bridgeIface: "vgw-l1" });

    await controller.setExitBridge(undefined);

    expect(scripts.at(-1)).not.toContain("vgw-l1");
  });

  it("検証の照合に使う状態に、出口の形を含める", async () => {
    const { runNft } = recording();
    const controller = new GatewayController("enp1s0", "enp1s0", runNft);
    await controller.setExitBridge({ mode: "blocked", bridgeIface: "vgw-out" });

    expect(controller.getVerificationState().exitBridge).toEqual({ mode: "blocked", bridgeIface: "vgw-out" });
  });
});
