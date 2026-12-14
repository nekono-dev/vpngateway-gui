// 責務: RouteController の呼び出し順・失敗の位置と理由・切断後の待機への復帰・秘密の伏せ字・proxy の受理の契約（段数と段の一覧）を、偽の proxy と偽の常駐処理で確かめる。

import { describe, expect, it } from "vitest";
import type { ChainPlan, HopPlan } from "./chain-planner.js";
import { RouteController, type RouteChainOutcome, type RouteChainRequest, type RoutePorts, type RouteStage, type RouteStageCheck } from "./route-controller.js";
import type { SlotRequestResult } from "./slot-request.js";

// 偽の端末の番号（11 桁の 16 進）。位置ごとに別の番号にする。
const deviceIds = ["aaaaaaaaaa1", "aaaaaaaaaa2", "aaaaaaaaaa3", "aaaaaaaaaa4"];

function hop(position: number, locationId?: string): HopPlan {
  return {
    position,
    locationId,
    provider: "vendora",
    hopId: position === 4 ? "exit" : `hop${position}`,
    deviceId: deviceIds[position - 1],
    selection: "manual",
    onFailure: "blockAll",
  };
}

/** 段数 n（出口を含む本数）の計画を作る。出口は自動接続（locationId なし）。 */
function planWithStages(stageCount: number): ChainPlan {
  const hops = Array.from({ length: stageCount - 1 }, (_, index) => hop(index + 1, `loc-${index + 1}`));
  return { hops, exit: hop(stageCount) };
}

/**
 * proxy（PUT /net/chain）の受理の契約を写したもの。実物は proxy/src/network/chain-gateway.ts の parseChainApplyRequest で、
 * 段なし（stages が空）か、段の数が length と一致すること、段の番号が重複しないこと、length が 1 以上の安全な整数であることを求める。
 * 同じ契約は proxy 側の試験（proxy/src/network/chain-apply-contract.test.ts）で実物のパーサーに通して確かめている。
 */
function contractViolation(request: RouteChainRequest): string | undefined {
  if (!Number.isSafeInteger(request.length) || request.length < 1) return "length";
  if (request.stages.length > 0 && request.stages.length !== request.length) return `stages ${request.stages.length} と length ${request.length} が不一致`;
  if (new Set(request.stages.map((stage) => stage.deviceId)).size !== request.stages.length) return "段の番号が重複";
  return undefined;
}

interface FakeOptions {
  // 位置（段の番号）ごとのログイン状態。既定は loggedIn。
  login?: Record<number, "loggedIn" | "notLoggedIn" | "unknown">;
  // 制限のあるプラン（接続先を選べない）の位置。
  restricted?: number[];
  // 1 回だけ失敗させる配置（"位置:idle" または "位置:at"）。
  placeFailOnce?: string[];
  // 接続が失敗する位置。
  connectFails?: number[];
  // 切断が失敗する位置（常に失敗）。
  disconnectFails?: number[];
  // 段を含む off の要求の、n 回目（1 始まり）を遮断を確認できた失敗にする。
  chainFailAtStep?: number;
  // 最後の open が失敗するか（遮断は確認できない）。
  openFails?: boolean;
  // 最初の段なしの要求が失敗するか。
  resetFails?: boolean;
  // 接続の失敗が秘密を含む例外のとき、その文字列。
  connectErrorMessage?: string;
}

function fakeRig(options: FakeOptions = {}) {
  const calls: string[] = [];
  const audit: Array<{ action: string; position: number; deviceId: string; result: string }> = [];
  const placeFailures = new Set(options.placeFailOnce ?? []);
  let offStepCount = 0;
  let resetCount = 0;

  const ports: RoutePorts = {
    async place(stage: RouteStage, placement, placeOptions): Promise<SlotRequestResult> {
      const mode = placement === undefined ? "idle" : "at";
      const restart = placeOptions.restart ? " restart" : "";
      calls.push(`place ${stage.position} ${mode}${restart}`);
      const key = `${stage.position}:${mode}`;
      if (placeFailures.has(key)) {
        placeFailures.delete(key);
        return { status: "failed", error: "placement refused" };
      }
      return { status: "done" };
    },
    async checkStage(stage: RouteStage): Promise<RouteStageCheck> {
      calls.push(`check ${stage.position}`);
      return {
        login: options.login?.[stage.position] ?? "loggedIn",
        restricted: options.restricted?.includes(stage.position) ?? false,
      };
    },
    async applyChain(request: RouteChainRequest): Promise<RouteChainOutcome> {
      calls.push(`chain ${request.stages.length} ${request.traffic}`);
      const violation = contractViolation(request);
      if (violation !== undefined) calls.push(`violation: ${violation}`);
      if (request.traffic === "open") {
        if (options.openFails) return { ok: false, blocked: false };
        return { ok: true, mtu: 1400 };
      }
      if (request.stages.length === 0) {
        resetCount += 1;
        if (resetCount === 1 && options.resetFails) return { ok: false, blocked: false };
        return { ok: true };
      }
      offStepCount += 1;
      if (offStepCount === options.chainFailAtStep) return { ok: false, blocked: true };
      return { ok: true };
    },
    async connect(stage: RouteStage) {
      calls.push(`connect ${stage.position}`);
      if (options.connectFails?.includes(stage.position)) {
        throw new Error(options.connectErrorMessage ?? "vendor refused");
      }
    },
    async disconnect(stage: RouteStage) {
      calls.push(`disconnect ${stage.position}`);
      if (options.disconnectFails?.includes(stage.position)) throw new Error("disconnect timed out");
    },
    audit(entry) {
      audit.push(entry);
    },
  };
  return { ports, calls, audit };
}

