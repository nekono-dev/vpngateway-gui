// 責務: 出口だけの経路が意図せず切れたとき、自動でつなぎ直し、上限の回数かログイン切れでやめることと、利用者の切断で中止することを確かめる。

import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "vpngwgui-test-"));
process.env.VENDORS_DIR = join(import.meta.dirname, "../../../../vendors");
process.env.ENABLED_PROVIDERS = "adguardvpn";
process.env.AUDIT_LOG_FILE = join(dir, "audit.log");
process.env.STATE_DIR = dir;

let broken = false;
const connect = vi.fn();
vi.mock("../proxy-client/proxy-client.js", () => ({
  executeVendorCommand: async (_provider: string, { resolvedArgv }: { resolvedArgv: string[] }) => {
    if (resolvedArgv[0] === "list-locations") return { exitCode: 0, stdout: "\x1B[1mISO   COUNTRY              CITY                           PING ESTIMATE\n\x1B[0mJP    Japan                Tokyo                          4         \n", stderr: "" };
    if (resolvedArgv[0] !== "connect") return { exitCode: 0, stdout: "VPN is disconnected", stderr: "" };
    connect();
    return broken ? { exitCode: 1, stdout: "", stderr: "failed" } : { exitCode: 0, stdout: "Successfully Connected to \x1B[1mTOKYO\x1B[0m\nYou are now connected.", stderr: "" };
  },
  requestConnectionCheck: async () => true,
}));

const { ExitRoute } = await import("./exit-route.js");
const { ChainService } = await import("./chain-service.js");
const { ConnectionMonitor } = await import("./connection-monitor.js");
const { deviceIdFor } = await import("./device-service.js");
const { loadRoute, saveRoute, singleExitRoute } = await import("./route-store.js");
const { findProvider } = await import("../providers/provider-registry.js");

const connected = singleExitRoute("connected", { provider: "adguardvpn", deviceId: deviceIdFor({ provider: "adguardvpn", role: "exit" }), locationId: "jp-tokyo" });
let login: "loggedIn" | "notLoggedIn" = "loggedIn";

function setup() {
  const provider = findProvider("adguardvpn");
  if (provider === undefined) throw new Error("provider missing");
  const exit = new ExitRoute({
    slot: { place: async () => ({ status: "done" }) }, checkStage: async () => ({ login, restricted: false }),
    applyChain: async () => ({ ok: true }), queryStage: async () => "disconnected", activeProvider: () => provider, killSwitch: () => false,
  });
  const monitor = new ConnectionMonitor({
    loadRoute: () => loadRoute().route, killSwitch: () => false, queryStage: async () => "connected", applyChain: async () => ({ ok: true }),
    handleDisconnected: (positions) => exit.handleDisconnected(positions), reconnect: () => exit.reconnect(), run: (task) => task(),
  });
  return { exit, monitor, service: new ChainService(exit, { killSwitch: () => false }) };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  broken = false;
  login = "loggedIn";
  connect.mockClear();
  saveRoute({ ...connected, exitOnly: { position: 1 } });
});
afterEach(() => vi.useRealTimers());

it("切れたらすぐに同じ接続先へつなぎ直し、出口だけの理由の記録を保つ", async () => {
  await setup().exit.handleDisconnected([1]);
  const { route } = loadRoute();
  expect(route).toMatchObject({ intent: "connected", plan: { exit: { locationId: "jp-tokyo", name: "TOKYO" } }, exitOnly: { position: 1 } });
  expect(route.reconnect).toBeUndefined();
});

it("つながらなければ間隔をおいて合わせて 5 回試し、やめる", async () => {
  broken = true;
  const { exit, monitor, service } = setup();
  await exit.handleDisconnected([1]);
  for (const [index, seconds] of [30, 60, 120, 300].entries()) {
    expect((await service.status()).reconnect).toMatchObject({ attempts: index + 1, nextAt: new Date(Date.now() + seconds * 1000).toISOString() });
    vi.setSystemTime(Date.now() + seconds * 1000 - 1);
    await monitor.tick();
    expect(loadRoute().route.reconnect?.attempts).toBe(index + 1);
    vi.setSystemTime(Date.now() + 1);
    await monitor.tick();
  }
  expect(await service.status()).toMatchObject({ state: "disconnected", traffic: "direct", reconnect: { attempts: 5 } });
  expect(loadRoute().route.reconnect?.nextAt).toBeUndefined();
  connect.mockClear();
  vi.setSystemTime(Date.now() + 3_600_000);
  await monitor.tick();
  expect(connect).not.toHaveBeenCalled();
});

it("ログインが切れていたら、1 回でやめる", async () => {
  login = "notLoggedIn";
  await setup().exit.handleDisconnected([1]);
  expect(loadRoute().route.reconnect).toMatchObject({ attempts: 1 });
  expect(loadRoute().route.reconnect?.nextAt).toBeUndefined();
});

it("待っている間に切断を要求すると、つなぎ直しをやめる", async () => {
  broken = true;
  const { exit, monitor, service } = setup();
  await exit.handleDisconnected([1]);
  expect((await service.disconnect()).reconnect).toBeUndefined();
  connect.mockClear();
  vi.setSystemTime(Date.now() + 3_600_000);
  await monitor.tick();
  expect(connect).not.toHaveBeenCalled();
});

it("起動時につなげなければ、時間をおいてつなぎ直す", async () => {
  broken = true;
  const { exit, monitor } = setup();
  await exit.resume();
  expect(loadRoute().route.reconnect).toMatchObject({ attempts: 1 });
  broken = false;
  vi.setSystemTime(Date.now() + 30_000);
  await monitor.tick();
  expect(loadRoute().route.intent).toBe("connected");
});
