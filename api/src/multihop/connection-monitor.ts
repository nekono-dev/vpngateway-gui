// 責務: 段ごとの runner 状態を照合し、問い合わせ結果と状態変化イベントを返す。

import { findProvider } from "../providers/provider-registry.js";
import { resolveArgv } from "../profile/placeholder-resolver.js";
import { parseConnectionOutput } from "../profile/response-parser.js";
import { executeVendorCommand } from "../proxy-client/proxy-client.js";

// 監視が使う経路の状態の型（3.8 で監視を作り直すまでの形）。API の応答の型（ChainStatus）とは別の内部の形。
export type ChainState = "connected" | "disconnected" | "blocked" | "unknown" | "blockFailed";
export type ChainHopStatus = {
  position: number;
  locationId: string;
  provider: string;
  deviceId?: string;
  selection: "random" | "provider" | "manual";
  state: "connected" | "disconnected" | "unknown";
  onFailure: "dropHop" | "blockAll";
  location?: string;
  country?: string;
};
export type ChainStatus = { state: ChainState; hops: ReadonlyArray<ChainHopStatus>; exitMtu?: number };
export type ChainEvent = {
  chainId: string;
  hopPosition: number;
  hopState: "connected" | "disconnected" | "unknown";
  action: "connected" | "blocked" | "continued";
  reason?: string;
  status: ChainStatus;
};
/** 接続状態の問い合わせ成功または失敗を受け取る型。 */
export type ChainInquiryResult =
  | { kind: "success"; hops: ReadonlyArray<Pick<ChainHopStatus, "position" | "state">> }
  | { kind: "failure"; error: unknown };
/** 経路状態の変更時に発行するイベント型。 */
export type ChainEventPublisher = (event: ChainEvent) => void;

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
