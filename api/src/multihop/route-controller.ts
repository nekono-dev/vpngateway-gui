// 責務: 経路（段数 n）を確立し、位置 from から出口までを張り直し、切断する。確立は、段なしの要求による前の経路の解除、新しい経路に無い登録済みの入口を待機へ戻す配置、待機中の確認・配置、外側（位置 1）から出口（位置 n）への順の確認・全段一覧での適用と接続、通信の許可の順に行う。張り直しは同じ手順で、位置 from より入口側の段の接続を保ったまま、from から出口までを行う。確立・張り直しの途中は、多段なら遮断（段の一覧つき blocked）を送る。ただし、途中の段までの稼働を許すとき（Kill Switch が切）は、つながっている一番先の段から通信を出し（まだ 1 段も無ければ off）、段がどうしてもつながらなければ、つながった段までで続ける。接続の失敗は、段を再起動して経路を送り直し、上限の回数までやり直す。失敗と切断は、接続した段を内側（出口側、位置の大きい順）から切断して proxy を段なしに戻し、全段を待機に戻す同じ後始末を使う。段の切断を受けた処理（handleDrop）は、出口や遮断指定の入口なら全段を待機に戻して遮断し、段を外して継続の入口なら、その段を外して位置 p から張り直す（張り直せなければ遮断）。実物の操作は注入された口（常駐処理・proxy・接続処理）だけを通す。

import type { ChainPlan, HopPlan } from "./chain-planner.js";
import type { RouteRecord } from "./route-store.js";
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
  // 通信を出す段の位置（open のときだけ。省略は出口）。途中の段から出すとき、stages は入口側の一部でもよい。
  openTo?: number;
}

// proxy の応答。失敗のとき blocked は、遮断を確認できたかどうか。
export type RouteChainOutcome = { ok: true; mtu?: number } | { ok: false; blocked: boolean };

// 監査ログに残す 1 件。段の位置と端末の番号だけを持つ（ベンダーの出力は含めない）。
export interface RouteAuditEntry {
  action: "connect" | "disconnect" | "block" | "continue";
  position: number;
  deviceId: string;
  result: "ok" | "failed";
}

// 段の接続の命令を実行する前に失敗したことを示す。この段は接続を試みていないので、切断の対象にしない。
export class NotAttemptedError extends Error {}

// 経路の操作の途中の、段ごとの状況。waiting は順番待ち、retrying は接続に失敗してやり直している間。
export type RouteStepState = "waiting" | "preparing" | "connecting" | "retrying" | "connected" | "disconnecting" | "disconnected" | "failed";
export interface RouteProgressHop {
  position: number;
  hopId: string;
  state: RouteStepState;
}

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
  // 登録済みの入口の段（位置は使わない）。確立・張り直しの前に、新しい経路に無いものを待機に戻すために使う。省略時は無し。
  registeredHops?(): Promise<RouteStage[]>;
  // 途中の段までの稼働を許すか（Kill Switch が切か）。省略時は許さない。
  allowPartial?(): boolean;
  // 途中の状況を知らせる（入口から出口の順の全段）。操作が終わったら undefined。省略時は知らせない。
  progress?(hops: RouteProgressHop[] | undefined): void;
}

// 途中の段までで稼働しているときの、つながっている段の数と、つながらなかった段の位置と理由。
export interface PartialRoute {
  reached: number;
  position: number;
  reason: RouteFailureReason;
}

// 確立・張り直しの結果。成功は通信の最大サイズ（あれば）と、途中の段までで続けるときはその内容。失敗は段の位置と理由、待機に戻れたか、遮断が残っているか。
export type RouteResult =
  | { ok: true; mtu?: number; partial?: PartialRoute }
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
  // 今の経路が途中の段までの稼働のときの、つながっている段の数。それより先の段は切断しない。
  previousReached?: number;
  // 切断を検知した段の端末の番号。次に使う前に再起動する（検知した段は再起動してから待機に置く）。
  restart?: string[];
  // 前と後の要求が多段か（段数 1 になった多段の要求を含む）。省略時は計画の入口の有無で決める。張り直し中の遮断の判定に使う。
  multiHop?: { previous: boolean; next: boolean };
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

