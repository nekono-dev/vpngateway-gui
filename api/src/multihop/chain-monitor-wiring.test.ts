// 責務: 本番の監視と状態取得の口（段の状態の問い合わせ・出口の切断の処理・proxy への送り直し・配置の依頼）が、規則どおりに route.json・出口の配置・proxy を動かすことを確かめる。CLI・配置・proxy は模擬し、時計は差し替え、Kill Switch は設定ファイルで切り替える。

import { mkdtempSync, rmSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "chain-monitor-wiring-"));
process.env.VENDORS_DIR = join(import.meta.dirname, "../../../vendors");
process.env.ENABLED_PROVIDERS = "adguardvpn";
process.env.STATE_DIR = dir;
process.env.AUDIT_LOG_FILE = join(dir, "audit.log");
// 設定ファイルは試験の中で書き換える（無いときは既定の Kill Switch 入）。
const settingsFile = join(dir, "settings.json");
process.env.SETTINGS_FILE = settingsFile;
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const { execMock, chainMock, placeMock } = vi.hoisted(() => ({ execMock: vi.fn(), chainMock: vi.fn(), placeMock: vi.fn() }));
vi.mock("../proxy-client/proxy-client.js", () => ({
  executeVendorCommand: (providerId: string, input: unknown, slot?: string) => execMock(input, providerId, slot),
  applyChain: (input: unknown) => chainMock(input),
  requestConnectionCheck: async () => true,
  checkRunnerHealth: async () => true,
}));
// 出口の段コンテナへの配置の依頼だけを模擬する（常駐処理へ届かせない）。
vi.mock("./device-service.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./device-service.js")>()),
  productionSlotRequest: () => ({ place: placeMock }),
}));

const { createProductionChainMonitor, createProductionChainService } = await import("./chain-wiring.js");
const { chainObservation } = await import("./connection-monitor.js");
const { loadRoute, routeFile, saveRoute, singleExitRoute } = await import("./route-store.js");
const { deviceIdFor } = await import("./device-service.js");

const exitId = deviceIdFor({ provider: "adguardvpn", role: "exit" });
const ok = (stdout: string) => ({ exitCode: 0, stdout, stderr: "" });
const disconnectedOutput = ok("VPN is disconnected");
const connectedOutput = ok("Connected to \x1B[1mTOKYO\x1B[0m in \x1B[1mTUN\x1B[0m mode, running on \x1B[1mtun0\x1B[0m");

// CLI の模擬。status は現在の接続の有無で答え、disconnect は接続を切る。
let cliConnected = true;
function setKillSwitch(value: boolean): void {
  writeFileSync(settingsFile, JSON.stringify({ killSwitch: value }));
}

beforeEach(() => {
  vi.useFakeTimers();
  rmSync(routeFile(), { force: true });
  if (existsSync(settingsFile)) unlinkSync(settingsFile);
  cliConnected = true;
  execMock.mockReset();
  execMock.mockImplementation(async (input: { resolvedArgv: string[] }) => {
    if (input.resolvedArgv[0] === "disconnect") {
      cliConnected = false;
      return ok("VPN stopped");
    }
    if (input.resolvedArgv[0] === "status") return cliConnected ? connectedOutput : disconnectedOutput;
    return ok("");
  });
  chainMock.mockReset();
  chainMock.mockResolvedValue({ ok: true });
  placeMock.mockReset();
  placeMock.mockResolvedValue({ status: "done" });
  chainObservation.traffic = undefined;
  chainObservation.hops.clear();
  saveRoute(singleExitRoute("connected", { provider: "adguardvpn", deviceId: exitId, locationId: "jp-tokyo" }));
});

afterEach(() => {
  vi.useRealTimers();
});

const statusCalls = () => execMock.mock.calls.filter(([input]) => input.resolvedArgv[0] === "status");
const idlePlacements = () => placeMock.mock.calls.filter(([input]) => input.deviceId === exitId && input.placement === undefined);

describe("本番の監視の口", () => {
  it("段の状態は出口の段コンテナの番号で status を実行して確かめ、「接続していない」は 1 回で切断として扱う", async () => {
    cliConnected = false;
    await createProductionChainMonitor().tick();
    expect(statusCalls()).toHaveLength(1);
    expect(statusCalls()[0][2]).toBe(exitId);
    expect(loadRoute().route).toMatchObject({ intent: "disconnected", plan: { exit: { deviceId: exitId } } });
  });

  it("切断を検知すると出口を待機へ戻し（配置の依頼は段の配置なし）、段なしの off を送る。既定の Kill Switch（入）では観測の通信は遮断", async () => {
    cliConnected = false;
    await createProductionChainMonitor().tick();
    expect(idlePlacements()).toHaveLength(1);
    expect(chainMock.mock.calls.at(-1)?.[0]).toEqual({ stages: [], length: 1, traffic: "off" });
    expect(chainObservation.traffic).toBe("blocked");
  });

  it("接続中の判定は、経路の内容を open で送り直し、切断にしない", async () => {
    await createProductionChainMonitor().tick();
    expect(loadRoute().route.intent).toBe("connected");
    expect(chainMock.mock.calls.at(-1)?.[0]).toEqual({ stages: [{ deviceId: exitId, provider: "adguardvpn" }], length: 1, traffic: "open" });
    expect(chainObservation.traffic).toBe("open");
  });

  it("コマンドの失敗は 1 回では切断にせず、続けて 2 回で切断として扱う（失敗の文面は保存に入れない）", async () => {
    execMock.mockReset();
    execMock.mockRejectedValue(new Error("vendor said: secret-token"));
    const monitor = createProductionChainMonitor();
    await monitor.tick();
    expect(loadRoute().route.intent).toBe("connected");
    await monitor.tick();
    expect(loadRoute().route.intent).toBe("disconnected");
    expect(JSON.stringify(loadRoute().route)).not.toContain("secret-token");
  });

  it("状態の取得が監視より先に切断を観測しても、出口は待機へ戻り、次の監視は段の問い合わせをせず off を送り直す（計画は残る）", async () => {
    cliConnected = false;
    const exitStatus = await createProductionChainService().exitStatus();
    expect(exitStatus.status).toBe("disconnected");
    expect(idlePlacements()).toHaveLength(1);
    expect(loadRoute().route).toMatchObject({ intent: "disconnected", plan: { exit: { deviceId: exitId } } });
    execMock.mockClear();
    chainMock.mockClear();
    await createProductionChainMonitor().tick();
    expect(statusCalls()).toHaveLength(0);
    expect(idlePlacements()).toHaveLength(1);
    expect(chainMock.mock.calls.at(-1)?.[0]).toEqual({ stages: [], length: 1, traffic: "off" });
  });

  it("検知のあとに Kill Switch を入から切へ変えると、次の監視で観測の通信が直接になり、出口の切断は繰り返さない", async () => {
    setKillSwitch(true);
    cliConnected = false;
    const monitor = createProductionChainMonitor();
    await monitor.tick();
    expect(chainObservation.traffic).toBe("blocked");
    setKillSwitch(false);
    execMock.mockClear();
    await monitor.tick();
    expect(chainMock.mock.calls.at(-1)?.[0]).toEqual({ stages: [], length: 1, traffic: "off" });
    expect(chainObservation.traffic).toBe("direct");
    expect(statusCalls()).toHaveLength(0);
    expect(idlePlacements()).toHaveLength(1);
  });
});
