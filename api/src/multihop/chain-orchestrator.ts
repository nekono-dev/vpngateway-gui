// 責務: 経路の接続・切断を排他実行し、段の状態とイベントを保存する。

import { randomUUID } from "node:crypto";
import { beginChainOperation, endChainOperation } from "../providers/provider-switcher.js";
import type { DeviceRecord, DeviceRegistry } from "./device-registry.js";
import type { ChainError, ChainPlan, HopPlan } from "./chain-planner.js";
import { checkLoginOutput, type LoginCheckResult } from "./login-check.js";
import type { ChainEvent, ChainEventPublisher, ChainHopStatus, ChainStatus } from "./chain-state-store.js";
import { getChainStatus, saveChainStatus } from "./chain-state-store.js";
import type { SlotRequestResult } from "./slot-request.js";
import { err, ok, type Result } from "./result.js";

export type SlotError = { kind: "slot-failed"; hopId: string; reason: string };
export type ChainExecutionError = { kind: "execution-failed"; hopId: string; reason: string };
export type LoginOutput = { exitCode: number; output: string };
export type MtuResult = { ok: true; value: { payloadMax: number; tunnelMtu: number } } | { ok: false; error: "unreachable" };

/** Gateway と runner に対する多段制御。実テストでは ProxyClient をこの境界で差し替える。 */
export interface ChainProxyClient {
  setBlocked(blocked: boolean): Promise<void>;
  setDefaultRoute(hop: HopPlan, device: DeviceRecord): Promise<void>;
  connect(hop: HopPlan, device: DeviceRecord): Promise<void>;
  disconnect(hop: HopPlan, device: DeviceRecord): Promise<void>;
  measureAndApplyExitMtu(exit: HopPlan, device: DeviceRecord): Promise<MtuResult>;
  reconfigureAfterDrop?(failedPosition: number, remaining: ReadonlyArray<HopPlan>): Promise<void>;
  verifyChain?(): Promise<boolean>;
}

export interface ChainOrchestratorDependencies {
  registry: DeviceRegistry;
  proxy: ChainProxyClient;
  readLoginOutput(hop: HopPlan, device: DeviceRecord): Promise<LoginOutput>;
  profileFor(provider: string): Parameters<typeof checkLoginOutput>[0];
  prepareSlot(hop: HopPlan, device: DeviceRecord, chainId: string): Promise<SlotRequestResult>;
  publishEvent?: ChainEventPublisher;
}

function orderedHops(plan: ChainPlan): HopPlan[] {
  return [...plan.hops, plan.exit];
}

function toHopStatus(hop: HopPlan, position: number, state: ChainHopStatus["state"]): ChainHopStatus {
  return {
    position,
    locationId: hop.locationId,
    provider: hop.provider,
    selection: hop.selection,
    state,
    onFailure: hop.onFailure,
    ...(hop.network === undefined ? {} : { network: hop.network }),
  };
}

/** 接続操作中の LAN は遮断状態を維持し、段の順序を外側から内側へ記録する。 */
export class ChainOrchestrator {
  readonly events: ChainEvent[] = [];
  private activePlan: ChainPlan | undefined;
  private activeChainId = "";

  constructor(readonly dependencies: ChainOrchestratorDependencies) {}

  getActiveDeviceIds(): ReadonlyMap<number, string> {
    return new Map(this.activePlan ? orderedHops(this.activePlan).map((hop, index) => [index + 1, hop.deviceId]) : []);
  }

