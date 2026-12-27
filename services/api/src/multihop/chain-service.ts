// 責務: 経路の要求（接続・切断・状態・入口 1 段の変更と追加・段の並べ替えと削除）と、今の接続系の操作（出口の段コンテナに対する接続・切断・状態）を受け付ける。入口のある要求は、段ごとの計画を作ってから確立・張り直しへ渡す。状態は保存された経路（route.json）から返し、接続状態の唯一の持ち主として、経路の操作と提供元の切替を 1 本の順番待ち（routeQueue）で直列に実行する。計画は順番待ちの外で作る（候補の取得が順番待ちを使うため）。失敗は段の位置と固定の理由で返す。HTTP の形式は持たない。

import type { Provider } from "../providers/provider-registry.js";
import type { ConnectionPutBody, ConnectionStatus } from "../schemas/connection.js";
import type { ChainChange, ChainHopStatus, ChainStatus } from "../schemas/connection-chain.js";
import type { ChainSpec, HopSpec } from "./chain-spec.js";
import type { ChainPlan, HopPlan } from "./chain-planner.js";
import { routeQueue, type OperationQueue } from "./operation-queue.js";
import { rerouteStart, type RouteFailureReason, type RouteProgressHop } from "./route-controller.js";
import { loadRoute, saveRoute, type RouteRecord } from "./route-store.js";
import { ChainObservation } from "./connection-monitor.js";
import { deviceIdFor } from "./device-service.js";
import { getSettings, usesExitFallback } from "../settings/settings-store.js";
import type { Result } from "./result.js";

// 計画の失敗の理由（固定の語）。拒否は確立の前に行う。
export type PlanFailureReason = "no-candidate" | "plan-unavailable" | "not-prepared" | "adjacent-same-location" | "relogin-required" | "login-unknown" | "candidate-fetch-failed";

// 計画の失敗。position は入口が 1 の段の位置（出口を含む並びの位置）。
export interface PlanFailure {
  reason: PlanFailureReason;
  position: number;
}

// 指定から計画を作る口。pinned は変えない段の既存の計画（選び方の変更で使う）。本番は段の候補を取得して計画器を呼ぶ。
export type PlanFunction = (spec: ChainSpec, pinned: ReadonlyArray<HopPlan | undefined>) => Promise<Result<ChainPlan, PlanFailure>>;

/** 経路サービスの任意の設定。順番待ち・観測・Kill Switch の設定・計画は、本番では共有の入れ物を使い、試験では個別に差し替える。 */
export interface ChainServiceOptions {
  queue?: OperationQueue;
  observation?: ChainObservation;
  killSwitch?: () => boolean;
  // 多段でつながらないとき、出口だけでつなぐか。既定は全体の設定。
  exitFallback?: () => boolean;
  plan?: PlanFunction;
}

/** 経路 API が HTTP の応答へ写す失敗。statusCode と機械可読な error の種別を持つ。position は段の位置（入口が 1、出口が最後）。 */
export class ChainRequestError extends Error {
  constructor(readonly statusCode: number, readonly error: string, message: string, readonly position?: number) {
    super(message);
    this.name = "ChainRequestError";
  }
}

