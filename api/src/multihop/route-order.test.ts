// 責務: 経路の接続と切断の順序を確かめる（設計: 段の位置は外側を 1、出口を n。接続は位置の昇順（1 から n、外側から）、切断は位置の降順（n から 1、内側から））。ログイン確認の順も接続と同じく昇順にする。ポートは記録だけする偽で模擬する。
import { describe, expect, it } from "vitest";
import { RouteController, type RoutePorts, type RouteStage } from "./route-controller.js";
import type { ChainPlan, HopPlan } from "./chain-planner.js";

function hop(position: number, hopId: string, selection: "manual" | "random" = "manual"): HopPlan {
  return { position, hopId, provider: "vendora", deviceId: `dev-${hopId}`, locationId: `loc-${position}`, selection, onFailure: "blockAll" };
}
const plan: ChainPlan = {
  hops: [hop(1, "hop1"), hop(2, "hop2")],
  exit: { position: 3, hopId: "exit", provider: "vendora", deviceId: "dev-exit", selection: "manual", onFailure: "blockAll" },
};

function rig(options: { connectFails?: number[] } = {}) {
  const calls: string[] = [];
  const ports: RoutePorts = {
    async place(stage: RouteStage, placement) {
      calls.push(`place ${stage.position} ${placement === undefined ? "idle" : "at"}`);
      return { status: "done" } as never;
    },
    async checkStage(stage: RouteStage) {
      calls.push(`check ${stage.position}`);
      return { login: "loggedIn", restricted: false };
    },
    async applyChain(request) {
      calls.push(`chain ${request.length} ${request.traffic}`);
      return { ok: true, mtu: 1400 };
    },
    async connect(stage: RouteStage) {
      calls.push(`connect ${stage.position}`);
      if (options.connectFails?.includes(stage.position)) throw new Error("connect failed");
    },
    async disconnect(stage: RouteStage) {
      calls.push(`disconnect ${stage.position}`);
    },
    audit() {},
  };
  return { calls, ports };
}

describe("経路の接続と切断の順序（設計の段の位置: 外側 1 から出口 n）", () => {
  it("確立は、確認も接続も位置の昇順（1 から n、外側から）で行う", async () => {
    const r = rig();
    const result = await new RouteController(r.ports).establish(plan, true);
    expect(result.ok).toBe(true);
    expect(r.calls.filter((call) => call.startsWith("check"))).toEqual(["check 1", "check 2", "check 3"]);
    expect(r.calls.filter((call) => call.startsWith("connect"))).toEqual(["connect 1", "connect 2", "connect 3"]);
  });

  it("中段（位置 2）の接続が失敗したら、接続済みの段（位置 1）を内側（位置の大きい側）から切断し、位置 3 は試みない", async () => {
    const r = rig({ connectFails: [2] });
    const result = await new RouteController(r.ports).establish(plan, true);
    expect(result).toMatchObject({ ok: false, failure: { position: 2, reason: "connect-failed" } });
    expect(r.calls).not.toContain("connect 3");
    expect(r.calls.filter((call) => call.startsWith("disconnect"))).toEqual(["disconnect 2", "disconnect 1"]);
  });

  it("切断は位置の降順（n から 1、内側から）で行う", async () => {
    const r = rig();
    await new RouteController(r.ports).disconnect([
      { position: 1, deviceId: "dev-hop1", provider: "vendora", hopId: "hop1" },
      { position: 2, deviceId: "dev-hop2", provider: "vendora", hopId: "hop2" },
      { position: 3, deviceId: "dev-exit", provider: "vendora", hopId: "exit" },
    ]);
    expect(r.calls.filter((call) => call.startsWith("disconnect"))).toEqual(["disconnect 3", "disconnect 2", "disconnect 1"]);
  });
});
