// 責務: 経路サービスの入口のある要求（POST の計画と確立、PATCH の張り直し）を確かめる。計画は偽の計画器、確立と張り直しは偽の出口の操作で模擬し、拒否と失敗が段の位置つきの固定の理由で返ること、拒否時は確立が呼ばれないこと、読み取り専用の段の拒否を確かめる。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChainRequestError, ChainService, type ExitOperations } from "./chain-service.js";
import { ChainObservation } from "./connection-monitor.js";
import type { ChainSpec } from "./chain-spec.js";
import type { ChainPlan, HopPlan } from "./chain-planner.js";
import { loadRoute, saveRoute } from "./route-store.js";

const dirs: string[] = [];
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "chain-multi-"));
  dirs.push(dir);
  process.env.STATE_DIR = dir;
});
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  delete process.env.STATE_DIR;
});

const PROVIDER = "adguardvpn";
const EXIT_DEVICE = "exit-device";
const spec2: ChainSpec = {
  exit: { locationId: "us-ny" },
  hops: [
    { selection: "random", hopId: "hop1", provider: "exit", onFailure: "dropHop" },
    { selection: "manual", hopId: "hop2", provider: PROVIDER, manualLocationId: "jp-tokyo", onFailure: "blockAll" },
  ],
};
const hopPlan = (position: number, hopId: string, locationId: string): HopPlan => ({
  position, hopId, provider: PROVIDER, deviceId: `device-${hopId}`, locationId, name: locationId, country: "jp", selection: "random", onFailure: "dropHop",
});
const plan2: ChainPlan = {
  hops: [hopPlan(1, "hop1", "jp-osaka"), { ...hopPlan(2, "hop2", "jp-tokyo"), selection: "manual", onFailure: "blockAll" }],
  exit: { position: 3, provider: PROVIDER, hopId: "exit", deviceId: EXIT_DEVICE, locationId: "us-ny", selection: "manual", onFailure: "blockAll" },
};

async function captureError(promise: Promise<unknown>): Promise<ChainRequestError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ChainRequestError) return error;
    throw error;
  }
  throw new Error("expected a ChainRequestError");
}

type Result = { ok: true; value: ChainPlan } | { ok: false; error: { reason: string; position: number } };
type FakeExit = ExitOperations & { establishRoute: ReturnType<typeof vi.fn>; reroute: ReturnType<typeof vi.fn> };

/** 偽の出口。確立と張り直しは、実物と同じく保存の経路を書く（接続中の多段の経路）。 */
function fakeExit(overrides: Partial<ExitOperations> = {}): FakeExit {
  const save = (input: { plan: ChainPlan; spec: ChainSpec }) => saveRoute({ version: 1, intent: "connected", multiHop: true, stageCount: input.plan.hops.length + 1, spec: input.spec, plan: input.plan });
  const exit: FakeExit = {
    providerId: () => PROVIDER,
    status: async () => ({ status: "disconnected" as const }),
    connect: vi.fn(async () => ({ status: "connected" as const })),
    disconnect: vi.fn(async () => ({ status: "disconnected" as const })),
    establish: vi.fn(async () => ({ ok: true as const, status: { status: "connected" as const } })),
    establishRoute: vi.fn(async (input: { plan: ChainPlan; spec: ChainSpec }) => {
      save(input);
      return { ok: true as const, status: { status: "connected" as const } };
    }),
    reroute: vi.fn(async (input: { plan: ChainPlan; spec: ChainSpec }) => {
      save(input);
      return { ok: true as const, status: { status: "connected" as const } };
    }),
    resume: vi.fn(async () => undefined),
    ...overrides,
  } as FakeExit;
  return exit;
}

function service(exit: FakeExit, plan: (spec: ChainSpec, pinned: ReadonlyArray<HopPlan | undefined>) => Promise<Result>) {
  return new ChainService(exit, { observation: new ChainObservation(), killSwitch: () => true, plan: plan as never });
}

