// 責務: 経路サービスが、保存された経路（route.json）から状態を返し、接続・切断を出口の操作（偽）へ渡すことを確かめる。入口のある指定は副作用の前に 422 で拒否する。proxy や段コンテナには一切触れない。

import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChainRequestError, ChainService, type ExitOperations } from "./chain-service.js";
import { ChainObservation } from "./connection-monitor.js";
import type { ChainSpec } from "./chain-spec.js";
import { routeFile, saveRoute, singleExitRoute } from "./route-store.js";

const dirs: string[] = [];
beforeEach(() => {
  const dir = mkdtempSync(join(tmpdir(), "chain-service-"));
  dirs.push(dir);
  process.env.STATE_DIR = dir;
});
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  delete process.env.STATE_DIR;
});

const PROVIDER = "adguardvpn";
const EXIT_DEVICE = "exit-device";
const manualHop = { selection: "manual" as const, hopId: "hop1", provider: PROVIDER, manualLocationId: "jp-tokyo", onFailure: "blockAll" as const };
const hopSpec: ChainSpec = { exit: { locationId: "jp-tokyo" }, hops: [manualHop] };

async function captureError(promise: Promise<unknown>): Promise<ChainRequestError> {
  try {
    await promise;
  } catch (error) {
    if (error instanceof ChainRequestError) return error;
    throw error;
  }
  throw new Error("expected a ChainRequestError");
}

type FakeExit = ExitOperations & { connect: ReturnType<typeof vi.fn>; disconnect: ReturnType<typeof vi.fn> };

/** 出口の偽の操作。接続は経路の保存を行い（実物の接続処理が保存するのと同じ）、呼び出しを記録する。 */
function fakeExit(overrides: Partial<ExitOperations> = {}): FakeExit {
  const exit: FakeExit = {
    providerId: () => PROVIDER,
    status: async () => ({ status: "disconnected" as const }),
    connect: vi.fn(async (body: { connect: boolean; locationId?: string }) => {
      saveRoute(singleExitRoute("connected", { provider: PROVIDER, deviceId: EXIT_DEVICE, ...(body.locationId ? { locationId: body.locationId, name: "TOKYO" } : {}) }));
      return { status: "connected" as const };
    }),
    disconnect: vi.fn(async () => {
      saveRoute({ version: 1, intent: "disconnected" });
      return { status: "disconnected" as const };
    }),
    establish: vi.fn(async (body: { connect: boolean; locationId?: string }) => ({ ok: true as const, status: await exit.connect(body) })),
    ...overrides,
  } as FakeExit;
  return exit;
}

describe("ChainService の状態", () => {
  it("経路が無いときの状態は、切断で、通信は直接（段なし）", async () => {
    expect(await new ChainService(fakeExit(), { killSwitch: () => false }).status()).toEqual({ state: "disconnected", traffic: "direct", hops: [] });
  });

  it("保存された接続中の 1 段の経路を、位置 1 の出口の段として返す", async () => {
    saveRoute(singleExitRoute("connected", { provider: PROVIDER, deviceId: EXIT_DEVICE, locationId: "jp-tokyo", name: "TOKYO", country: "jp" }));
    expect(await new ChainService(fakeExit()).status()).toEqual({
      state: "connected",
      traffic: "open",
      hops: [{
        position: 1, hopId: "exit", deviceId: EXIT_DEVICE, provider: PROVIDER, selection: "manual", onFailure: "blockAll",
        locationId: "jp-tokyo", country: "jp", state: "connected",
      }],
    });
  });

  it("遮断の意図の経路は、状態を切断、通信を遮断として返す", async () => {
    saveRoute(singleExitRoute("blocked", { provider: PROVIDER, deviceId: EXIT_DEVICE }));
    expect(await new ChainService(fakeExit()).status()).toMatchObject({ state: "disconnected", traffic: "blocked", hops: [{ position: 1, state: "disconnected" }] });
  });
});