/** 出口の段コンテナに対する今の接続系の操作と、経路の確立・張り直し。実体は ExitRoute（試験では偽を入れる）。 */
export interface ExitOperations {
  /** 選択中の提供元の番号（ID）。 */
  providerId(): string;
  status(): Promise<ConnectionStatus>;
  connect(body: ConnectionPutBody): Promise<ConnectionStatus>;
  /** 出口の接続を、失敗の理由（固定の語）と位置つきで返す。keepHops が真（既定）なら、接続中の多段の入口を保って出口だけを張り直す。偽なら全段をやり直す。 */
  establish(body: ConnectionPutBody, options?: { keepHops: boolean }): Promise<ExitEstablishResult>;
  /** 入口のある経路（計画）を確立する。接続中の経路があれば、全段を張り直す。 */
  establishRoute(input: { plan: ChainPlan; spec: ChainSpec }): Promise<ExitEstablishResult>;
  /** 多段でつながらない経路の代わりに、出口だけを遮断から確立する。position は原因の段の位置。つながらなければ遮断のまま undefined を返す。 */
  establishExitOnly(exit: HopPlan, position: number): Promise<ConnectionStatus | undefined>;
  /** 接続中の経路を、位置 from から出口まで張り直す（入口 1 段の変更・追加・削除）。 */
  reroute(input: { plan: ChainPlan; spec: ChainSpec; from: number }): Promise<ExitEstablishResult>;
  /** 途中の段までで稼働している経路の、残りの段をつなぐ。 */
  retry(): Promise<ExitEstablishResult>;
  disconnect(provider?: Provider): Promise<ConnectionStatus>;
  /** 出口のログアウトの前に、多段の経路を遮断にして全段を待機に戻す（単段と別の提供元の経路には何もしない）。失敗は例外。 */
  blockForLogout(): Promise<void>;
  /** 起動時の引き継ぎ（保存の経路に従って、接続のまま・張り直し・遮断の継続のいずれかにする）。 */
  resume(): Promise<void>;
}

/** 経路の確立・張り直しの結果。失敗は固定の理由、段の位置、今の接続系と同じ種類の元の例外を持つ。 */
export type ExitEstablishResult =
  | { ok: true; status: ConnectionStatus }
  | { ok: false; reason: RouteFailureReason; position: number; error: unknown };

// 失敗の理由ごとの HTTP の状態と、API に返す理由の語（設計の ChainError）と固定の文言（ベンダーの出力は含めない）。
const routeFailureStatus: Record<RouteFailureReason, { statusCode: number; error: string; message: string }> = {
  "relogin-required": { statusCode: 422, error: "relogin-required", message: "ログインが必要です" },
  "login-unknown": { statusCode: 422, error: "login-unknown", message: "ログインの状態を確認できませんでした" },
  "plan-unavailable": { statusCode: 422, error: "plan-unavailable", message: "プランでは選べない接続先です" },
  "placement-failed": { statusCode: 502, error: "device-unavailable", message: "段コンテナを準備できませんでした。ホスト準備を確認してください" },
  "chain-apply-failed": { statusCode: 502, error: "apply-failed", message: "通信の経路を適用できませんでした" },
  "connect-failed": { statusCode: 422, error: "connect-failed", message: "接続に失敗しました" },
};

// 計画の失敗の理由ごとの HTTP の状態と文言。未準備は、操作の案内を文言に含める。
const planFailureStatus: Record<PlanFailureReason, { statusCode: number; message: string }> = {
  "no-candidate": { statusCode: 422, message: "候補の接続先がありません" },
  "plan-unavailable": { statusCode: 422, message: "この段は、契約中のプランでは使えないか、接続先を選べません" },
  "not-prepared": { statusCode: 422, message: "入口が準備されていません。入口の準備を先に行ってください" },
  "adjacent-same-location": { statusCode: 422, message: "隣り合う段が同じ接続先です" },
  "relogin-required": { statusCode: 422, message: "ログインが必要です" },
  "login-unknown": { statusCode: 422, message: "ログインの状態を確認できませんでした。1 分ほど待ってから、もう一度お試しください" },
  "candidate-fetch-failed": { statusCode: 422, message: "段の候補を取得できませんでした" },
};

function assertUniqueHopIds(spec: ChainSpec): void {
  if (new Set(spec.hops.map((hop) => hop.hopId)).size !== spec.hops.length) {
    throw new ChainRequestError(400, "invalid_input", "段の名前（hopId）が重複しています");
  }
}

/** 出口の段の計画（位置を指定）。接続先が無ければ自動接続。 */
export function exitPlanAt(position: number, providerId: string, locationId: string | undefined): HopPlan {
  return {
    position,
    deviceId: deviceIdFor({ provider: providerId, role: "exit" }),
    provider: providerId,
    hopId: "exit",
    selection: locationId === undefined ? "random" : "manual",
    onFailure: "blockAll",
    ...(locationId === undefined ? {} : { locationId }),
  };
}

