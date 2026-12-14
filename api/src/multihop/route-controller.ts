// 責務: 経路（段数 n）を確立し、確立後に切断する。確立は、段なしの要求による前の経路の解除、待機中の確認・配置、全段一覧での適用と外側からの接続、通信の許可の順に行う。失敗と切断は、張った段を内側から切断して proxy を段なしの off に戻し、全段を待機に戻す同じ後始末を使う。実物の操作は注入された口（常駐処理・proxy・接続処理）だけを通す。

import type { ChainPlan, HopPlan } from "./chain-planner.js";
import type { SlotRequestResult } from "./slot-request.js";

// 失敗の理由（固定の語）。ベンダーの出力や例外の文面は結果に入れない（秘密を伏せるため）。
export type RouteFailureReason = "relogin-required" | "login-unknown" | "plan-unavailable" | "placement-failed" | "chain-apply-failed" | "connect-failed";

// 経路の 1 段。position は入口から 1 始まりで、出口は段数 n。locationId が無い段は自動接続（出口だけ）。
export interface RouteStage {
  position: number;
  deviceId: string;
  provider: string;
  hopId: string;
  locationId?: string;
}

// 段の確認の結果。restricted は、プランが接続先の指定を制限するかどうか。
export interface RouteStageCheck {
  login: "loggedIn" | "notLoggedIn" | "unknown";
  restricted: boolean;
}

// proxy（PUT /net/chain）へ送る経路の内容。stages は段なし（空）か、段数 length と同じ数の全段の一覧（入口から出口の順）。
export interface RouteChainRequest {
  stages: Array<{ deviceId: string; provider: string }>;
  length: number;
  traffic: "open" | "blocked" | "off";
}

// proxy の応答。失敗のとき blocked は、遮断を確認できたかどうか。
export type RouteChainOutcome = { ok: true; mtu?: number } | { ok: false; blocked: boolean };

// 監査ログに残す 1 件。段の位置と端末の番号だけを持つ（ベンダーの出力は含めない）。
export interface RouteAuditEntry {
  action: "connect" | "disconnect" | "block";
  position: number;
  deviceId: string;
  result: "ok" | "failed";
}

// 段の接続の命令を実行する前に失敗したことを示す。この段は接続を試みていないので、切断の対象にしない。
export class NotAttemptedError extends Error {}

// 外の世界への口。試験では偽の proxy と偽の常駐処理を入れる。
export interface RoutePorts {
  // 段を配置する（placement が無ければ待機）。restart が真なら再起動を伴う。
  place(stage: RouteStage, placement: { position: number; length: number } | undefined, options: { restart: boolean }): Promise<SlotRequestResult>;
  // 段のログインとプランを確かめる。
  checkStage(stage: RouteStage): Promise<RouteStageCheck>;
  // proxy に経路の内容を適用してもらう。
  applyChain(request: RouteChainRequest): Promise<RouteChainOutcome>;
  // 段を接続する（時間制限は接続処理の宣言が持つ）。失敗は例外で知らせる。接続の命令を実行する前に失敗したら NotAttemptedError を投げる。
  connect(stage: RouteStage): Promise<void>;
  // 段を切断する。失敗は例外で知らせる。
  disconnect(stage: RouteStage): Promise<void>;
  // 監査ログへ残す。
  audit(entry: RouteAuditEntry): void;
}

// 確立の結果。成功は通信の最大サイズ（あれば）。失敗は段の位置と理由、待機に戻れたか、遮断が残っているか。
export type RouteResult =
  | { ok: true; mtu?: number }
  | { ok: false; failure: { position: number; reason: RouteFailureReason }; returnedToIdle: boolean; blocked: boolean };

// 切断（または失敗の後始末）の結果。待機に戻れたか、遮断を確認できたか。
export interface RouteTeardownResult {
  returnedToIdle: boolean;
  blocked: boolean;
}

// 失敗の位置の進み具合。attempted は接続を試みた段の数（外側から）、proxyBlocked は失敗した適用が遮断を確認したか。
interface Progress {
  attempted: number;
  proxyBlocked: boolean;
}

const nothingDone: Progress = { attempted: 0, proxyBlocked: false };

function toStage(hop: HopPlan): RouteStage {
  return {
    position: hop.position,
    deviceId: hop.deviceId,
    provider: hop.provider,
    hopId: hop.hopId,
    ...(hop.locationId === undefined ? {} : { locationId: hop.locationId }),
  };
}

function identify(stages: readonly RouteStage[]): Array<{ deviceId: string; provider: string }> {
  return stages.map((stage) => ({ deviceId: stage.deviceId, provider: stage.provider }));
}

// 例外は中身を外へ出さず、失敗として扱う。
async function attempt(run: () => Promise<void>): Promise<boolean> {
  try {
    await run();
    return true;
  } catch {
    return false;
  }
}

export class RouteController {
  // 確立に成功した経路の段（切断の対象）。確立の開始と失敗で消す。
  private active: RouteStage[] | undefined;

  constructor(private readonly ports: RoutePorts) {}

