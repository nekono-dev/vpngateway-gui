// 責務: 多段の経路の確立の途中と失敗のときの、通信の扱いを確かめる。Kill Switch が入なら全段がつながるまで止め、切ならつながった段から順に出す。

import { describe, expect, it, vi } from "vitest";
import type { ChainPlan, HopPlan } from "./chain-planner.js";
import { RouteController, type RouteChainRequest, type RoutePorts } from "./route-controller.js";

const hop = (hopId: string, position: number): HopPlan => ({ position, hopId, deviceId: `dev-${hopId}`, provider: "provider-a", locationId: `place-${position}`, selection: "manual", onFailure: "blockAll" });
const plan: ChainPlan = { hops: [hop("hop-1", 1), hop("hop-2", 2)], exit: hop("exit", 3) };

/** broken の段はつながらない経路。proxy へ送った通信の扱い（open は段の位置つき）と、接続・切断した段を記録する。 */
function setup(allowPartial: boolean, broken?: string) {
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
  };
  return { controller: new RouteController(ports), traffic, connects, disconnects };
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

  it("複数の段が同時に切れたら、最も入口側の段の指定に従い、その段だけを外す", async () => {
    const at = "2026-01-01T00:00:00.000Z";
    const drop = async (onFailure: Array<HopPlan["onFailure"]>, lost: number[]) => {
      const hops = plan.hops.map((item, index) => ({ ...item, onFailure: onFailure[index] }));
      const spec = { exit: {}, hops: hops.map(({ hopId, provider, locationId }, index) => ({ hopId, provider, selection: "manual" as const, manualLocationId: locationId ?? "", onFailure: onFailure[index] })) };
      const { controller, connects } = setup(false);
      const route = await controller.handleDrop({ version: 1, intent: "connected", multiHop: true, stageCount: 3, spec, plan: { hops, exit: plan.exit } }, lost, at);
      return { intent: route.intent, hops: route.plan?.hops.map((item) => item.hopId), drop: route.lastDrop, connects };
    };
    // 2 段目が切れ、出口が巻き込まれた。2 段目だけを外し、出口をつなぎ直す。
    expect(await drop(["blockAll", "dropHop"], [3, 2])).toEqual({ intent: "connected", hops: ["hop-1"], drop: { position: 2, hopId: "hop-2", action: "continued", at }, connects: ["exit"] });
    // 1 段目が切れ、先の全段が巻き込まれた。2 段目は残す。
    expect(await drop(["dropHop", "blockAll"], [1, 2, 3])).toMatchObject({ intent: "connected", hops: ["hop-2"], drop: { position: 1 }, connects: ["hop-2", "exit"] });
    // 原因が遮断指定の段か出口なら、遮断する。
    expect(await drop(["blockAll", "dropHop"], [1, 2, 3])).toMatchObject({ intent: "blocked", drop: { position: 1, action: "blocked" }, connects: [] });
    expect(await drop(["dropHop", "dropHop"], [3])).toMatchObject({ intent: "blocked", drop: { hopId: "exit" }, connects: [] });
  });
});
