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
