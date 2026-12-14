// 責務: ConnectionMonitor の段ごとの状態照合と問い合わせ失敗時の unknown を検証する。

import { describe, expect, it, vi } from "vitest";
import { ConnectionMonitor } from "./connection-monitor.js";
import type { ChainStatus } from "./connection-monitor.js";

const status: ChainStatus = {
  state: "connected",
  hops: [
    { position: 1, locationId: "outer", provider: "provider-a", selection: "manual", state: "connected", onFailure: "dropHop" },
    { position: 2, locationId: "exit", provider: "provider-b", selection: "manual", state: "connected", onFailure: "blockAll" },
  ],
};

describe("ConnectionMonitor", () => {
  it("切断した段の位置と状態を返し、状態変化イベントを発行する", async () => {
    const queryStatus = vi.fn(async (_provider: string, slot: string) => slot === "slot-a" ? "disconnected" as const : "connected" as const);
    const monitor = new ConnectionMonitor({
      getDevice: async (deviceId) => ({ deviceId, provider: "", runnerSlot: deviceId === "outer-device" ? "slot-a" : "slot-b" }),
      queryStatus,
      now: () => 123,
    });

    const result = await monitor.inquire(status, new Map([[1, "outer-device"], [2, "exit-device"]]));

    expect(result.kind).toBe("success");
    if (result.kind === "success") expect(result.hops).toEqual([{ position: 1, state: "disconnected" }, { position: 2, state: "connected" }]);
    expect(queryStatus).toHaveBeenNthCalledWith(1, "provider-a", "slot-a");
    expect(monitor.getEvents()).toEqual([{ chainId: "123", hopPosition: 1, hopState: "disconnected", action: "blocked", status: { ...status, state: "disconnected", hops: [ { ...status.hops[0], state: "disconnected" }, status.hops[1] ] } }]);
  });

  it("問い合わせ失敗時は該当段を unknown として返し ChainStatus に保存する", async () => {
    const input = { ...status, hops: [status.hops[0]] };
    const changed = vi.fn();
    const monitorWithHandler = new ConnectionMonitor({
      getDevice: async (deviceId) => ({ deviceId, provider: "", runnerSlot: "slot" }),
      queryStatus: async () => { throw new Error("unavailable"); },
      onHopStateChange: changed,
    });
    const result = await monitorWithHandler.inquire(input, new Map([[1, "outer-device"]]));

    expect(result.kind).toBe("success");
    expect(changed).toHaveBeenCalledWith(1, "unknown");
    expect(result).toMatchObject({ kind: "success", hops: [{ position: 1, state: "unknown" }] });
  });
});
