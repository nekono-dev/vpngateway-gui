// 責務: 多段の経路を出口の段コンテナ（出口と入口の段）に対して確立・張り直し・切断し、切断の検知を段の位置つきで処理することを確かめる。CLI・常駐処理・proxy は模擬する。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "exit-route-multi-"));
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
const { deviceIdFor, macFor } = await import("./device-service.js");
const { ChainObservation } = await import("./connection-monitor.js");
const { toChainStatus } = await import("./chain-service.js");

const PROVIDER = "adguardvpn";
const exitId = deviceIdFor({ provider: PROVIDER, role: "exit" });
const hop1 = deviceIdFor({ provider: PROVIDER, role: "hop", hopId: "hop1" });
const hop2 = deviceIdFor({ provider: PROVIDER, role: "hop", hopId: "hop2" });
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
const slot = {
  place: async (input: PlaceInput) => {
    placements.push(input);
    return { status: "done" as const };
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

// 入口 2 段（hop1 は切断で外す、hop2 は遮断）と出口の計画。位置は入口から 1、出口は 3。
const spec3 = {
  exit: { provider: PROVIDER, locationId: "jp-tokyo" },
  hops: [
    { selection: "manual" as const, hopId: "hop1", provider: PROVIDER, manualLocationId: "jp-tokyo", onFailure: "dropHop" as const },
    { selection: "manual" as const, hopId: "hop2", provider: PROVIDER, manualLocationId: "jp-tokyo", onFailure: "blockAll" as const },
  ],
};
function plan3() {
  return {
    hops: [
      { position: 1, provider: PROVIDER, hopId: "hop1", deviceId: hop1, selection: "manual" as const, locationId: "jp-tokyo", onFailure: "dropHop" as const },
      { position: 2, provider: PROVIDER, hopId: "hop2", deviceId: hop2, selection: "manual" as const, locationId: "jp-tokyo", onFailure: "blockAll" as const },
    ],
    exit: { position: 3, provider: PROVIDER, hopId: "exit", deviceId: exitId, selection: "manual" as const, locationId: "jp-tokyo", onFailure: "blockAll" as const },
  };
}
function savedConnected3() {
  saveRoute({ version: 1, intent: "connected", multiHop: true, stageCount: 3, spec: spec3, plan: plan3() });
}
const connectSlots = () => execMock.mock.calls.filter(([input]) => input.resolvedArgv[0] === "connect").map(([, , slotId]) => slotId);

beforeEach(() => {
  rmSync(routeFile(), { force: true });
  execMock.mockReset();
  execMock.mockImplementation(fakeCli);
  chainMock.mockReset();
  chainMock.mockResolvedValue({ ok: true });
  placements = [];
  connected = false;
});

describe("多段の経路の確立（出口を含む全段を外側から順に）", () => {
  it("確立は、入口（外側の位置 1）から出口へ位置の昇順に接続し、通信を開き、多段の経路を接続中として保存する", async () => {
    const result = await makeRoute().establishRoute({ plan: plan3(), spec: spec3 });
    expect(result.ok).toBe(true);
    // 設計の順（段の位置の昇順、外側の 1 から出口の n へ）で接続する。
    expect(connectSlots()).toEqual([hop1, hop2, exitId]);
    expect(chainMock.mock.calls.at(-1)?.[0]).toMatchObject({ traffic: "open", length: 3 });
    expect(loadRoute().route).toMatchObject({ intent: "connected", multiHop: true, stageCount: 3, plan: { exit: { deviceId: exitId, position: 3 } } });
    expect(placements.every((item) => item.mac === macFor(item.deviceId))).toBe(true);
  });

  it("中段の接続が失敗したら、接続した段を内側から切断して全段を待機に戻し、段の位置と理由を返す（出口は接続を試みない）", async () => {
    execMock.mockImplementation((input: { resolvedArgv: string[] }, _provider: string, slotId?: string) =>
      input.resolvedArgv[0] === "connect" && slotId === hop2 ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "failed" }) : fakeCli(input));
    const result = await makeRoute().establishRoute({ plan: plan3(), spec: spec3 });
    // 出口の応答は、固定の理由と段の位置（確立の結果の写し）。接続は中段（位置 2）で止まり、中段より外側（位置 1）は試みない。
    expect(result).toMatchObject({ ok: false, reason: "connect-failed", position: 2 });
    expect(connectSlots()).not.toContain(exitId);
    // 多段の要求の失敗は、後始末の遮断を確認できたかに関わらず、遮断の意図で多段の計画を保つ（確立の途中も遮断から始めるため）。
    expect(loadRoute().route).toMatchObject({ intent: "blocked", multiHop: true, plan: { exit: { deviceId: exitId } } });
  });

  it("単段の接続中から多段の要求に切り替え、後始末の遮断を確認できないまま失敗したら、意図は遮断（多段の計画を保つ）にし、遮断を送り直す", async () => {
    saveRoute(singleExitRoute("connected", { provider: PROVIDER, deviceId: exitId, locationId: "jp-tokyo", name: "TOKYO" }));
    // 最初の 2 回（確立の最初の遮断と、後始末の遮断）は失敗させる。それ以降（保存の意図に従う送り直し）は成功する。
    chainMock.mockResolvedValueOnce({ ok: false, blocked: false });
    chainMock.mockResolvedValueOnce({ ok: false, blocked: false });
    const result = await makeRoute().establishRoute({ plan: plan3(), spec: spec3 });
    expect(result).toMatchObject({ ok: false, reason: "chain-apply-failed" });
    expect(loadRoute().route).toMatchObject({ intent: "blocked", multiHop: true, stageCount: 3, plan: { exit: { deviceId: exitId } } });
    expect(chainMock.mock.calls.at(-1)?.[0]).toMatchObject({ stages: [], traffic: "blocked" });
  });
});