// 段の接続を試す回数の上限（最初の 1 回を含む）。多段は、つながった段で通信を続けながら多めに試す。
const CONNECT_ATTEMPTS = { single: 2, multi: 3 } as const;

// 確立・張り直しの共通の手順への指定。
interface RunMode {
  during: "off" | "blocked";
  previouslyConnected: boolean;
  previousRedo: RouteStage[];
  previousReached: number;
  restart: string[];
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

  // 途中の状況を知らせる段の並びと、段の端末ごとの状況。
  private shown: RouteStage[] = [];
  private readonly states = new Map<string, RouteStepState>();

  constructor(private readonly ports: RoutePorts) {}

  // 段の並びと最初の状況を決め、処理の間だけ途中の状況を知らせる。
  private async tracked<T>(stages: RouteStage[], initial: (stage: RouteStage) => RouteStepState, run: () => Promise<T>): Promise<T> {
    this.shown = [...stages].sort((a, b) => a.position - b.position);
    this.states.clear();
    for (const stage of stages) this.states.set(stage.deviceId, initial(stage));
    this.report();
    try {
      return await run();
    } finally {
      this.ports.progress?.(undefined);
    }
  }

  // 段の状況を変えて知らせる。並びに無い段（外れた段）は知らせない。つながらなかった段は、後始末の間もその状況を残す。
  private show(stage: RouteStage, state: RouteStepState): void {
    const current = this.states.get(stage.deviceId);
    if (current === undefined || current === "failed") return;
    this.states.set(stage.deviceId, state);
    this.report();
  }

  private report(): void {
    this.ports.progress?.(this.shown.map((stage) => ({ position: stage.position, hopId: stage.hopId, state: this.states.get(stage.deviceId) ?? "waiting" })));
  }

  /** 計画の経路を確立する。失敗したら後始末をして段の位置と理由を返す。通信は確立の途中まで off。 */
  async establish(plan: ChainPlan, multiHop = false): Promise<RouteResult> {
    // 多段の要求は、確立の途中も遮断から始める（全段がそろうまで通信を開かない）。段数 1 は従来どおり off。
    return this.run(plan, 1, { during: multiHop ? "blocked" : "off", previouslyConnected: false, previousRedo: [], previousReached: 0, restart: [] });
  }

  /**
   * 位置 from から出口までを張り直す。位置 from より入口側の段は、接続を保つ前提でそのまま使う（配置・確認・切断はしない）。
   * 張り直し中は、前か後が多段なら遮断（段の一覧つき blocked）を送り、全段がそろったら open にする（全体の Kill Switch の設定に関わらず遮断）。段数 1 だけの前後なら、今と同じく off を送る。
   * 張り直しの後は open の応答の通信サイズを返す（出口の接続先を変えたときも測り直す）。
   */
  async reroute(next: ChainPlan, from: number, options: RerouteOptions): Promise<RouteResult> {
    // 前か後が多段の要求なら遮断する。段数 1 になった多段の要求は、計画に入口が無くても多段として扱う（保存のフラグで決める）。
    const multihop = (options.multiHop?.previous ?? options.previous.hops.length > 0) || (options.multiHop?.next ?? next.hops.length > 0);
    // 旧経路の位置 from 以降の段。新経路から外れる段も含めて、切断して待機に戻す対象にする。
    const previousRedo = [...options.previous.hops, options.previous.exit].map(toStage).filter((stage) => stage.position >= from);
    return this.run(next, from, { during: multihop ? "blocked" : "off", previouslyConnected: options.previouslyConnected, previousRedo, previousReached: options.previousReached ?? Number.POSITIVE_INFINITY, restart: options.restart ?? [] });
  }

