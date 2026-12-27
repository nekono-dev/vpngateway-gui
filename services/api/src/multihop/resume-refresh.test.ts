// 責務: API の起動時に、接続中の段を今と同じ位置で配置し直し、作り直された段があれば経路をつなぎ直すことを確かめる。

import { beforeEach, expect, it, vi } from "vitest";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import type { PlaceSlotRequest, SlotRequestResult } from "./slot-request.js";

const dir = mkdtempSync(join(tmpdir(), "vpngwgui-test-"));
process.env.VENDORS_DIR = join(import.meta.dirname, "../../../../vendors");
process.env.ENABLED_PROVIDERS = "adguardvpn";
process.env.AUDIT_LOG_FILE = join(dir, "audit.log");
process.env.STATE_DIR = dir;

const connect = vi.fn();
vi.mock("../proxy-client/proxy-client.js", () => ({
  executeVendorCommand: async (_provider: string, { resolvedArgv }: { resolvedArgv: string[] }, deviceId: string) => {
    if (resolvedArgv[0] === "list-locations") return { exitCode: 0, stdout: "\x1B[1mISO   COUNTRY              CITY                           PING ESTIMATE\n\x1B[0mJP    Japan                Tokyo                          4         \n", stderr: "" };
    if (resolvedArgv[0] !== "connect") return { exitCode: 0, stdout: "VPN is disconnected", stderr: "" };
    connect(deviceId);
    return { exitCode: 0, stdout: "Successfully Connected to \x1B[1mTOKYO\x1B[0m\nYou are now connected.", stderr: "" };
  },
  requestConnectionCheck: async () => true,
}));

const { ExitRoute } = await import("./exit-route.js");
const { deviceIdFor } = await import("./device-service.js");
const { loadRoute, saveRoute } = await import("./route-store.js");
const { findProvider } = await import("../providers/provider-registry.js");

const EXIT = deviceIdFor({ provider: "adguardvpn", role: "exit" });
const stage = (hopId: string, position: number, deviceId: string) => ({ position, hopId, deviceId, provider: "adguardvpn", locationId: "jp-tokyo", selection: "manual" as const, onFailure: "blockAll" as const });
const spec = { exit: { provider: "adguardvpn", locationId: "jp-tokyo" }, hops: [{ hopId: "hop-1", provider: "adguardvpn", selection: "manual" as const, manualLocationId: "jp-tokyo", onFailure: "blockAll" as const }] };
const plan = { hops: [stage("hop-1", 1, "dev1")], exit: stage("exit", 2, EXIT) };

// answers は段の状態の問い合わせごとの答え（最後の答えを繰り返す）。
function setup(answers: Array<"connected" | "disconnected" | "error">, placed: SlotRequestResult = { status: "done" }) {
  const provider = findProvider("adguardvpn");
  if (provider === undefined) throw new Error("provider missing");
  const places: PlaceSlotRequest[] = [];
  let asked = 0;
  const exit = new ExitRoute({
    slot: { place: async (input) => { places.push(input); return placed; } }, checkStage: async () => ({ login: "loggedIn", restricted: false }),
    applyChain: async () => ({ ok: true }), activeProvider: () => provider, killSwitch: () => true, resumeIntervalMs: 1,
    queryStage: async () => {
      const answer = answers[Math.min(Math.floor(asked++ / 2), answers.length - 1)];
      if (answer === "error") throw new Error("not ready");
      return answer;
    },
  });
  return { exit, places };
}

beforeEach(() => {
  connect.mockClear();
  saveRoute({ version: 1, intent: "connected", multiHop: true, stageCount: 2, spec, plan });
});

it("接続中の段を今と同じ位置で配置し直し、つながったままなら接続の命令を出さない", async () => {
  const { exit, places } = setup(["connected"]);
  await exit.resume();
  expect(places.map(({ deviceId, role, placement, restart }) => ({ deviceId, role, placement, restart }))).toEqual([
    { deviceId: "dev1", role: "hop", placement: { position: 1, length: 2 }, restart: false },
    { deviceId: EXIT, role: "exit", placement: { position: 2, length: 2 }, restart: false },
  ]);
  expect(connect).not.toHaveBeenCalled();
});

it("作り直された段が起動するまで待ち、同じ経路でつなぎ直す", async () => {
  const { exit } = setup(["error", "error", "disconnected"]);
  await exit.resume();
  expect(connect.mock.calls).toEqual([["dev1"], [EXIT]]);
  expect(loadRoute().route).toMatchObject({ intent: "connected", multiHop: true });
});

it("常駐処理に頼めなければ、残りの段を頼まず、つながっている経路を保つ", async () => {
  const { exit, places } = setup(["connected"], { status: "timeout" });
  await exit.resume();
  expect(places).toHaveLength(1);
  expect(connect).not.toHaveBeenCalled();
  expect(loadRoute().route.intent).toBe("connected");
});