describe("接続中の多段の経路で、出口の接続先だけを変える（入口を保つ）", () => {
  it("PUT の接続は、接続中の多段の入口を切断せず、出口だけを新しい接続先で張り直す", async () => {
    savedConnected3();
    execMock.mockClear();
    const status = await makeRoute().connect({ connect: true, locationId: "jp-tokyo" });
    expect(status).toMatchObject({ status: "connected" });
    const slots = execMock.mock.calls.map(([, , slotId]) => slotId);
    // 入口の段には、切断も接続もしない。
    expect(slots.filter((slotId) => slotId === hop1 || slotId === hop2)).toEqual([]);
    expect(loadRoute().route).toMatchObject({ intent: "connected", stageCount: 3, plan: { hops: [{ deviceId: hop1 }, { deviceId: hop2 }] } });
  });
});

describe("切断の検知を、段の位置つきで処理する（要件 4）", () => {
  it("出口の切断を検知したら、全段を待機に戻して遮断にし、直近の切断に出口の位置を残す", async () => {
    savedConnected3();
    await makeRoute().handleDisconnected([3]);
    expect(loadRoute().route).toMatchObject({ intent: "blocked", multiHop: true, lastDrop: { position: 3, action: "blocked" } });
  });

  it("「外して継続」の入口の切断は、その段を外して残りを位置 1 から張り直し、継続にする", async () => {
    savedConnected3();
    await makeRoute().handleDisconnected([1]);
    expect(loadRoute().route).toMatchObject({
      intent: "connected",
      multiHop: true,
      stageCount: 2,
      lastDrop: { position: 1, hopId: "hop1", action: "continued" },
      plan: { hops: [{ position: 1, hopId: "hop2", deviceId: hop2 }], exit: { position: 2, deviceId: exitId } },
    });
    expect(placements.find((item) => item.deviceId === hop1)).toMatchObject({ restart: true });
  });
});

describe("レビュー指摘の修正（遮断を外さない・多段の保存を消さない）", () => {
  it("起動時の引き継ぎで未接続の段があるとき、多段の経路は遮断から始め、全段がそろうまで通信を開かない", async () => {
    savedConnected3();
    const route = new ExitRoute({
      slot,
      applyChain: async (input) => chainMock(input),
      checkStage: async () => ({ login: "loggedIn", restricted: false }),
      queryStage: async (stage) => (stage.deviceId === hop1 ? "disconnected" : "connected"),
      activeProvider: getActiveProvider,
    });
    await route.resume();
    const traffic = chainMock.mock.calls.map(([input]) => input.traffic);
    expect(chainMock.mock.calls[0][0]).toEqual({ stages: [], length: 1, traffic: "blocked" });
    expect(traffic).not.toContain("off");
    expect(traffic.indexOf("open")).toBeGreaterThan(traffic.indexOf("blocked"));
  });

  it("遮断中の出口だけの接続が失敗しても、多段の経路を単段の記録で上書きせず、遮断を保つ", async () => {
    saveRoute({ version: 1, intent: "blocked", multiHop: true, stageCount: 3, spec: spec3, plan: plan3() });
    execMock.mockImplementation((input: { resolvedArgv: string[] }, _provider: string, slotId?: string) =>
      input.resolvedArgv[0] === "connect" && slotId === exitId ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "failed" }) : fakeCli(input));
    await makeRoute().establish({ connect: true, locationId: "jp-tokyo" }, { keepHops: false });
    expect(loadRoute().route).toMatchObject({ intent: "blocked", multiHop: true, stageCount: 3 });
    expect(chainMock.mock.calls.at(-1)?.[0]).toMatchObject({ traffic: "blocked" });
  });

  it("接続中の多段の経路の状態の取得は、単段向けの照合で経路の保存を消さず、計画の出口の国と接続先名を返す", async () => {
    saveRoute({ version: 1, intent: "connected", multiHop: true, stageCount: 3, spec: spec3, plan: { ...plan3(), exit: { ...plan3().exit, name: "OSAKA", country: "jp" } } });
    connected = true;
    const status = await makeRoute().status();
    expect(status).toMatchObject({ status: "connected", country: "jp" });
    expect(loadRoute().route).toMatchObject({ intent: "connected", multiHop: true, stageCount: 3 });
  });
});

