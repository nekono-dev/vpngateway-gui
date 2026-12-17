// 責務: 経路（段数 n）を確立し、位置 from から出口までを張り直し、切断する。確立は、段なしの要求による前の経路の解除、待機中の確認・配置、外側（出口）から順の確認・全段一覧での適用と接続、通信の許可の順に行う。張り直しは同じ手順で、位置 from より入口側の段の接続を保ったまま、from から出口までを行う。張り直し中は、前か後が多段なら遮断（段の一覧つき blocked）を送る。接続の失敗は、段を再起動して経路を送り直し 1 回だけやり直す。失敗と切断は、接続した段を内側（入口側）から切断して proxy を段なしに戻し、全段を待機に戻す同じ後始末を使う。実物の操作は注入された口（常駐処理・proxy・接続処理）だけを通す。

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

// 確立・張り直しの結果。成功は通信の最大サイズ（あれば）。失敗は段の位置と理由、待機に戻れたか、遮断が残っているか。
export type RouteResult =
  | { ok: true; mtu?: number }
  | { ok: false; failure: { position: number; reason: RouteFailureReason }; returnedToIdle: boolean; blocked: boolean };

// 切断（または失敗の後始末）の結果。待機に戻れたか、遮断を確認できたか。
export interface RouteTeardownResult {
  returnedToIdle: boolean;
  blocked: boolean;
}

// 張り直しの前提。previous は今の経路の計画（前か後が多段なら張り直し中は遮断し、位置 from 以降の旧い段を切断・待機に戻す対象にする）。previouslyConnected は位置 from 以降の段が今つながっているか（つながっていれば、まず内側から切断する）。
export interface RerouteOptions {
  previous: ChainPlan;
  previouslyConnected: boolean;
}

