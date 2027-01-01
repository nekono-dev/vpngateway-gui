// 責務: 多段の経路の段が切れたとき、Kill Switch の設定ごとに、残った段から通信を続けるか止めるかと、自動でつなぎ直すことを確かめる。

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { join } from "node:path";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import type { KillSwitchMode } from "../settings/settings-store.js";

const dir = mkdtempSync(join(tmpdir(), "vpngwgui-test-"));
process.env.VENDORS_DIR = join(import.meta.dirname, "../../../../vendors");
process.env.ENABLED_PROVIDERS = "adguardvpn";
process.env.AUDIT_LOG_FILE = join(dir, "audit.log");
process.env.STATE_DIR = dir;

// 接続に失敗させる段の番号と、接続した段の順番。
const broken = new Set<string>();
const connects: string[] = [];
vi.mock("../proxy-client/proxy-client.js", () => ({
  executeVendorCommand: async (_provider: string, { resolvedArgv }: { resolvedArgv: string[] }, deviceId: string) => {
    if (resolvedArgv[0] === "list-locations") return { exitCode: 0, stdout: "\x1B[1mISO   COUNTRY              CITY                           PING ESTIMATE\n\x1B[0mJP    Japan                Tokyo                          4         \n", stderr: "" };
    if (resolvedArgv[0] !== "connect") return { exitCode: 0, stdout: "VPN is disconnected", stderr: "" };
    connects.push(deviceId);
    return broken.has(deviceId) ? { exitCode: 1, stdout: "", stderr: "failed" } : { exitCode: 0, stdout: "Successfully Connected to \x1B[1mTOKYO\x1B[0m\nYou are now connected.", stderr: "" };
  },
  requestConnectionCheck: async () => true,
}));

const { ExitRoute } = await import("./exit-route.js");
const { ChainService } = await import("./chain-service.js");
const { ChainObservation, ConnectionMonitor } = await import("./connection-monitor.js");
const { deviceIdFor } = await import("./device-service.js");
const { loadRoute, saveRoute } = await import("./route-store.js");
const { findProvider } = await import("../providers/provider-registry.js");

const EXIT = deviceIdFor({ provider: "adguardvpn", role: "exit" });
const stage = (hopId: string, position: number, deviceId: string) => ({ position, hopId, deviceId, provider: "adguardvpn", locationId: "jp-tokyo", selection: "manual" as const });
const spec = { exit: { provider: "adguardvpn", locationId: "jp-tokyo" }, hops: [{ hopId: "hop-1", provider: "adguardvpn", selection: "manual" as const, manualLocationId: "jp-tokyo" }] };
const plan = { hops: [stage("hop-1", 1, "dev1")], exit: stage("exit", 2, EXIT) };

function setup(mode: KillSwitchMode) {
  const provider = findProvider("adguardvpn");
  if (provider === undefined) throw new Error("provider missing");
  const observation = new ChainObservation();
  const sent: string[] = [];
  const applyChain = async ({ traffic, openTo, length }: { traffic: string; openTo?: number; length: number }) => {
    const label = traffic === "open" ? `open:${openTo ?? length}` : traffic;
    if (sent.at(-1) !== label) sent.push(label);
    return { ok: true as const };
  };
  const line = { up: true };
  const uplink = async () => line.up;
  const exit = new ExitRoute({
    slot: { place: async () => ({ status: "done" }) }, checkStage: async () => ({ login: "loggedIn", restricted: false }),
    applyChain, queryStage: async () => "connected", activeProvider: () => provider, killSwitch: () => mode, observation, uplink,
  });
  const monitor = new ConnectionMonitor({
    loadRoute: () => loadRoute().route, killSwitch: () => mode, queryStage: async () => "connected", applyChain, uplink,
    handleDisconnected: (positions) => exit.handleDisconnected(positions), reconnect: () => exit.reconnect(), run: (task) => task(),
  }, { observation });
  return { exit, monitor, sent, line, service: new ChainService(exit, { killSwitch: () => mode, observation }) };
}
const actions = () => readFileSync(join(dir, "audit.log"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as { action: string; trigger: string });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  broken.clear();
  connects.length = 0;
  rmSync(join(dir, "audit.log"), { force: true });
  saveRoute({ version: 1, intent: "connected", multiHop: true, stageCount: 2, spec, plan });
});
afterEach(() => vi.useRealTimers());