  /**
   * 段の切断を受けて、遮断か段を外して継続かを実行する。route は接続中の保存の経路（計画あり）、detected は監視が切断と判定した段の位置。戻り値は保存し直す経路（呼び出し側が保存して送る）。
   * 出口・遮断指定の入口の切断は、全段を待機に戻して遮断する（意図は blocked）。段を外して継続の入口は、その段を指定と計画から外し、切れた位置のうち最も小さい位置 p から同じ接続先で張り直す。張り直せなければ遮断する（意図は blocked、直近の切断の動作は blocked）。
   * 段を外した後も多段の要求のままにする（段数 1 になっても multiHop は残す）。段数 1 の経路の切断は、通信を Kill Switch の設定に任せ、意図を切断にする。
   */
  async handleDrop(route: RouteRecord, detected: number[], at: string): Promise<RouteRecord> {
    if (route.intent !== "connected" || route.plan === undefined || route.spec === undefined) return route;
    const plan = route.plan;
    const spec = route.spec;
    // 計画の全段（入口から出口の順）。切れた段の位置は、この並びの位置（1 始まり）。
    const allHops = [...plan.hops, plan.exit];
    const lost = [...new Set(detected)].sort((a, b) => a - b).map((position) => allHops[position - 1]).filter((hop) => hop !== undefined);
    if (lost.length === 0) return route;
    const first = lost[0];
    // 切れた段は、次に使う前に再起動する（切断を検知した段は、切断に失敗した段と同じ扱い）。
    const restart = lost.map((hop) => hop.deviceId);
    const stageList = allHops.map(toStage);
    const reached = route.reached ?? stageList.length;
    const live = stageList.slice(0, reached);
    const startState = (stage: RouteStage): RouteStepState => (restart.includes(stage.deviceId) ? "failed" : stage.position > reached ? "disconnected" : "connected");

    // 段数 1 の経路（出口だけ）の切断は、通信を Kill Switch の設定に任せる。
    if (route.multiHop !== true) {
      const teardown = await this.tracked(stageList, startState, () => this.teardown(stageList, stageList, "off", restart));
      return { ...route, intent: teardown.blocked ? "blocked" : "disconnected" };
    }

    // 出口、または遮断指定の入口が切れたら、全段を待機に戻して遮断する。
    const blockCause = lost.find((hop) => hop.position === allHops.length || hop.onFailure === "blockAll");
    if (blockCause !== undefined) {
      // 全段の切断処理に入る前に遮断を送る（切断の間も、開いたままの通信を止めるため）。送れなくても、後始末の中で再び遮断を送る。
      await this.tracked(stageList, startState, async () => {
        await this.applyRoute({ stages: [], length: 1, traffic: "blocked" });
        await this.teardown(stageList, live, "blocked", restart);
      });
      this.ports.audit({ action: "block", position: blockCause.position, deviceId: blockCause.deviceId, result: "ok" });
      return { ...route, intent: "blocked", lastDrop: { position: blockCause.position, hopId: blockCause.hopId, action: "blocked", at } };
    }

    // 段を外して継続（dropHop）の入口だけが切れた。指定と計画から外し、残りの段を位置 p から張り直す。
    const lostPositions = new Set(lost.map((hop) => hop.position));
    const nextHops = plan.hops.filter((hop) => !lostPositions.has(hop.position)).map((hop, index) => ({ ...hop, position: index + 1 }));
    const nextPlan = { hops: nextHops, exit: { ...plan.exit, position: nextHops.length + 1 } };
    const nextSpec = { ...spec, hops: spec.hops.filter((_, index) => !lostPositions.has(index + 1)) };
    const result = await this.reroute(nextPlan, first.position, { previous: plan, previouslyConnected: true, previousReached: route.reached, restart, multiHop: { previous: true, next: true } });
    const continued = result.ok;
    this.ports.audit({ action: continued ? "continue" : "block", position: first.position, deviceId: first.deviceId, result: "ok" });
    return {
      ...route,
      intent: continued ? "connected" : "blocked",
      stageCount: nextHops.length + 1,
      spec: nextSpec,
      plan: nextPlan,
      reached: result.ok ? result.partial?.reached : undefined,
      lastDrop: { position: first.position, hopId: first.hopId, action: continued ? "continued" : "blocked", at },
    };
  }