// 張り直しを始める位置。前と後の経路で、入口側から最初に違う段の位置。違いが無ければ undefined。
// 入口の選び方の変更では変わる段の位置、出口の接続先の変更では出口の位置になる。
export function rerouteStart(previous: ChainPlan, next: ChainPlan): number | undefined {
  const before = [...previous.hops, previous.exit];
  const after = [...next.hops, next.exit];
  const count = Math.max(before.length, after.length);
  for (let index = 0; index < count; index += 1) {
    const a = before[index];
    const b = after[index];
    if (a === undefined || b === undefined) return index + 1;
    if (a.deviceId !== b.deviceId || a.provider !== b.provider || a.locationId !== b.locationId) return index + 1;
  }
  return undefined;
}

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
  // 確立に成功した経路の段（切断の対象）。確立・張り直しの開始と失敗で消す。
  private active: RouteStage[] | undefined;

  constructor(private readonly ports: RoutePorts) {}

  /** 計画の経路を確立する。失敗したら後始末をして段の位置と理由を返す。通信は確立の途中まで off。 */
  async establish(plan: ChainPlan): Promise<RouteResult> {
    return this.run(plan, 1, { during: "off", previouslyConnected: false, previousRedo: [] });
  }

  /**
   * 位置 from から出口までを張り直す（要件 2.7・4.8・10.2）。位置 from より入口側の段は、接続を保つ前提でそのまま使う（配置・確認・切断はしない）。
   * 張り直し中は、前か後が多段なら遮断（段の一覧つき blocked）を送り、全段がそろったら open にする（全体の Kill Switch の設定に関わらず遮断）。段数 1 だけの前後なら、今と同じく off を送る。
   * 張り直しの後は open の応答の通信サイズを返す（出口の接続先を変えたときも測り直す）。
   */
  async reroute(next: ChainPlan, from: number, options: RerouteOptions): Promise<RouteResult> {
    const multihop = options.previous.hops.length > 0 || next.hops.length > 0;
    // 旧経路の位置 from 以降の段。新経路から外れる段も含めて、切断して待機に戻す対象にする。
    const previousRedo = [...options.previous.hops, options.previous.exit].map(toStage).filter((stage) => stage.position >= from);
    return this.run(next, from, { during: multihop ? "blocked" : "off", previouslyConnected: options.previouslyConnected, previousRedo });
  }

  // 確立と張り直しの共通の手順。位置 from から出口までの段を、外側（出口）から接続する。from より入口側の段は、接続済みとして扱う。
  // previousRedo は旧経路の位置 from 以降の段。previouslyConnected が真なら、それを内側から切断して待機に戻してから、新経路の段を置く。
  private async run(plan: ChainPlan, from: number, mode: { during: "off" | "blocked"; previouslyConnected: boolean; previousRedo: RouteStage[] }): Promise<RouteResult> {
    // 入口から出口の順。外側（出口）から順に確かめ・接続するための逆順を別に持つ。
    const stages = [...plan.hops, plan.exit].map(toStage);
    const length = stages.length;
    const all = identify(stages);
    const kept = stages.slice(0, from - 1);
    const redo = stages.slice(from - 1);
    const outerFirst = [...redo].reverse();
    const { during } = mode;
    // 新経路から外れた旧い段（同じ端末が新経路にある場合は含めない）。待機に戻す対象。
    const nextDevices = new Set(stages.map((stage) => stage.deviceId));
    const released = mode.previousRedo.filter((stage) => !nextDevices.has(stage.deviceId));
    // 待機に戻す全段（新経路の全段と、外れた旧い段）。
    const touched = [...stages, ...released];
    // 切断の対象（つながっているかもしれない段）。張り直しで今つながっている段は、切断するまで旧い経路の位置 from 以降を含む。
    let connected: RouteStage[] = mode.previouslyConnected ? [...kept, ...mode.previousRedo] : [...kept];
    this.active = undefined;

    const fail = async (position: number, reason: RouteFailureReason, proxyBlocked: boolean): Promise<RouteResult> => {
      if (proxyBlocked) {
        this.ports.audit({ action: "block", position, deviceId: stages[position - 1].deviceId, result: "ok" });
      }
      const teardown = await this.teardown(touched, connected, during);
      return { ok: false, failure: { position, reason }, returnedToIdle: teardown.returnedToIdle, blocked: teardown.blocked };
    };

    // 0. 前の経路の規則を外し、張り直し中の通信を決める（段なし。確立は off、張り直しは遮断）。
    const reset = await this.applyRoute({ stages: [], length: 1, traffic: during });
    if (!reset.ok) return fail(stages[from - 1].position, "chain-apply-failed", reset.blocked);

    // 1. 今つながっている旧い段（位置 from 以降）は、内側（入口側）から切断する。切断に失敗した段は、待機に置くときに再起動する。
    const restart = new Set<string>();
    if (mode.previouslyConnected) {
      for (const stage of mode.previousRedo) {
        const disconnected = await attempt(() => this.ports.disconnect(stage));
        this.ports.audit({ action: "disconnect", position: stage.position, deviceId: stage.deviceId, result: disconnected ? "ok" : "failed" });
        if (!disconnected) restart.add(stage.deviceId);
      }
      connected = [...kept];
    }

    // 2. 新経路の張り直す段と、外れた旧い段を待機に置き、ログインとプランを確かめられるようにする。
    for (const stage of [...redo, ...released]) {
      if (!(await this.placeStage(stage, undefined, restart.has(stage.deviceId)))) return fail(stage.position, "placement-failed", false);
    }

    // 3. 外側から、ログインとプランを確かめる。
    for (const stage of outerFirst) {
      const check = await this.checkStage(stage);
      if (check.login === "notLoggedIn") return fail(stage.position, "relogin-required", false);
      if (check.login === "unknown") return fail(stage.position, "login-unknown", false);
      if (check.restricted && stage.locationId !== undefined) return fail(stage.position, "plan-unavailable", false);
    }

    // 4. 張り直す段を位置に配置する。
    for (const stage of redo) {
      if (!(await this.placeStage(stage, { position: stage.position, length }))) return fail(stage.position, "placement-failed", false);
    }

    // 5. 外側から順に、全段の一覧を段数つきで送って（通信は during のまま）から接続する。
    for (const stage of outerFirst) {
      const outcome = await this.applyRoute({ stages: all, length, traffic: during });
      if (!outcome.ok) return fail(stage.position, "chain-apply-failed", outcome.blocked);
      const connectOutcome = await this.connectWithRetry(stage, { position: stage.position, length }, all, during);
      // 接続の命令を実行する前に失敗した段は、接続を試みていないため切断の対象に含めない。
      if (connectOutcome === "notAttempted") return fail(stage.position, "connect-failed", false);
      connected.push(stage);
      if (connectOutcome === "failed") return fail(stage.position, "connect-failed", false);
    }

    // 6. 全段が揃ったら、通信を通す（応答の通信サイズを測り直した結果を返す）。
    const opened = await this.applyRoute({ stages: all, length, traffic: "open" });
    if (!opened.ok) return fail(stages[length - 1].position, "chain-apply-failed", opened.blocked);
    this.active = stages;
    return opened.mtu === undefined ? { ok: true } : { ok: true, mtu: opened.mtu };
  }

  // 段の接続。失敗したら、段を再起動して全段の一覧を送り直し（通信は during のまま）、1 回だけやり直す。命令を実行する前の失敗はやり直さない。
  private async connectWithRetry(stage: RouteStage, placement: { position: number; length: number }, all: Array<{ deviceId: string; provider: string }>, during: "off" | "blocked"): Promise<"connected" | "failed" | "notAttempted"> {
    const first = await this.connectOnce(stage);
    if (first !== "failed") return first;
    if (!(await this.placeStage(stage, placement, true))) return "failed";
    const resent = await this.applyRoute({ stages: all, length: placement.length, traffic: during });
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
    return this.teardown(target, target, "off");
  }

  // 後始末: つながっている段（targets）を内側（入口側）から切断し、proxy を段なしに戻して通信を finalTraffic にし、全段（stages）を待機に戻す。切断に失敗した段は再起動して待機に戻す。
  // 遮断を確認できたかは、段なしの適用の結果で決める。遮断の記録は、切断の対象のうち最も内側の段の位置。
  private async teardown(stages: RouteStage[], targets: RouteStage[], finalTraffic: "off" | "blocked"): Promise<RouteTeardownResult> {
    const inner = [...targets].sort((a, b) => a.position - b.position);
    const disconnectFailed = new Set<string>();
    for (const stage of inner) {
      const disconnected = await attempt(() => this.ports.disconnect(stage));
      this.ports.audit({ action: "disconnect", position: stage.position, deviceId: stage.deviceId, result: disconnected ? "ok" : "failed" });
      if (!disconnected) disconnectFailed.add(stage.deviceId);
    }
    const outcome = await this.applyRoute({ stages: [], length: 1, traffic: finalTraffic });
    const blocked = finalTraffic === "blocked" ? outcome.ok || outcome.blocked : !outcome.ok && outcome.blocked;
    if (blocked) {
      const last = inner[0] ?? stages[0];
      this.ports.audit({ action: "block", position: last.position, deviceId: last.deviceId, result: "ok" });
    }
    let returnedToIdle = true;
    for (const stage of stages) {
      if (!(await this.placeStage(stage, undefined, disconnectFailed.has(stage.deviceId)))) returnedToIdle = false;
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
