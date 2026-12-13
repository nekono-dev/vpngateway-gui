// 責務: 経路の要求（接続・切断・状態・段変更の拒否）を、計画・実行・状態保存の部品へ結び付ける。HTTP の形式は持たない。

import type { ChainSpec } from "./chain-spec.js";
import { planChain, type ChainError, type ChainPlan } from "./chain-planner.js";
import { getChainStatus, type ChainStatus } from "./chain-state-store.js";
import { createChainRuntime, type ChainRuntimeOptions } from "./chain-runtime.js";
import type { DeviceRegistration } from "./device-registry.js";
import type { ChainExecutionError, SlotError } from "./chain-orchestrator.js";
import type { LocationCatalog } from "../locations/location-catalog.js";
import type { Provider } from "../providers/provider-registry.js";

/** 経路 API が HTTP の応答へ写す失敗。statusCode と機械可読な error の種別を持つ。hopIndex は段の指定の並び（0 が出口の 1 つ前）。 */
export class ChainRequestError extends Error {
  constructor(readonly statusCode: number, readonly error: string, message: string, readonly hopIndex?: number) {
    super(message);
    this.name = "ChainRequestError";
  }
}

export interface ChainServiceOptions extends ChainRuntimeOptions {
  /** 有効なベンダーの一覧。本番では初回の要求まで読まない（環境変数が未設定でも起動できるように）。 */
  providers: () => ReadonlyArray<Provider>;
  catalog: () => Promise<LocationCatalog>;
  /** 段のデバイスの登録内容（MAC・volume・runnerSlot 等）。既存の登録と一致すれば、その値を返す。 */
  registrationFor: (deviceId: string, provider: string, position: number) => DeviceRegistration;
  /** 段コンテナの用意と proxy の経路制御が接続されているか。未接続の間は接続系の要求を副作用の前に拒否する。 */
  controlAvailable: () => boolean;
  rng?: () => number;
}

function assertUniqueHopIds(spec: ChainSpec): void {
  if (new Set(spec.hops.map((hop) => hop.hopId)).size !== spec.hops.length) {
    throw new ChainRequestError(400, "invalid_input", "段の名前（hopId）が重複しています");
  }
}

function hopLabel(hopIndex: number | undefined): string {
  return hopIndex === undefined || hopIndex < 0 ? "出口" : `${hopIndex + 1} 段目`;
}

/** 計画の失敗を、段の位置と理由つきの HTTP 失敗へ写す。接続は開始していない。 */
function mapPlanError(error: ChainError): ChainRequestError {
  const hopIndex = "hopIndex" in error && error.hopIndex >= 0 ? error.hopIndex : undefined;
  if (error.kind === "no-candidate") return new ChainRequestError(422, "chain_no_candidate", `${hopLabel(hopIndex)}に接続先の候補がありません`, hopIndex);
  if (error.kind === "relogin-required") return new ChainRequestError(409, "relogin_required", `${hopLabel(hopIndex)}の再ログインが必要です`, hopIndex);
  const reasons: Record<string, string> = {
    plan: "提供元のプランでは利用できない組み合わせです",
    "rule-missing": "提供元の接続先の選び方が宣言されていません",
    "provider-required": "提供元を指定してください",
    device: "段のデバイスを用意できません",
  };
  return new ChainRequestError(422, "chain_plan_unavailable", `${hopLabel(hopIndex)}: ${reasons[error.reason] ?? "計画できません"}`, hopIndex);
}

/** 接続の実行の失敗を、HTTP の失敗へ写す。失敗時の遮断と切断は実行側が済ませている。 */
function mapExecutionError(error: ChainError | SlotError | ChainExecutionError): ChainRequestError {
  if (error.kind === "relogin-required") return mapPlanError(error);
  if (error.kind === "no-candidate" || error.kind === "plan-unavailable") return mapPlanError(error);
  if (error.kind === "slot-failed") return new ChainRequestError(502, "chain_slot_failed", `段コンテナの用意に失敗しました: ${error.reason}`);
  return new ChainRequestError(502, "chain_connect_failed", `経路の接続に失敗しました: ${error.reason}`);
}

export class ChainService {
  private readonly runtime;

  constructor(private readonly options: ChainServiceOptions) {
    this.runtime = createChainRuntime(options);
  }

