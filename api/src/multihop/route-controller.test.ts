// 責務: RouteController の呼び出し順（外側の段から接続、内側の段から切断）・接続の失敗の再起動と 1 回のやり直し・失敗の位置と理由・切断後の待機への復帰・提供元の混在・秘密の伏せ字・proxy の受理の契約（段数と段の一覧）・張り直し（位置 from から出口まで、入口側の保持、張り直し中の遮断）を、偽の proxy と偽の常駐処理で確かめる。

import { describe, expect, it } from "vitest";
import type { ChainPlan, HopPlan } from "./chain-planner.js";
import { RouteController, rerouteStart, type RouteChainOutcome, type RouteChainRequest, type RoutePorts, type RouteStage, type RouteStageCheck } from "./route-controller.js";
import type { SlotRequestResult } from "./slot-request.js";
import type { HopFailurePolicy } from "./chain-spec.js";
import type { RouteRecord } from "./route-store.js";

// 偽の端末の番号（11 桁の 16 進）。位置ごとに別の番号にする。
const deviceIds = ["aaaaaaaaaa1", "aaaaaaaaaa2", "aaaaaaaaaa3", "aaaaaaaaaa4"];

function hop(position: number, stageCount: number, provider: string, locationId?: string): HopPlan {
  return {
    position,
    locationId,
    provider,
    hopId: position === stageCount ? "exit" : `hop${position}`,
    deviceId: deviceIds[position - 1],
    selection: "manual",
    onFailure: "blockAll",
  };
}

/**
 * 段数 n（出口を含む本数）の計画を作る。入口は位置 1 から n-1 まで、接続先は loc-位置。出口は自動接続（locationId なし）。
 * providers を渡すと、位置ごとの提供元を変える（提供元の混在の試験に使う）。
 */
