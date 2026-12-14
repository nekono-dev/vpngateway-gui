// 責務: 経路状態を唯一のファイルへ保存し、単段状態・問い合わせ結果・イベントの型を提供する。

import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { stateDir } from "../providers/provider-state-paths.js";
import type { ConnectionStatus } from "../schemas/connection.js";

export type ChainState = "connected" | "disconnected" | "blocked" | "unknown" | "blockFailed";
export type ChainHopStatus = {
  position: number;
  locationId: string;
  provider: string;
  // 段のデバイスの番号（出口の段コンテナ）。古い保存内容には無い。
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

function chainStateFile(): string {
  return join(stateDir(), "multihop", "chain-status.json");
}

export function getChainStatus(): ChainStatus | undefined {
  const file = chainStateFile();
  if (!existsSync(file)) return readLegacyChainStatus();
  try {
    const value: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof value !== "object" || value === null || !Array.isArray((value as ChainStatus).hops)) return undefined;
    return value as ChainStatus;
  } catch {
    return undefined;
  }
}

function readLegacyChainStatus(): ChainStatus | undefined {
  const providersDir = join(stateDir(), "providers");
  if (!existsSync(providersDir)) return undefined;
  for (const provider of readdirSync(providersDir)) {
    const legacyFile = join(providersDir, provider, "connection-state.json");
    if (!existsSync(legacyFile)) continue;
    try {
      const value: unknown = JSON.parse(readFileSync(legacyFile, "utf8"));
      if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
      const legacy = value as Record<string, unknown>;
      const locationId = typeof legacy.locationId === "string" ? legacy.locationId : "legacy-connection";
      const hop: ChainHopStatus = {
        position: 1,
        locationId,
        provider,
        selection: "manual",
        state: "connected",
        onFailure: "blockAll",
        ...(typeof legacy.location === "string" ? { location: legacy.location } : {}),
        ...(typeof legacy.country === "string" ? { country: legacy.country } : {}),
      };
      return { state: "connected", hops: [hop] };
    } catch {
      continue;
    }
  }
  return undefined;
}

export function saveChainStatus(status: ChainStatus): void {
  const positions = status.hops.map(({ position }) => position).sort((left, right) => left - right);
  if (positions.some((position, index) => !Number.isInteger(position) || position !== index + 1)) {
    throw new Error("chain hop positions must be unique and contiguous starting at 1");
  }
  const file = chainStateFile();
  mkdirSync(dirname(file), { recursive: true });
  const hops = [...status.hops].sort((left, right) => left.position - right.position);
  writeFileSync(file, JSON.stringify({ ...status, hops }));
}

// deviceId が指定され、保存された段が別のデバイスのものなら、その保存内容は対象の接続先を表さないため undefined を返す。
export function toConnectionStatus(status: ChainStatus, provider: string, deviceId?: string): ConnectionStatus | undefined {
  if (status.hops.length !== 1 || status.hops[0].provider !== provider) return undefined;
  const hop = status.hops[0];
  if (deviceId !== undefined && hop.deviceId !== undefined && hop.deviceId !== deviceId) return undefined;
  if (status.state !== "connected" || hop.state !== "connected") return { status: "disconnected" };
  return {
    status: "connected",
    ...(hop.location ? { location: hop.location } : {}),
    ...(hop.country ? { country: hop.country } : {}),
    ...(hop.locationId ? { locationId: hop.locationId } : {}),
  };
}
