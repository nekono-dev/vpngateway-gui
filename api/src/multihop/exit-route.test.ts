// 責務: 今の接続系の操作（状態・接続・切断）が、段数 1 の経路として出口の段コンテナ（提供元の出口デバイスの番号）を呼ぶことを確かめる。CLI・常駐処理・proxy は模擬する。

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "exit-route-"));
process.env.VENDORS_DIR = join(import.meta.dirname, "../../../vendors");
process.env.ENABLED_PROVIDERS = "adguardvpn";
process.env.STATE_DIR = dir;
process.env.AUDIT_LOG_FILE = join(dir, "audit.log");
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const { execMock, chainMock } = vi.hoisted(() => ({ execMock: vi.fn(), chainMock: vi.fn() }));
// 第 3 引数（出口の段コンテナの番号）を execMock に渡して記録する。
vi.mock("../proxy-client/proxy-client.js", () => ({
  executeVendorCommand: (providerId: string, input: unknown, slot?: string) => execMock(input, providerId, slot),
  applyChain: (input: unknown) => chainMock(input),
  requestConnectionCheck: async () => true,
  checkRunnerHealth: async () => true,
}));

const { ExitRoute } = await import("./exit-route.js");
const { loadRoute, routeFile, saveRoute, singleExitRoute } = await import("./route-store.js");
const { getActiveProvider } = await import("../providers/active-provider-store.js");
const { deviceIdFor, macFor } = await import("./device-service.js");
const { ProxyUnavailableError } = await import("../errors.js");
const { ChainObservation } = await import("./connection-monitor.js");
const { readAuditLog } = await import("../audit-log/audit-log-store.js");

const exitId = deviceIdFor({ provider: "adguardvpn", role: "exit" });
const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
const LIST = "\x1B[1mISO   COUNTRY              CITY                           PING ESTIMATE\n\x1B[0m" + "JP    Japan                Tokyo                          4         \n";

let connected = false;
function fakeCli({ resolvedArgv }: { resolvedArgv: string[] }) {
  if (resolvedArgv[0] === "list-locations") return Promise.resolve(ok(LIST));
  if (resolvedArgv[0] === "connect") {
    connected = true;
    return Promise.resolve(ok("Successfully Connected to \x1B[1mTOKYO\x1B[0m\nYou are now connected."));
  }
  if (resolvedArgv[0] === "disconnect") {
    connected = false;
    return Promise.resolve(ok("VPN stopped"));
  }
  return Promise.resolve(ok(connected ? "Connected to \x1B[1mTOKYO\x1B[0m in \x1B[1mTUN\x1B[0m mode, running on \x1B[1mtun0\x1B[0m" : "VPN is disconnected"));
}

type PlaceInput = { deviceId: string; mac: string; role: string; placement?: unknown; restart?: boolean };
let placements: PlaceInput[] = [];
let placeResult: { status: "done" } | { status: "failed"; error: string } = { status: "done" };
const slot = {
  place: async (input: PlaceInput) => {
    placements.push(input);
    return placeResult;
  },
};

function makeRoute() {
  return new ExitRoute({
    slot,
    applyChain: async (input) => chainMock(input),
    checkStage: async () => ({ login: "loggedIn", restricted: false }),
    queryStage: async () => (connected ? "connected" : "disconnected"),
    activeProvider: getActiveProvider,
  });
}

beforeEach(() => {
  rmSync(routeFile(), { force: true });
  execMock.mockReset();
  execMock.mockImplementation(fakeCli);
  chainMock.mockReset();
  chainMock.mockResolvedValue({ ok: true });
  placements = [];
  placeResult = { status: "done" };
  connected = false;
});

