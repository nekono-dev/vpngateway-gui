// 責務: ConnectionMonitor の判定（1 回・2 回の規則）、10 秒間隔、切断の検知を出口の処理（handleDisconnected）へ渡すこと、Kill Switch の入・切ごとの送り直しと観測の通信、段がないときの送り直し、後始末を時計を差し替えて検証する。

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChainObservation, ConnectionMonitor, routeContent, type MonitorPorts } from "./connection-monitor.js";
import type { RouteChainOutcome, RouteChainRequest, RouteStage } from "./route-controller.js";
import { singleExitRoute, type RouteRecord } from "./route-store.js";

function connectedRoute(): RouteRecord {
  return singleExitRoute("connected", { provider: "p", deviceId: "dev-exit", locationId: "jp-tokyo" });
}

// 偽の口と、時計を差し替えて監視を動かす土台。handleDisconnected は出口の切断の処理の偽（意図を切断にする）。
function harness(initial: RouteRecord, options: { killSwitch?: boolean; intervalMs?: number } = {}) {
  let route: RouteRecord = initial;
  let killSwitch = options.killSwitch ?? false;
  const applied: RouteChainRequest[] = [];
  const observation = new ChainObservation();
  const queue: Array<"connected" | "disconnected" | "throw"> = [];
  const queryStage = vi.fn(async (_stage: RouteStage): Promise<"connected" | "disconnected"> => {
    const next = queue.shift() ?? "connected";
    if (next === "throw") throw new Error("vendor output with secret");
    return next;
  });
  let applyOutcome: RouteChainOutcome = { ok: true };
  const applyChain = vi.fn(async (request: RouteChainRequest): Promise<RouteChainOutcome> => {
    applied.push(request);
    return applyOutcome;
  });
  const handleDisconnected = vi.fn(async () => {
    route = { ...route, intent: "disconnected" };
  });
  const ports: MonitorPorts = {
    loadRoute: () => route,
    killSwitch: () => killSwitch,
    queryStage,
    applyChain,
    handleDisconnected,
    run: (task) => task(),
  };
  const monitor = new ConnectionMonitor(ports, { observation, ...(options.intervalMs === undefined ? {} : { intervalMs: options.intervalMs }) });
  return {
    monitor,
    observation,
    queryStage,
    applyChain,
    handleDisconnected,
    applied,
    script: (...results: Array<"connected" | "disconnected" | "throw">) => queue.push(...results),
    setKillSwitch: (value: boolean) => { killSwitch = value; },
    setApplyOutcome: (outcome: RouteChainOutcome) => { applyOutcome = outcome; },
  };
}

describe("routeContent（今の意図から決まる送り直しの内容）", () => {
  it("接続中は全段を段数つきで、通信は open にする", () => {
    expect(routeContent(connectedRoute())).toEqual({ stages: [{ deviceId: "dev-exit", provider: "p" }], length: 1, traffic: "open" });
  });

  it("切断の意図は段なしの off にする（通信を止めるかは proxy が全体の Kill Switch の設定で決める）", () => {
    const disconnected: RouteRecord = { version: 1, intent: "disconnected" };
    expect(routeContent(disconnected)).toEqual({ stages: [], length: 1, traffic: "off" });
  });

  it("段数 1 の遮断の意図は段なしの off にする（通信の扱いは Kill Switch に従う）", () => {
    const blocked = singleExitRoute("blocked", { provider: "p", deviceId: "dev-exit" });
    expect(routeContent(blocked)).toEqual({ stages: [], length: 1, traffic: "off" });
  });

  it("多段（入口のある計画）の遮断の意図は段なしで blocked にする", () => {
    const blocked = {
      ...singleExitRoute("blocked", { provider: "p", deviceId: "dev-exit" }),
      stageCount: 2,
      multiHop: true,
      plan: { hops: [{ position: 1, provider: "p", hopId: "hop1", deviceId: "dev-hop", selection: "manual" as const, onFailure: "blockAll" as const }], exit: singleExitRoute("blocked", { provider: "p", deviceId: "dev-exit" }).plan!.exit },
    };
    expect(routeContent(blocked)).toEqual({ stages: [], length: 1, traffic: "blocked" });
  });

  it("入口を外して 1 段になった多段の要求の遮断も、段なしで blocked にする（多段の要求のまま）", () => {
    const blocked = { ...singleExitRoute("blocked", { provider: "p", deviceId: "dev-exit" }), multiHop: true, stageCount: 1 };
    expect(routeContent(blocked)).toEqual({ stages: [], length: 1, traffic: "blocked" });
  });
});