it.each(["any", "off"] as const)("出口が切れたら、%s では 1 段目につなぎ直さずに 1 段目から通信を続け、後で出口だけをつなぎ直す", async (mode) => {
  const { exit, monitor, sent, service } = setup(mode);
  await exit.handleDisconnected([2], "no-response");
  expect(sent).toEqual(["open:1"]);
  expect(connects).toEqual([]);
  expect(await service.status()).toMatchObject({ state: "connected", traffic: "open", reached: 1, egress: 1, reconnect: { attempts: 0 } });

  await monitor.tick();
  expect(connects).toEqual([EXIT]);
  expect(sent).toEqual(["open:1", "open:2"]);
  const status = await service.status();
  expect(status.reached ?? status.reconnect ?? status.lastDrop).toBeUndefined();
  expect(actions().map(({ action }) => action)).toEqual(expect.arrayContaining(["route-drop", "route-failover", "route-reconnect"]));
  expect(actions().every(({ trigger }) => trigger === "auto")).toBe(true);
});

it("つなぎ直した直後にまた切れたら、1 段目から続けたまま、次のつなぎ直しを 5 分待つ", async () => {
  const { exit, monitor } = setup("any");
  await exit.handleDisconnected([2]);
  await monitor.tick();
  connects.length = 0;
  await exit.handleDisconnected([2]);
  await monitor.tick();
  expect(connects).toEqual([]);
  vi.setSystemTime(Date.now() + 300_000);
  await monitor.tick();
  expect(connects).toEqual([EXIT]);
});

it("出口をつなぎ直せない間は、1 段目から通信を続けて、間隔をおいて 5 回まで試す", async () => {
  broken.add(EXIT);
  const { exit, monitor, sent } = setup("any");
  await exit.handleDisconnected([2]);
  for (const seconds of [0, 30, 60, 120, 300]) {
    vi.setSystemTime(Date.now() + seconds * 1000);
    await monitor.tick();
  }
  expect(connects).toHaveLength(5);
  expect(sent).toEqual(["open:1"]);
  expect(loadRoute().route).toMatchObject({ intent: "connected", reached: 1, reconnect: { attempts: 5 }, lastDrop: { hopId: "exit" } });
  expect(loadRoute().route.reconnect?.nextAt).toBeUndefined();
});

it("strict では、全段がつながるまで止め、自動でつなぎ直す", async () => {
  const { exit, sent } = setup("strict");
  await exit.handleDisconnected([2]);
  expect(sent).toEqual(["blocked", "open:2"]);
  expect(connects).toEqual(["dev1", EXIT]);
});

it("1 段目が切れてつなぎ直せなければ、any では VPN なしで出さずに、出口だけでつなぐ", async () => {
  broken.add("dev1");
  const { exit, sent } = setup("any");
  await exit.handleDisconnected([1, 2]);
  expect(loadRoute().route).toMatchObject({ intent: "connected", multiHop: false, exitOnly: { position: 1 } });
  expect(sent).toEqual(["blocked", "open:1"]);
});

it("off では、全段が切れて戻せない間も通信を止めず、予定を残す", async () => {
  broken.add("dev1").add(EXIT);
  const { exit, service } = setup("off");
  await exit.handleDisconnected([1, 2]);
  expect(await service.status()).toMatchObject({ state: "disconnected", traffic: "direct", reconnect: { attempts: 1 } });
  expect(loadRoute().route.plan?.hops).toHaveLength(1);
});

it("家の回線が切れている間はつなぎ直しを試さず、回数にも数えない。戻ったらつなぎ直す", async () => {
  const { exit, monitor, line } = setup("strict");
  line.up = false;
  await exit.handleDisconnected([1, 2]);
  vi.setSystemTime(Date.now() + 3_600_000);
  await monitor.tick();
  expect(connects).toEqual([]);
  expect(loadRoute().route.reconnect).toMatchObject({ attempts: 0 });
  line.up = true;
  await monitor.tick();
  expect(loadRoute().route).toMatchObject({ intent: "connected", multiHop: true });
});

it("以前の版が段ごとの動作を付けて保存した経路も読める", () => {
  saveRoute({ version: 1, intent: "connected", multiHop: true, stageCount: 2, spec: { ...spec, hops: [{ ...spec.hops[0], onFailure: "dropHop" }] }, plan: { hops: [{ ...plan.hops[0], onFailure: "dropHop" }], exit: { ...plan.exit, onFailure: "blockAll" } } } as Parameters<typeof saveRoute>[0]);
  expect(loadRoute()).toMatchObject({ route: { intent: "connected" } });
  expect(loadRoute().warning).toBeUndefined();
});