describe("出口の段コンテナへの今の接続系の操作", () => {
  it("状態の取得は、出口の段コンテナの番号で CLI を実行する", async () => {
    const status = await makeRoute().status();
    expect(status).toEqual({ status: "disconnected" });
    expect(execMock.mock.calls.length).toBeGreaterThan(0);
    for (const [input, , slotId] of execMock.mock.calls) {
      expect(input.resolvedArgv[0]).toBe("status");
      expect(slotId).toBe(exitId);
    }
  });

  it("接続は段数 1 の経路として、出口の段を配置し、全段の一覧を送って接続し、通信を開く。呼び出しは出口の段コンテナ", async () => {
    const result = await makeRoute().connect({ connect: true, locationId: "jp-tokyo" });
    expect(result).toMatchObject({ status: "connected", locationId: "jp-tokyo", country: "jp" });

    expect(placements.map((item) => item.placement)).toEqual([undefined, { position: 1, length: 1 }]);
    expect(placements.every((item) => item.deviceId === exitId && item.mac === macFor(exitId) && item.role === "exit")).toBe(true);
    expect(chainMock.mock.calls.map(([input]) => input)).toEqual([
      { stages: [], length: 1, traffic: "off" },
      { stages: [{ deviceId: exitId, provider: "adguardvpn" }], length: 1, traffic: "off" },
      { stages: [{ deviceId: exitId, provider: "adguardvpn" }], length: 1, traffic: "open" },
    ]);
    const connectCalls = execMock.mock.calls.filter(([input]) => input.resolvedArgv[0] === "connect");
    expect(connectCalls).toHaveLength(1);
    expect(connectCalls[0][2]).toBe(exitId);
  });

  it("経路の適用が proxy に拒否されたら、proxy の理由（reason）を監査ログに残す（API に理由が出ないと原因を追えないため）", async () => {
    chainMock.mockResolvedValue({ ok: false, blocked: false, reason: "nft_apply_failed" });
    await expect(makeRoute().connect({ connect: true, locationId: "jp-tokyo" })).rejects.toThrow();
    const entries = readAuditLog(500).filter((entry) => entry.action === "route-chain-apply-failed");
    expect(entries.length).toBeGreaterThan(0);
    expect(entries[entries.length - 1]).toMatchObject({ input: { reason: "nft_apply_failed", blocked: false } });
  });

  it("接続先の指定が要る提供元で指定の無い接続は、経路に触らずに拒否する（接続中の経路を落とさない）", async () => {
    await expect(makeRoute().connect({ connect: true })).rejects.toThrow("locationId is required when connect=true");
    expect(chainMock).not.toHaveBeenCalled();
    expect(execMock.mock.calls.some(([input]) => input.resolvedArgv[0] === "connect")).toBe(false);
  });

  it("接続の成功は接続中の 1 段の経路を route.json に保存し、切断で切断の意図に戻す", async () => {
    await makeRoute().connect({ connect: true, locationId: "jp-tokyo" });
    expect(loadRoute().route).toMatchObject({
      intent: "connected",
      stageCount: 1,
      spec: { exit: { provider: "adguardvpn", locationId: "jp-tokyo" } },
      plan: { exit: { deviceId: exitId, hopId: "exit", locationId: "jp-tokyo", country: "jp", name: "TOKYO" } },
    });
    await makeRoute().disconnect();
    expect(loadRoute().route).toEqual({ version: 1, intent: "disconnected" });
  });

  it("接続中の再接続がログイン確認で失敗したら、保存の経路は切断（通信は直接）に戻る", async () => {
    await makeRoute().connect({ connect: true, locationId: "jp-tokyo" });
    expect(loadRoute().route.intent).toBe("connected");
    const notLoggedIn = new ExitRoute({ slot, applyChain: async (input) => chainMock(input), checkStage: async () => ({ login: "notLoggedIn", restricted: false }), queryStage: async () => "disconnected", activeProvider: getActiveProvider });
    await expect(notLoggedIn.connect({ connect: true, locationId: "jp-osaka" })).rejects.toThrow();
    expect(loadRoute().route).toEqual({ version: 1, intent: "disconnected" });
  });

  it("遮断中の再接続が失敗したら、意図は遮断のまま保存し、段数 1 は段なしの off を送り直す（Kill Switch に従う）", async () => {
    saveRoute(singleExitRoute("blocked", { provider: "adguardvpn", deviceId: exitId, locationId: "jp-tokyo" }));
    chainMock.mockClear();
    const notLoggedIn = new ExitRoute({ slot, applyChain: async (input) => chainMock(input), checkStage: async () => ({ login: "notLoggedIn", restricted: false }), queryStage: async () => "disconnected", activeProvider: getActiveProvider });
    await expect(notLoggedIn.connect({ connect: true, locationId: "jp-osaka" })).rejects.toThrow();
    expect(loadRoute().route).toMatchObject({ intent: "blocked", plan: { exit: { deviceId: exitId } } });
    // 段数 1 の遮断の意図は段なしの off（通信の扱いは Kill Switch に従う）。
    expect(chainMock.mock.calls.at(-1)?.[0]).toEqual({ stages: [], length: 1, traffic: "off" });
  });

  it("確立の途中で通信の遮断が残ったら、経路の意図を遮断として保存する", async () => {
    chainMock.mockReset();
    chainMock
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false, blocked: false })
      .mockResolvedValueOnce({ ok: false, blocked: true });
    await expect(makeRoute().connect({ connect: true, locationId: "jp-tokyo" })).rejects.toThrow();
    expect(loadRoute().route).toMatchObject({ intent: "blocked", plan: { exit: { deviceId: exitId, hopId: "exit" } } });
    chainMock.mockReset();
    chainMock.mockResolvedValue({ ok: true });
    await makeRoute().disconnect();
    expect(loadRoute().route).toEqual({ version: 1, intent: "disconnected" });
  });

  it("出口の段の配置が失敗したら 502 で、CLI の接続は実行しない", async () => {
    placeResult = { status: "failed", error: "x" };
    await expect(makeRoute().connect({ connect: true, locationId: "jp-tokyo" })).rejects.toBeInstanceOf(ProxyUnavailableError);
    expect(execMock.mock.calls.some(([input]) => input.resolvedArgv[0] === "connect")).toBe(false);
  });

  it("切断は出口の段を切断し、通信を止めて待機に戻す。呼び出しは出口の段コンテナ", async () => {
    const route = makeRoute();
    await route.connect({ connect: true, locationId: "jp-tokyo" });
    execMock.mockClear();
    chainMock.mockClear();
    const result = await route.disconnect();
    expect(result).toEqual({ status: "disconnected" });
    const disconnectCalls = execMock.mock.calls.filter(([input]) => input.resolvedArgv[0] === "disconnect");
    expect(disconnectCalls).toHaveLength(1);
    expect(disconnectCalls[0][2]).toBe(exitId);
    expect(chainMock.mock.calls[0][0]).toEqual({ stages: [], length: 1, traffic: "off" });
  });

  it("保存済みの経路が多段なら、入口と出口の全段を切断する", async () => {
    const hop1 = deviceIdFor({ provider: "adguardvpn", role: "hop", hopId: "hop1" });
    const hop2 = deviceIdFor({ provider: "adguardvpn", role: "hop", hopId: "hop2" });
    const hopSpec = (hopId: string) => ({ selection: "random" as const, hopId, provider: "adguardvpn", onFailure: "blockAll" as const });
    const hopPlan = (position: number, hopId: string, deviceId: string) => ({ position, provider: "adguardvpn", hopId, deviceId, selection: "random" as const, onFailure: "blockAll" as const });
    saveRoute({
      version: 1,
      intent: "connected",
      multiHop: true,
      stageCount: 3,
      spec: { exit: { provider: "adguardvpn" }, hops: [hopSpec("hop1"), hopSpec("hop2")] },
      plan: {
        hops: [hopPlan(1, "hop1", hop1), hopPlan(2, "hop2", hop2)],
        exit: { position: 3, provider: "adguardvpn", hopId: "exit", deviceId: exitId, selection: "random", onFailure: "blockAll" },
      },
    });
    await makeRoute().disconnect();
    const disconnected = execMock.mock.calls.filter(([input]) => input.resolvedArgv[0] === "disconnect").map(([, , slotId]) => slotId);
    expect([...disconnected].sort()).toEqual([exitId, hop1, hop2].sort());
  });

  it("切断の途中で経路の適用が失敗したら、切断を失敗にする", async () => {
    const route = makeRoute();
    await route.connect({ connect: true, locationId: "jp-tokyo" });
    chainMock.mockResolvedValue({ ok: false, blocked: false });
    await expect(route.disconnect()).rejects.toBeInstanceOf(ProxyUnavailableError);
  });
});

