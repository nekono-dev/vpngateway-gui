// 責務: 多段の経路の一連の流れ（準備・ログイン・接続（段の昇順 1→n）・切断の検知・張り直し・API の再起動による引き継ぎ）を、本番の部品（DeviceService・ChainService・ExitRoute・ConnectionMonitor・RouteController・route-store）で結合して確かめる。偽の proxy・偽の常駐処理（段コンテナの配置・接続の状態）・偽の CLI は試験の中で持つ。再起動は、API の部品（経路の口・監視・観測）を作り直し、proxy と段コンテナの状態と保存（route.json・devices.json）は残して行う。

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const dir = mkdtempSync(join(tmpdir(), "multihop-flow-"));
process.env.VENDORS_DIR = join(import.meta.dirname, "../../../vendors");
// 2 提供元（出口は adguardvpn、混在の入口は protonvpn）を有効にする。
process.env.ENABLED_PROVIDERS = "adguardvpn,protonvpn";
process.env.STATE_DIR = dir;
process.env.AUDIT_LOG_FILE = join(dir, "audit.log");
// ProtonVPN の都市接続は、サーバ一覧（キャッシュ）の最速のサーバ名で接続する。試験では 1 件だけのサーバ一覧を置く。
process.env.PROVIDER_CACHE_DIR = join(dir, "cache");
mkdirSync(join(dir, "cache", "protonvpn", "VPN"), { recursive: true });
writeFileSync(
  join(dir, "cache", "protonvpn", "VPN", "serverlist.json"),
  JSON.stringify({ LogicalServers: [{ Name: "JP#1", ExitCountry: "JP", City: "Tokyo", Tier: 2, Features: 0, Status: 1, Score: 10, Load: 5 }] }),
);
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// 偽の CLI（段コンテナ内の CLI）と偽の proxy の呼び出しを、試験の中で受ける。
const { execMock, chainMock } = vi.hoisted(() => ({ execMock: vi.fn(), chainMock: vi.fn() }));
vi.mock("../proxy-client/proxy-client.js", () => ({
  executeVendorCommand: (providerId: string, input: unknown, slot?: string) => execMock(input, providerId, slot),
  applyChain: (input: unknown) => chainMock(input),
  requestConnectionCheck: async () => true,
  checkRunnerHealth: async () => true,
}));

const { ChainService, toChainStatus } = await import("./chain-service.js");
const { ChainObservation, ConnectionMonitor } = await import("./connection-monitor.js");
const { createHopPlanner } = await import("./chain-wiring.js");
const { DeviceService, deviceIdFor } = await import("./device-service.js");
const { DeviceRegistry } = await import("./device-registry.js");
const { ExitRoute } = await import("./exit-route.js");
const { loadRoute, routeFile } = await import("./route-store.js");
const { routeQueue } = await import("./operation-queue.js");
const { getActiveProvider, saveActiveProviderId } = await import("../providers/active-provider-store.js");
const { findProvider } = await import("../providers/provider-registry.js");
const { multiHopDeviceIds } = await import("./device-wiring.js");

const EXIT = "adguardvpn";
const HOP = "protonvpn";
const exitId = deviceIdFor({ provider: EXIT, role: "exit" });
const hopAdguardId = deviceIdFor({ provider: EXIT, role: "hop", hopId: "hop2" });
const hopProtonId = deviceIdFor({ provider: HOP, role: "hop", hopId: "hop1" });

// 偽の CLI の一覧（adguard の表。列の位置は一覧の解析に合わせる）。
const row = (iso: string, country: string, city: string, ping: string) => iso.padEnd(6) + country.padEnd(21) + city.padEnd(31) + ping + "\n";
const ADGUARD_LIST = "ISO".padEnd(6) + "COUNTRY".padEnd(21) + "CITY".padEnd(31) + "PING ESTIMATE\n" + row("JP", "Japan", "Tokyo", "4") + row("SG", "Singapore", "Singapore", "30") + row("US", "United States", "New York", "120");
const PROTON_LIST = "Code".padEnd(6) + "Country\n" + "JP".padEnd(6) + "Japan\n";
// ProtonVPN の国の接続先は、都市一覧（cities list）で都市を補う。試験では都市 1 件を返す。
const PROTON_CITIES = "Cities in JP:\n" + "City".padEnd(12) + "Features\n" + "-".repeat(11) + "  " + "-".repeat(8) + "\n" + "Tokyo".padEnd(12) + "\n";