function planWithStages(stageCount: number, providers: string[] = Array.from({ length: stageCount }, () => "vendora")): ChainPlan {
  const hops = Array.from({ length: stageCount - 1 }, (_, index) => hop(index + 1, stageCount, providers[index], `loc-${index + 1}`));
  return { hops, exit: hop(stageCount, stageCount, providers[stageCount - 1]) };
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
  // 接続が常に失敗する位置。
  connectFails?: number[];
  // 接続が最初の 1 回だけ失敗する位置（再起動してのやり直しで成功する）。
  connectFailOnce?: number[];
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
  const requests: RouteChainRequest[] = [];
  // 接続を試みた段を、試みた順に記録する（提供元と接続先の確認に使う）。
  const connectAttempts: RouteStage[] = [];
  const audit: Array<{ action: string; position: number; deviceId: string; result: string }> = [];
  // 配置の依頼を、端末の番号と配置の種類（idle・at）で記録する。
  const placed: string[] = [];
  const placeFailures = new Set(options.placeFailOnce ?? []);
  const connectCount: Record<number, number> = {};
  let offStepCount = 0;
  let resetCount = 0;

  const ports: RoutePorts = {
    async place(stage: RouteStage, placement, placeOptions): Promise<SlotRequestResult> {
      const mode = placement === undefined ? "idle" : "at";
      const restart = placeOptions.restart ? " restart" : "";
      calls.push(`place ${stage.position} ${mode}${restart}`);
      placed.push(`${stage.deviceId}:${mode}`);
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
      requests.push(request);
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
      connectAttempts.push(stage);
      connectCount[stage.position] = (connectCount[stage.position] ?? 0) + 1;
      const failsOnce = options.connectFailOnce?.includes(stage.position) === true && connectCount[stage.position] === 1;
      if (options.connectFails?.includes(stage.position) || failsOnce) {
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
  return { ports, calls, requests, connectAttempts, audit, placed };
}

describe("RouteController.establish", () => {
  it("段数 1 は、段なしの要求、確認、配置、経路の適用、接続、通信の許可の順に実行する", async () => {
    const rig = fakeRig();
    const result = await new RouteController(rig.ports).establish(planWithStages(1));

    expect(result).toEqual({ ok: true, mtu: 1400 });
    expect(rig.calls).toEqual(["chain 0 off", "place 1 idle", "check 1", "place 1 at", "chain 1 off", "connect 1", "chain 1 open"]);
    expect(rig.audit).toEqual([{ action: "connect", position: 1, deviceId: deviceIds[0], result: "ok" }]);
  });

  it("段数 3 は全段の一覧（段数 3）を毎回送り、外側（位置 1）から出口（位置 3）へ順に接続してから通信を許可する", async () => {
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

  it("段数 3 で提供元が混在しても、経路の一覧は入口から出口の順に各段の提供元と番号を送り、接続は外側から各段の提供元で行う", async () => {
    const rig = fakeRig();
    const plan = planWithStages(3, ["vendora", "vendorb", "vendora"]);
    const result = await new RouteController(rig.ports).establish(plan);

    expect(result).toEqual({ ok: true, mtu: 1400 });
    const full = rig.requests.filter((request) => request.stages.length === 3);
    expect(full.length).toBeGreaterThan(0);
    for (const request of full) {
      expect(request.stages).toEqual([
        { deviceId: deviceIds[0], provider: "vendora" },
        { deviceId: deviceIds[1], provider: "vendorb" },
        { deviceId: deviceIds[2], provider: "vendora" },
      ]);
    }
    expect(rig.connectAttempts.map((stage) => `${stage.position}:${stage.provider}`)).toEqual(["1:vendora", "2:vendorb", "3:vendora"]);
  });

  it("入口は候補の接続先（locationId）で接続し、出口は省略して自動接続にする", async () => {
    const rig = fakeRig();
    await new RouteController(rig.ports).establish(planWithStages(3));

    expect(rig.connectAttempts.map((stage) => `${stage.position}:${stage.locationId ?? "auto"}`)).toEqual(["1:loc-1", "2:loc-2", "3:auto"]);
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

  it("接続が再起動の後も失敗したら、張った段を内側から切断し、proxy を段なしの off に戻し、全段を待機に戻して位置と理由を返す", async () => {
    const rig = fakeRig({ connectFails: [2] });
    const result = await new RouteController(rig.ports).establish(planWithStages(3));

    expect(result).toEqual({ ok: false, failure: { position: 2, reason: "connect-failed" }, returnedToIdle: true, blocked: false });
    expect(rig.calls.slice(rig.calls.indexOf("connect 2") + 1)).toEqual([
      "place 2 at restart",
      "chain 3 off",
      "connect 2",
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
      "connect:2:failed",
      "disconnect:2:ok",
      "disconnect:1:ok",
    ]);
  });

  it("接続の 1 回目だけ失敗しても、コンテナを再起動して 1 回だけやり直し、成功すれば続ける", async () => {
    const rig = fakeRig({ connectFailOnce: [2] });
    const result = await new RouteController(rig.ports).establish(planWithStages(3));

    expect(result).toEqual({ ok: true, mtu: 1400 });
    expect(rig.calls.filter((call) => call.includes("restart"))).toEqual(["place 2 at restart"]);
    expect(rig.calls.filter((call) => call === "connect 2")).toHaveLength(2);
    expect(rig.calls.slice(-1)).toEqual(["chain 3 open"]);
    expect(rig.audit.map((entry) => `${entry.action}:${entry.position}:${entry.result}`)).toEqual([
      "connect:1:ok",
      "connect:2:failed",
      "connect:2:ok",
      "connect:3:ok",
    ]);
  });

  it("切断に失敗した段は再起動して待機に戻す（位置 1 の切断が失敗したら、位置 1 を再起動して待機に置く）", async () => {
    const rig = fakeRig({ connectFails: [2], disconnectFails: [1] });
    const result = await new RouteController(rig.ports).establish(planWithStages(3));

    expect(result).toMatchObject({ ok: false, failure: { position: 2, reason: "connect-failed" }, returnedToIdle: true });
    expect(rig.calls.slice(-4)).toEqual(["chain 0 off", "place 1 idle restart", "place 2 idle", "place 3 idle"]);
  });

  it("経路の適用が遮断を確認できずに失敗したら、遮断の記録を残して待機に戻す（外側から 1 段接続した後）", async () => {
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

  // 各段で失敗させた場合の後始末。失敗の位置 p に対して、接続を試みた段（p 以上の外側の段）を内側から切断し、通信を許可せず、全段を待機に戻すことを確かめる。
  describe("各段で失敗させた後始末（段数 3）", () => {
    const cases: Array<{ name: string; options: (p: number) => FakeOptions; reason: string; disconnected: (p: number) => number[] }> = [
      { name: "待機への配置", options: (p) => ({ placeFailOnce: [`${p}:idle`] }), reason: "placement-failed", disconnected: () => [] },
      { name: "待機中のログイン", options: (p) => ({ login: { [p]: "notLoggedIn" } }), reason: "relogin-required", disconnected: () => [] },
      { name: "位置への配置", options: (p) => ({ placeFailOnce: [`${p}:at`] }), reason: "placement-failed", disconnected: () => [] },
      // 接続は位置の昇順（1 から）。位置 p の接続が失敗すると、位置 1..p が接続を試みた段で、切断は位置の大きい順（p から 1）に行う。
      { name: "接続（再起動後も失敗）", options: (p) => ({ connectFails: [p] }), reason: "connect-failed", disconnected: (p) => range(1, p).reverse() },
      // 位置 p の前の適用（p 番目の接続の前）が失敗すると、接続済みは位置 1..p−1。
      { name: "経路の適用（遮断を確認できず）", options: (p) => ({ chainFailAtStep: p }), reason: "chain-apply-failed", disconnected: (p) => range(1, p - 1).reverse() },
    ];
    for (const item of cases) {
      for (const p of [1, 2, 3]) {
        it(`${item.name}で位置 ${p} が失敗したら、位置 ${p} を返し、切断して全段を待機に戻す`, async () => {
          const rig = fakeRig(item.options(p));
          const result = await new RouteController(rig.ports).establish(planWithStages(3));

          expect(result).toMatchObject({ ok: false, failure: { position: p, reason: item.reason }, returnedToIdle: true });
          expect(rig.calls.filter((call) => call.startsWith("disconnect"))).toEqual(item.disconnected(p).map((position) => `disconnect ${position}`));
          expect(rig.calls.slice(-4)).toEqual(["chain 0 off", "place 1 idle", "place 2 idle", "place 3 idle"]);
          expect(rig.calls.filter((call) => call === "chain 3 open")).toEqual([]);
        });
      }
    }
  });
});

// 新しい経路に含まれない、登録済みの入口（前の経路の位置に置かれたまま残っていた段）。位置は使わない（待機に戻すだけ）。
const staleHop: RouteStage = { position: 0, deviceId: "aaaaaaaaaa9", provider: "vendora", hopId: "hop9" };

describe("RouteController の確立・張り直しで、新しい経路に含まれない登録済みの入口を待機に戻す", () => {
  it("確立では、新しい経路に含まれない登録済みの入口を、接続の前に待機へ戻す（前の経路の記録が無くても、位置を塞がない）", async () => {
    const rig = fakeRig();
    const ports = { ...rig.ports, registeredHops: async () => [staleHop] };

    const result = await new RouteController(ports).establish(planWithStages(2));

    expect(result).toEqual({ ok: true, mtu: 1400 });
    expect(rig.placed).toContain("aaaaaaaaaa9:idle");
    expect(rig.calls.indexOf("place 0 idle")).toBeGreaterThanOrEqual(0);
    expect(rig.calls.indexOf("place 0 idle")).toBeLessThan(rig.calls.indexOf("connect 1"));
    // 接続していなかった段は切断しない（確立の前には接続を試みていない）。
    expect(rig.calls.some((call) => call.startsWith("disconnect 0"))).toBe(false);
  });

  it("新しい経路に含まれる登録済みの段は、余分に待機へ戻さない", async () => {
    const rig = fakeRig();
    const inRoute: RouteStage = { ...staleHop, deviceId: deviceIds[0], hopId: "hop1" };
    const ports = { ...rig.ports, registeredHops: async () => [inRoute] };

    await new RouteController(ports).establish(planWithStages(2));

    expect(rig.calls.includes("place 0 idle")).toBe(false);
  });

  it("張り直しでも、新しい経路に含まれない登録済みの入口を、接続の前に待機へ戻す", async () => {
    const rig = fakeRig();
    const previous = planWithStages(2);
    const next: ChainPlan = { hops: [], exit: { ...previous.exit, position: 1 } };
    const ports = { ...rig.ports, registeredHops: async () => [staleHop] };

    const result = await new RouteController(ports).reroute(next, 1, { previous, previouslyConnected: false });

    expect(result).toEqual({ ok: true, mtu: 1400 });
    expect(rig.placed).toContain("aaaaaaaaaa9:idle");
    expect(rig.calls.indexOf("place 0 idle")).toBeLessThan(rig.calls.indexOf("connect 1"));
  });
});

describe("RouteController.disconnect（確立後の切断）", () => {
  it("接続した段を内側（出口側、位置の大きい順）から切断し、proxy を段なしの off に戻し、全段を待機に戻す", async () => {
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

describe("RouteController.reroute（位置 from から出口まで張り直す）", () => {
  it("入口の選び方の変更（段 2 が変わる）は、段 2 から出口まで接続し直し、段 1 には触れず、張り直し中は遮断（段の一覧つき）を送る", async () => {
    const rig = fakeRig();
    const previous = planWithStages(3);
    const next: ChainPlan = { ...previous, hops: [previous.hops[0], { ...previous.hops[1], locationId: "loc-2b" }] };
    const from = rerouteStart(previous, next);
    const result = await new RouteController(rig.ports).reroute(next, from ?? 0, { previous, previouslyConnected: true });

    expect(from).toBe(2);
    expect(result).toEqual({ ok: true, mtu: 1400 });
    expect(rig.calls).toEqual([
      "chain 0 blocked",
      "disconnect 3", "disconnect 2",
      "place 2 idle", "place 3 idle",
      "check 2", "check 3",
      "place 2 at", "place 3 at",
      "chain 3 blocked", "connect 2",
      "chain 3 blocked", "connect 3",
      "chain 3 open",
    ]);
    expect(rig.connectAttempts.map((stage) => `${stage.position}:${stage.locationId ?? "auto"}`)).toEqual(["2:loc-2b", "3:auto"]);
  });

  it("今の画面での出口の変更（段 3 が変わる）は、入口の段 1・2 の接続と配置に触れず、出口だけを接続し直す", async () => {
    const rig = fakeRig();
    const previous = planWithStages(3);
    const next: ChainPlan = { ...previous, exit: { ...previous.exit, locationId: "exit-new" } };
    const from = rerouteStart(previous, next);
    const result = await new RouteController(rig.ports).reroute(next, from ?? 0, { previous, previouslyConnected: true });

    expect(from).toBe(3);
    expect(result).toEqual({ ok: true, mtu: 1400 });
    expect(rig.calls).toEqual([
      "chain 0 blocked",
      "disconnect 3",
      "place 3 idle",
      "check 3",
      "place 3 at",
      "chain 3 blocked",
      "connect 3",
      "chain 3 open",
    ]);
    expect(rig.connectAttempts.map((stage) => `${stage.position}:${stage.locationId ?? "auto"}`)).toEqual(["3:exit-new"]);
  });

  it("単段の出口の変更は、張り直し中も今と同じく off を送り、遮断は送らない（段数 1 の扱い）", async () => {
    const rig = fakeRig();
    const previous = planWithStages(1);
    const next: ChainPlan = { ...previous, exit: { ...previous.exit, locationId: "exit-new" } };
    const from = rerouteStart(previous, next);
    const result = await new RouteController(rig.ports).reroute(next, from ?? 0, { previous, previouslyConnected: true });

    expect(result).toEqual({ ok: true, mtu: 1400 });
    expect(rig.calls).toEqual([
      "chain 0 off",
      "disconnect 1",
      "place 1 idle",
      "check 1",
      "place 1 at",
      "chain 1 off",
      "connect 1",
      "chain 1 open",
    ]);
  });

  it("遮断中の今の画面からの接続は、保存された入口の接続先を保ったまま全段を接続し直す（接続中の段はないので切断はしない）", async () => {
    const rig = fakeRig();
    const stored = planWithStages(2);
    const result = await new RouteController(rig.ports).reroute(stored, 1, { previous: stored, previouslyConnected: false });

    expect(result).toEqual({ ok: true, mtu: 1400 });
    expect(rig.calls).toEqual([
      "chain 0 blocked",
      "place 1 idle", "place 2 idle",
      "check 1", "check 2",
      "place 1 at", "place 2 at",
      "chain 2 blocked", "connect 1",
      "chain 2 blocked", "connect 2",
      "chain 2 open",
    ]);
    expect(rig.connectAttempts.map((stage) => `${stage.position}:${stage.locationId ?? "auto"}`)).toEqual(["1:loc-1", "2:auto"]);
  });

  it("接続中の新しい経路の要求は、全段を内側から切断して待機に戻してから、最初の接続と同じ手順で接続し直す", async () => {
    const rig = fakeRig();
    const previous = planWithStages(2);
    const next: ChainPlan = { ...previous, hops: [{ ...previous.hops[0], locationId: "loc-1b" }], exit: previous.exit };
    const result = await new RouteController(rig.ports).reroute(next, 1, { previous, previouslyConnected: true });

    expect(result).toEqual({ ok: true, mtu: 1400 });
    expect(rig.calls).toEqual([
      "chain 0 blocked",
      "disconnect 2", "disconnect 1",
      "place 1 idle", "place 2 idle",
      "check 1", "check 2",
      "place 1 at", "place 2 at",
      "chain 2 blocked", "connect 1",
      "chain 2 blocked", "connect 2",
      "chain 2 open",
    ]);
    expect(rig.connectAttempts.map((stage) => `${stage.position}:${stage.locationId ?? "auto"}`)).toEqual(["1:loc-1b", "2:auto"]);
  });

  it("張り直し中に段 2 の接続が再起動の後も失敗したら、保たれていた段 1 を含めて内側から切断し、遮断を確認して待機に戻す", async () => {
    const rig = fakeRig({ connectFails: [2] });
    const previous = planWithStages(3);
    const next: ChainPlan = { ...previous, hops: [previous.hops[0], { ...previous.hops[1], locationId: "loc-2b" }] };
    const result = await new RouteController(rig.ports).reroute(next, 2, { previous, previouslyConnected: true });

    expect(result).toEqual({ ok: false, failure: { position: 2, reason: "connect-failed" }, returnedToIdle: true, blocked: true });
    expect(rig.calls.slice(rig.calls.indexOf("connect 2", rig.calls.indexOf("connect 2") + 1) + 1)).toEqual([
      "disconnect 2",
      "disconnect 1",
      "chain 0 blocked",
      "place 1 idle",
      "place 2 idle",
      "place 3 idle",
    ]);
    expect(rig.calls).not.toContain("chain 0 off");
  });

  it("段数が減る張り直し（2 段から 1 段）は、新経路から外れた旧入口を内側から切断して待機に戻し、新しい全段が接続されてから open する", async () => {
    const rig = fakeRig();
    const previous = planWithStages(2);
    // 新しい経路は出口だけの 1 段。旧出口（位置 2・端末の番号 aaaaaaaaaa2）が位置 1 に移り、旧入口（位置 1・端末の番号 aaaaaaaaaa1）は外れる。
    const next: ChainPlan = { hops: [], exit: { ...previous.exit, position: 1 } };
    const result = await new RouteController(rig.ports).reroute(next, 1, { previous, previouslyConnected: true });

    expect(result).toEqual({ ok: true, mtu: 1400 });
    expect(rig.calls).toEqual([
      "chain 0 blocked",
      "disconnect 2", "disconnect 1",
      "place 1 idle", "place 1 idle",
      "check 1",
      "place 1 at",
      "chain 1 blocked", "connect 1",
      "chain 1 open",
    ]);
    // 外れた旧入口（端末 aaaaaaaaaa1）は待機に戻り、新しい出口（端末 aaaaaaaaaa2）は待機のあと位置 1 に配置される。
    expect(rig.placed).toEqual([`${deviceIds[1]}:idle`, `${deviceIds[0]}:idle`, `${deviceIds[1]}:at`]);
    expect(rig.connectAttempts.map((stage) => `${stage.position}:${stage.deviceId}`)).toEqual([`1:${deviceIds[1]}`]);
  });

  it("張り直しで動きが変わらない段（位置の前後で同じ）は、張り直しの始まりにならない", () => {
    const plan = planWithStages(3);
    expect(rerouteStart(plan, plan)).toBeUndefined();
  });
});

/** from から to まで（両端を含む）の位置の並び。 */
function range(from: number, to: number): number[] {
  return Array.from({ length: Math.max(to - from + 1, 0) }, (_, index) => from + index);
}

// ---- 段の切断の処理（handleDrop）の試験 ----
const AT = "2026-12-17T00:00:00.000Z";

// 段数 n の保存の経路。policies は入口ごとの切断時の動作（出口は常に blockAll）。段数 2 以上は多段の要求。
function routeOf(stageCount: number, policies: HopFailurePolicy[] = Array.from({ length: stageCount - 1 }, () => "dropHop" as const)): RouteRecord {
  const plan = planWithStages(stageCount);
  const hops = plan.hops.map((hop, index) => ({ ...hop, onFailure: policies[index] }));
  const spec = {
    exit: { provider: "vendora" },
    hops: hops.map((hop) => ({ selection: "manual" as const, hopId: hop.hopId, provider: hop.provider, manualLocationId: hop.locationId ?? "", onFailure: hop.onFailure })),
  };
  return { version: 1, intent: "connected", multiHop: stageCount >= 2, stageCount, spec, plan: { hops, exit: plan.exit } };
}

describe("RouteController.handleDrop（段の切断を受けて、遮断か段を外して継続かを実行する）", () => {
  it("出口の切断は全段を待機に戻して遮断し、切断の意図と直近の切断（位置と動作）を返す", async () => {
    const rig = fakeRig();
    const route = await new RouteController(rig.ports).handleDrop(routeOf(3), [3], AT);
    expect(route.intent).toBe("blocked");
    expect(route.lastDrop).toEqual({ position: 3, hopId: "exit", action: "blocked", at: AT });
    expect(rig.requests.at(-1)).toEqual({ stages: [], length: 1, traffic: "blocked" });
    // 遮断を最初に送り（全段の切断の前に通信を止める）、内側（出口側、位置の大きい順）から切断して、遮断を送ってから全段を待機に戻す。切れた出口は再起動してから待機に置く。
    expect(rig.calls).toEqual(["chain 0 blocked", "disconnect 3", "disconnect 2", "disconnect 1", "chain 0 blocked", "place 1 idle", "place 2 idle", "place 3 idle restart"]);
    expect(rig.audit).toContainEqual({ action: "block", position: 3, deviceId: "aaaaaaaaaa3", result: "ok" });
  });

  it("出口の切断は、全段の切断処理に入る前に遮断を送る（遮断の適用が最初の切断より前）", async () => {
    const rig = fakeRig();
    await new RouteController(rig.ports).handleDrop(routeOf(3), [3], AT);
    const firstBlocked = rig.calls.indexOf("chain 0 blocked");
    expect(firstBlocked).toBeGreaterThanOrEqual(0);
    expect(firstBlocked).toBeLessThan(rig.calls.indexOf("disconnect 1"));
  });

  it("中段の切断も、張り直しの前に遮断から始める（切断・張り直しより前に blocked を送る）", async () => {
    const rig = fakeRig();
    await new RouteController(rig.ports).handleDrop(routeOf(3, ["dropHop", "dropHop"]), [2], AT);
    expect(rig.calls[0]).toBe("chain 0 blocked");
    expect(rig.calls.indexOf("chain 0 blocked")).toBeLessThan(rig.calls.indexOf("disconnect 2"));
  });

  it("中段の切断（切れた段を外す）は、残りを位置 p から同じ接続先で張り直し、通信を開ける", async () => {
    const rig = fakeRig();
    const route = await new RouteController(rig.ports).handleDrop(routeOf(3, ["dropHop", "dropHop"]), [2], AT);
    expect(route.intent).toBe("connected");
    expect(route.multiHop).toBe(true);
    expect(route.stageCount).toBe(2);
    expect(route.spec?.hops.map((hop) => hop.hopId)).toEqual(["hop1"]);
    expect(route.plan?.hops.map((hop) => [hop.position, hop.deviceId, hop.locationId])).toEqual([[1, "aaaaaaaaaa1", "loc-1"]]);
    expect(route.plan?.exit).toMatchObject({ position: 2, deviceId: "aaaaaaaaaa3", hopId: "exit" });
    expect(route.lastDrop).toEqual({ position: 2, hopId: "hop2", action: "continued", at: AT });
    // 入口（位置 1）は接続を保つため、接続し直さない。出口は位置 2 に置き直して接続する。
    expect(rig.connectAttempts.map((stage) => [stage.position, stage.deviceId])).toEqual([[2, "aaaaaaaaaa3"]]);
    expect(rig.calls).toContain("place 2 idle restart");
    expect(rig.requests.at(-1)).toEqual({ stages: [{ deviceId: "aaaaaaaaaa1", provider: "vendora" }, { deviceId: "aaaaaaaaaa3", provider: "vendora" }], length: 2, traffic: "open" });
    expect(rig.audit).toContainEqual({ action: "continue", position: 2, deviceId: "aaaaaaaaaa2", result: "ok" });
  });

  it("入口を外して 1 段になっても多段の要求として扱い、段数 1 の経路で継続する", async () => {
    const rig = fakeRig();
    const route = await new RouteController(rig.ports).handleDrop(routeOf(2, ["dropHop"]), [1], AT);
    expect(route.intent).toBe("connected");
    expect(route.multiHop).toBe(true);
    expect(route.stageCount).toBe(1);
    expect(route.spec?.hops).toEqual([]);
    expect(route.plan?.hops).toEqual([]);
    expect(route.plan?.exit).toMatchObject({ position: 1, deviceId: "aaaaaaaaaa2" });
    expect(route.lastDrop).toEqual({ position: 1, hopId: "hop1", action: "continued", at: AT });
    expect(rig.requests.at(-1)).toEqual({ stages: [{ deviceId: "aaaaaaaaaa2", provider: "vendora" }], length: 1, traffic: "open" });
  });

  it("張り直しで段が成立しない（ログインが切れた）ときは、遮断して切断として返す", async () => {
    const rig = fakeRig({ login: { 2: "notLoggedIn" } });
    const route = await new RouteController(rig.ports).handleDrop(routeOf(3, ["dropHop", "dropHop"]), [2], AT);
    expect(route.intent).toBe("blocked");
    expect(route.lastDrop).toEqual({ position: 2, hopId: "hop2", action: "blocked", at: AT });
    expect(rig.connectAttempts).toEqual([]);
    expect(rig.requests.at(-1)).toEqual({ stages: [], length: 1, traffic: "blocked" });
    expect(rig.requests.some((request) => request.traffic === "open")).toBe(false);
  });

  it("張り直しの接続が失敗したときも、遮断して切断として返す", async () => {
    const rig = fakeRig({ connectFails: [2] });
    const route = await new RouteController(rig.ports).handleDrop(routeOf(3, ["dropHop", "dropHop"]), [2], AT);
    expect(route.intent).toBe("blocked");
    expect(route.lastDrop).toEqual({ position: 2, hopId: "hop2", action: "blocked", at: AT });
    expect(rig.requests.at(-1)).toEqual({ stages: [], length: 1, traffic: "blocked" });
    expect(rig.requests.some((request) => request.traffic === "open")).toBe(false);
  });

  it("段数 1 の出口の切断は、通信を Kill Switch の設定に任せる off にして切断として返す", async () => {
    const rig = fakeRig();
    const route = await new RouteController(rig.ports).handleDrop(routeOf(1), [1], AT);
    expect(route.intent).toBe("disconnected");
    expect(rig.requests.at(-1)).toEqual({ stages: [], length: 1, traffic: "off" });
  });
});

describe("RouteController.reroute（多段の要求のフラグによる張り直し中の遮断）", () => {
  it("段数 1 になった多段の要求の出口の変更は、張り直し中も blocked を保ち、off を送らない", async () => {
    const rig = fakeRig();
    const previous = planWithStages(1);
    const next: ChainPlan = { hops: [], exit: { ...previous.exit, locationId: "loc-new" } };
    const from = rerouteStart(previous, next) ?? 0;
    const result = await new RouteController(rig.ports).reroute(next, from, { previous, previouslyConnected: true, multiHop: { previous: true, next: true } });
    expect(result.ok).toBe(true);
    expect(rig.requests.map((request) => request.traffic)).toEqual(["blocked", "blocked", "open"]);
  });
});
