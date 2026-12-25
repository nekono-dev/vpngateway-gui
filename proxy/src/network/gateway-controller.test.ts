// 責務: 稼働状況の「遮断中」の表示が、段コンテナの経路の実際の通し方と一致することを確かめる。

import { describe, expect, it } from "vitest";
import { GatewayController } from "./gateway-controller.js";

const status = async (killSwitch: boolean, mode?: "open" | "blocked" | "off") => {
  const controller = new GatewayController("eth0", "eth0", async () => ({ exitCode: 0, stdout: "", stderr: "" }));
  await controller.applySettings({ transparentGatewayEnabled: true, killSwitch });
  if (mode !== undefined) await controller.setExitBridge({ mode, bridgeIface: "vgw-l1" });
  return controller.getStatus();
};

describe("GatewayController.getStatus", () => {
  it("出口の段へ通している間は、Kill Switch がオンでも遮断中にせず、オフでも実回線の表示を出さない", async () => {
    expect(await status(true, "open")).toEqual({ state: "active", killSwitchBlocking: false });
    expect(await status(false, "open")).toEqual({ state: "active", killSwitchBlocking: false });
  });

  it("経路が遮断を指定している間は、Kill Switch がオフでも遮断中にする", async () => {
    expect(await status(false, "blocked")).toEqual({ state: "active", killSwitchBlocking: true });
  });

  it("経路が無いときは Kill Switch の設定に従う", async () => {
    expect(await status(true, "off")).toEqual({ state: "active", killSwitchBlocking: true });
    expect(await status(false)).toEqual({ state: "active", killSwitchBlocking: false, wanInterface: "eth0" });
  });
});