  // 確立と張り直しの共通の手順。位置 from から出口までの段を、位置の昇順（外側の 1 から出口の n へ）に接続する。from より入口側の段は、接続済みとして扱う。
  // previousRedo は旧経路の位置 from 以降の段。previouslyConnected が真なら、それを内側から切断して待機に戻してから、新経路の段を置く。
  private run(plan: ChainPlan, from: number, mode: RunMode): Promise<RouteResult> {
    return this.tracked([...plan.hops, plan.exit].map(toStage), (stage) => (stage.position < from ? "connected" : "waiting"), () => this.runSteps(plan, from, mode));
  }

  private async runSteps(plan: ChainPlan, from: number, mode: RunMode): Promise<RouteResult> {
    // 入口から出口の順（位置の昇順）。
    const stages = [...plan.hops, plan.exit].map(toStage);
    const length = stages.length;
    const all = identify(stages);
    const kept = stages.slice(0, from - 1);
    const redo = stages.slice(from - 1);
    // 確認と接続は、位置の昇順（外側の 1 から出口の n へ）。段の既定の経路は位置 p が p−1 のトンネルへ向くため、外側から順に立てる。
    const ascending = [...redo];
    const { during } = mode;
    // 新経路から外れた旧い段（同じ端末が新経路にある場合は含めない）。待機に戻す対象。
    const nextDevices = new Set(stages.map((stage) => stage.deviceId));
    // 前の経路の記録に無くても、登録済みで新経路に無い入口（前の経路の位置に残っている段）も待機に戻す。位置を塞いだままにしないため。
    const previousIds = new Set(mode.previousRedo.map((stage) => stage.deviceId));
    const registered = (await this.registeredHops()).filter((stage) => !nextDevices.has(stage.deviceId) && !previousIds.has(stage.deviceId));
    const released = [...mode.previousRedo.filter((stage) => !nextDevices.has(stage.deviceId)), ...registered];
    // 待機に戻す全段（新経路の全段と、外れた旧い段）。
    const touched = [...stages, ...released];
    // 切断の対象（つながっているかもしれない段）。張り直しで今つながっている段は、切断するまで旧い経路の位置 from 以降を含む。
    const previousLive = mode.previousRedo.filter((stage) => stage.position <= mode.previousReached);
    let connected: RouteStage[] = mode.previouslyConnected ? [...kept, ...previousLive] : [...kept];
    // 入口側から続けてつながっている段の数。
    let reach = kept.length;
    // 途中の段までの稼働を許すか。途中で Kill Switch が変わりうるため、その都度確かめる。
    const partialAllowed = (): boolean => during === "blocked" && (this.ports.allowPartial?.() ?? false);
    // 接続の途中の通信の扱い。許すときは、つながっている一番先の段から出す。
    const interim = (): RouteChainRequest => {
      if (!partialAllowed()) return { stages: all, length, traffic: during };
      return reach === 0 ? { stages: all, length, traffic: "off" } : { stages: all, length, traffic: "open", openTo: reach };
    };
    this.active = undefined;

    const fail = async (position: number, reason: RouteFailureReason, proxyBlocked: boolean): Promise<RouteResult> => {
      this.show(stages[position - 1], "failed");
      if (proxyBlocked) {
        this.ports.audit({ action: "block", position, deviceId: stages[position - 1].deviceId, result: "ok" });
      }
      const base = Math.min(reach, length - 1);
      if (partialAllowed() && base > 0) {
        // つながった段は残し、それより先の段だけを切断して待機に戻してから、つながった段で通信を続ける。
        const rest = touched.filter((stage) => !kept.includes(stage) && !stages.slice(0, base).includes(stage));
        const failed = await this.disconnectStages(connected.filter((stage) => rest.includes(stage) || previousLive.includes(stage)), mode.restart);
        await this.placeIdle(rest, failed);
        const opened = await this.applyRoute({ stages: all.slice(0, base), length, traffic: "open", openTo: base });
        if (opened.ok) {
          this.active = stages;
          return { ok: true, ...(opened.mtu === undefined ? {} : { mtu: opened.mtu }), partial: { reached: base, position, reason } };
        }
      }
      const teardown = await this.teardown(touched, connected, partialAllowed() ? "off" : during, mode.restart);
      return { ok: false, failure: { position, reason }, returnedToIdle: teardown.returnedToIdle, blocked: teardown.blocked };
    };

    // 0. 前の経路の規則を外し、張り直し中の通信を決める（段なしの off か遮断。途中の段までの稼働を許すときは、残す段から出し続ける）。
    const reset = await this.applyRoute(
      !partialAllowed() ? { stages: [], length: 1, traffic: during }
      : reach === 0 ? { stages: [], length: 1, traffic: "off" }
      : { stages: identify(kept), length, traffic: "open", openTo: reach },
    );
    if (!reset.ok) return fail(stages[from - 1].position, "chain-apply-failed", reset.blocked);

    // 1. 今つながっている旧い段（位置 from 以降）は、内側（出口側、位置の大きい順）から切断する。切断に失敗した段は、待機に置くときに再起動する。
    const restart = new Set<string>(mode.restart);
    if (mode.previouslyConnected) {
      // 切断は内側（位置の大きい側、出口から）から行う。
      for (const stage of [...previousLive].sort((a, b) => b.position - a.position)) {
        this.show(stage, "disconnecting");
        const disconnected = await attempt(() => this.ports.disconnect(stage));
        this.show(stage, "waiting");
        this.ports.audit({ action: "disconnect", position: stage.position, deviceId: stage.deviceId, result: disconnected ? "ok" : "failed" });
        if (!disconnected) restart.add(stage.deviceId);
      }
      connected = [...kept];
    }

    // 2. 新経路の張り直す段と、外れた旧い段を待機に置き、ログインとプランを確かめられるようにする。
    for (const stage of [...redo, ...released]) {
      this.show(stage, "preparing");
      // 前の経路に無い登録済みの入口は位置を持たないため、失敗の位置は張り直しの始まり（from）にする。
      if (!(await this.placeStage(stage, undefined, restart.has(stage.deviceId)))) return fail(Math.max(stage.position, from), "placement-failed", false);
    }

    // 3. 位置の昇順（外側の 1 から出口へ）に、ログインとプランを確かめる。
    for (const stage of ascending) {
      const check = await this.checkStage(stage);
      if (check.login === "notLoggedIn") return fail(stage.position, "relogin-required", false);
      if (check.login === "unknown") return fail(stage.position, "login-unknown", false);
      if (check.restricted && stage.locationId !== undefined) return fail(stage.position, "plan-unavailable", false);
    }

    // 4. 張り直す段を位置に配置する。
    for (const stage of redo) {
      if (!(await this.placeStage(stage, { position: stage.position, length }))) return fail(stage.position, "placement-failed", false);
    }

    // 5. 位置の昇順（外側から出口へ）に、全段の一覧を段数つきで送って（通信は interim の扱い）から接続する。
    for (const stage of ascending) {
      this.show(stage, "connecting");
      const outcome = await this.applyRoute(interim());
      if (!outcome.ok) return fail(stage.position, "chain-apply-failed", outcome.blocked);
      const connectOutcome = await this.connectWithRetry(stage, { position: stage.position, length }, interim);
      // 接続の命令を実行する前に失敗した段は、接続を試みていないため切断の対象に含めない。
      if (connectOutcome === "notAttempted") return fail(stage.position, "connect-failed", false);
      connected.push(stage);
      if (connectOutcome === "failed") return fail(stage.position, "connect-failed", false);
      reach = stage.position;
      this.show(stage, "connected");
    }

    // 6. 全段が揃ったら、通信を通す（応答の通信サイズを測り直した結果を返す）。
    const opened = await this.applyRoute({ stages: all, length, traffic: "open" });
    if (!opened.ok) return fail(stages[length - 1].position, "chain-apply-failed", opened.blocked);
    this.active = stages;
    return opened.mtu === undefined ? { ok: true } : { ok: true, mtu: opened.mtu };
  }