describe("レビュー 2 回目の指摘（切断失敗時も遮断を保つ・CLI 出力を返さない・継続直後の観測）", () => {
  it("Kill Switch が無効でも、多段の切断の命令が失敗したら、後処理は遮断を送り、経路は遮断のまま失敗にする（off を送らない）", async () => {
    savedConnected3();
    execMock.mockImplementation((input: { resolvedArgv: string[] }) =>
      input.resolvedArgv[0] === "disconnect" ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "secret" }) : fakeCli(input));
    const route = new ExitRoute({
      slot,
      applyChain: async (input) => chainMock(input),
      checkStage: async () => ({ login: "loggedIn", restricted: false }),
      queryStage: async () => (connected ? "connected" : "disconnected"),
      activeProvider: getActiveProvider,
      killSwitch: () => false,
    });
    await expect(route.disconnect()).rejects.toBeDefined();
    const traffic = chainMock.mock.calls.map(([input]) => input.traffic);
    expect(traffic).not.toContain("off");
    expect(traffic.at(-1)).toBe("blocked");
    expect(loadRoute().route).toMatchObject({ intent: "blocked", multiHop: true });
  });

  it("多段の出口の張り直し（PUT）で CLI が失敗したら、CLI の出力を含まない固定の理由と位置の例外を投げる", async () => {
    savedConnected3();
    execMock.mockImplementation((input: { resolvedArgv: string[] }, _provider: string, slotId?: string) =>
      input.resolvedArgv[0] === "connect" && slotId === exitId ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "secret plan output" }) : fakeCli(input));
    const error = await makeRoute().connect({ connect: true, locationId: "jp-tokyo" }).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ statusCode: 422, error: "connect-failed", position: 3 });
    expect(String((error as Error).message)).not.toContain("secret");
  });

  it("入口を外して継続した直後の状態は、旧い位置の観測を引き継がず、残った段を正しい位置の状態で返す", async () => {
    savedConnected3();
    const observation = new ChainObservation();
    // 監視が旧い位置で記録した観測（入口 1 が切断、出口は位置 3）。
    observation.hops.set(1, "disconnected");
    observation.hops.set(2, "connected");
    observation.hops.set(3, "connected");
    const route = new ExitRoute({
      slot,
      applyChain: async (input) => chainMock(input),
      checkStage: async () => ({ login: "loggedIn", restricted: false }),
      queryStage: async () => (connected ? "connected" : "disconnected"),
      activeProvider: getActiveProvider,
      observation,
    });
    await route.handleDisconnected([1]);
    const status = toChainStatus(loadRoute().route, observation, false);
    expect(status.hops.map((hop) => [hop.position, hop.hopId, hop.state])).toEqual([[1, "hop2", "connected"], [2, "exit", "connected"]]);
  });

  it("多段の切断の命令が失敗したら、CLI の出力を含まない固定の 502（disconnect-failed）を投げる", async () => {
    savedConnected3();
    execMock.mockImplementation((input: { resolvedArgv: string[] }) =>
      input.resolvedArgv[0] === "disconnect" ? Promise.resolve({ exitCode: 1, stdout: "", stderr: "secret disconnect output" }) : fakeCli(input));
    const error = await makeRoute().disconnect().catch((caught: unknown) => caught);
    expect(error).toMatchObject({ statusCode: 502, error: "disconnect-failed" });
    expect(String((error as Error).message)).not.toContain("secret");
  });
});