function toHopStatus(hop: HopPlan, state: "connected" | "disconnected"): ChainHopStatus {
  return {
    position: hop.position,
    hopId: hop.hopId,
    deviceId: hop.deviceId,
    provider: hop.provider,
    selection: hop.selection,
    onFailure: hop.onFailure,
    ...(hop.locationId === undefined ? {} : { locationId: hop.locationId }),
    ...(hop.country === undefined ? {} : { country: hop.country }),
    ...(hop.locationId !== undefined || hop.name === undefined ? {} : { location: hop.name }),
    state,
  };
}

/** 経路の確立の失敗を、API の応答（HTTP の状態・理由・位置）へ写す。 */
export function routeError(result: { reason: RouteFailureReason; position: number }): ChainRequestError {
  const { statusCode, error, message } = routeFailureStatus[result.reason];
  return new ChainRequestError(statusCode, error, message, result.position);
}

/** 計画の失敗を、API の応答へ写す。 */
function planError(failure: PlanFailure): ChainRequestError {
  const { statusCode, message } = planFailureStatus[failure.reason];
  return new ChainRequestError(statusCode, failure.reason, message, failure.position);
}

/**
 * 保存された経路と監視の観測値を、API の状態（ChainStatus）へ写す。
 * 段の状態と通信の扱いは、監視（または経路の操作）が観測した値を優先し、無いときは保存の意図から決める（接続中は接続・open、多段の遮断は blocked、それ以外は Kill Switch に従い blocked か direct。段数 1 の遮断も Kill Switch に従う）。
 */
export function toChainStatus(route: RouteRecord, observation: ChainObservation, killSwitch: boolean): ChainStatus {
  const connected = route.intent === "connected";
  const reached = connected ? route.reached : undefined;
  const multiHopBlocked = (route.intent === "blocked" && route.multiHop === true) || (reached !== undefined && killSwitch);
  const intentTraffic = multiHopBlocked ? "blocked" : connected ? "open" : killSwitch ? "blocked" : "direct";
  const traffic = observation.traffic ?? intentTraffic;
  const hops = route.plan === undefined ? [] : [...route.plan.hops, route.plan.exit].map((hop) => toHopStatus(hop, hop.position > (reached ?? Number.POSITIVE_INFINITY) ? "disconnected" : observation.hops.get(hop.position) ?? (connected ? "connected" : "disconnected")));
  return {
    state: connected ? "connected" : "disconnected",
    traffic,
    hops,
    ...(reached === undefined ? {} : { reached }),
    ...(observation.egress === undefined ? {} : { egress: observation.egress }),
    ...(connected && route.exitOnly !== undefined ? { exitOnly: route.exitOnly } : {}),
    ...(connected || route.reconnect === undefined ? {} : { reconnect: route.reconnect }),
    ...(route.lastDrop === undefined ? {} : { lastDrop: route.lastDrop }),
    ...(observation.mtu === undefined ? {} : { mtu: observation.mtu }),
    ...(observation.progress === undefined ? {} : { progress: observation.progress }),
  };
}

export class ChainService {
  private readonly queue: OperationQueue;
  private readonly observation: ChainObservation;
  private readonly killSwitch: () => boolean;
  private readonly exitFallback: () => boolean;
  private readonly plan: PlanFunction;

  /** 既定は経路と切替の共通の順番待ち、観測は新しい入れ物、Kill Switch は全体の設定。計画は指定が無ければ常に拒否する（試験用の既定）。 */
  constructor(private readonly exit: ExitOperations, options: ChainServiceOptions = {}) {
    this.queue = options.queue ?? routeQueue;
    this.observation = options.observation ?? new ChainObservation();
    this.killSwitch = options.killSwitch ?? (() => getSettings().killSwitch);
    this.exitFallback = options.exitFallback ?? usesExitFallback;
    this.plan = options.plan ?? (async () => ({ ok: false, error: { reason: "plan-unavailable", position: 1 } }));
  }

