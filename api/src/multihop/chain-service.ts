// 責務: 経路指定から候補・段デバイス・計画を組み立て、多段 runtime を実行する。

import type { ChainSpec } from "./chain-spec.js";
import type { ChainPlan } from "./chain-planner.js";
import { planChain } from "./chain-planner.js";
import { getChainStatus, type ChainStatus } from "./chain-state-store.js";
import type { ChainRuntimeOptions } from "./chain-runtime.js";
import { createChainRuntime } from "./chain-runtime.js";
import type { DeviceRegistration } from "./device-registry.js";
import type { LocationCatalog } from "../locations/location-catalog.js";
import type { Provider } from "../providers/provider-registry.js";

export interface ChainServiceOptions extends Omit<ChainRuntimeOptions, "registry"> {
  providers: ReadonlyArray<Provider>;
  catalog: () => Promise<LocationCatalog>;
  registry: ChainRuntimeOptions["registry"];
  registrationFor: (deviceId: string, provider: string, position: number) => DeviceRegistration;
  loggedIn: (deviceId: string) => boolean;
  readLoginOutput: ChainRuntimeOptions["readLoginOutput"];
  profileFor: ChainRuntimeOptions["profileFor"];
  prepareSlot: ChainRuntimeOptions["prepareSlot"];
  rng?: () => number;
}

export class ChainService {
  private readonly runtime;
  constructor(private readonly options: ChainServiceOptions) {
    this.runtime = createChainRuntime({ ...options, registry: options.registry });
  }

  async connect(spec: ChainSpec): Promise<{ status: ChainStatus; plan: ChainPlan }> {
    const available = await this.options.catalog();
    const exitProviderId = Object.entries(available).find(([, candidates]) => candidates.some((candidate) => candidate.locationId === spec.exit.locationId))?.[0];
    const exitProvider = this.options.providers.find((provider) => provider.id === exitProviderId);
    if (!exitProvider) throw new Error("no provider is available");
    const catalog = available;
    const definitions = new Map(this.options.providers.map((provider) => [provider.id, provider]));
    const deviceFor = (input: { hopId: string; position: number; provider: string }): string => {
      const deviceId = input.position === 0 ? `default:${input.provider}` : `stage:${input.hopId}`;
      return deviceId;
    };
    // planChain の同期 callback 契約に合わせて宣言値を用意し、永続登録の完了を後で待つ。
    const result = planChain(spec, {
      exitLocationId: spec.exit.locationId, exitProvider: exitProvider.id,
      candidates: Object.values(catalog).flat(), rng: this.options.rng ?? Math.random,
      ruleFor: (provider) => definitions.get(provider)?.profile.hopSelection ? { value: definitions.get(provider)!.profile.hopSelection!.value } : undefined,
      supports: (provider) => definitions.has(provider) && definitions.get(provider)!.profile.actions.connect !== undefined,
      loggedIn: (deviceId) => this.options.loggedIn(deviceId) ? "loggedIn" : "notLoggedIn",
      deviceFor,
      gatewayNetworkFor: () => undefined,
    });
    if (!result.ok) throw Object.assign(new Error(result.error.kind), { chainError: result.error });
    for (const hop of [...result.value.hops, result.value.exit]) {
      const record = this.options.registrationFor(hop.deviceId, hop.provider, hop.position);
      const registered = await this.options.registry.register(record);
      if (hop.position > 0 && registered.loginState === "unknown") await this.options.registry.setLoginState(registered.deviceId, "notLoggedIn");
    }
    const status = await this.runtime.orchestrator.connectChain(result.value);
    if (!status.ok) throw Object.assign(new Error(status.error.kind), { chainError: status.error });
    return { status: status.value, plan: result.value };
  }

  async disconnect(): Promise<ChainStatus> {
    const result = await this.runtime.orchestrator.disconnectChain();
    if (!result.ok) throw new Error(result.error.reason);
    return result.value;
  }

  async status(): Promise<ChainStatus> {
    const current = getChainStatus() ?? { state: "disconnected" as const, hops: [] };
    const result = await this.runtime.inquire(current);
    return result.kind === "success" ? getChainStatus() ?? current : { ...current, state: "unknown" };
  }

  async changeHop(position: number, selection: "random" | "provider" | "manual"): Promise<never> {
    const status = await this.status();
    const hop = status.hops.find((item) => item.position === position);
    if (!hop) throw Object.assign(new Error("段が見つかりません"), { statusCode: 404 });
    if (hop.selection !== "manual" || selection !== "manual") throw Object.assign(new Error("ランダムまたはプロバイダ選択で決まった段は変更できません"), { statusCode: 409, error: "hop_read_only" });
    throw Object.assign(new Error("接続中の段を変更するには経路を再接続してください"), { statusCode: 409, error: "chain_reconnect_required" });
  }
}