// 偽の常駐処理（段コンテナ）の状態と、偽の proxy の状態。どちらも API の再起動の前後で残る（別のプロセス）。
const world = {
  placed: new Set<string>(),
  connected: new Set<string>(),
  loggedIn: new Set<string>(),
  // 接続の命令が失敗する段（ベンダーの応答は「接続していない」）。
  failConnect: new Set<string>(),
  connects: [] as Array<{ deviceId: string; provider: string }>,
};
const proxy = { requests: [] as Array<{ stages: Array<{ deviceId: string; provider: string }>; length: number; traffic: string }> };

// 偽の CLI。段の番号（slot）で、段コンテナの状態を変える。
function fakeCli(input: { resolvedArgv: string[] }, providerId: string, slot?: string) {
  const deviceId = slot ?? "";
  const ok = (stdout: string) => Promise.resolve({ exitCode: 0, stdout, stderr: "" });
  if (!world.placed.has(deviceId)) return Promise.resolve({ exitCode: 1, stdout: "", stderr: "container not ready" });
  const [command] = input.resolvedArgv;
  if (command === "list-locations") return ok(ADGUARD_LIST);
  if (command === "countries") return ok(PROTON_LIST);
  if (command === "cities") return ok(PROTON_CITIES);
  if (command === "connect") {
    world.connects.push({ deviceId, provider: providerId });
    if (world.failConnect.has(deviceId)) return ok("VPN is disconnected");
    world.connected.add(deviceId);
    return providerId === HOP ? ok("You are now connected.") : ok("Successfully Connected to \x1B[1mTOKYO\x1B[0m\nYou are now connected.");
  }
  if (command === "disconnect") {
    world.connected.delete(deviceId);
    return providerId === HOP ? ok("Disconnected.") : ok("VPN stopped");
  }
  return ok(world.connected.has(deviceId) ? "Connected to \x1B[1mTOKYO\x1B[0m in \x1B[1mTUN\x1B[0m mode, running on \x1B[1mtun0\x1B[0m" : "VPN is disconnected");
}

// 偽の常駐処理への配置。再起動を伴う配置は、その段の接続を失わせる（コンテナが作り直される）。
// 待機への配置（配置の指定なし）も、段コンテナを作り直して接続を失わせる（待機の網へ戻すため）。
const fakeSlot = {
  place: async (input: { deviceId: string; restart?: boolean; placement?: unknown }) => {
    world.placed.add(input.deviceId);
    if (input.restart === true || input.placement === undefined) world.connected.delete(input.deviceId);
    return { status: "done" as const };
  },
  remove: async () => ({ status: "done" as const }),
};

// 偽の proxy（経路の適用）。受け取った内容を記録し、成功を返す。
async function fakeApply(request: { stages: Array<{ deviceId: string; provider: string }>; length: number; traffic: string }) {
  proxy.requests.push(request);
  return request.traffic === "open" ? { ok: true as const, mtu: 1420 } : { ok: true as const };
}
const fakeCheckStage = async (_provider: unknown, stage: { deviceId: string }) => ({
  login: world.loggedIn.has(stage.deviceId) ? ("loggedIn" as const) : ("notLoggedIn" as const),
  restricted: false,
});
// 段の接続の確かめ（偽の常駐処理の状態を答える）。
const fakeQueryStage = async (stage: { deviceId: string }) => (world.connected.has(stage.deviceId) ? ("connected" as const) : ("disconnected" as const));

// 候補（段の提供元ごと）。手動の接続先の存在を計画器が確かめるために使う。
const candidatesFor = async (provider: { id: string }) =>
  provider.id === HOP
    ? [{ locationId: "jp-tokyo", provider: HOP, values: {} }]
    : [
        { locationId: "jp-tokyo", provider: EXIT, values: { ping: 4 } },
        { locationId: "sg-singapore", provider: EXIT, values: { ping: 30 } },
        { locationId: "us-new-york", provider: EXIT, values: { ping: 120 } },
      ];