  /**
   * 経路の接続を要求する。入口の無い指定は、出口 1 段の経路として接続する（接続中の多段の経路があれば全段をやり直す）。
   * 入口のある指定は、順番待ちの外で計画を作り（拒否は確立の前に返す）、順番待ちの中で確立する。
   */
  async connect(spec: ChainSpec): Promise<ChainStatus> {
    assertUniqueHopIds(spec);
    if (spec.exit.provider !== undefined && spec.exit.provider !== this.exit.providerId()) {
      throw new ChainRequestError(422, "unsupported_exit_provider", "選択中の提供元と違う出口は、まだ接続できません");
    }
    if (spec.hops.length === 0) {
      const body = { connect: true, ...(spec.exit.locationId === undefined ? {} : { locationId: spec.exit.locationId }) };
      const result = await this.queue.run(() => this.exit.establish(body, { keepHops: false }));
      if (!result.ok) throw routeError(result);
      return this.status();
    }
    // 計画の時点の提供元。計画は順番待ちの外で作るため、順番待ちに入るまでに提供元が切り替わりうる。
    const planProvider = this.exit.providerId();
    const planned = await this.planWithProgress(spec, []);
    if (!planned.ok) {
      if (await this.connectExitOnly(spec, planned.error, planProvider)) return this.status();
      throw planError(planned.error);
    }
    const result = await this.queue.run(() => {
      // 古い提供元の計画で接続しないよう、順番待ちの中で提供元を確かめ直す。
      if (this.exit.providerId() !== planProvider) {
        throw new ChainRequestError(409, "provider-changed", "提供元が切り替わったため、接続できません。もう一度お試しください");
      }
      return this.exit.establishRoute({ plan: planned.value, spec });
    });
    if (!result.ok) throw routeError(result);
    return this.status();
  }

  // 入口の段が使えず計画を作れないとき、設定に従って出口だけでつなぐ。つないだら真。
  // 接続中の経路があるとき（断って接続を保つ）、出口が原因のとき、指定の誤り（隣り合う段が同じ接続先）のときは行わない。
  private async connectExitOnly(spec: ChainSpec, failure: PlanFailure, provider: string): Promise<boolean> {
    if (!this.exitFallback() || failure.reason === "adjacent-same-location" || failure.position > spec.hops.length) return false;
    return this.queue.run(async () => {
      if (loadRoute().route.intent === "connected" || this.exit.providerId() !== provider) return false;
      return (await this.exit.establishExitOnly(exitPlanAt(1, provider, spec.exit.locationId), failure.position)) !== undefined;
    });
  }

  // 計画を作る。候補の取得に数秒かかるため、その間も「途中」と分かるようにする（別の操作の途中なら、その状況を残す）。
  private async planWithProgress(spec: ChainSpec, pinned: ReadonlyArray<HopPlan | undefined>): Promise<Result<ChainPlan, PlanFailure>> {
    const planning: RouteProgressHop[] = [];
    this.observation.progress ??= planning;
    try {
      return await this.plan(spec, pinned);
    } finally {
      if (this.observation.progress === planning) this.observation.progress = undefined;
    }
  }

  /** 途中の段までで稼働している経路の、残りの段をつなぐ。つながっている段は切らない。 */
  async retry(): Promise<ChainStatus> {
    const result = await this.queue.run(() => this.exit.retry());
    if (!result.ok) throw routeError(result);
    return this.status();
  }

  /** 経路の切断を要求する。経路が切断の意図なら何もせず切断を返す。それ以外（接続中・遮断中・つなぎ直しの待ち）は出口の切断を行う。 */
  async disconnect(): Promise<ChainStatus> {
    const { route } = loadRoute();
    if (route.intent === "disconnected" && route.reconnect === undefined) return this.status();
    try {
      await this.exitDisconnect();
    } catch (error) {
      // 段の CLI の出力（秘密を含みうる）は外へ出さず、固定の理由と 502 にする。
      if (error instanceof ChainRequestError) throw error;
      throw new ChainRequestError(502, "disconnect-failed", "経路を切断できませんでした");
    }
    return this.status();
  }

  /** 経路の状態を、保存された経路から返す。proxy には問い合わせない。 */
  async status(): Promise<ChainStatus> {
    return toChainStatus(loadRoute().route, this.observation, this.killSwitch());
  }

  /** 出口の接続状態を、順番待ちの後に出口の段コンテナで取得する。 */
  exitStatus(): Promise<ConnectionStatus> {
    return this.queue.run(() => this.exit.status());
  }

