// 責務: 段ごとの runner 状態を照合し、問い合わせ結果と状態変化イベントを返す。

import { findProvider } from "../providers/provider-registry.js";
import { resolveArgv } from "../profile/placeholder-resolver.js";
import { parseConnectionOutput } from "../profile/response-parser.js";
import { executeVendorCommand } from "../proxy-client/proxy-client.js";
import type { ChainEvent, ChainEventPublisher, ChainHopStatus, ChainInquiryResult, ChainStatus } from "./chain-state-store.js";

interface MonitorDevice { deviceId: string; runnerSlot: string }
interface MonitorOptions {
  getDevice: (deviceId: string) => Promise<MonitorDevice | undefined>;
  queryStatus?: (provider: string, runnerSlot: string) => Promise<"connected" | "disconnected">;
  publish?: ChainEventPublisher;
  onHopStateChange?: (position: number, state: "disconnected" | "unknown") => Promise<unknown> | unknown;
  now?: () => number;
}

export class ConnectionMonitor {
  private readonly events: ChainEvent[] = [];

  constructor(private readonly options: MonitorOptions) {}

  async inquire(status: ChainStatus, deviceIds: ReadonlyMap<number, string>): Promise<ChainInquiryResult> {
    const results = await Promise.all(status.hops.map(async (hop) => {
      const deviceId = deviceIds.get(hop.position);
      const result = await this.readHop(hop, deviceId);
      return { hop, state: result };
    }));
    for (const { hop, state } of results) {
      if (state === "unknown") {
        await this.options.onHopStateChange?.(hop.position, "unknown");
        const event: ChainEvent = {
          chainId: String(this.options.now?.() ?? Date.now()), hopPosition: hop.position, hopState: "unknown",
          action: "blocked", reason: "段の状態を問い合わせできませんでした", status: { ...status, state: "unknown" },
        };
        if (!this.options.onHopStateChange) {
          this.events.push(event);
          this.options.publish?.(event);
        }
        continue;
      }
      if (state === hop.state) continue;
      if (state === "disconnected") {
        await this.options.onHopStateChange?.(hop.position, state);
        if (this.options.onHopStateChange) continue;
      }
      const updatedHops: ChainHopStatus[] = status.hops.map((item) => item.position === hop.position ? { ...item, state } : item);
      const chainStatus: ChainStatus = { ...status, state: state === "disconnected" ? "disconnected" : status.state, hops: updatedHops };
      const event: ChainEvent = {
        chainId: String(this.options.now?.() ?? Date.now()), hopPosition: hop.position, hopState: state,
        action: "blocked", status: chainStatus,
      };
      this.events.push(event);
      this.options.publish?.(event);
    }
    return { kind: "success", hops: results.map(({ hop, state }) => ({ position: hop.position, state })) };
  }

  getEvents(): ReadonlyArray<ChainEvent> { return [...this.events]; }

  private async readHop(hop: ChainHopStatus, deviceId: string | undefined): Promise<"connected" | "disconnected" | "unknown"> {
    if (!deviceId) return "unknown";
    try {
      const device = await this.options.getDevice(deviceId);
      if (!device) return "unknown";
      if (this.options.queryStatus) return await this.options.queryStatus(hop.provider, device.runnerSlot);
      const provider = findProvider(hop.provider);
      if (!provider) return "unknown";
      const action = provider.profile.actions.status;
      const result = await executeVendorCommand(provider.id, {
        vendor: provider.profile.vendor,
        binary: provider.profile.binary,
        resolvedArgv: resolveArgv(provider.profile, "status", {}),
        timeoutMs: action.timeoutMs,
      }, device.runnerSlot);
      if ((result.exitCode ?? -1) !== 0) return "unknown";
      return parseConnectionOutput(provider.profile.outputFormat, result.stdout, provider.profile.output).status;
    } catch {
      return "unknown";
    }
  }
}