  /** 経路を外段から順に接続する。成功時は経路の状態を返す。 */
  async connect(spec: ChainSpec): Promise<ChainStatus> {
    assertUniqueHopIds(spec);
    if (!this.options.controlAvailable()) {
      throw new ChainRequestError(501, "chain_control_unavailable", "経路の接続を行う制御口がまだ接続されていません");
    }
    const providers = this.options.providers();
    const definitions = new Map(providers.map((provider) => [provider.id, provider]));
    const catalog = await this.options.catalog();
    const exitProvider = Object.keys(catalog).find((providerId) => catalog[providerId]?.some((candidate) => candidate.locationId === spec.exit.locationId));
    if (exitProvider === undefined || !definitions.has(exitProvider)) {
      throw new ChainRequestError(422, "chain_exit_not_found", "出口の接続先が見つかりません");
    }
    // planChain は同期の計算なので、登録済みのログイン状態を事前に読んでおく。未登録の段は unknown になる。
    const loginStates = new Map((await this.options.registry.list()).map((device) => [device.deviceId, device.loginState]));
    const planned = planChain(spec, {
      exitLocationId: spec.exit.locationId,
      exitProvider,
      candidates: Object.values(catalog).flat(),
      rng: this.options.rng ?? Math.random,
      ruleFor: (provider) => {
        const rule = definitions.get(provider)?.profile.hopSelection;
        return rule === undefined ? undefined : { value: rule.value };
      },
      supports: (provider) => definitions.get(provider)?.profile.actions.connect !== undefined,
      loggedIn: (deviceId) => loginStates.get(deviceId) ?? "unknown",
      deviceFor: (hop) => (hop.position === 0 ? `exit:${hop.provider}` : `hop:${hop.hopId}`),
      gatewayNetworkFor: () => undefined,
    });
    if (!planned.ok) throw mapPlanError(planned.error);

    await this.registerDevices(planned.value);
    const result = await this.runtime.orchestrator.connectChain(planned.value);
    if (!result.ok) throw mapExecutionError(result.error);
    return result.value;
  }

  /** 接続中の経路を切断する。接続済みの経路がなければ、proxy に触れずに切断を返す。 */
  async disconnect(): Promise<ChainStatus> {
    const current = getChainStatus();
    const idle = current === undefined || (current.state === "disconnected" && current.hops.length === 0);
    if (!this.options.controlAvailable()) {
      if (idle) return { state: "disconnected", hops: [] };
      throw new ChainRequestError(501, "chain_control_unavailable", "経路の切断を行う制御口がまだ接続されていません");
    }
    const result = await this.runtime.orchestrator.disconnectChain();
    if (!result.ok) throw new ChainRequestError(502, "chain_disconnect_failed", `経路の切断に失敗しました: ${result.error.reason}`);
    return result.value;
  }

  /** 経路の状態を返す。制御口が未接続のときは、保存された状態をそのまま返す（proxy への問い合わせで遮断を起こさないため）。 */
  async status(): Promise<ChainStatus> {
    const current = getChainStatus() ?? { state: "disconnected" as const, hops: [] };
    if (current.hops.length === 0 || !this.options.controlAvailable()) return current;
    const result = await this.runtime.inquire(current);
    return result.kind === "success" ? getChainStatus() ?? current : { ...current, state: "unknown" };
  }

  /**
   * 段の変更を要求する。ランダム・プロバイダ選択の段は読み取り専用として拒否し、理由を返す（要件 2.5）。
   * 手動選択の段の変更は、経路の再接続（POST）で行う。この口では受け付けない。
   */
  async changeHop(position: number, _selection: "random" | "provider" | "manual"): Promise<never> {
    const hop = getChainStatus()?.hops.find((item) => item.position === position);
    if (!hop) throw new ChainRequestError(404, "hop_not_found", "段が見つかりません");
    if (hop.selection !== "manual") {
      throw new ChainRequestError(409, "hop_read_only", "ランダムまたはプロバイダ選択で決まった段の接続先は変更できません");
    }
    throw new ChainRequestError(409, "chain_reconnect_required", "手動選択の段を変えるには、経路を接続し直してください");
  }

  private async registerDevices(plan: ChainPlan): Promise<void> {
    for (const hop of [...plan.hops, plan.exit]) {
      await this.options.registry.register(this.options.registrationFor(hop.deviceId, hop.provider, hop.position));
    }
  }
}