  /** 出口の接続（PUT。接続中の多段の入口を保つ）を、順番待ちの後に行う。 */
  exitConnect(body: ConnectionPutBody): Promise<ConnectionStatus> {
    return this.queue.run(() => this.exit.connect(body));
  }

  /** 起動時の引き継ぎを、順番待ちの中で行う（監視の開始より前に呼ぶ）。 */
  resume(): Promise<void> {
    return this.queue.run(() => this.exit.resume());
  }

  /** 出口の切断（経路全体の切断）を、順番待ちの後に行う。 */
  exitDisconnect(): Promise<ConnectionStatus> {
    return this.queue.run(() => this.exit.disconnect());
  }

  /**
   * 出口のログアウトを、順番待ちの中で行う。多段の経路が保存されていれば、先に遮断にして全段を待機に戻す（保存の計画は残す）。
   * その後にログアウト（CLI）を行う。ログアウトで切断と見なされて通信が開いたままになることを防ぐ。
   */
  exitLogout<T>(logout: () => Promise<T>): Promise<T> {
    return this.queue.run(async () => {
      await this.exit.blockForLogout();
      return logout();
    });
  }

  /**
   * 指定の提供元の経路を切断する（提供元の切替の中で使う）。順番待ちの中から呼ぶため、ここでは順番待ちに入れない。
   * 失敗は例外で投げ、呼び出し元は提供元の選択を変えない。
   */
  async disconnectOf(provider: Provider): Promise<void> {
    await this.exit.disconnect(provider);
  }

  /**
   * 入口 1 段の指定を置き換え、接続中なら変わった位置から出口まで張り直す。
   * ランダム・プロバイダ選択の段に接続先を指定した要求は hop-read-only で拒否する。他の段は既存の接続先を保つ。
   * 接続中でない経路への変更は、route-not-connected で拒否する。
   */
  async changeHop(position: number, change: ChainChange): Promise<ChainStatus> {
    if (change.selection !== "manual" && change.manualLocationId !== undefined) {
      throw new ChainRequestError(409, "hop-read-only", "ランダムまたはプロバイダ選択で決まる段には、接続先を指定できません", position);
    }
    if (change.selection === "manual" && change.manualLocationId === undefined) {
      throw new ChainRequestError(400, "invalid_input", "手動選択には接続先（manualLocationId）が必要です", position);
    }
    const before = loadRoute().route;
    if (before.intent !== "connected" || before.plan === undefined || before.spec === undefined || before.multiHop !== true) {
      throw new ChainRequestError(409, "route-not-connected", "経路が接続中でないため、段を変更できません", position);
    }
    if (position < 1 || position > before.plan.hops.length) {
      throw new ChainRequestError(404, "hop-not-found", "段が見つかりません", position);
    }
    const hopIndex = position - 1;
    const spec = before.spec;
    const nextSpec: ChainSpec = {
      ...spec,
      hops: spec.hops.map((hop, index) => {
        if (index !== hopIndex) return hop;
        const base = { hopId: hop.hopId, provider: change.provider, onFailure: change.onFailure };
        return change.selection === "manual" ? { ...base, selection: "manual" as const, manualLocationId: change.manualLocationId as string } : { ...base, selection: change.selection };
      }),
    };
    // 変える段だけ決め直し、他の段は既存の接続先を保つ（pinned）。
    return this.replan(before, nextSpec, before.plan.hops.map((hop, index) => (index === hopIndex ? undefined : hop)), position);
  }

  /**
   * 接続中の経路の、出口のすぐ手前に段を 1 つ加える。入口側の段の接続は保ち、加えた段と出口だけをつなぎ直す。
   * 出口だけの接続にも加えられる（多段の経路になる）。接続中でなければ、route-not-connected で拒否する。
   */
  async addHop(hop: HopSpec): Promise<ChainStatus> {
    const before = loadRoute().route;
    if (before.intent !== "connected" || before.plan === undefined || before.spec === undefined) {
      throw new ChainRequestError(409, "route-not-connected", "経路が接続中でないため、段を追加できません");
    }
    const nextSpec: ChainSpec = { ...before.spec, hops: [...before.spec.hops, hop] };
    assertUniqueHopIds(nextSpec);
    return this.replan(before, nextSpec, [...before.plan.hops, undefined], before.plan.hops.length + 1);
  }

