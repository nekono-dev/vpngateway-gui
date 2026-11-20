// 責務: 接続操作・監視・状態保存を単一の多段 runtime に結び付ける。

import { ChainOrchestrator, type ChainOrchestratorDependencies, type ChainProxyClient } from "./chain-orchestrator.js";
import { ConnectionMonitor } from "./connection-monitor.js";
import { getChainStatus, saveChainStatus, type ChainStatus } from "./chain-state-store.js";

export interface ChainRuntimeOptions extends Omit<ChainOrchestratorDependencies, "proxy"> {
  /** ProxyClient/host-control を束ねた実制御境界。遮断・runner 操作・RelayRules を実適用する。 */
  proxyClient: ChainProxyClient;
  queryStatus?: (provider: string, runnerSlot: string) => Promise<"connected" | "disconnected">;
}

/** 6.2 の接続処理と 4.9 の監視処理を結線する。HTTP route はこの runtime を後続タスクで利用する。 */
export function createChainRuntime(options: ChainRuntimeOptions): { orchestrator: ChainOrchestrator; monitor: ConnectionMonitor; inquire(status: ChainStatus): ReturnType<ConnectionMonitor["inquire"]> } {
  const orchestrator = new ChainOrchestrator({ ...options, proxy: options.proxyClient });
  const monitor = new ConnectionMonitor({
    getDevice: async (deviceId) => {
      const device = await options.registry.get(deviceId);
      return device ? { deviceId, runnerSlot: device.runnerSlot } : undefined;
    },
    queryStatus: options.queryStatus,
    onHopStateChange: (position, state) => orchestrator.handleHopStateChange(position, state),
    publish: options.publishEvent,
  });
  return {
    orchestrator,
    monitor,
    inquire: async (status) => {
      const result = await monitor.inquire(status, orchestrator.getActiveDeviceIds());
      if (result.kind !== "success") return result;
      const latest = getChainStatus();
      const orchestrated = latest && (latest.state === "blockFailed" || latest.hops.length !== status.hops.length || latest.hops.some((hop, index) => hop.position !== status.hops[index]?.position || hop.state !== "connected"));
      if (orchestrated) return { kind: "success", hops: latest.hops.map(({ position, state }) => ({ position, state })) };
      const states = new Map(result.hops.map((hop) => [hop.position, hop.state]));
      const hops = status.hops.map((hop) => ({ ...hop, state: states.get(hop.position) ?? hop.state }));
      const next = { ...status, hops, state: hops.some((hop) => hop.state === "unknown") ? "unknown" as const : hops.every((hop) => hop.state === "connected") ? status.state : "disconnected" as const };
      saveChainStatus(next);
      return { kind: "success", hops: next.hops.map(({ position, state }) => ({ position, state })) };
    },
  };
}