  /** 計画の経路を確立する。失敗したら後始末をして段の位置と理由を返す。 */
  async establish(plan: ChainPlan): Promise<RouteResult> {
    const stages = [...plan.hops, plan.exit].map(toStage);
    const length = stages.length;
    this.active = undefined;

    const fail = async (position: number, reason: RouteFailureReason, progress: Progress): Promise<RouteResult> => {
      if (progress.proxyBlocked) {
        this.ports.audit({ action: "block", position, deviceId: stages[position - 1].deviceId, result: "ok" });
      }
      const teardown = await this.teardown(stages, progress.attempted);
      return { ok: false, failure: { position, reason }, returnedToIdle: teardown.returnedToIdle, blocked: teardown.blocked };
    };

    // 0. 前の経路を解除する（段なしの要求）。
    const reset = await this.applyRoute({ stages: [], length: 1, traffic: "off" });
    if (!reset.ok) return fail(stages[0].position, "chain-apply-failed", { attempted: 0, proxyBlocked: reset.blocked });

    // 1. 待機に置き、ログインとプランを確かめられるようにする。
    for (const stage of stages) {
      if (!(await this.placeStage(stage, undefined))) return fail(stage.position, "placement-failed", nothingDone);
    }

    // 2. 外側から、ログインとプランを確かめる。
    for (const stage of stages) {
      const check = await this.checkStage(stage);
      if (check.login === "notLoggedIn") return fail(stage.position, "relogin-required", nothingDone);
      if (check.login === "unknown") return fail(stage.position, "login-unknown", nothingDone);
      if (check.restricted && stage.locationId !== undefined) return fail(stage.position, "plan-unavailable", nothingDone);
    }

    // 3. 全段を位置に配置する。
    for (const stage of stages) {
      if (!(await this.placeStage(stage, { position: stage.position, length }))) return fail(stage.position, "placement-failed", nothingDone);
    }

    // 4. 全段の一覧を段数つきで送る（通信は off のまま）し、外側から順に接続する。
    for (const [index, stage] of stages.entries()) {
      const outcome = await this.applyRoute({ stages: identify(stages), length, traffic: "off" });
      if (!outcome.ok) return fail(stage.position, "chain-apply-failed", { attempted: index, proxyBlocked: outcome.blocked });
      const connectOutcome = await this.connectStage(stage);
      // 接続の命令を実行する前に失敗した段は、接続を試みていないため切断の対象に含めない。
      if (connectOutcome === "notAttempted") return fail(stage.position, "connect-failed", { attempted: index, proxyBlocked: false });
      this.ports.audit({ action: "connect", position: stage.position, deviceId: stage.deviceId, result: connectOutcome === "connected" ? "ok" : "failed" });
      if (connectOutcome === "failed") return fail(stage.position, "connect-failed", { attempted: index + 1, proxyBlocked: false });
    }

    // 5. 全段が揃ったら、通信を通す。
    const opened = await this.applyRoute({ stages: identify(stages), length, traffic: "open" });
    if (!opened.ok) {
      return fail(stages[length - 1].position, "chain-apply-failed", { attempted: length, proxyBlocked: opened.blocked });
    }
    this.active = stages;
    return opened.mtu === undefined ? { ok: true } : { ok: true, mtu: opened.mtu };
  }

  /**
   * 経路を切断する。段の一覧を渡せば、この操作の中で確立していなくても、その段を切断して待機に戻す（プロセスの再起動後の切断に使う）。
   * 渡さなければ、この操作で確立した経路を切断する。確立していなければ何もせず、待機の状態を返す。
   */
  async disconnect(stages?: RouteStage[]): Promise<RouteTeardownResult> {
    const target = stages ?? this.active;
    this.active = undefined;
    if (target === undefined) return { returnedToIdle: true, blocked: false };
    return this.teardown(target, target.length);
  }

  // 後始末: 接続を試みた段を内側から切断し、proxy を段なしの off に戻し、全段を待機に戻す。切断に失敗した段は再起動して待機に戻す。
  private async teardown(stages: RouteStage[], attempted: number): Promise<RouteTeardownResult> {
    const disconnectFailed = new Set<number>();
    for (let index = attempted - 1; index >= 0; index -= 1) {
      const stage = stages[index];
      const disconnected = await attempt(() => this.ports.disconnect(stage));
      this.ports.audit({ action: "disconnect", position: stage.position, deviceId: stage.deviceId, result: disconnected ? "ok" : "failed" });
      if (!disconnected) disconnectFailed.add(index);
    }
    const outcome = await this.applyRoute({ stages: [], length: 1, traffic: "off" });
    const blocked = outcome.ok ? false : outcome.blocked;
    if (blocked) {
      const last = stages[Math.max(attempted - 1, 0)];
      this.ports.audit({ action: "block", position: last.position, deviceId: last.deviceId, result: "ok" });
    }
    let returnedToIdle = true;
    for (const [index, stage] of stages.entries()) {
      if (!(await this.placeStage(stage, undefined, disconnectFailed.has(index)))) returnedToIdle = false;
    }
    return { returnedToIdle, blocked };
  }

  // 段の接続。命令を実行する前の失敗（NotAttemptedError）と、命令の失敗を区別する。
  private async connectStage(stage: RouteStage): Promise<"connected" | "failed" | "notAttempted"> {
    try {
      await this.ports.connect(stage);
      return "connected";
    } catch (error) {
      return error instanceof NotAttemptedError ? "notAttempted" : "failed";
    }
  }

  private async placeStage(stage: RouteStage, placement: { position: number; length: number } | undefined, restart = false): Promise<boolean> {
    try {
      const result = await this.ports.place(stage, placement, { restart });
      return result.status === "done";
    } catch {
      return false;
    }
  }

  private async checkStage(stage: RouteStage): Promise<RouteStageCheck> {
    try {
      return await this.ports.checkStage(stage);
    } catch {
      return { login: "unknown", restricted: false };
    }
  }

  private async applyRoute(request: RouteChainRequest): Promise<RouteChainOutcome> {
    try {
      return await this.ports.applyChain(request);
    } catch {
      return { ok: false, blocked: false };
    }
  }
}
