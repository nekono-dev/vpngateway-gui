// 責務: 経路（段数 n）を確立し、確立後に切断する。確立は、段なしの要求による前の経路の解除、待機中の確認・配置、外側（出口）から順の確認・全段一覧での適用と接続、通信の許可の順に行う。接続の失敗は、段を再起動して経路を送り直し 1 回だけやり直す。失敗と切断は、接続を試みた段を内側（入口側）から切断して proxy を段なしの off に戻し、全段を待機に戻す同じ後始末を使う。実物の操作は注入された口（常駐処理・proxy・接続処理）だけを通す。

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
    // 入口から出口の順。外側（出口）から順に確かめ・接続するための逆順を別に持つ。
    const stages = [...plan.hops, plan.exit].map(toStage);
    const outerFirst = [...stages].reverse();
    const all = identify(stages);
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
    for (const stage of outerFirst) {
      const check = await this.checkStage(stage);
      if (check.login === "notLoggedIn") return fail(stage.position, "relogin-required", nothingDone);
      if (check.login === "unknown") return fail(stage.position, "login-unknown", nothingDone);
      if (check.restricted && stage.locationId !== undefined) return fail(stage.position, "plan-unavailable", nothingDone);
    }

    // 3. 全段を位置に配置する。
    for (const stage of stages) {
      if (!(await this.placeStage(stage, { position: stage.position, length }))) return fail(stage.position, "placement-failed", nothingDone);
    }

    // 4. 外側から順に、全段の一覧を段数つきで送って（通信は off のまま）から接続する。
    for (const [index, stage] of outerFirst.entries()) {
      const outcome = await this.applyRoute({ stages: all, length, traffic: "off" });
      if (!outcome.ok) return fail(stage.position, "chain-apply-failed", { attempted: index, proxyBlocked: outcome.blocked });
      const connectOutcome = await this.connectWithRetry(stage, { position: stage.position, length }, all);
      // 接続の命令を実行する前に失敗した段は、接続を試みていないため切断の対象に含めない。
      if (connectOutcome === "notAttempted") return fail(stage.position, "connect-failed", { attempted: index, proxyBlocked: false });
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

  // 段の接続。失敗したら、段を再起動して全段の一覧を送り直し、1 回だけやり直す。命令を実行する前の失敗はやり直さない。
  private async connectWithRetry(stage: RouteStage, placement: { position: number; length: number }, all: Array<{ deviceId: string; provider: string }>): Promise<"connected" | "failed" | "notAttempted"> {
    const first = await this.connectOnce(stage);
    if (first !== "failed") return first;
    if (!(await this.placeStage(stage, placement, true))) return "failed";
    const resent = await this.applyRoute({ stages: all, length: placement.length, traffic: "off" });
    if (!resent.ok) return "failed";
    return (await this.connectOnce(stage)) === "connected" ? "connected" : "failed";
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

  // 後始末: 接続を試みた段を内側（入口側）から切断し、proxy を段なしの off に戻し、全段を待機に戻す。切断に失敗した段は再起動して待機に戻す。
  // stages は入口から出口の順。接続を試みた段は、外側（出口）からの連続した並びなので、末尾の attempted 個。
  private async teardown(stages: RouteStage[], attempted: number): Promise<RouteTeardownResult> {
    const targets = stages.slice(stages.length - attempted);
    const disconnectFailed = new Set<number>();
    for (const stage of targets) {
      const disconnected = await attempt(() => this.ports.disconnect(stage));
      this.ports.audit({ action: "disconnect", position: stage.position, deviceId: stage.deviceId, result: disconnected ? "ok" : "failed" });
      if (!disconnected) disconnectFailed.add(stage.position);
    }
    const outcome = await this.applyRoute({ stages: [], length: 1, traffic: "off" });
    const blocked = outcome.ok ? false : outcome.blocked;
    if (blocked) {
      // 遮断を記録する段は、最後に接続を試みた（最も内側の）段。試みた段がなければ入口。
      const last = targets[0] ?? stages[0];
      this.ports.audit({ action: "block", position: last.position, deviceId: last.deviceId, result: "ok" });
    }
    let returnedToIdle = true;
    for (const stage of stages) {
      if (!(await this.placeStage(stage, undefined, disconnectFailed.has(stage.position)))) returnedToIdle = false;
    }
    return { returnedToIdle, blocked };
  }

  // 1 回の接続。命令を実行する前の失敗（NotAttemptedError）は監査に残さず、命令の結果は監査に残す。
  private async connectOnce(stage: RouteStage): Promise<"connected" | "failed" | "notAttempted"> {
    const outcome = await this.connectStage(stage);
    if (outcome !== "notAttempted") {
      this.ports.audit({ action: "connect", position: stage.position, deviceId: stage.deviceId, result: outcome === "connected" ? "ok" : "failed" });
    }
    return outcome;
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
