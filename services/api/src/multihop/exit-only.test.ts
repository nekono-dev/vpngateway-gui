// 責務: Kill Switch が「出口だけは保つ」のとき、多段でつながらない・切れた経路を出口だけでつなぎ直し、出口もつながらなければ遮断のままにすることを確かめる。

import { beforeEach, expect, it, vi } from "vitest";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "vpngwgui-test-"));
process.env.VENDORS_DIR = join(import.meta.dirname, "../../../../vendors");
process.env.ENABLED_PROVIDERS = "adguardvpn";
process.env.AUDIT_LOG_FILE = join(dir, "audit.log");
process.env.STATE_DIR = dir;

// 接続に失敗させる段の番号。
const broken = new Set<string>();
vi.mock("../proxy-client/proxy-client.js", () => ({
  executeVendorCommand: async (_provider: string, { resolvedArgv }: { resolvedArgv: string[] }, deviceId: string) => {
    if (resolvedArgv[0] === "list-locations") return { exitCode: 0, stdout: "\x1B[1mISO   COUNTRY              CITY                           PING ESTIMATE\n\x1B[0mJP    Japan                Tokyo                          4         \n", stderr: "" };
    if (resolvedArgv[0] === "connect") return broken.has(deviceId) ? { exitCode: 1, stdout: "", stderr: "failed" } : { exitCode: 0, stdout: "Successfully Connected to \x1B[1mTOKYO\x1B[0m\nYou are now connected.", stderr: "" };
    return { exitCode: 0, stdout: "VPN is disconnected", stderr: "" };
  },
  requestConnectionCheck: async () => true,
}));

const { ExitRoute } = await import("./exit-route.js");
const { ChainService } = await import("./chain-service.js");
const { deviceIdFor } = await import("./device-service.js");
const { loadRoute, saveRoute } = await import("./route-store.js");
const { findProvider } = await import("../providers/provider-registry.js");

const EXIT = deviceIdFor({ provider: "adguardvpn", role: "exit" });
const stage = (hopId: string, position: number, deviceId: string) => ({ position, hopId, deviceId, provider: "adguardvpn", locationId: "jp-tokyo", selection: "manual" as const, onFailure: "blockAll" as const });
const spec = { exit: { provider: "adguardvpn", locationId: "jp-tokyo" }, hops: [{ hopId: "hop-1", provider: "adguardvpn", selection: "manual" as const, manualLocationId: "jp-tokyo", onFailure: "blockAll" as const }] };
const plan = { hops: [stage("hop-1", 1, "dev1")], exit: stage("exit", 2, EXIT) };

function setup(exitFallback: boolean) {
  const provider = findProvider("adguardvpn");
  if (provider === undefined) throw new Error("provider missing");
  const sent: { traffic: string; stages: number }[] = [];
  const exit = new ExitRoute({
    slot: { place: async () => ({ status: "done" }) }, checkStage: async () => ({ login: "loggedIn", restricted: false }),
    applyChain: async ({ traffic, stages }) => { sent.push({ traffic, stages: stages.length }); return { ok: true }; },
    queryStage: async () => "disconnected", activeProvider: () => provider, killSwitch: () => true, exitFallback: () => exitFallback,
  });
  return { exit, sent };
}

beforeEach(() => {
  broken.clear();
  saveRoute({ version: 1, intent: "disconnected" });
});

it("途中の段がつながらなければ、遮断したまま出口だけでつなぎ直す", async () => {
  broken.add("dev1");
  const { exit, sent } = setup(true);
  expect(await exit.establishRoute({ plan, spec })).toMatchObject({ ok: true });
  expect(loadRoute().route).toMatchObject({ intent: "connected", multiHop: false, plan: { hops: [], exit: { position: 1, locationId: "jp-tokyo" } }, exitOnly: { position: 1 } });
  // 出口がつながって通信を開くまでは、ずっと遮断のまま。
  expect(sent.at(-1)).toEqual({ traffic: "open", stages: 1 });
  expect(sent.slice(0, -1).every(({ traffic }) => traffic === "blocked")).toBe(true);
});

it("出口もつながらなければ、遮断のままにする", async () => {
  broken.add("dev1").add(EXIT);
  const { exit, sent } = setup(true);
  expect(await exit.establishRoute({ plan, spec })).toMatchObject({ ok: false, position: 1 });
  expect(loadRoute().route).toMatchObject({ intent: "blocked", multiHop: true });
  expect(sent.every(({ traffic }) => traffic === "blocked")).toBe(true);
});

it.each([[true, "connected"], [false, "blocked"]] as const)("「通信を止める」の段が切れたとき、設定（%s）に従う", async (fallback, intent) => {
  saveRoute({ version: 1, intent: "connected", multiHop: true, stageCount: 2, spec, plan });
  await setup(fallback).exit.handleDisconnected([1]);
  expect(loadRoute().route.intent).toBe(intent);
});

it("起動時に多段でつなぎ直せなければ、出口だけでつなぐ", async () => {
  broken.add("dev1");
  saveRoute({ version: 1, intent: "connected", multiHop: true, stageCount: 2, spec, plan });
  await setup(true).exit.resume();
  expect(loadRoute().route).toMatchObject({ intent: "connected", exitOnly: { position: 1 } });
});

it("計画の時点で段が使えないとき、未接続なら出口だけでつなぎ、接続中なら断って接続を保つ", async () => {
  const { exit } = setup(true);
  const service = new ChainService(exit, { killSwitch: () => true, exitFallback: () => true, plan: async () => ({ ok: false, error: { reason: "relogin-required", position: 1 } }) });
  expect(await service.connect(spec)).toMatchObject({ state: "connected", exitOnly: { position: 1 } });
  saveRoute({ version: 1, intent: "connected", multiHop: true, stageCount: 2, spec, plan });
  await expect(service.connect(spec)).rejects.toMatchObject({ error: "relogin-required" });
  expect(loadRoute().route).toMatchObject({ intent: "connected", multiHop: true });
});
