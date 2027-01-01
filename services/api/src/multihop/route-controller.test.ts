// 責務: 多段の経路の確立の途中と失敗のときの、通信の扱いを確かめる。Kill Switch が入なら全段がつながるまで止め、切ならつながった段から順に出す。

import { describe, expect, it, vi } from "vitest";
import type { ChainPlan, HopPlan } from "./chain-planner.js";
import { RouteController, type RouteChainRequest, type RoutePorts } from "./route-controller.js";

const hop = (hopId: string, position: number): HopPlan => ({ position, hopId, deviceId: `dev-${hopId}`, provider: "provider-a", locationId: `place-${position}`, selection: "manual" });
const plan: ChainPlan = { hops: [hop("hop-1", 1), hop("hop-2", 2)], exit: hop("exit", 3) };

/** broken の段はつながらない経路。proxy へ送った通信の扱い（open は段の位置つき）と、接続・切断した段を記録する。 */
function setup(allowPartial: boolean, broken?: string, allowDirect = true) {
  const traffic: string[] = [];
  const connects: string[] = [];
  const disconnects: string[] = [];
  const ports: RoutePorts = {
    place: async () => ({ status: "done" }),
    checkStage: async () => ({ login: "loggedIn", restricted: false }),
    applyChain: async (request: RouteChainRequest) => {
      const label = request.traffic === "open" ? `open:${request.openTo ?? request.length}/${request.stages.length}` : request.traffic;
      if (traffic.at(-1) !== label) traffic.push(label);
      return { ok: true };
    },
    connect: async (stage) => {
      connects.push(stage.hopId);
      if (stage.hopId === broken) throw new Error("failed");
    },
    disconnect: async (stage) => void disconnects.push(stage.hopId),
    audit: vi.fn(),
    allowPartial: () => allowPartial,
    allowDirect: () => allowDirect,
  };
  return { ports, controller: new RouteController(ports), traffic, connects, disconnects };
}

describe("RouteController", () => {
  it("Kill Switch が切なら、つながった段から順に通信を出す。入なら、全段がつながるまで止める", async () => {
    const off = setup(true);
    expect(await off.controller.establish(plan, true)).toEqual({ ok: true });
    expect(off.traffic).toEqual(["off", "open:1/3", "open:2/3", "open:3/3"]);

    const on = setup(false);
    expect(await on.controller.establish(plan, true)).toEqual({ ok: true });
    expect(on.traffic).toEqual(["blocked", "open:3/3"]);
  });

  it("段がつながらなければ上限まで試し、Kill Switch が切ならつながった段までで続ける。入なら遮断する", async () => {
    const off = setup(true, "exit");
    expect(await off.controller.establish(plan, true)).toEqual({ ok: true, partial: { reached: 2, position: 3, reason: "connect-failed" } });
    expect(off.connects).toEqual(["hop-1", "hop-2", "exit", "exit", "exit"]);
    expect(off.disconnects).toEqual(["exit"]);
    expect(off.traffic.at(-1)).toBe("open:2/2");

    const none = setup(true, "hop-1");
    expect(await none.controller.establish(plan, true)).toMatchObject({ ok: false, blocked: false });
    expect(none.traffic).toEqual(["off"]);

    const on = setup(false, "exit");
    expect(await on.controller.establish(plan, true)).toMatchObject({ ok: false, failure: { position: 3 }, blocked: true });
    expect(on.traffic).toEqual(["blocked"]);
  });

  it("つなぎ直しでは、残す段から通信を出し続ける", async () => {
    const { controller, traffic, connects, disconnects } = setup(true);
    const next: ChainPlan = { hops: [plan.hops[0], { ...plan.hops[1], locationId: "place-9" }], exit: plan.exit };
    expect(await controller.reroute(next, 2, { previous: plan, previouslyConnected: true })).toEqual({ ok: true });
    expect(traffic).toEqual(["open:1/1", "open:1/3", "open:2/3", "open:3/3"]);
    expect(connects).toEqual(["hop-2", "exit"]);
    expect(disconnects).toEqual(["exit", "hop-2"]);
  });

  it("段のログインを確かめられなければ、再起動して 1 回だけ確かめ直す", async () => {
    const restarted: string[] = [];
    const { ports, controller } = setup(false);
    ports.place = async (stage, _placement, { restart }) => { if (restart) restarted.push(stage.hopId); return { status: "done" }; };
    ports.checkStage = async (stage) => ({ login: stage.hopId !== "hop-1" || restarted.includes("hop-1") ? "loggedIn" : "unknown", restricted: false });
    expect(await controller.establish(plan, true)).toEqual({ ok: true });
    ports.checkStage = async () => ({ login: "unknown", restricted: false });
    expect(await controller.establish(plan, true)).toMatchObject({ ok: false, failure: { position: 1, reason: "login-unknown" } });
    expect(restarted).toEqual(["hop-1", "hop-1"]);
  });

  it("VPN なしで出すことを許さない設定では、1 段目がつながるまで止める", async () => {
    const { controller, traffic } = setup(true, undefined, false);
    expect(await controller.establish(plan, true)).toEqual({ ok: true });
    expect(traffic).toEqual(["blocked", "open:1/3", "open:2/3", "open:3/3"]);
  });

  it("切断の処理では、遮断を先に送ってから全段を切断し、最も入口側の段を原因として残す", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    const { controller, traffic, disconnects } = setup(false);
    const spec = { exit: {}, hops: plan.hops.map(({ hopId, provider, locationId }) => ({ hopId, provider, selection: "manual" as const, manualLocationId: locationId ?? "" })) };
    const route = await controller.handleDrop({ version: 1, intent: "connected", multiHop: true, stageCount: 3, spec, plan }, [3, 2], at, "blocked");
    expect(route).toMatchObject({ intent: "blocked", lastDrop: { position: 2, hopId: "hop-2", action: "blocked", at } });
    expect(traffic).toEqual(["blocked"]);
    expect(disconnects).toEqual(["exit", "hop-2", "hop-1"]);
  });
});