describe("入口のある要求（POST の計画と確立）", () => {
  it("計画を作って出口の経路の確立へ渡し、確立した入口と出口の状態を返す", async () => {
    const exit = fakeExit();
    const plan = vi.fn(async () => ({ ok: true as const, value: plan2 }));
    const status = await service(exit, plan).connect(spec2);
    expect(plan).toHaveBeenCalledOnce();
    expect(exit.establishRoute).toHaveBeenCalledWith({ plan: plan2, spec: spec2 });
    expect(status).toMatchObject({ state: "connected", traffic: "open", hops: [{ position: 1, hopId: "hop1" }, { position: 2, hopId: "hop2" }, { position: 3, hopId: "exit" }] });
  });

  it.each([
    ["no-candidate", 1, 422],
    ["not-prepared", 2, 422],
    ["adjacent-same-location", 2, 422],
    ["plan-unavailable", 1, 422],
  ])("計画の拒否（%s、位置 %i）は確立を呼ばず、固定の理由と位置を %i で返す", async (reason, position, statusCode) => {
    const exit = fakeExit();
    const error = await captureError(service(exit, async () => ({ ok: false, error: { reason, position } })).connect(spec2));
    expect(error).toMatchObject({ statusCode, error: reason, position });
    expect(exit.establishRoute).not.toHaveBeenCalled();
  });

  it("確立の失敗は、段の位置と固定の理由で返す（ログイン切れは 422、配置の失敗は 502 の device-unavailable）", async () => {
    const plan = async () => ({ ok: true as const, value: plan2 });
    const login = fakeExit({ establishRoute: vi.fn(async () => ({ ok: false as const, reason: "relogin-required" as const, position: 2, error: new Error("raw vendor output") })) } as never);
    expect(await captureError(service(login, plan).connect(spec2))).toMatchObject({ statusCode: 422, error: "relogin-required", position: 2 });
    const placement = fakeExit({ establishRoute: vi.fn(async () => ({ ok: false as const, reason: "placement-failed" as const, position: 1, error: new Error("x") })) } as never);
    expect(await captureError(service(placement, plan).connect(spec2))).toMatchObject({ statusCode: 502, error: "device-unavailable", position: 1 });
  });
});

describe("レビュー指摘の修正（計画と適用の間の経路の変更・出口の計画・切断の失敗）", () => {
  it("計画を作っている間に経路が変わっていたら、適用の直前に 409 の route-changed で拒否し、張り直しは行わない", async () => {
    saveRoute({ version: 1, intent: "connected", multiHop: true, stageCount: 3, spec: spec2, plan: plan2 });
    const exit = fakeExit();
    const plan = async () => {
      // 計画の途中で、別の操作が経路を変えた（段の切断の記録など）。
      saveRoute({ ...loadRoute().route, lastDrop: { position: 1, hopId: "hop1", action: "continued", at: "2026-01-01T00:00:00Z" } });
      return { ok: true as const, value: plan2 };
    };
    const error = await captureError(service(exit, plan).changeHop(2, { selection: "manual", provider: PROVIDER, onFailure: "blockAll", manualLocationId: "jp-osaka" }));
    expect(error).toMatchObject({ statusCode: 409, error: "route-changed", position: 2 });
    expect(exit.reroute).not.toHaveBeenCalled();
  });

  it("接続先が変わらない PATCH は、保存済みの出口の計画（国・接続先名）を失わない", async () => {
    const exitWithName = { ...plan2.exit, name: "TOKYO", country: "jp" };
    saveRoute({ version: 1, intent: "connected", multiHop: true, stageCount: 3, spec: spec2, plan: { ...plan2, exit: exitWithName } });
    const exit = fakeExit();
    const plan = async () => ({ ok: true as const, value: { ...plan2, exit: { ...plan2.exit, name: undefined, country: undefined } } });
    await service(exit, plan).changeHop(1, { selection: "random", provider: "exit", onFailure: "blockAll" });
    expect(exit.reroute).not.toHaveBeenCalled();
    expect(loadRoute().route.plan?.exit).toMatchObject({ name: "TOKYO", country: "jp" });
  });

  it("出口の切断に失敗したら、CLI の出力を含まない 502 の disconnect-failed を返す", async () => {
    saveRoute({ version: 1, intent: "connected", multiHop: true, stageCount: 3, spec: spec2, plan: plan2 });
    const exit = fakeExit({ disconnect: vi.fn(async () => { throw new Error("stderr secret output"); }) });
    const error = await captureError(new ChainService(exit).disconnect());
    expect(error).toMatchObject({ statusCode: 502, error: "disconnect-failed" });
    expect(error.message).not.toContain("secret");
  });
});