describe("RouteController.establish", () => {
  it("段数 1 は、段なしの要求、確認、配置、経路の適用、接続、通信の許可の順に実行する", async () => {
    const rig = fakeRig();
    const result = await new RouteController(rig.ports).establish(planWithStages(1));

    expect(result).toEqual({ ok: true, mtu: 1400 });
    expect(rig.calls).toEqual(["chain 0 off", "place 1 idle", "check 1", "place 1 at", "chain 1 off", "connect 1", "chain 1 open"]);
    expect(rig.audit).toEqual([{ action: "connect", position: 1, deviceId: deviceIds[0], result: "ok" }]);
  });

  it("段数 3 は全段の一覧（段数 3）を毎回送り、外側から順に接続してから通信を許可する", async () => {
    const rig = fakeRig();
    const result = await new RouteController(rig.ports).establish(planWithStages(3));

    expect(result).toEqual({ ok: true, mtu: 1400 });
    expect(rig.calls).toEqual([
      "chain 0 off",
      "place 1 idle", "place 2 idle", "place 3 idle",
      "check 1", "check 2", "check 3",
      "place 1 at", "place 2 at", "place 3 at",
      "chain 3 off", "connect 1",
      "chain 3 off", "connect 2",
      "chain 3 off", "connect 3",
      "chain 3 open",
    ]);
    expect(rig.audit.map((entry) => `${entry.action}:${entry.position}`)).toEqual(["connect:1", "connect:2", "connect:3"]);
  });

  it("ログインしていない段で止まり、proxy を段なしの off に戻し、全段を待機に戻して位置と理由を返す", async () => {
    const rig = fakeRig({ login: { 2: "notLoggedIn" } });
    const result = await new RouteController(rig.ports).establish(planWithStages(3));

    expect(result).toEqual({ ok: false, failure: { position: 2, reason: "relogin-required" }, returnedToIdle: true, blocked: false });
    expect(rig.calls).toEqual([
      "chain 0 off",
      "place 1 idle", "place 2 idle", "place 3 idle",
      "check 1", "check 2",
      "chain 0 off",
      "place 1 idle", "place 2 idle", "place 3 idle",
    ]);
  });

  it("ログインを確かめられない段は login-unknown で止まる", async () => {
    const rig = fakeRig({ login: { 1: "unknown" } });
    const result = await new RouteController(rig.ports).establish(planWithStages(2));

    expect(result).toMatchObject({ ok: false, failure: { position: 1, reason: "login-unknown" }, returnedToIdle: true });
    expect(rig.calls).toContain("chain 0 off");
  });

  it("接続先を選べないプランの入口は plan-unavailable で止まる", async () => {
    const rig = fakeRig({ restricted: [1] });
    const result = await new RouteController(rig.ports).establish(planWithStages(2));

    expect(result).toMatchObject({ ok: false, failure: { position: 1, reason: "plan-unavailable" }, returnedToIdle: true });
  });

  it("接続に失敗したら、張った段を内側から切断し、proxy を段なしの off に戻し、全段を待機に戻して位置と理由を返す", async () => {
    const rig = fakeRig({ connectFails: [2] });
    const result = await new RouteController(rig.ports).establish(planWithStages(3));

    expect(result).toEqual({ ok: false, failure: { position: 2, reason: "connect-failed" }, returnedToIdle: true, blocked: false });
    expect(rig.calls.slice(rig.calls.indexOf("connect 2") + 1)).toEqual([
      "disconnect 2",
      "disconnect 1",
      "chain 0 off",
      "place 1 idle",
      "place 2 idle",
      "place 3 idle",
    ]);
    expect(rig.audit.map((entry) => `${entry.action}:${entry.position}:${entry.result}`)).toEqual([
      "connect:1:ok",
      "connect:2:failed",
      "disconnect:2:ok",
      "disconnect:1:ok",
    ]);
  });

  it("切断に失敗した段は再起動して待機に戻す", async () => {
    const rig = fakeRig({ connectFails: [2], disconnectFails: [1] });
    const result = await new RouteController(rig.ports).establish(planWithStages(2));

    expect(result).toMatchObject({ ok: false, failure: { position: 2, reason: "connect-failed" }, returnedToIdle: true });
    expect(rig.calls.slice(-2)).toEqual(["place 1 idle restart", "place 2 idle"]);
  });

  it("経路の適用が遮断を確認できずに失敗したら、遮断の記録を残して待機に戻す", async () => {
    const rig = fakeRig({ chainFailAtStep: 2 });
    const result = await new RouteController(rig.ports).establish(planWithStages(3));

    expect(result).toEqual({ ok: false, failure: { position: 2, reason: "chain-apply-failed" }, returnedToIdle: true, blocked: false });
    expect(rig.calls.slice(rig.calls.indexOf("connect 1") + 1)).toEqual([
      "chain 3 off",
      "disconnect 1",
      "chain 0 off",
      "place 1 idle",
      "place 2 idle",
      "place 3 idle",
    ]);
    expect(rig.audit).toContainEqual({ action: "block", position: 2, deviceId: deviceIds[1], result: "ok" });
  });

  it("最初の段なしの要求が失敗したら、位置 1 の経路の適用の失敗として返す", async () => {
    const rig = fakeRig({ resetFails: true });
    const result = await new RouteController(rig.ports).establish(planWithStages(2));

    expect(result).toMatchObject({ ok: false, failure: { position: 1, reason: "chain-apply-failed" }, returnedToIdle: true });
    expect(rig.calls).not.toContain("place 1 at");
  });

  it("配置に失敗した段の位置と理由を返し、proxy を段なしの off に戻して待機に戻す", async () => {
    const rig = fakeRig({ placeFailOnce: ["2:idle"] });
    const result = await new RouteController(rig.ports).establish(planWithStages(2));

    expect(result).toEqual({ ok: false, failure: { position: 2, reason: "placement-failed" }, returnedToIdle: true, blocked: false });
    expect(rig.calls).toEqual(["chain 0 off", "place 1 idle", "place 2 idle", "chain 0 off", "place 1 idle", "place 2 idle"]);
  });

  it("最後の通信の許可に失敗したら、出口の位置で失敗として全段を待機に戻す", async () => {
    const rig = fakeRig({ openFails: true });
    const result = await new RouteController(rig.ports).establish(planWithStages(2));

    expect(result).toMatchObject({ ok: false, failure: { position: 2, reason: "chain-apply-failed" }, returnedToIdle: true });
    expect(rig.calls).toContain("disconnect 2");
    expect(rig.calls).toContain("disconnect 1");
  });

  it("接続の失敗の例外に含まれる秘密の文字列は、結果にも監査の記録にも残さない", async () => {
    const secret = "SECRET-TOKEN-123";
    const rig = fakeRig({ connectFails: [1], connectErrorMessage: `token=${secret}` });
    const result = await new RouteController(rig.ports).establish(planWithStages(1));

    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(rig.audit)).not.toContain(secret);
  });

  it("proxy に送った要求は、すべて受理の契約を満たす（段なし、または段の数が段数と一致）", async () => {
    const rig = fakeRig();
    await new RouteController(rig.ports).establish(planWithStages(3));

    expect(rig.calls.filter((call) => call.startsWith("violation"))).toEqual([]);
  });
});

