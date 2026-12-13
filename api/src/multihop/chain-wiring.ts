// 責務: 本番の API に結び付ける経路サービスを組み立てる。proxy の制御口と段コンテナの依頼は API から未接続のため、副作用の前に 501 で拒否する。

import { createHash } from "node:crypto";
import { join } from "node:path";
import { ChainRequestError, ChainService } from "./chain-service.js";
import { DeviceRegistry, type DeviceRegistration } from "./device-registry.js";
import type { ChainProxyClient } from "./chain-orchestrator.js";
import { getProviders } from "../providers/provider-registry.js";
import { stateDir } from "../providers/provider-state-paths.js";
import { buildLocationCatalog } from "../locations/location-catalog.js";
import type { VendorProfile } from "../profile/profile.schema.js";

/**
 * 本番の制御口（proxy の経路制御・段コンテナの依頼・段のログイン確認）が API から接続されているか。
 * 現時点では proxy 側に経路向けの制御口がないため false とする。接続できた時点で true に変える。
 */
const PRODUCTION_CHAIN_CONTROL_CONNECTED = false;

const unavailable = async (): Promise<never> => {
  throw new ChainRequestError(501, "chain_control_unavailable", "経路の制御口がまだ接続されていません");
};

/** 未接続の制御口。どの操作も実行せず、利用できないことを理由つきで返す。 */
const unavailableProxyClient: ChainProxyClient = {
  setBlocked: unavailable,
  setDefaultRoute: unavailable,
  connect: unavailable,
  disconnect: unavailable,
  measureAndApplyExitMtu: unavailable,
};

/** 段のデバイス識別子から、段専用の runner 名（小文字・数字・ハイフン）を決める。同じ識別子には同じ名前を返す。 */
function runnerSlotFor(deviceId: string): string {
  return `slot-${createHash("sha256").update(deviceId).digest("hex").slice(0, 16)}`;
}

/** 段専用の MAC（ローカル管理アドレス）を、識別子から決める。同じ識別子には同じ MAC を返す。 */
function macFor(deviceId: string): string {
  const digest = createHash("sha256").update(`mac:${deviceId}`).digest();
  const octets = [0x02, digest[0], digest[1], digest[2], digest[3], digest[4]];
  return octets.map((octet) => octet.toString(16).padStart(2, "0")).join(":");
}

/**
 * ベンダーの宣言 slotRuntime（段の runner の画像・網・データの場所）を読む。
 * profile.schema.ts の型にはまだ無いため、実行時に形を確かめてから使う（型の追加は別の作業で行う）。
 */
function slotRuntimeOf(profile: VendorProfile): { image: string; network: string; dataPath: string } | undefined {
  const value: unknown = (profile as VendorProfile & { slotRuntime?: unknown }).slotRuntime;
  if (typeof value !== "object" || value === null) return undefined;
  const runtime = value as Record<string, unknown>;
  if (typeof runtime.image !== "string" || typeof runtime.network !== "string" || typeof runtime.dataPath !== "string") return undefined;
  return { image: runtime.image, network: runtime.network, dataPath: runtime.dataPath };
}

/**
 * 段の登録内容を決める。runner の画像・網・データの場所はベンダーの宣言（slotRuntime）から読む。
 * 宣言の読み取りは要求の時点で行い、読めない提供元は例外になる（接続系は未接続の制御口で先に 501 となる）。
 */
function registrationFor(deviceId: string, provider: string, _position: number): DeviceRegistration {
  const definition = getProviders().find((item) => item.id === provider);
  const runtime = definition === undefined ? undefined : slotRuntimeOf(definition.profile);
  if (runtime === undefined) throw new Error(`段の実行環境が宣言されていません: ${provider}`);
  return {
    deviceId,
    provider,
    mac: macFor(deviceId),
    volume: `vpngwgui-${runnerSlotFor(deviceId)}`,
    runnerSlot: runnerSlotFor(deviceId),
    runnerImage: runtime.image,
    runnerNetwork: runtime.network,
    dataPath: runtime.dataPath,
  };
}

/** 本番の経路サービスを作る。環境変数の読み取りや有効なベンダーの読み込みは、初回の要求まで行わない。 */
export function createProductionChainService(): ChainService {
  const registry = new DeviceRegistry(join(stateDir(), "devices.json"));
  return new ChainService({
    registry,
    proxyClient: unavailableProxyClient,
    readLoginOutput: unavailable,
    profileFor: (provider) => {
      const definition = getProviders().find((item) => item.id === provider);
      if (definition === undefined) throw new ChainRequestError(422, "chain_plan_unavailable", "提供元が有効化されていません");
      return definition.profile;
    },
    prepareSlot: unavailable,
    providers: () => getProviders(),
    catalog: async () => buildLocationCatalog(getProviders()),
    registrationFor,
    controlAvailable: () => PRODUCTION_CHAIN_CONTROL_CONNECTED,
  });
}