describe("ChainService の接続（POST）", () => {
  it("入口のある指定は、出口の操作の前に 422 で拒否し、経路を保存しない", async () => {
    const exit = fakeExit();
    const error = await captureError(new ChainService(exit).connect(hopSpec));
    expect(error).toMatchObject({ statusCode: 422, error: "unsupported_hops" });
    expect(exit.connect).not.toHaveBeenCalled();
    expect(existsSync(routeFile())).toBe(false);
  });

  it("選択中と違う提供元の出口は、出口の操作の前に 422 で拒否する", async () => {
    const exit = fakeExit();
    const error = await captureError(new ChainService(exit).connect({ exit: { provider: "other", locationId: "jp-tokyo" }, hops: [] }));
    expect(error).toMatchObject({ statusCode: 422, error: "unsupported_exit_provider" });
    expect(exit.connect).not.toHaveBeenCalled();
  });

  it("入口のない指定は、出口の接続を 1 回行い、保存された接続中の状態を返す", async () => {
    const exit = fakeExit();
    const status = await new ChainService(exit).connect({ exit: { locationId: "jp-tokyo" }, hops: [] });
    expect(exit.connect).toHaveBeenCalledWith({ connect: true, locationId: "jp-tokyo" });
    expect(status).toMatchObject({ state: "connected", traffic: "open", hops: [{ position: 1, hopId: "exit", locationId: "jp-tokyo" }] });
  });

  it("接続先の指定がなければ、自動接続（接続先なし）で出口の接続を行う", async () => {
    const exit = fakeExit();
    await new ChainService(exit).connect({ exit: {}, hops: [] });
    expect(exit.connect).toHaveBeenCalledWith({ connect: true });
  });

  it("出口の接続が失敗したら、固定の理由と段の位置（hopIndex 0）つきで返す。配置の失敗は 502", async () => {
    const login = fakeExit({ establish: vi.fn(async () => ({ ok: false as const, reason: "relogin-required" as const, error: new Error("raw vendor output") })) });
    const loginError = await captureError(new ChainService(login).connect({ exit: { locationId: "jp-tokyo" }, hops: [] }));
    expect(loginError).toMatchObject({ statusCode: 422, error: "relogin-required", hopIndex: 0 });
    expect(loginError.message).not.toContain("raw vendor output");
    const placement = fakeExit({ establish: vi.fn(async () => ({ ok: false as const, reason: "placement-failed" as const, error: new Error("x") })) });
    expect(await captureError(new ChainService(placement).connect({ exit: {}, hops: [] }))).toMatchObject({ statusCode: 502, error: "placement-failed", hopIndex: 0 });
  });

  it("同じ段名が二度あると 400 を返し、出口の操作は行わない", async () => {
    const exit = fakeExit();
    const error = await captureError(new ChainService(exit).connect({ ...hopSpec, hops: [manualHop, manualHop] }));
    expect(error).toMatchObject({ statusCode: 400, error: "invalid_input" });
    expect(exit.connect).not.toHaveBeenCalled();
  });
});

describe("ChainService の切断（DELETE）", () => {
  it("経路が切断なら、出口の操作は行わず切断を返す", async () => {
    const exit = fakeExit();
    expect(await new ChainService(exit, { killSwitch: () => false }).disconnect()).toEqual({ state: "disconnected", traffic: "direct", hops: [] });
    expect(exit.disconnect).not.toHaveBeenCalled();
  });

  it("接続中なら出口の切断を 1 回行い、切断の状態を返す", async () => {
    saveRoute(singleExitRoute("connected", { provider: PROVIDER, deviceId: EXIT_DEVICE, locationId: "jp-tokyo" }));
    const exit = fakeExit();
    const status = await new ChainService(exit, { killSwitch: () => false }).disconnect();
    expect(exit.disconnect).toHaveBeenCalledOnce();
    expect(status).toEqual({ state: "disconnected", traffic: "direct", hops: [] });
  });

  it("出口の切断が失敗したら、その失敗を返し、保存された経路は変えない", async () => {
    saveRoute(singleExitRoute("connected", { provider: PROVIDER, deviceId: EXIT_DEVICE, locationId: "jp-tokyo" }));
    const exit = fakeExit({ disconnect: vi.fn(async () => { throw new Error("boom"); }) });
    await expect(new ChainService(exit).disconnect()).rejects.toThrow("boom");
    expect(await new ChainService(fakeExit()).status()).toMatchObject({ state: "connected" });
  });
});