describe("経路の状態（通信サイズ）", () => {
  it("接続中の経路の状態は、直近の通信サイズ（観測）を mtu として返し、通信が開いていなければ返さない", async () => {
    saveRoute({ version: 1, intent: "connected", multiHop: true, stageCount: 3, spec: spec2, plan: plan2 });
    const observation = new ChainObservation();
    observation.traffic = "open";
    observation.mtu = 1380;
    const chain = new ChainService(fakeExit(), { observation, killSwitch: () => true });
    expect(await chain.status()).toMatchObject({ state: "connected", traffic: "open", mtu: 1380 });
    observation.traffic = "blocked";
    observation.mtu = undefined;
    expect(await chain.status()).not.toHaveProperty("mtu");
  });
});

describe("入口 1 段の指定の置き換え（PATCH、接続中の張り直し）", () => {
  it("ランダムまたはプロバイダ選択の段に接続先を指定した要求は、hop-read-only で拒否し、計画を作らない", async () => {
    saveRoute({ version: 1, intent: "connected", multiHop: true, stageCount: 3, spec: spec2, plan: plan2 });
    const exit = fakeExit();
    const plan = vi.fn(async () => ({ ok: true as const, value: plan2 }));
    const error = await captureError(service(exit, plan).changeHop(1, { selection: "random", provider: "exit", onFailure: "dropHop", manualLocationId: "jp-tokyo" }));
    expect(error).toMatchObject({ statusCode: 409, error: "hop-read-only", position: 1 });
    expect(plan).not.toHaveBeenCalled();
    expect(exit.reroute).not.toHaveBeenCalled();
  });

  it("接続中でない経路への変更は、409 の route-not-connected で拒否する", async () => {
    const exit = fakeExit();
    const error = await captureError(service(exit, async () => ({ ok: true as const, value: plan2 })).changeHop(1, { selection: "random", provider: "exit", onFailure: "dropHop" }));
    expect(error).toMatchObject({ statusCode: 409, error: "route-not-connected" });
  });

  it("入口の範囲にない位置（出口や存在しない位置）は、404 の hop-not-found で拒否する", async () => {
    saveRoute({ version: 1, intent: "connected", multiHop: true, stageCount: 3, spec: spec2, plan: plan2 });
    const exit = fakeExit();
    expect(await captureError(service(exit, async () => ({ ok: true as const, value: plan2 })).changeHop(3, { selection: "random", provider: "exit", onFailure: "dropHop" }))).toMatchObject({ statusCode: 404, error: "hop-not-found" });
  });

  it("変える段だけ決め直し、他の段は既存の接続先を保って、変わった位置から張り直す", async () => {
    saveRoute({ version: 1, intent: "connected", multiHop: true, stageCount: 3, spec: spec2, plan: plan2 });
    const exit = fakeExit();
    const plan = vi.fn(async (_spec: ChainSpec, _pinned: ReadonlyArray<HopPlan | undefined>) => ({
      ok: true as const,
      value: { ...plan2, hops: [plan2.hops[0], { ...plan2.hops[1], locationId: "jp-osaka" }] },
    }));
    const status = await service(exit, plan).changeHop(2, { selection: "manual", provider: PROVIDER, onFailure: "blockAll", manualLocationId: "jp-osaka" });
    // 位置 1 は既存の接続先を保つ（pinned）。位置 2 だけを決め直す。
    expect(plan.mock.calls[0][1]).toEqual([plan2.hops[0], undefined]);
    expect(exit.reroute).toHaveBeenCalledWith(expect.objectContaining({ from: 2 }));
    expect(status.hops[1]).toMatchObject({ position: 2, locationId: "jp-osaka" });
    expect(loadRoute().route.plan?.hops[1]).toMatchObject({ locationId: "jp-osaka" });
  });

  it("張り直しの失敗は、理由と位置で返す（遮断の意図は経路の確立側が保存する）", async () => {
    saveRoute({ version: 1, intent: "connected", multiHop: true, stageCount: 3, spec: spec2, plan: plan2 });
    const exit = fakeExit({ reroute: vi.fn(async () => ({ ok: false as const, reason: "connect-failed" as const, position: 2, error: new Error("x") })) } as never);
    const plan = async (_spec: ChainSpec) => ({ ok: true as const, value: { ...plan2, hops: [plan2.hops[0], { ...plan2.hops[1], locationId: "jp-osaka" }] } });
    expect(await captureError(service(exit, plan).changeHop(2, { selection: "manual", provider: PROVIDER, onFailure: "blockAll", manualLocationId: "jp-osaka" }))).toMatchObject({ statusCode: 422, error: "connect-failed", position: 2 });
  });
});
