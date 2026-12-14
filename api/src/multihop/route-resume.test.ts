// 責務: 起動時の経路の引き継ぎ（要件 9、ExitRoute.resume）が、保存の意図と段の接続の確かめに従うことを確かめる。全段接続なら接続の命令を出さず監視を引き継ぎ、未接続の段は保存の接続先で張り直し、失敗したら切断・意図を遮断にし、遮断の意図は遮断を続ける。CLI・常駐処理・proxy は模擬する。

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "route-resume-"));
process.env.VENDORS_DIR = join(import.meta.dirname, "../../../vendors");
process.env.ENABLED_PROVIDERS = "adguardvpn";
process.env.STATE_DIR = dir;
process.env.AUDIT_LOG_FILE = join(dir, "audit.log");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const { execMock, chainMock } = vi.hoisted(() => ({ execMock: vi.fn(), chainMock: vi.fn() }));
vi.mock("../proxy-client/proxy-client.js", () => ({
  executeVendorCommand: (providerId: string, input: unknown, slot?: string) => execMock(input, providerId, slot),
  applyChain: (input: unknown) => chainMock(input),
  requestConnectionCheck: async () => true,
  checkRunnerHealth: async () => true,
}));

const { ExitRoute } = await import("./exit-route.js");
const { loadRoute, routeFile, saveRoute, singleExitRoute } = await import("./route-store.js");
const { getActiveProvider } = await import("../providers/active-provider-store.js");
const { deviceIdFor } = await import("./device-service.js");
const { ChainObservation } = await import("./connection-monitor.js");
const { toChainStatus } = await import("./chain-service.js");

const exitId = deviceIdFor({ provider: "adguardvpn", role: "exit" });
const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
const LIST = "\x1B[1mISO   COUNTRY              CITY                           PING ESTIMATE\n\x1B[0m" + "JP    Japan                Tokyo                          4         \n";

// CLI の模擬。connect は failConnect が真なら接続しない（「接続していない」の応答）。
let connected = false;
let failConnect = false;
function fakeCli({ resolvedArgv }: { resolvedArgv: string[] }) {
  if (resolvedArgv[0] === "list-locations") return Promise.resolve(ok(LIST));
  if (resolvedArgv[0] === "connect") {
    if (failConnect) return Promise.resolve(ok("VPN is disconnected"));
    connected = true;
    return Promise.resolve(ok("Successfully Connected to \x1B[1mTOKYO\x1B[0m\nYou are now connected."));
  }
  if (resolvedArgv[0] === "disconnect") {
    connected = false;
    return Promise.resolve(ok("VPN stopped"));
  }
  return Promise.resolve(ok(connected ? "Connected to \x1B[1mTOKYO\x1B[0m in \x1B[1mTUN\x1B[0m mode, running on \x1B[1mtun0\x1B[0m" : "VPN is disconnected"));
}

type PlaceInput = { deviceId: string; role: string; placement?: unknown };
let placements: PlaceInput[] = [];
const slot = {
  place: async (input: PlaceInput) => {
    placements.push(input);
    return { status: "done" as const };
  },
};

// 段の接続の確かめ（起動時の引き継ぎが使う口）。測定は偽の CLI の状態で答える。
const queryStage = vi.fn(async () => (connected ? ("connected" as const) : ("disconnected" as const)));

function makeRoute(overrides: { queryStage?: typeof queryStage } = {}) {
  return new ExitRoute({
    slot,
    applyChain: async (input) => chainMock(input),
    checkStage: async () => ({ login: "loggedIn", restricted: false }),
    activeProvider: getActiveProvider,
    queryStage: overrides.queryStage ?? queryStage,
  });
}

const connectCalls = () => execMock.mock.calls.filter(([input]) => input.resolvedArgv[0] === "connect");
const lastChain = () => chainMock.mock.calls.at(-1)?.[0];
const exitStage = { deviceId: exitId, provider: "adguardvpn" };