describe("出口の操作の後に、Kill Switch の設定に従う通信を送り、観測を更新する", () => {
  function routeWith(killSwitch: boolean, observation = new ChainObservation(), login: "loggedIn" | "notLoggedIn" = "loggedIn") {
    return new ExitRoute({
      slot,
      applyChain: async (input) => chainMock(input),
      checkStage: async () => ({ login, restricted: false }),
      queryStage: async () => "disconnected",
      activeProvider: getActiveProvider,
      observation,
      killSwitch: () => killSwitch,
    });
  }

  it("接続の成功は、観測の通信を open にする", async () => {
    const observation = new ChainObservation();
    await routeWith(true, observation).connect({ connect: true, locationId: "jp-tokyo" });
    expect(observation.traffic).toBe("open");
  });

  it("切断は段なしの off を送り、観測の通信は Kill Switch が入なら遮断にする", async () => {
    const observation = new ChainObservation();
    const route = routeWith(true, observation);
    await route.connect({ connect: true, locationId: "jp-tokyo" });
    chainMock.mockClear();
    await route.disconnect();
    expect(chainMock.mock.calls.at(-1)?.[0]).toEqual({ stages: [], length: 1, traffic: "off" });
    expect(observation.traffic).toBe("blocked");
    expect(loadRoute().route).toEqual({ version: 1, intent: "disconnected" });
  });

  it("切断は Kill Switch が切なら通過（off）を送り、観測の通信を直接にする", async () => {
    const observation = new ChainObservation();
    const route = routeWith(false, observation);
    await route.connect({ connect: true, locationId: "jp-tokyo" });
    chainMock.mockClear();
    await route.disconnect();
    expect(chainMock.mock.calls.at(-1)?.[0]).toEqual({ stages: [], length: 1, traffic: "off" });
    expect(observation.traffic).toBe("direct");
  });

  it("接続が失敗して切断の意図になったら、Kill Switch に従う内容を送る（入は遮断）", async () => {
    const observation = new ChainObservation();
    await routeWith(true, observation).connect({ connect: true, locationId: "jp-tokyo" });
    chainMock.mockClear();
    await expect(routeWith(true, observation, "notLoggedIn").connect({ connect: true, locationId: "jp-osaka" })).rejects.toThrow();
    expect(loadRoute().route.intent).toBe("disconnected");
    expect(chainMock.mock.calls.at(-1)?.[0]).toEqual({ stages: [], length: 1, traffic: "off" });
    expect(observation.traffic).toBe("blocked");
  });

  it("状態の取得が先に切断を観測したら、出口を待機へ戻し、計画を残したまま切断の意図にする", async () => {
    const observation = new ChainObservation();
    const route = routeWith(true, observation);
    await route.connect({ connect: true, locationId: "jp-tokyo" });
    placements = [];
    connected = false;
    const status = await route.status();
    expect(status.status).toBe("disconnected");
    expect(loadRoute().route).toMatchObject({ intent: "disconnected", plan: { exit: { deviceId: exitId, hopId: "exit" } } });
    expect(placements.some((input) => input.deviceId === exitId && input.placement === undefined)).toBe(true);
    expect(observation.hops.get(1)).toBe("disconnected");
    expect(observation.traffic).toBe("blocked");
  });
});