  async connectChain(plan: ChainPlan): Promise<Result<ChainStatus, ChainError | SlotError | ChainExecutionError>> {
    beginChainOperation();
    const chainId = randomUUID();
    const completed: HopPlan[] = [];
    const hops = orderedHops(plan);
    const recorded: ChainHopStatus[] = [];
    try {
      if (getChainStatus()?.state === "blockFailed") {
        return err({ kind: "execution-failed", hopId: "chain", reason: "LAN の遮断状態を確認できないため経路操作を拒否しました" });
      }
      try { await this.dependencies.proxy.setBlocked(true); }
      catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        const reason = `LAN の遮断状態を確認できません: ${detail}`;
        const status: ChainStatus = { state: "blockFailed", hops: [] };
        saveChainStatus(status);
        this.publish({ chainId, hopPosition: 0, hopState: "unknown", action: "blocked", reason, status });
        return err({ kind: "execution-failed", hopId: "chain", reason });
      }
      saveChainStatus({ state: "blocked", hops: [] });
      for (const [index, hop] of hops.entries()) {
        const device = await this.dependencies.registry.get(hop.deviceId);
        if (!device) return await this.fail({ kind: "execution-failed", hopId: hop.hopId, reason: "device is not registered" }, plan, completed, recorded, chainId);

        let login: LoginCheckResult;
        try {
          const output = await this.dependencies.readLoginOutput(hop, device);
          login = checkLoginOutput(this.dependencies.profileFor(hop.provider), output.exitCode, output.output);
        } catch {
          login = "unknown";
        }
        await this.dependencies.registry.setLoginState(hop.deviceId, login);
        if (login !== "loggedIn") {
          return await this.fail({ kind: "relogin-required", hopIndex: hop.position === 0 ? -1 : hop.position - 1 }, plan, completed, recorded, chainId);
        }

        const slot = await this.dependencies.prepareSlot(hop, device, chainId);
        if (slot.status !== "done") {
          return await this.fail({ kind: "slot-failed", hopId: hop.hopId, reason: slot.status === "timeout" ? "timeout" : slot.reason }, plan, completed, recorded, chainId);
        }

        try {
          await this.dependencies.proxy.setDefaultRoute(hop, device);
          await this.dependencies.proxy.connect(hop, device);
        } catch (error) {
          return await this.fail({ kind: "execution-failed", hopId: hop.hopId, reason: error instanceof Error ? error.message : String(error) }, plan, completed, recorded, chainId);
        }
        completed.push(hop);
        const state = toHopStatus(hop, index + 1, "connected");
        recorded.push(state);
        const partial: ChainStatus = { state: "blocked", hops: [...recorded] };
        saveChainStatus(partial);
        this.publish({ chainId, hopPosition: index + 1, hopState: "connected", action: "connected", status: partial });
      }

      const exit = plan.exit;
      const exitDevice = await this.dependencies.registry.get(exit.deviceId);
      if (!exitDevice) return await this.fail({ kind: "execution-failed", hopId: exit.hopId, reason: "device is not registered" }, plan, completed, recorded, chainId);
      const mtu = await this.dependencies.proxy.measureAndApplyExitMtu(exit, exitDevice);
      if (!mtu.ok) return await this.fail({ kind: "execution-failed", hopId: exit.hopId, reason: "exit path MTU is unreachable" }, plan, completed, recorded, chainId);

      const status: ChainStatus = { state: "connected", hops: [...recorded], exitMtu: mtu.value.tunnelMtu };
      saveChainStatus(status);
      await this.dependencies.proxy.setBlocked(false);
      this.activePlan = plan;
      this.activeChainId = chainId;
      return ok(status);
    } catch (error) {
      return await this.fail({ kind: "execution-failed", hopId: "chain", reason: error instanceof Error ? error.message : String(error) }, plan, completed, recorded, chainId);
    } finally {
      endChainOperation();
    }
  }

  /** 監視結果を反映し、切断時は残存経路を遮断状態で再構成してから照合する。 */
  async handleHopStateChange(position: number, state: "disconnected" | "unknown"): Promise<ChainStatus> {
    beginChainOperation();
    const current = getChainStatus();
    if (current?.state === "blockFailed") {
      endChainOperation();
      throw new Error("LAN の遮断状態を確認できないため継続を拒否しました");
    }
    const plan = this.activePlan;
    const chainId = this.activeChainId || randomUUID();
    const failed = current?.hops.find((hop) => hop.position === position);
    const blockedStatus = (reason: string): ChainStatus => {
      const hops = (current?.hops ?? []).map((hop) => ({ ...hop, state: hop.position === position ? state : hop.state }));
      const status: ChainStatus = { state: state === "unknown" ? "unknown" : "disconnected", hops, ...(current?.exitMtu === undefined ? {} : { exitMtu: current.exitMtu }) };
      saveChainStatus(status);
      this.publish({ chainId, hopPosition: position, hopState: state, action: "blocked", reason, status });
      return status;
    };
    try {
      try { await this.dependencies.proxy.setBlocked(true); }
      catch (error) {
        const reason = `LAN の遮断状態を確認できません: ${error instanceof Error ? error.message : String(error)}`;
        const status: ChainStatus = { state: "blockFailed", hops: (current?.hops ?? []).map((hop) => ({ ...hop, state: hop.position === position ? "unknown" as const : hop.state })) };
        saveChainStatus(status);
        this.publish({ chainId, hopPosition: position, hopState: "unknown", action: "blocked", reason, status });
        throw new Error(reason, { cause: error });
      }
      if (!failed || !plan) return blockedStatus("監視結果を経路計画と照合できません");
      if (state === "unknown") return blockedStatus("段の状態が不明のため継続を確認できません");
      const all = orderedHops(plan);
      const failedPlan = all[position - 1];
      if (!failedPlan) return blockedStatus("切断位置が経路の範囲外です");
      if (failedPlan.hopId === plan.exit.hopId) return blockedStatus("出口段が切断されました");
      if (failedPlan.onFailure !== "dropHop") return blockedStatus("切断段の方針が blockAll です");
      const remaining = all.filter((_, index) => index !== position - 1);
      if (!remaining.some((hop) => hop.position === 0) || remaining.length === 0) return blockedStatus("切断段を外した残存経路が成立しません");
      if (!this.dependencies.proxy.reconfigureAfterDrop || !this.dependencies.proxy.verifyChain) return blockedStatus("残存経路の再設定機能がありません");
      try {
        await this.dependencies.proxy.reconfigureAfterDrop(position, remaining);
        if (!await this.dependencies.proxy.verifyChain()) return blockedStatus("残存経路の状態照合に失敗しました");
      } catch (error) {
        return blockedStatus(error instanceof Error ? error.message : String(error));
      }
      const nextHops = remaining.map((hop, index) => toHopStatus(hop, index + 1, "connected"));
      const status: ChainStatus = { state: "connected", hops: nextHops, ...(current?.exitMtu === undefined ? {} : { exitMtu: current.exitMtu }) };
      saveChainStatus(status);
      await this.dependencies.proxy.setBlocked(false);
      const reindexed = remaining.map((hop, index) => ({ ...hop, position: index + 1 }));
      const activeExit = reindexed.at(-1)!;
      this.activePlan = { hops: reindexed.slice(0, -1), exit: activeExit };
      this.publish({ chainId, hopPosition: position, hopState: "disconnected", action: "continued", status });
      return status;
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("LAN の遮断状態を確認できません:")) throw error;
      return blockedStatus(error instanceof Error ? error.message : String(error));
    } finally {
      endChainOperation();
    }
  }

  async disconnectChain(): Promise<Result<ChainStatus, ChainExecutionError>> {
    beginChainOperation();
    const chainId = randomUUID();
    try {
      await this.dependencies.proxy.setBlocked(true);
      const plan = this.activePlan;
      if (plan) {
        for (const hop of orderedHops(plan)) {
          const device = await this.dependencies.registry.get(hop.deviceId);
          if (device) await this.dependencies.proxy.disconnect(hop, device);
        }
      }
      const status: ChainStatus = { state: "disconnected", hops: [] };
      saveChainStatus(status);
      this.activePlan = undefined;
      return ok(status);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      const status: ChainStatus = { state: "blocked", hops: [] };
      saveChainStatus(status);
      this.publish({ chainId, hopPosition: 0, hopState: "unknown", action: "blocked", reason, status });
      return err({ kind: "execution-failed", hopId: "chain", reason });
    } finally {
      endChainOperation();
    }
  }

  private async fail(
    failure: ChainError | SlotError | ChainExecutionError,
    plan: ChainPlan,
    completed: HopPlan[],
    recorded: ChainHopStatus[],
    chainId: string,
  ): Promise<Result<never, ChainError | SlotError | ChainExecutionError>> {
    const disconnected = new Set<string>();
    for (const hop of completed) {
      const device = await this.dependencies.registry.get(hop.deviceId);
      if (device) {
        try { await this.dependencies.proxy.disconnect(hop, device); } catch { /* 遮断を維持し、残り段の切断を続ける。 */ }
      }
      disconnected.add(hop.hopId);
      const position = orderedHops(plan).findIndex((item) => item.hopId === hop.hopId) + 1;
      const interim: ChainStatus = {
        state: "blocked",
        hops: recorded.map((item) => ({ ...item, state: disconnected.has(orderedHops(plan)[item.position - 1]?.hopId ?? "") ? "disconnected" : "connected" })),
      };
      this.publish({ chainId, hopPosition: position, hopState: "disconnected", action: "blocked", reason: "connection rollback", status: interim });
    }
    try { await this.dependencies.proxy.setBlocked(true); } catch { /* 通信遮断の失敗は後続状態にも反映する。 */ }
    const status: ChainStatus = { state: "blocked", hops: recorded.map((hop) => ({ ...hop, state: "disconnected" })) };
    saveChainStatus(status);
    const failedPosition = "hopId" in failure
      ? orderedHops(plan).findIndex((hop) => hop.hopId === failure.hopId) + 1
      : failure.kind === "relogin-required"
        ? failure.hopIndex < 0 ? orderedHops(plan).length : orderedHops(plan).findIndex((hop) => hop.position === failure.hopIndex + 1) + 1
        : 0;
    this.publish({ chainId, hopPosition: failedPosition, hopState: "disconnected", action: "blocked", reason: "reason" in failure ? failure.reason : failure.kind, status });
    return err(failure);
  }

  private publish(event: ChainEvent): void {
    this.events.push(event);
    this.dependencies.publishEvent?.(event);
  }
}
