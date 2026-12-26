// 責務: 出口の状態の取得が切断に気づいたとき、手前の段も確かめて、原因の段の指定に従うことを確かめる。

import { expect, it, vi } from "vitest";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";

const dir = mkdtempSync(join(tmpdir(), "vpngwgui-test-"));
process.env.VENDORS_DIR = join(import.meta.dirname, "../../../../vendors");
process.env.ENABLED_PROVIDERS = "adguardvpn";
process.env.AUDIT_LOG_FILE = join(dir, "audit.log");
process.env.STATE_DIR = dir;

const outputs: Record<string, string> = {
  "list-locations": "\x1B[1mISO   COUNTRY              CITY                           PING ESTIMATE\n\x1B[0mJP    Japan                Tokyo                          4         \n",
  connect: "Successfully Connected to \x1B[1mTOKYO\x1B[0m\nYou are now connected.",
};
vi.mock("../proxy-client/proxy-client.js", () => ({
  executeVendorCommand: async (_provider: string, { resolvedArgv }: { resolvedArgv: string[] }) => ({ exitCode: 0, stdout: outputs[resolvedArgv[0]] ?? "VPN is disconnected", stderr: "" }),
  requestConnectionCheck: async () => true,
}));

const { ExitRoute } = await import("./exit-route.js");
const { loadRoute, saveRoute } = await import("./route-store.js");
const { findProvider } = await import("../providers/provider-registry.js");

it("手前の段が切れて出口も切れていたら、手前の段を外して続ける。手前の段がつながっていれば遮断する", async () => {
  const stage = (hopId: string, position: number) => ({ position, hopId, deviceId: `dev${position}`, provider: "adguardvpn", locationId: "jp-tokyo", selection: "manual" as const, onFailure: "dropHop" as const });
  const run = async (hop: "connected" | "disconnected") => {
    saveRoute({
      version: 1, intent: "connected", multiHop: true, stageCount: 2,
      spec: { exit: {}, hops: [{ hopId: "hop-1", provider: "adguardvpn", selection: "manual", manualLocationId: "jp-tokyo", onFailure: "dropHop" }] },
      plan: { hops: [stage("hop-1", 1)], exit: stage("exit", 2) },
    });
    const provider = findProvider("adguardvpn");
    if (provider === undefined) throw new Error("provider missing");
    await new ExitRoute({
      slot: { place: async () => ({ status: "done" }) }, applyChain: async () => ({ ok: true }), checkStage: async () => ({ login: "loggedIn", restricted: false }),
      queryStage: async () => hop, activeProvider: () => provider, killSwitch: () => true,
    }).status();
    return loadRoute().route;
  };
  expect(await run("disconnected")).toMatchObject({ intent: "connected", plan: { hops: [] }, lastDrop: { hopId: "hop-1", action: "continued" } });
  expect(await run("connected")).toMatchObject({ intent: "blocked", lastDrop: { hopId: "exit", action: "blocked" } });
});