  // 段の接続。失敗したら、段を再起動して全段の一覧を送り直し、上限の回数までやり直す。命令を実行する前の失敗はやり直さない。
  private async connectWithRetry(stage: RouteStage, placement: { position: number; length: number }, interim: () => RouteChainRequest): Promise<"connected" | "failed" | "notAttempted"> {
    const limit = placement.length > 1 ? CONNECT_ATTEMPTS.multi : CONNECT_ATTEMPTS.single;
    const first = await this.connectOnce(stage);
    if (first !== "failed") return first;
    for (let attempt = 2; attempt <= limit; attempt += 1) {
      this.show(stage, "retrying");
      if (!(await this.placeStage(stage, placement, true))) return "failed";
      if (!(await this.applyRoute(interim())).ok) return "failed";
      if ((await this.connectOnce(stage)) === "connected") return "connected";
    }
    return "failed";
  }

  /**
   * 経路を切断する。段の一覧を渡せば、この操作の中で確立していなくても、その段を切断して待機に戻す（プロセスの再起動後の切断に使う）。
   * 渡さなければ、この操作で確立した経路を切断する。確立していなければ何もせず、待機の状態を返す。
   */
  async disconnect(stages?: RouteStage[], finalTraffic: "off" | "blocked" = "off"): Promise<RouteTeardownResult> {
    const target = stages ?? this.active;
    this.active = undefined;
    if (target === undefined) return { returnedToIdle: true, blocked: false };
    return this.tracked(target, () => "connected", () => this.teardown(target, target, finalTraffic));
  }

