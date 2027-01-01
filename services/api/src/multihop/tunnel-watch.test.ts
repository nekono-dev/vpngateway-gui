// 責務: トンネルの応答の確認が、続けて応答が無い段だけを切断とし、家の回線の不通や経路の操作の途中を切断としないことを確かめる。

import { expect, it, vi } from "vitest";
import { join } from "node:path";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import type { RouteRecord } from "./route-store.js";

process.env.AUDIT_LOG_FILE = join(mkdtempSync(join(tmpdir(), "vpngwgui-test-")), "audit.log");
const { TunnelWatch } = await import("./tunnel-watch.js");
const { readAuditLog } = await import("../audit-log/audit-log-store.js");

const stage = (position: number, hopId: string) => ({ position, hopId, deviceId: `dev${position}`, provider: "provider-a", selection: "manual" as const });
const route: RouteRecord = { version: 1, intent: "connected", multiHop: true, stageCount: 2, plan: { hops: [stage(1, "hop-1")], exit: stage(2, "exit") } };

function setup() {
  const alive: Record<number, boolean | "error"> = { 1: true, 2: true };
  const state = { up: true };
  const observation: { progress: undefined | [] } = { progress: undefined };
  const handleDisconnected = vi.fn(async () => undefined);
  const watch = new TunnelWatch({
    loadRoute: () => route,
    probe: async ({ position }) => {
      const value = alive[position];
      if (value === "error") throw new Error("unavailable");
      return value;
    },
    uplink: async () => state.up, handleDisconnected, run: (task) => task(),
  }, observation);
  return { watch, alive, state, observation, handleDisconnected };
}

it("応答が 2 回続けて無ければ切断とする。1 回だけなら切断としない", async () => {
  const { watch, alive, handleDisconnected } = setup();
  await watch.tick();
  alive[2] = false;
  await watch.tick();
  alive[2] = true;
  await watch.tick();
  alive[2] = false;
  await watch.tick();
  expect(handleDisconnected).not.toHaveBeenCalled();
  await watch.tick();
  expect(handleDisconnected.mock.calls).toEqual([[[2], "no-response"]]);
});

it("手前の段も応答しなくなったら、手前の段の結果がそろうまで待つ", async () => {
  const { watch, alive, handleDisconnected } = setup();
  await watch.tick();
  alive[2] = false;
  await watch.tick();
  alive[1] = false;
  await watch.tick();
  expect(handleDisconnected).not.toHaveBeenCalled();
  await watch.tick();
  expect(handleDisconnected.mock.calls).toEqual([[[1, 2], "no-response"]]);
});

it("一度も応答が無い段・確かめられない段・操作の途中は、切断としない", async () => {
  const { watch, alive, observation, handleDisconnected } = setup();
  alive[1] = "error";
  alive[2] = false;
  for (let count = 0; count < 4; count += 1) await watch.tick();
  alive[2] = true;
  await watch.tick();
  alive[2] = false;
  observation.progress = [];
  for (let count = 0; count < 4; count += 1) await watch.tick();
  expect(handleDisconnected).not.toHaveBeenCalled();
});

it("家の回線が切れている間は切断とせず、不通と復帰を 1 回ずつ記録する", async () => {
  const { watch, alive, state, handleDisconnected } = setup();
  await watch.tick();
  alive[1] = alive[2] = state.up = false;
  for (let count = 0; count < 4; count += 1) await watch.tick();
  alive[1] = alive[2] = state.up = true;
  await watch.tick();
  expect(handleDisconnected).not.toHaveBeenCalled();
  expect(readAuditLog().map(({ action, trigger }) => [action, trigger])).toEqual([["uplink-lost", "auto"], ["uplink-restored", "auto"]]);
});
