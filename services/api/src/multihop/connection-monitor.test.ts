// 責務: 段の確認の失敗が続いたときに、切断とみなす場合と、みなさない場合（Gateway に届かない間）を確かめる。

import { expect, it, vi } from "vitest";
import { GatewayUnreachableError, ProxyUnavailableError } from "../errors.js";
import { ConnectionMonitor } from "./connection-monitor.js";
import type { RouteRecord } from "./route-store.js";

it("段の確認が続けて失敗したら切断とする。Gateway に届かない間は、何回続いても切断としない", async () => {
  const exit = { position: 1, hopId: "exit", deviceId: "dev1", provider: "provider-a", selection: "manual" as const, onFailure: "blockAll" as const };
  const route: RouteRecord = { version: 1, intent: "connected", multiHop: true, stageCount: 1, plan: { hops: [], exit } };
  const dropped = async (error: Error) => {
    const handleDisconnected = vi.fn(async () => undefined);
    const monitor = new ConnectionMonitor({
      loadRoute: () => route, killSwitch: () => true, queryStage: () => Promise.reject(error), applyChain: async () => ({ ok: true }), handleDisconnected, run: (task) => task(),
    });
    for (let count = 0; count < 3; count += 1) await monitor.tick();
    return handleDisconnected.mock.calls;
  };
  expect(await dropped(new GatewayUnreachableError("unreachable"))).toEqual([]);
  expect(await dropped(new ProxyUnavailableError("runner unavailable"))).toEqual([[[1]]]);
});

it("確認のコマンドが失敗しても、トンネルが残っていれば 2 分までは切断としない。トンネルが無ければ 2 回で切断とする", async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  const exit = { position: 1, hopId: "exit", deviceId: "dev1", provider: "provider-a", selection: "manual" as const, onFailure: "blockAll" as const };
  const route: RouteRecord = { version: 1, intent: "connected", multiHop: false, stageCount: 1, plan: { hops: [], exit } };
  // 10 秒ごとに確かめ、切断とみなすまでの回数を返す。
  const ticksUntilDrop = async (tunnel: boolean) => {
    const handleDisconnected = vi.fn(async () => undefined);
    const monitor = new ConnectionMonitor({
      loadRoute: () => route, killSwitch: () => false, queryStage: () => Promise.reject(new Error("timeout")), hasTunnel: async () => tunnel, applyChain: async () => ({ ok: true }), handleDisconnected, run: (task) => task(),
    });
    let count = 0;
    while (handleDisconnected.mock.calls.length === 0 && count < 50) {
      await monitor.tick();
      vi.setSystemTime(Date.now() + 10_000);
      count += 1;
    }
    return count;
  };
  expect(await ticksUntilDrop(false)).toBe(2);
  expect(await ticksUntilDrop(true)).toBe(13);
  vi.useRealTimers();
});