// 段の名前（hopId）と提供元の段（入口 2 段・出口 1 段）。
const adguardSpec = {
  exit: { provider: EXIT, locationId: "jp-tokyo" },
  hops: [
    { selection: "manual" as const, hopId: "hop1", provider: EXIT, manualLocationId: "us-new-york", onFailure: "dropHop" as const },
    { selection: "manual" as const, hopId: "hop2", provider: EXIT, manualLocationId: "sg-singapore", onFailure: "blockAll" as const },
  ],
};
// 混在の段数 3: 入口 1 は protonvpn（外して継続）、入口 2 は adguardvpn（遮断）、出口は adguardvpn。
const mixedSpec = {
  exit: { provider: EXIT, locationId: "jp-tokyo" },
  hops: [
    { selection: "manual" as const, hopId: "hop1", provider: HOP, manualLocationId: "jp-tokyo", onFailure: "dropHop" as const },
    { selection: "manual" as const, hopId: "hop2", provider: EXIT, manualLocationId: "sg-singapore", onFailure: "blockAll" as const },
  ],
};

// 「API のプロセス」。再起動では作り直す（観測・監視・経路の口）。保存（route.json・devices.json）と段・proxy の状態は残す。
function startApi() {
  const devices = new DeviceService({
    registry: new DeviceRegistry(join(dir, "devices.json")),
    slot: fakeSlot,
    providerIds: () => [EXIT, HOP],
    findProvider,
    session: {
      status: async () => {
        throw new Error("not used in this flow");
      },
      // ログインの偽。ログイン済みとして記録する（段コンテナの状態）。
      login: async (target: { deviceId: string }) => {
        world.loggedIn.add(target.deviceId);
        return { message: "logged in" };
      },
      logout: async () => {
        throw new Error("not used in this flow");
      },
    },
    usedDeviceIds: () => {
      const { route } = loadRoute();
      if (route.intent === "disconnected" || route.plan === undefined) return new Set();
      return new Set([...route.plan.hops, route.plan.exit].map((stage) => stage.deviceId));
    },
    exclusive: (task) => routeQueue.run(task),
    fetchCandidates: candidatesFor,
    keptDeviceIds: multiHopDeviceIds,
  });
  const observation = new ChainObservation();
  const exit = new ExitRoute({
    slot: fakeSlot,
    applyChain: fakeApply,
    checkStage: fakeCheckStage,
    queryStage: fakeQueryStage,
    activeProvider: getActiveProvider,
    observation,
    killSwitch: () => false,
  });
  const chain = new ChainService(exit, { observation, killSwitch: () => false, plan: createHopPlanner(devices) });
  const monitor = new ConnectionMonitor(
    {
      loadRoute: () => loadRoute().route,
      killSwitch: () => false,
      queryStage: fakeQueryStage,
      applyChain: fakeApply,
      handleDisconnected: (positions) => exit.handleDisconnected(positions),
      run: (task) => task(),
    },
    { observation },
  );
  return { devices, chain, monitor, observation };
}

type Api = ReturnType<typeof startApi>;

// 準備（出口と入口の段コンテナ）とログイン（全段）を済ませる。
async function prepareAndLogin(api: Api, hops: Array<{ provider: string; hopId: string; deviceId: string }>) {
  await api.devices.prepareExits();
  for (const hop of hops) {
    const prepared = await api.devices.prepareHop({ provider: hop.provider, hopId: hop.hopId });
    expect(prepared.status).toBe("ready");
  }
  for (const deviceId of [...hops.map((hop) => hop.deviceId), exitId]) {
    await api.devices.login(deviceId, undefined);
    expect(world.loggedIn.has(deviceId)).toBe(true);
  }
}

const lastRequest = () => proxy.requests.at(-1);
const connectOrder = () => world.connects.map((item) => item.deviceId);

beforeEach(() => {
  rmSync(routeFile(), { force: true });
  rmSync(join(dir, "devices.json"), { force: true });
  saveActiveProviderId(EXIT);
  execMock.mockReset();
  execMock.mockImplementation(fakeCli);
  chainMock.mockReset();
  chainMock.mockImplementation(fakeApply);
  world.placed.clear();
  world.connected.clear();
  world.loggedIn.clear();
  world.failConnect.clear();
  world.connects.length = 0;
  proxy.requests.length = 0;
});

// 4 場合の引き継ぎで使う、入口 2 段（adguard）の経路。位置 1 が us-new-york、位置 2 が sg-singapore、出口が jp-tokyo。
const hopsAdguard = [
  { provider: EXIT, hopId: "hop1", deviceId: deviceIdFor({ provider: EXIT, role: "hop", hopId: "hop1" }) },
  { provider: EXIT, hopId: "hop2", deviceId: hopAdguardId },
];