  /**
   * 接続中の経路の段を並べ替える・外す。最初に変わる段より入口側の接続は保ち、そこから出口までをつなぎ直す。全ての段を外すと、出口だけの接続になる。
   * from は今の段の名前の並び、to は変えた後の並び（入口から出口の順。from に無い名前は使えない）。from が実際の並びと違えば（ほかの操作で変わっている）、route-changed で拒否する。
   */
  async arrangeHops(from: readonly string[], to: readonly string[]): Promise<ChainStatus> {
    const before = loadRoute().route;
    if (before.intent !== "connected" || before.plan === undefined || before.spec === undefined) {
      throw new ChainRequestError(409, "route-not-connected", "経路が接続中でないため、段を変更できません");
    }
    const { plan, spec } = before;
    if (JSON.stringify(plan.hops.map((hop) => hop.hopId)) !== JSON.stringify(from)) {
      throw new ChainRequestError(409, "route-changed", "経路が変わったため、段を変更できません。もう一度お試しください");
    }
    const order = to.map((hopId) => from.indexOf(hopId));
    if (order.includes(-1) || new Set(order).size !== order.length) {
      throw new ChainRequestError(400, "invalid_input", "段の並びの指定が正しくありません");
    }
    const hops = order.map((index, position) => ({ ...plan.hops[index], position: position + 1 }));
    // 隣り合う段（出口を含む）が同じ接続先になる並びは、つなげないため先に断る。
    const stages = [...hops, plan.exit];
    const same = hops.findIndex((hop, index) => hop.locationId !== undefined && hop.provider === stages[index + 1].provider && hop.locationId === stages[index + 1].locationId);
    if (same >= 0) throw planError({ reason: "adjacent-same-location", position: same + 1 });
    return this.applyHops(before, { ...spec, hops: order.map((index) => spec.hops[index]) }, hops, 1);
  }

  /**
   * 接続中の経路（before）を、新しい指定へ張り直す。pinned の段は既存の接続先を保ち、最初に違う段から出口までをつなぎ直す。
   * 計画は順番待ちの外で作り、その間に経路が変わっていたら route-changed で拒否する。position は、その拒否に付ける段の位置。
   */
  private async replan(before: RouteRecord, nextSpec: ChainSpec, pinned: ReadonlyArray<HopPlan | undefined>, position: number): Promise<ChainStatus> {
    const planned = await this.planWithProgress(nextSpec, pinned);
    if (!planned.ok) throw planError(planned.error);
    return this.applyHops(before, nextSpec, planned.value.hops, position);
  }

  // 接続中の経路（before）の入口の段を hops に替え、最初に違う段から出口までをつなぎ直す。
  private async applyHops(before: RouteRecord, nextSpec: ChainSpec, hops: HopPlan[], position: number): Promise<ChainStatus> {
    const beforeJson = JSON.stringify(before);
    const result = await this.queue.run(async () => {
      const current = loadRoute().route;
      // 計画を作った後に経路が変わっていたら（別の操作や段の切断）、古い計画で張り直さない。
      if (JSON.stringify(current) !== beforeJson || current.plan === undefined) {
        throw new ChainRequestError(409, "route-changed", "経路が変わったため、段を変更できません。もう一度お試しください", position);
      }
      // 出口の計画（保存の国・接続先名）は保つ。変えるのは入口の段と、出口の位置だけ。
      const nextPlan: ChainPlan = { hops, exit: { ...current.plan.exit, position: hops.length + 1 } };
      const from = rerouteStart(current.plan, nextPlan);
      if (from === undefined) {
        // 接続先は変わらない（選び方だけの変更）。張り直しは要らないため、指定と計画だけを保存する。
        saveRoute({ ...current, spec: nextSpec, plan: nextPlan });
        return undefined;
      }
      return this.exit.reroute({ plan: nextPlan, spec: nextSpec, from });
    });
    if (result !== undefined && !result.ok) throw routeError(result);
    return this.status();
  }
}