describe("RouteController.disconnect（確立後の切断）", () => {
  it("接続した段を内側から切断し、proxy を段なしの off に戻し、全段を待機に戻す", async () => {
    const rig = fakeRig();
    const controller = new RouteController(rig.ports);
    await controller.establish(planWithStages(3));
    const mark = rig.calls.length;
    rig.audit.length = 0;

    const result = await controller.disconnect();

    expect(result).toEqual({ returnedToIdle: true, blocked: false });
    expect(rig.calls.slice(mark)).toEqual([
      "disconnect 3",
      "disconnect 2",
      "disconnect 1",
      "chain 0 off",
      "place 1 idle",
      "place 2 idle",
      "place 3 idle",
    ]);
    expect(rig.audit.map((entry) => `${entry.action}:${entry.position}:${entry.result}`)).toEqual([
      "disconnect:3:ok",
      "disconnect:2:ok",
      "disconnect:1:ok",
    ]);
  });

  it("切断に失敗した段は再起動して待機に戻す", async () => {
    const rig = fakeRig({ disconnectFails: [2] });
    const controller = new RouteController(rig.ports);
    await controller.establish(planWithStages(3));
    const mark = rig.calls.length;

    const result = await controller.disconnect();

    expect(result.returnedToIdle).toBe(true);
    expect(rig.calls.slice(mark)).toContain("place 2 idle restart");
    expect(rig.calls.slice(mark)).toContain("place 1 idle");
    expect(rig.calls.slice(mark).filter((call) => call.includes("restart"))).toEqual(["place 2 idle restart"]);
  });

  it("経路を確立していなければ、何もせずに待機の状態を返す", async () => {
    const rig = fakeRig();
    const result = await new RouteController(rig.ports).disconnect();

    expect(result).toEqual({ returnedToIdle: true, blocked: false });
    expect(rig.calls).toEqual([]);
  });

  it("確立に失敗した後の切断は何もしない（失敗の後始末で待機に戻っている）", async () => {
    const rig = fakeRig({ connectFails: [1] });
    const controller = new RouteController(rig.ports);
    await controller.establish(planWithStages(1));
    const mark = rig.calls.length;

    await controller.disconnect();

    expect(rig.calls.length).toBe(mark);
  });
});