describe("多段の経路の引き継ぎ（API の再起動、要件 9）", () => {
  it("接続のままの経路は、再起動の後も接続の命令を出さず、通信を開いたまま監視を引き継ぐ", async () => {
    const first = startApi();
    await prepareAndLogin(first, hopsAdguard);
    await first.chain.connect(adguardSpec);
    expect(connectOrder()).toEqual([hopsAdguard[0].deviceId, hopAdguardId, exitId]);

    // 再起動（段は接続のまま）。
    world.connects.length = 0;
    const second = startApi();
    await second.chain.resume();
    await second.monitor.tick();
    expect(world.connects).toEqual([]);
    expect(lastRequest()).toEqual({ stages: [hopsAdguard[0].deviceId, hopAdguardId, exitId].map((deviceId) => ({ deviceId, provider: EXIT })), length: 3, traffic: "open" });
    expect(toChainStatus(loadRoute().route, second.observation, false)).toMatchObject({ state: "connected", traffic: "open" });
    expect(loadRoute().route).toMatchObject({ intent: "connected", multiHop: true, stageCount: 3 });
  });

  it("接続が切れていた段がある経路は、再起動の後に保存の接続先で全段を張り直し、通信を開く", async () => {
    const first = startApi();
    await prepareAndLogin(first, hopsAdguard);
    await first.chain.connect(adguardSpec);

    // API が止まっている間に、位置 2 の段が切れる。
    world.connected.delete(hopAdguardId);
    world.connects.length = 0;
    const second = startApi();
    await second.chain.resume();
    // 張り直しは位置の昇順（入口 1 から出口）。
    expect(connectOrder()).toEqual([hopsAdguard[0].deviceId, hopAdguardId, exitId]);
    expect(lastRequest()).toMatchObject({ traffic: "open", length: 3 });
    expect(loadRoute().route).toMatchObject({ intent: "connected", stageCount: 3, plan: { exit: { locationId: "jp-tokyo" } } });
    expect(toChainStatus(loadRoute().route, second.observation, false)).toMatchObject({ state: "connected", traffic: "open" });
  });

  it("張り直しに失敗した経路は、状態を切断にせず意図を遮断にして、遮断（段なしの blocked）を送る", async () => {
    const first = startApi();
    await prepareAndLogin(first, hopsAdguard);
    await first.chain.connect(adguardSpec);

    // 位置 2 が切れ、再起動の後も接続できない。
    world.connected.delete(hopAdguardId);
    world.failConnect.add(hopAdguardId);
    world.connects.length = 0;
    const second = startApi();
    await second.chain.resume();
    expect(loadRoute().route).toMatchObject({ intent: "blocked", multiHop: true, plan: { exit: { locationId: "jp-tokyo" } } });
    expect(lastRequest()).toEqual({ stages: [], length: 1, traffic: "blocked" });
    expect(toChainStatus(loadRoute().route, second.observation, false)).toMatchObject({ state: "disconnected", traffic: "blocked" });
  });

  it("再起動の前に遮断していた経路は、再起動の後も接続せず遮断を続ける（監視の送り直しも遮断）", async () => {
    const first = startApi();
    await prepareAndLogin(first, hopsAdguard);
    await first.chain.connect(adguardSpec);

    // 出口が切れて遮断（要件 4.4）。
    world.connected.delete(exitId);
    await first.monitor.tick();
    expect(loadRoute().route).toMatchObject({ intent: "blocked", lastDrop: { position: 3, action: "blocked" } });
    expect(lastRequest()).toEqual({ stages: [], length: 1, traffic: "blocked" });

    world.connects.length = 0;
    proxy.requests.length = 0;
    const second = startApi();
    await second.chain.resume();
    await second.monitor.tick();
    expect(world.connects).toEqual([]);
    expect(proxy.requests.every((request) => request.traffic === "blocked" && request.stages.length === 0)).toBe(true);
    expect(loadRoute().route.intent).toBe("blocked");
    expect(toChainStatus(loadRoute().route, second.observation, false)).toMatchObject({ state: "disconnected", traffic: "blocked" });
  });
});