describe("ConnectionMonitor の判定と間隔", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("10 秒ごとに 1 回だけ判定し、それより前には問い合わせない", async () => {
    const h = harness(connectedRoute());
    h.monitor.start();
    await vi.advanceTimersByTimeAsync(9_999);
    expect(h.queryStage).toHaveBeenCalledTimes(0);
    await vi.advanceTimersByTimeAsync(1);
    expect(h.queryStage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.queryStage).toHaveBeenCalledTimes(2);
    h.monitor.stop();
  });

  it("「接続していない」は 1 回で、出口の切断の処理に渡す", async () => {
    const h = harness(connectedRoute());
    h.script("disconnected");
    h.monitor.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.queryStage).toHaveBeenCalledTimes(1);
    expect(h.handleDisconnected).toHaveBeenCalledTimes(1);
    h.monitor.stop();
  });

  it("切断を検知したら、切れた段の位置を切断の処理に渡す（2 段の経路で出口が生きていれば入口の位置）", async () => {
    const exit = connectedRoute().plan!.exit;
    const twoStage: RouteRecord = {
      ...connectedRoute(),
      stageCount: 2,
      multiHop: true,
      plan: { hops: [{ position: 1, provider: "p", hopId: "hop1", deviceId: "dev-hop", selection: "manual" as const, onFailure: "dropHop" as const }], exit: { ...exit, position: 2 } },
    };
    const h = harness(twoStage);
    h.script("disconnected", "connected");
    h.monitor.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.handleDisconnected).toHaveBeenCalledWith([1]);
    h.monitor.stop();
  });

  it("コマンドの失敗は 1 回では切断にせず、続けて 2 回で切断の処理に渡す", async () => {
    const h = harness(connectedRoute());
    h.script("throw", "throw");
    h.monitor.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.handleDisconnected).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.handleDisconnected).toHaveBeenCalledTimes(1);
    h.monitor.stop();
  });

  it("失敗、成功、失敗は切断にしない（失敗の数は成功で数え直す）", async () => {
    const h = harness(connectedRoute());
    h.script("throw", "connected", "throw");
    h.monitor.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(h.queryStage).toHaveBeenCalledTimes(3);
    expect(h.handleDisconnected).not.toHaveBeenCalled();
    h.monitor.stop();
  });
});

describe("ConnectionMonitor の送り直しと Kill Switch", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("接続中で全段が接続なら、毎回 open の内容を送り直し、観測の通信を open にする", async () => {
    const h = harness(connectedRoute());
    h.monitor.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.applied.at(-1)).toEqual({ stages: [{ deviceId: "dev-exit", provider: "p" }], length: 1, traffic: "open" });
    expect(h.observation.traffic).toBe("open");
    expect(h.observation.hops.get(1)).toBe("connected");
    h.monitor.stop();
  });

  it("切断を検知した周期は出口の切断の処理に任せ、次の周期から段なしの off を送る（Kill Switch が入なら通信は遮断として観測）", async () => {
    const h = harness(connectedRoute(), { killSwitch: true });
    h.script("disconnected");
    h.monitor.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.handleDisconnected).toHaveBeenCalledTimes(1);
    expect(h.applied).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.applied.at(-1)).toEqual({ stages: [], length: 1, traffic: "off" });
    expect(h.observation.traffic).toBe("blocked");
    h.monitor.stop();
  });

  it("Kill Switch が切なら、検知後の観測の通信は直接（direct）になる", async () => {
    const h = harness(connectedRoute(), { killSwitch: false });
    h.script("disconnected");
    h.monitor.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.applied.at(-1)).toEqual({ stages: [], length: 1, traffic: "off" });
    expect(h.observation.traffic).toBe("direct");
    h.monitor.stop();
  });

  it("検知後に Kill Switch を入から切へ変えると、次の判定で観測の通信が直接になり、切断の処理は繰り返さない", async () => {
    const h = harness(connectedRoute(), { killSwitch: true });
    h.script("disconnected");
    h.monitor.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.observation.traffic).toBe("blocked");
    h.setKillSwitch(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.applied.at(-1)).toEqual({ stages: [], length: 1, traffic: "off" });
    expect(h.observation.traffic).toBe("direct");
    expect(h.handleDisconnected).toHaveBeenCalledTimes(1);
    expect(h.queryStage).toHaveBeenCalledTimes(1);
    h.monitor.stop();
  });

  it("切断後の遮断中（段数 1）は問い合わせをせず、段なしの off を送り直す（Kill Switch が切なら通信は直接）", async () => {
    const h = harness(singleExitRoute("blocked", { provider: "p", deviceId: "dev-exit" }), { killSwitch: false });
    h.monitor.start();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(h.queryStage).not.toHaveBeenCalled();
    expect(h.handleDisconnected).not.toHaveBeenCalled();
    expect(h.applied).toEqual([
      { stages: [], length: 1, traffic: "off" },
      { stages: [], length: 1, traffic: "off" },
    ]);
    h.monitor.stop();
  });

  it("送り直しが失敗しても例外を出さず、観測の通信は前のままで、次の判定で再び送る", async () => {
    const h = harness({ version: 1, intent: "disconnected" }, { killSwitch: false });
    h.setApplyOutcome({ ok: false, blocked: false });
    h.monitor.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.observation.traffic).toBeUndefined();
    h.setApplyOutcome({ ok: true });
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.applied).toHaveLength(2);
    expect(h.observation.traffic).toBe("direct");
    h.monitor.stop();
  });
});

describe("ConnectionMonitor の後始末", () => {
  beforeEach(() => { vi.useFakeTimers(); });
  afterEach(() => { vi.useRealTimers(); });

  it("stop のあとは判定も送り直しも起きず、動いているタイマーは残らない", async () => {
    const h = harness({ version: 1, intent: "disconnected" });
    h.monitor.start();
    h.monitor.stop();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.applyChain).not.toHaveBeenCalled();
  });

  it("start を二度呼んでも判定は二重にならない", async () => {
    const h = harness({ version: 1, intent: "disconnected" });
    h.monitor.start();
    h.monitor.start();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(h.applyChain).toHaveBeenCalledTimes(1);
    h.monitor.stop();
  });
});