beforeEach(() => {
  rmSync(routeFile(), { force: true });
  execMock.mockReset();
  execMock.mockImplementation(fakeCli);
  chainMock.mockReset();
  chainMock.mockResolvedValue({ ok: true });
  queryStage.mockClear();
  placements = [];
  connected = false;
  failConnect = false;
});

describe("起動時の経路の引き継ぎ", () => {
  it("接続のままの経路は、段の接続を確かめ、接続の命令を出さずに、経路の内容（open）を送って監視を引き継ぐ", async () => {
    connected = true;
    saveRoute(singleExitRoute("connected", { provider: "adguardvpn", deviceId: exitId, locationId: "jp-tokyo" }));
    await makeRoute().resume();
    expect(queryStage).toHaveBeenCalledTimes(1);
    expect(connectCalls()).toHaveLength(0);
    expect(placements).toHaveLength(0);
    expect(lastChain()).toEqual({ stages: [exitStage], length: 1, traffic: "open" });
    expect(loadRoute().route.intent).toBe("connected");
  });

  it("未接続の段がある経路は、保存の接続先で張り直し、成功したら接続中のまま通信を開く", async () => {
    connected = false;
    saveRoute(singleExitRoute("connected", { provider: "adguardvpn", deviceId: exitId, locationId: "jp-tokyo" }));
    await makeRoute().resume();
    expect(connectCalls()).toHaveLength(1);
    expect(placements.map((item) => item.deviceId)).toEqual([exitId, exitId]);
    expect(lastChain()).toEqual({ stages: [exitStage], length: 1, traffic: "open" });
    expect(loadRoute().route).toMatchObject({ intent: "connected", plan: { exit: { deviceId: exitId, locationId: "jp-tokyo" } } });
  });

  it("張り直しに失敗したら、経路の状態を切断にし、意図を遮断にして段数 1 の off を送る（計画は残す）", async () => {
    connected = false;
    failConnect = true;
    saveRoute(singleExitRoute("connected", { provider: "adguardvpn", deviceId: exitId, locationId: "jp-tokyo" }));
    await makeRoute().resume();
    expect(connectCalls().length).toBeGreaterThan(0);
    expect(loadRoute().route).toMatchObject({ intent: "blocked", plan: { exit: { deviceId: exitId, locationId: "jp-tokyo" } } });
    // 段数 1 の遮断の意図は段なしの off。Kill Switch が切なら通信は直接（状態の既定も同じ）。
    expect(lastChain()).toEqual({ stages: [], length: 1, traffic: "off" });
    expect(toChainStatus(loadRoute().route, new ChainObservation(), false)).toMatchObject({ state: "disconnected", traffic: "direct" });
  });

  it("遮断の意図の経路（段数 1）は、接続せず（段の確かめもしない）、段なしの off を送って遮断（Kill Switch）の扱いを続ける", async () => {
    saveRoute(singleExitRoute("blocked", { provider: "adguardvpn", deviceId: exitId, locationId: "jp-tokyo" }));
    await makeRoute().resume();
    expect(queryStage).not.toHaveBeenCalled();
    expect(connectCalls()).toHaveLength(0);
    expect(chainMock.mock.calls.map(([input]) => input)).toEqual([{ stages: [], length: 1, traffic: "off" }]);
    expect(loadRoute().route.intent).toBe("blocked");
  });

  it("段の接続を確かめられなければ（確認の失敗）張り直さず、接続中のまま監視に任せる", async () => {
    connected = false;
    saveRoute(singleExitRoute("connected", { provider: "adguardvpn", deviceId: exitId, locationId: "jp-tokyo" }));
    await makeRoute({ queryStage: vi.fn(async () => { throw new Error("runner not ready"); }) }).resume();
    expect(connectCalls()).toHaveLength(0);
    expect(loadRoute().route.intent).toBe("connected");
    expect(lastChain()).toEqual({ stages: [exitStage], length: 1, traffic: "open" });
  });
});