describe("出口のログアウトと起動時の準備（要件 4.4・9.2）", () => {
  it("接続中の多段の出口をログアウトしても、保存の計画を消さず、遮断にして全段を待機に戻す。監視も遮断を送り続ける", async () => {
    const api = startApi();
    await prepareAndLogin(api, hopsAdguard);
    await api.chain.connect(adguardSpec);
    proxy.requests.length = 0;

    const { sessionLogout, exitTarget } = await import("../session/session-service.js");
    await api.chain.exitLogout(() => sessionLogout(exitTarget(getActiveProvider())));

    expect(loadRoute().route).toMatchObject({ intent: "blocked", multiHop: true, stageCount: 3, plan: { exit: { locationId: "jp-tokyo" } } });
    expect([hopsAdguard[0].deviceId, hopAdguardId, exitId].some((deviceId) => world.connected.has(deviceId))).toBe(false);
    expect(lastRequest()).toEqual({ stages: [], length: 1, traffic: "blocked" });

    // 監視は切断と見なさず、遮断を送る（off は送らない）。
    proxy.requests.length = 0;
    await api.monitor.tick();
    expect(proxy.requests.length).toBeGreaterThan(0);
    expect(proxy.requests.every((request) => request.traffic === "blocked" && request.stages.length === 0)).toBe(true);
    expect(loadRoute().route.intent).toBe("blocked");
  });

  it("接続中の多段の出口は、起動時の準備（prepareExits）で待機へ置き直されず、接続のまま引き継がれる", async () => {
    const first = startApi();
    await prepareAndLogin(first, hopsAdguard);
    await first.chain.connect(adguardSpec);
    world.connects.length = 0;
    proxy.requests.length = 0;

    // 起動の順番どおり、準備 → 引き継ぎ → 監視。
    const second = startApi();
    await second.devices.prepareExits();
    expect(world.connected.has(exitId)).toBe(true);
    await second.chain.resume();
    await second.monitor.tick();
    expect(world.connects).toEqual([]);
    expect(lastRequest()).toMatchObject({ traffic: "open", length: 3 });
    expect(loadRoute().route).toMatchObject({ intent: "connected", stageCount: 3 });
  });
});

describe("混在の経路（2 提供元、段数 3）の一連の流れ", () => {
  it("準備・ログイン・接続（段の昇順、段ごとの提供元の CLI）・切断の検知（外して継続）・再起動の引き継ぎが通る", async () => {
    const api = startApi();
    // 準備とログイン（出口と、混在の入口 2 段）。
    await prepareAndLogin(api, [
      { provider: HOP, hopId: "hop1", deviceId: hopProtonId },
      { provider: EXIT, hopId: "hop2", deviceId: hopAdguardId },
    ]);

    // 接続（段の昇順 1→n: 入口 1（protonvpn）、入口 2（adguardvpn）、出口（adguardvpn））。
    const status = await api.chain.connect(mixedSpec);
    expect(status).toMatchObject({ state: "connected", traffic: "open" });
    expect(connectOrder()).toEqual([hopProtonId, hopAdguardId, exitId]);
    expect(world.connects.map((item) => item.provider)).toEqual([HOP, EXIT, EXIT]);
    expect(lastRequest()).toMatchObject({ traffic: "open", length: 3, stages: [{ deviceId: hopProtonId, provider: HOP }, { deviceId: hopAdguardId, provider: EXIT }, { deviceId: exitId, provider: EXIT }] });
    expect(status.hops.map((hop) => hop.provider)).toEqual([HOP, EXIT, EXIT]);

    // 入口 1（protonvpn）が切れる。外して継続の入口なので、残りの 2 段を位置 1 から張り直す。
    world.connected.delete(hopProtonId);
    world.connects.length = 0;
    await api.monitor.tick();
    expect(connectOrder()).toEqual([hopAdguardId, exitId]);
    expect(loadRoute().route).toMatchObject({ intent: "connected", multiHop: true, stageCount: 2, lastDrop: { position: 1, hopId: "hop1", action: "continued" } });
    expect(lastRequest()).toMatchObject({ traffic: "open", length: 2, stages: [{ deviceId: hopAdguardId }, { deviceId: exitId }] });

    // API の再起動。残りの段は接続のままなので、接続の命令は出さずに引き継ぐ。
    world.connects.length = 0;
    const restarted = startApi();
    await restarted.chain.resume();
    expect(world.connects).toEqual([]);
    const after = await restarted.chain.status();
    expect(after).toMatchObject({ state: "connected", traffic: "open" });
    expect(after.hops).toHaveLength(2);
    expect(lastRequest()).toMatchObject({ traffic: "open", length: 2 });
  });
});