describe("ChainService の観測値（監視の結果）", () => {
  it("経路が無く Kill Switch が入なら、切断の通信は遮断（blocked）になる", async () => {
    expect(await new ChainService(fakeExit(), { killSwitch: () => true }).status()).toMatchObject({ state: "disconnected", traffic: "blocked" });
  });

  it("保存は接続中でも、監視が観測した段の切断と遮断を状態に返す", async () => {
    saveRoute(singleExitRoute("connected", { provider: PROVIDER, deviceId: EXIT_DEVICE }));
    const observation = new ChainObservation();
    observation.traffic = "blocked";
    observation.hops.set(1, "disconnected");
    expect(await new ChainService(fakeExit(), { observation }).status()).toMatchObject({ state: "connected", traffic: "blocked", hops: [{ position: 1, state: "disconnected" }] });
  });

  it("観測が無いときは保存の意図から決め、観測の通信があればそれを優先する", async () => {
    saveRoute(singleExitRoute("connected", { provider: PROVIDER, deviceId: EXIT_DEVICE }));
    const observation = new ChainObservation();
    expect(await new ChainService(fakeExit(), { observation }).status()).toMatchObject({ traffic: "open", hops: [{ state: "connected" }] });
    observation.traffic = "direct";
    expect(await new ChainService(fakeExit(), { observation }).status()).toMatchObject({ traffic: "direct" });
  });
});

describe("ChainService の段の変更（PATCH）", () => {
  it("読み取り専用の段（ランダム選択）の変更は理由つきで拒否する", async () => {
    saveRoute(singleExitRoute("connected", { provider: PROVIDER, deviceId: EXIT_DEVICE }));
    const error = await captureError(new ChainService(fakeExit()).changeHop(1, "manual"));
    expect(error).toMatchObject({ statusCode: 409, error: "hop_read_only" });
    expect(error.message).toContain("変更できません");
  });

  it("手動選択の段の変更は、再接続が必要な理由を返す", async () => {
    saveRoute(singleExitRoute("connected", { provider: PROVIDER, deviceId: EXIT_DEVICE, locationId: "jp-tokyo" }));
    const error = await captureError(new ChainService(fakeExit()).changeHop(1, "random"));
    expect(error).toMatchObject({ statusCode: 409, error: "chain_reconnect_required" });
  });

  it("存在しない段の変更は 404 を返す", async () => {
    const error = await captureError(new ChainService(fakeExit()).changeHop(3, "manual"));
    expect(error).toMatchObject({ statusCode: 404, error: "hop_not_found" });
  });
});

describe("ChainService の出口の操作（順番待ち）", () => {
  it("接続と切断が同時に来ても、前の操作が終わってから次を実行する", async () => {
    const events: string[] = [];
    let finishConnect: () => void = () => {};
    const exit = fakeExit({
      connect: () =>
        new Promise<{ status: "connected" }>((resolve) => {
          events.push("connect:start");
          finishConnect = () => {
            events.push("connect:end");
            resolve({ status: "connected" });
          };
        }),
      disconnect: async () => {
        events.push("disconnect");
        return { status: "disconnected" as const };
      },
    });
    const service = new ChainService(exit);
    const connecting = service.exitConnect({ connect: true, locationId: "jp-tokyo" });
    const disconnecting = service.exitDisconnect();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(events).toEqual(["connect:start"]);
    finishConnect();
    await connecting;
    await disconnecting;
    expect(events).toEqual(["connect:start", "connect:end", "disconnect"]);
  });

  it("前の操作が失敗しても、後の操作は実行される", async () => {
    const exit = fakeExit({
      connect: async () => {
        throw new Error("boom");
      },
    });
    const service = new ChainService(exit);
    await expect(service.exitConnect({ connect: true, locationId: "jp-tokyo" })).rejects.toThrow("boom");
    expect(await service.exitDisconnect()).toEqual({ status: "disconnected" });
  });
});

describe("起動時の経路の引き継ぎ", () => {
  it("引き継ぎは順番待ちの中で、出口の引き継ぎを 1 回呼ぶ", async () => {
    const resume = vi.fn(async () => undefined);
    await new ChainService(fakeExit({ resume })).resume();
    expect(resume).toHaveBeenCalledTimes(1);
  });
});