  // 後始末: つながっている段（targets）を内側（出口側、位置の大きい順）から切断し、proxy を段なしに戻して通信を finalTraffic にし、全段（stages）を待機に戻す。切断に失敗した段は再起動して待機に戻す。
  // 遮断を確認できたかは、段なしの適用の結果で決める。遮断の記録は、切断の対象のうち最も内側の段の位置。
  // restart は、切断を検知した段の端末の番号（切断に失敗した段と同じく、待機に置くときに再起動する）。
  private async teardown(stages: RouteStage[], targets: RouteStage[], finalTraffic: "off" | "blocked", restart: string[] = []): Promise<RouteTeardownResult> {
    // 内側（位置の大きい側、出口から）から切断する。遮断の記録は、最も内側の段の位置。
    const inner = [...targets].sort((a, b) => b.position - a.position);
    const disconnectFailed = await this.disconnectStages(targets, restart);
    const outcome = await this.applyRoute({ stages: [], length: 1, traffic: finalTraffic });
    const blocked = finalTraffic === "blocked" ? outcome.ok || outcome.blocked : !outcome.ok && outcome.blocked;
    if (blocked) {
      const last = inner[0] ?? stages[0];
      this.ports.audit({ action: "block", position: last.position, deviceId: last.deviceId, result: "ok" });
    }
    return { returnedToIdle: await this.placeIdle(stages, disconnectFailed), blocked };
  }

  // 段を内側（出口側、位置の大きい順）から切断する。次に使う前に再起動が要る段（restart と、切断に失敗した段）の端末の番号を返す。
  private async disconnectStages(targets: RouteStage[], restart: string[]): Promise<Set<string>> {
    const needsRestart = new Set<string>(restart);
    for (const stage of [...targets].sort((a, b) => b.position - a.position)) {
      this.show(stage, "disconnecting");
      const disconnected = await attempt(() => this.ports.disconnect(stage));
      this.show(stage, "disconnected");
      this.ports.audit({ action: "disconnect", position: stage.position, deviceId: stage.deviceId, result: disconnected ? "ok" : "failed" });
      if (!disconnected) needsRestart.add(stage.deviceId);
    }
    return needsRestart;
  }

  // 段を待機に戻す。全て戻せたら真。
  private async placeIdle(stages: RouteStage[], restart: Set<string>): Promise<boolean> {
    let returned = true;
    for (const stage of stages) {
      if (!(await this.placeStage(stage, undefined, restart.has(stage.deviceId)))) returned = false;
    }
    return returned;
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

  // 登録済みの入口の段。取得できなければ無しとして扱う（待機に戻す対象が増えないだけで、経路の確立は続ける）。
  private async registeredHops(): Promise<RouteStage[]> {
    try {
      return (await this.ports.registeredHops?.()) ?? [];
    } catch {
      return [];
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
