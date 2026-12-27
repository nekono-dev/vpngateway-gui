// 責務: 今の接続系の操作（状態・接続・切断）と、入口のある経路の確立・張り直しを、段の番号（段コンテナ）に対して行う。段ごとの提供元で CLI を呼び分ける。接続は段数 1 の経路（従来どおりの接続処理）または入口のある計画（RouteController）、切断は保存済みの全段（保存が無ければ出口 1 段）。切断の検知は段の位置を受けて、遮断か段を外して継続かを処理し、経路を保存する。失敗は今と同じ種類のエラーへ写す。

import { randomUUID } from "node:crypto";
import { applyConnectionChange } from "../connection-state/apply-connection.js";
import { reconcileLocation } from "../connection-state/connection-state-store.js";
import { CommandExecutionError, OperationRestrictedError, OperationUnsupportedError, ProxyUnavailableError } from "../errors.js";
import { pickFailureOutput } from "../lib/failure-output.js";
import { findProvider, type Provider } from "../providers/provider-registry.js";
import { isCommandSuccess } from "../profile/command-success.js";
import { PlaceholderValidationError, resolveArgv } from "../profile/placeholder-resolver.js";
import { parseConnectionOutput } from "../profile/response-parser.js";
import { executeVendorCommand, type ChainApplyInput, type ChainApplyOutcome } from "../proxy-client/proxy-client.js";
import type { ConnectionPutBody, ConnectionStatus } from "../schemas/connection.js";
import type { ChainPlan, HopPlan } from "./chain-planner.js";
import type { ChainSpec } from "./chain-spec.js";
import { deviceIdFor, macFor } from "./device-service.js";
import { appendAuditLog } from "../audit-log/audit-log-store.js";
import { appendExitOnlyAudit, appendReconnectAudit, appendRouteAudit, appendStageDropAudit } from "./route-audit.js";
import { ChainRequestError, exitPlanAt, routeError, type ExitEstablishResult } from "./chain-service.js";
import { ChainObservation, liveStages, planPositions, sendRouteContent } from "./connection-monitor.js";
import { getSettings, usesExitFallback } from "../settings/settings-store.js";
import { loadRoute, saveRoute, singleExitRoute, type RouteRecord } from "./route-store.js";
import { NotAttemptedError, RouteController, type RouteChainRequest, type RouteChainOutcome, type RouteFailureReason, type RoutePorts, type RouteProgressHop, type RouteResult, type RouteStage, type RouteStageCheck } from "./route-controller.js";
import type { SlotRequest } from "./slot-request.js";

// 切れた出口だけの経路をつなぎ直すまでの待ち時間（1 回目は切れた直後）。使い切ったらやめる。
const RECONNECT_DELAYS_MS = [0, 30_000, 60_000, 120_000, 300_000];
// 起動時に段の状態を確かめる回数の上限と間隔（合わせて 30 秒ほど）。
const RESUME_QUERY_ATTEMPTS = 10;
const RESUME_QUERY_INTERVAL_MS = 3_000;

// 段コンテナに対する外の口。試験では偽の常駐処理と偽の proxy を入れる。
export interface ExitRouteDeps {
  slot: Pick<SlotRequest, "place">;
  applyChain: (input: ChainApplyInput) => Promise<ChainApplyOutcome>;
  checkStage: (provider: Provider, stage: RouteStage) => Promise<RouteStageCheck>;
  // 段の接続を確かめる（起動時の引き継ぎと、出口の切断に気づいたときに使う）。確かめられなければ例外。
  queryStage: (stage: RouteStage) => Promise<"connected" | "disconnected">;
  // 起動時に段の状態を確かめ直す間隔（試験用。省略時は 3 秒）。
  resumeIntervalMs?: number;
  activeProvider: () => Provider;
  // 観測の入れ物（通信の扱いと段の状態）。既定は新しい入れ物。本番は監視と共有する。
  observation?: ChainObservation;
  // 全体の Kill Switch の設定。既定は設定の保存を読む。
  killSwitch?: () => boolean;
  // 多段でつながらないとき、出口だけでつなぐか。既定は設定の保存を読む。
  exitFallback?: () => boolean;
  // 登録済みの入口の段（確立・張り直しの前に、新しい経路に無いものを待機に戻すため）。省略時は無し。
  registeredHops?: () => Promise<RouteStage[]>;
}

/**
 * 1 回の操作の中で使う、RouteController の口。段ごとの提供元で CLI を呼び分ける。
 * persist が真（段数 1 の経路）は、接続処理が接続状態を保存する。偽（多段の経路）は保存せず、経路サービスが経路の保存を書く。
 * 接続と切断の結果（最後の状態と、出口の状態）と、最初の失敗を覚える。
 */
class ExitPorts implements RoutePorts {
  status: ConnectionStatus | undefined;
  // 出口の段の接続の結果（経路の保存の出口の接続先の名前と国に使う）。
  exitStatus: ConnectionStatus | undefined;
  // 自動接続の段の、つながった接続先（段の番号ごと）。
  readonly autoPlaces = new Map<string, Pick<HopPlan, "name" | "country">>();
  failed = false;
  error: unknown;
  // 経路の適用（proxy）が失敗したか。後始末で通信を止められたかの確認に使う。
  chainFailed = false;

  constructor(private readonly deps: ExitRouteDeps, readonly persist: boolean) {}

  // 段の提供元。出口の提供元（今の選択）と違えば、番号つきの提供元を引く。引けなければ命令の前の失敗。
  private providerOf(stage: RouteStage): Provider {
    const active = this.deps.activeProvider();
    if (stage.provider === active.id) return active;
    const found = findProvider(stage.provider);
    if (found === undefined) throw new NotAttemptedError("unknown provider");
    return found;
  }

  async place(stage: RouteStage, placement: { position: number; length: number } | undefined, options: { restart: boolean }) {
    return this.deps.slot.place({
      requestId: randomUUID(),
      deviceId: stage.deviceId,
      provider: stage.provider,
      role: stage.hopId === "exit" ? "exit" : "hop",
      mac: macFor(stage.deviceId),
      ...(placement === undefined ? {} : { placement }),
      restart: options.restart,
    });
  }

  allowPartial(): boolean {
    return !(this.deps.killSwitch?.() ?? true);
  }

  progress(hops: RouteProgressHop[] | undefined): void {
    if (this.deps.observation) this.deps.observation.progress = hops;
  }

  registeredHops(): Promise<RouteStage[]> {
    return this.deps.registeredHops ? this.deps.registeredHops() : Promise.resolve([]);
  }

  checkStage(stage: RouteStage): Promise<RouteStageCheck> {
    return this.deps.checkStage(this.providerOf(stage), stage);
  }

  async applyChain(request: RouteChainRequest): Promise<RouteChainOutcome> {
    try {
      const outcome = await this.deps.applyChain(request);
      this.deps.observation?.applied(request, outcome, !this.allowPartial());
      if (!outcome.ok) {
        this.chainFailed = true;
        // 失敗の理由は proxy の応答にだけある。監査ログに残し、後から原因を追えるようにする（通信の扱いと段数も残す）
        appendAuditLog({
          action: "route-chain-apply-failed",
          input: { reason: outcome.reason ?? "unknown", blocked: outcome.blocked, traffic: request.traffic, length: request.length },
          error: "failed",
        });
      }
      return outcome;
    } catch (error) {
      this.chainFailed = true;
      throw error;
    }
  }

  async connect(stage: RouteStage): Promise<void> {
    const provider = this.providerOf(stage);
    try {
      const status = await applyConnectionChange(provider, { connect: true, ...(stage.locationId === undefined ? {} : { locationId: stage.locationId }) }, stage.deviceId, { persist: this.persist });
      if (status.status !== "connected") throw new CommandExecutionError("connect command did not connect", -1, "");
      this.status = status;
      if (stage.hopId === "exit") this.exitStatus = status;
      else if (stage.locationId === undefined) this.autoPlaces.set(stage.deviceId, { name: status.location, country: status.country });
    } catch (error) {
      this.remember(error);
      // 接続先の検査など、命令を実行する前の失敗は、この段を切断の対象にしない（今と同じく CLI を呼ばない）。
      const beforeCommand = error instanceof PlaceholderValidationError || error instanceof OperationUnsupportedError;
      throw beforeCommand ? new NotAttemptedError("the connect target was rejected before the command") : error;
    }
  }

  async disconnect(stage: RouteStage): Promise<void> {
    const provider = this.providerOf(stage);
    try {
      this.status = await applyConnectionChange(provider, { connect: false }, stage.deviceId, { persist: this.persist });
    } catch (error) {
      this.remember(error);
      throw error;
    }
  }

  audit(entry: Parameters<RoutePorts["audit"]>[0]): void {
    appendRouteAudit(entry);
  }

  // 最初の失敗だけを覚える（後始末の失敗で上書きしない）。
  private remember(error: unknown): void {
    if (this.failed) return;
    this.failed = true;
    this.error = error;
  }
}

// 失敗の理由を、今の接続系と同じ種類のエラーへ写す（理由は固定語で、ベンダーの出力は含めない）。
function toError(reason: RouteFailureReason): Error {
  if (reason === "plan-unavailable") return new OperationRestrictedError("the plan does not allow this location", -1, "");
  if (reason === "relogin-required") return new CommandExecutionError("not logged in", -1, "");
  if (reason === "connect-failed") return new CommandExecutionError("connect command failed", -1, "");
  return new ProxyUnavailableError(`route ${reason}`);
}

// 出口 1 段（段数 1）の計画。
function exitPlan(providerId: string, locationId: string | undefined): ChainPlan {
  return { hops: [], exit: exitPlanAt(1, providerId, locationId) };
}

// 自動接続の段に、つながった接続先の名前と国を入れる（つなぎ直していない段は、前の値のまま）。
function withAutoPlaces(plan: ChainPlan, ports: ExitPorts): ChainPlan {
  return { ...plan, hops: plan.hops.map((hop) => ({ ...hop, ...ports.autoPlaces.get(hop.deviceId) })) };
}

// 多段の経路の保存を作る（接続中・遮断）。出口の接続先の名前と国は、出口の接続の結果から引き継ぐ。
function multiRecord(intent: "connected" | "blocked", plan: ChainPlan, spec: ChainSpec, exitStatus: ConnectionStatus | undefined, reached?: number): RouteRecord {
  const exit: HopPlan = {
    ...plan.exit,
    ...(exitStatus?.location === undefined ? {} : { name: exitStatus.location }),
    ...(exitStatus?.country === undefined ? {} : { country: exitStatus.country }),
  };
  return { version: 1, intent, multiHop: true, stageCount: plan.hops.length + 1, ...(reached === undefined ? {} : { reached }), spec, plan: { hops: [...plan.hops], exit } };
}

// 多段の経路が保存されていて、接続中か遮断中か（切断でない）。
function hasMultiRoute(route: RouteRecord): route is RouteRecord & { plan: NonNullable<RouteRecord["plan"]>; spec: NonNullable<RouteRecord["spec"]> } {
  return route.multiHop === true && route.plan !== undefined && route.spec !== undefined && route.intent !== "disconnected";
}

// 途中の段までで稼働しているときの接続の状態（通信を出している段の国と接続先名）。出口はつながっていないため、出口の接続先は返さない。
function partialStatus(route: RouteRecord): ConnectionStatus | undefined {
  if (route.intent !== "connected" || route.reached === undefined) return undefined;
  const hop = route.plan?.hops[route.reached - 1];
  return { status: "connected", ...(hop?.country === undefined ? {} : { country: hop.country }), ...(hop?.name === undefined ? {} : { location: hop.name }) };
}

// 多段の経路の出口の状態。接続中なら、計画の出口の国と接続先名（保存のもの）を返す。切断は CLI の結果のまま。
function multiExitStatus(parsed: ConnectionStatus, route: RouteRecord): ConnectionStatus {
  if (parsed.status !== "connected" || route.plan === undefined) return { status: parsed.status };
  const exit = route.plan.exit;
  return {
    status: "connected",
    ...(exit.country === undefined ? {} : { country: exit.country }),
    ...(exit.name === undefined ? {} : { location: exit.name }),
    ...(exit.locationId === undefined ? {} : { locationId: exit.locationId }),
  };
}

// 切断の対象の段。保存済みの経路（同じ提供元の出口を含む計画）があれば全段、無ければ（保存が無い・読めない・別の提供元）出口 1 段。
function disconnectStages(provider: Provider): RouteStage[] {
  const exitStage: RouteStage = { position: 1, deviceId: deviceIdFor({ provider: provider.id, role: "exit" }), provider: provider.id, hopId: "exit" };
  const { route } = loadRoute();
  if (route.plan === undefined || route.plan.exit.provider !== provider.id) return [exitStage];
  const toStage = (hop: HopPlan): RouteStage => ({ position: hop.position, deviceId: hop.deviceId, provider: hop.provider, hopId: hop.hopId });
  return [...route.plan.hops.map(toStage), toStage(route.plan.exit)];
}

// 出口だけの接続の保存。接続先の名前と国は、つながった結果のものにする。
function connectedExit({ provider, deviceId, locationId }: HopPlan, status: ConnectionStatus | undefined): RouteRecord {
  return singleExitRoute("connected", {
    provider, deviceId,
    ...(locationId === undefined ? {} : { locationId }),
    ...(status?.location === undefined ? {} : { name: status.location }),
    ...(status?.country === undefined ? {} : { country: status.country }),
  });
}

// つなぎ直しに失敗した後の保存。回数を使い切ったか、ログインが切れていれば、次に試す時刻を付けない。
function afterFailedReconnect(route: RouteRecord, tried: { at: string; attempts: number }, reason: RouteFailureReason): RouteRecord {
  const delay = reason === "relogin-required" ? undefined : RECONNECT_DELAYS_MS[tried.attempts];
  return { ...route, intent: "disconnected", reconnect: { ...tried, ...(delay === undefined ? {} : { nextAt: new Date(Date.now() + delay).toISOString() }) } };
}

// 通信が遮断のまま残ったことを、出口 1 段の経路の意図（遮断）として保存する。接続先の指定は残す。
function saveBlocked(providerId: string, locationId: string | undefined): void {
  saveRoute(singleExitRoute("blocked", { provider: providerId, deviceId: deviceIdFor({ provider: providerId, role: "exit" }), ...(locationId === undefined ? {} : { locationId }) }));
}

/** 今の接続系の操作と、入口のある経路の確立・張り直し・切断を、段コンテナに対して行う。 */
export class ExitRoute {
  private readonly observation: ChainObservation;
  private readonly killSwitch: () => boolean;

  private readonly deps: ExitRouteDeps;

  constructor(deps: ExitRouteDeps) {
    this.observation = deps.observation ?? new ChainObservation();
    this.killSwitch = deps.killSwitch ?? (() => getSettings().killSwitch);
    this.deps = { ...deps, observation: this.observation, killSwitch: this.killSwitch };
  }

  // 保存の意図と Kill Switch の設定から決まる内容を proxy に送り、観測を更新する。送れなくても例外にしない（監視が次の判定で送り直す）。
  private async settle(): Promise<void> {
    const { route } = loadRoute();
    await sendRouteContent(route, this.killSwitch(), (request) => this.deps.applyChain(request), this.observation);
    if (route.intent !== "connected") this.observation.hops.clear();
  }

  /** 選択中の提供元の番号（ID）。 */
  providerId(): string {
    return this.deps.activeProvider().id;
  }

  /** 出口の段コンテナで接続状態を取得する。形式は今と同じ。 */
  async status(): Promise<ConnectionStatus> {
    // 途中の段までの稼働では、出口はつながっていない。出口の切断とは扱わず、通信を出している段の状態を返す（切断は監視が見つける）。
    const partial = partialStatus(loadRoute().route);
    if (partial !== undefined) return partial;
    const provider = this.deps.activeProvider();
    const { profile } = provider;
    const deviceId = deviceIdFor({ provider: provider.id, role: "exit" });
    const result = await executeVendorCommand(provider.id, {
      vendor: profile.vendor,
      binary: profile.binary,
      resolvedArgv: resolveArgv(profile, "status", {}),
      timeoutMs: profile.actions.status.timeoutMs,
    }, deviceId);
    // 未ログイン時のstatusが非ゼロで終了するCLI向けに、successPatternが定義されていれば非ゼロexitでも成功とみなす（今と同じ判定）。
    if (!isCommandSuccess(profile.actions.status, result)) {
      throw new CommandExecutionError("status command failed", result.exitCode ?? -1, pickFailureOutput(result.stderr, result.stdout));
    }
    const parsed = parseConnectionOutput(profile.outputFormat, result.stdout, profile.output);
    // 多段の経路が保存されているときは、単段向けの照合（不一致で保存を消す）を使わない。計画の出口の国と接続先名を返す。
    const { route } = loadRoute();
    const observed = hasMultiRoute(route) ? multiExitStatus(parsed, route) : reconcileLocation(provider.id, parsed, deviceId);
    // 状態の取得が先に切断を見つけた場合も、監視と同じ切断の処理を行う（順番待ちの中で呼ばれる）。
    if (observed.status === "disconnected") await this.handleDisconnected(await this.lostWithExit());
    return observed;
  }

  // 出口の切断に気づいたときの、切れた段の位置。手前の段が切れて出口が巻き込まれた場合があるため、手前の段も確かめる（確かめられない段は含めない）。経路が無ければ 1。
  private async lostWithExit(): Promise<number[]> {
    const { route } = loadRoute();
    const exit = route.plan?.exit.position ?? 1;
    const before = liveStages(route).filter((stage) => stage.position < exit);
    const states = await Promise.all(before.map((stage) => this.deps.queryStage(stage).catch(() => "unknown" as const)));
    return [...before.filter((_, index) => states[index] === "disconnected").map((stage) => stage.position), exit];
  }

  /**
   * 切断を検知したときの処理（監視と状態の取得が、順番待ちの中で同じものを使う）。positions は切れた段の位置（入口から 1 始まり）。
   * 接続中の経路だけ行う。遮断（出口・遮断指定の入口）か、段を外して継続（入口）かを RouteController.handleDrop が決め、その結果を保存して通信の内容を送る。
   * 段数 1 の経路は、切断の意図にして（通信は Kill Switch に従う）、すぐにつなぎ直す。
   */
  async handleDisconnected(positions: number[]): Promise<void> {
    const { route } = loadRoute();
    if (route.intent !== "connected" || route.plan === undefined) return;
    // 状態の変化を先に残す（この後の遮断・張り直しの記録より前に並ぶように）。
    for (const stage of liveStages(route)) if (positions.includes(stage.position)) appendStageDropAudit(stage.position, stage.deviceId);
    // 多段の経路は経路の保存を、ここで書く（接続処理の保存を止める）。段数 1 の経路は、今と同じく接続処理の保存に任せる。
    const ports = new ExitPorts(this.deps, route.multiHop !== true);
    const at = new Date().toISOString();
    const dropped = await new RouteController(ports).handleDrop(route, positions, at);
    const next = route.multiHop === true ? dropped : { ...dropped, reconnect: { at, attempts: 0, nextAt: at } };
    saveRoute(next.plan === undefined ? next : { ...next, plan: withAutoPlaces(next.plan, ports) });
    await this.settle();
    // 切断の意図になったときは、古い計画の全段を切断として観測に残す（settle は切断の意図の観測を消すため、送った後に書く）。
    if (next.intent !== "connected") {
      for (const position of planPositions(route)) this.observation.hops.set(position, "disconnected");
    } else {
      // 段を外して継続したときは位置が繰り上がるため、旧い位置の観測を消す（保存の意図から正しい状態を返す）。
      this.observation.hops.clear();
    }
    if (route.multiHop !== true) await this.reconnect();
    else if (next.intent === "blocked") await this.fallbackToExit(next.plan ?? route.plan, Math.min(...positions));
  }

  /**
   * 切れた出口だけの経路を、同じ接続先へ 1 回つなぎ直す。失敗したら次に試す時刻を保存する（監視が、その時刻に再び呼ぶ）。
   * 回数を使い切ったとき、ログインが切れているときは、次の時刻を付けずにやめる。途中と待ちの間の通信は Kill Switch に従う。
   */
  async reconnect(): Promise<void> {
    const { route } = loadRoute();
    if (route.intent === "connected" || route.plan === undefined || route.reconnect?.nextAt === undefined) return;
    // 提供元が切り替わっていたら、前の提供元へはつなぎ直さない。
    if (route.plan.exit.provider !== this.deps.activeProvider().id) {
      saveRoute({ version: 1, intent: "disconnected" });
      return;
    }
    const ports = new ExitPorts(this.deps, false);
    const result = await new RouteController(ports).establish(route.plan);
    const attempts = route.reconnect.attempts + 1;
    appendReconnectAudit(attempts, result.ok);
    if (result.ok) {
      this.observation.hops.clear();
      saveRoute({ ...connectedExit(route.plan.exit, ports.exitStatus), ...(route.exitOnly === undefined ? {} : { exitOnly: route.exitOnly }) });
      return;
    }
    saveRoute(afterFailedReconnect(route, { at: route.reconnect.at, attempts }, result.failure.reason));
    await this.settle();
  }

  // 多段の経路がつながらず遮断したとき、設定に従って出口だけでつなぐ。出口だけの経路には何もしない。
  private async fallbackToExit(plan: ChainPlan, position: number): Promise<ConnectionStatus | undefined> {
    if (plan.hops.length === 0 || !(this.deps.exitFallback ?? usesExitFallback)()) return undefined;
    return this.establishExitOnly(plan.exit, position);
  }

  /** 多段の代わりに、出口だけを確立する。確立の途中も失敗の後も、通信は遮断のままにする（失敗したら、保存は呼び出し前の内容のまま）。 */
  async establishExitOnly(exit: HopPlan, position: number): Promise<ConnectionStatus | undefined> {
    const ports = new ExitPorts(this.deps, false);
    const result = await new RouteController(ports).establish({ hops: [], exit: { ...exit, position: 1 } }, true);
    if (!result.ok) {
      await this.settle();
      return undefined;
    }
    const status = ports.exitStatus;
    this.observation.hops.clear();
    saveRoute({ ...connectedExit(exit, status), exitOnly: { position } });
    appendExitOnlyAudit(position);
    return status ?? { status: "connected" };
  }

  /**
   * 起動時の引き継ぎ。保存の意図に従う。
   * 接続中: 段を今と同じ位置で配置し直し（変わっていなければ何も起きず、イメージが新しい段と無くなった段だけが作り直される）、段の接続を確かめ、未接続の段があれば保存の計画の接続先で張り直す。全段が接続中（または確かめられない）なら接続の命令は出さず、内容を送って監視に任せる。
   * 張り直しに失敗したら、意図を遮断にする（Kill Switch が切なら切断にして、通信を止めない）。出口だけの経路は、時間をおいてつなぎ直す。
   * 遮断・切断: 接続せず、保存の内容を送る。
   */
  async resume(): Promise<void> {
    const { route } = loadRoute();
    if (route.intent !== "connected" || route.plan === undefined) {
      await this.settle();
      return;
    }
    const stages = liveStages(route);
    await this.refreshStages(route, stages);
    const states = await this.settledStates(stages);
    if (!states.includes("disconnected")) {
      // 接続のまま（確かめられない段は監視の判定に任せる）。接続の命令は出さない。
      for (const [index, state] of states.entries()) {
        if (state === "connected") this.observation.hops.set(stages[index].position, "connected");
      }
      await this.settle();
      return;
    }
    const ports = new ExitPorts(this.deps, route.multiHop !== true);
    const result = await new RouteController(ports).establish(route.plan, route.multiHop === true);
    if (result.ok) saveRoute({ ...route, plan: withAutoPlaces(route.plan, ports), reached: result.partial?.reached });
    else if (route.multiHop !== true) saveRoute(afterFailedReconnect(route, { at: new Date().toISOString(), attempts: 1 }, result.failure.reason));
    // 張り直せなかった。状態は切断、意図は遮断（計画は残す）。
    else saveRoute(this.releases(result, route.multiHop === true) ? { version: 1, intent: "disconnected" } : { ...route, intent: "blocked" });
    await this.settle();
    if (!result.ok) await this.fallbackToExit(route.plan, result.failure.position);
  }

  // 接続中の段を、今と同じ位置で配置し直す。常駐処理に頼めなければ、残りの段は頼まずに今のまま続ける（時間切れを段の数だけ待たないため）。
  private async refreshStages(route: RouteRecord, stages: RouteStage[]): Promise<void> {
    const ports = new ExitPorts(this.deps, false);
    const length = planPositions(route).length;
    for (const stage of stages) {
      const result = await ports.place(stage, { position: stage.position, length }, { restart: false }).catch(() => undefined);
      if (result?.status !== "done") return;
    }
  }

  // 段の接続を確かめる。作り直した直後の段や起動中の proxy は確かめられないため、全段が分かるまで上限つきで待つ。
  private async settledStates(stages: RouteStage[]): Promise<Array<"connected" | "disconnected" | "unknown">> {
    for (let attempt = 1; ; attempt += 1) {
      const states = await Promise.all(stages.map((stage) => this.deps.queryStage(stage).catch(() => "unknown" as const)));
      if (attempt >= RESUME_QUERY_ATTEMPTS || !states.includes("unknown")) return states;
      await new Promise((resolve) => setTimeout(resolve, this.deps.resumeIntervalMs ?? RESUME_QUERY_INTERVAL_MS));
    }
  }

  /** 出口の 1 段の接続（PUT）。失敗は今と同じ種類のエラーで投げる。接続中の多段の入口は保つ。 */
  async connect(body: ConnectionPutBody): Promise<ConnectionStatus> {
    // 接続先の指定が要る提供元で指定が無い要求は、経路に触る前に拒否する（確立は先に遮断・切断を送るため、後から拒否すると接続中の経路を落とす）
    if (body.locationId === undefined && this.deps.activeProvider().profile.actions.connectAuto === undefined) {
      throw new PlaceholderValidationError("locationId is required when connect=true");
    }
    // 多段の経路の出口の張り直しは、CLI の出力（秘密を含みうる）を応答に出さず、固定の理由と位置で返す。
    const multi = hasMultiRoute(loadRoute().route);
    const result = await this.establish(body);
    if (result.ok) return result.status;
    if (multi) throw routeError(result);
    throw result.error;
  }

  /**
   * 出口の接続を確立し、結果を理由と位置つきで返す（例外は投げない）。
   * 多段の経路（入口のある保存の経路）があるとき: keepHops が真なら入口を保って出口だけを張り直す（今の画面からの接続）。偽なら段数 1 の経路として全段をやり直す（段数 1 の要求）。
   * 段数 1 の経路だけのときは、従来どおり出口 1 段を接続する。
   * 失敗のあとは、保存の意図に従う内容を送り直す（遮断が残ったときと、以前が遮断だったときは遮断、それ以外は切断）。
   */
  async establish(body: ConnectionPutBody, options: { keepHops: boolean } = { keepHops: true }): Promise<ExitEstablishResult> {
    const provider = this.deps.activeProvider();
    const { route: prev } = loadRoute();
    if (hasMultiRoute(prev)) {
      const exit = exitPlanAt(prev.plan.hops.length + 1, provider.id, body.locationId);
      const plan: ChainPlan = { hops: prev.plan.hops, exit };
      if (options.keepHops) {
        const spec: ChainSpec = { ...prev.spec, exit: { provider: provider.id, ...(body.locationId === undefined ? {} : { locationId: body.locationId }) } };
        return this.rerouteFrom(prev, plan, spec, prev.intent === "connected" ? exit.position : 1, true, body);
      }
      // 段数 1 の要求は、入口を外して出口だけの経路として全段をやり直す（多段の保存の段が残らないよう、計画は出口 1 段）。
      const single: ChainPlan = { hops: [], exit: exitPlanAt(1, provider.id, body.locationId) };
      return this.rerouteFrom(prev, single, { exit: { provider: provider.id, ...(body.locationId === undefined ? {} : { locationId: body.locationId }) }, hops: [] }, 1, false, body);
    }
    const ports = new ExitPorts(this.deps, true);
    const result = await new RouteController(ports).establish(exitPlan(provider.id, body.locationId));
    return this.finish(result, ports, { plan: exitPlan(provider.id, body.locationId), spec: undefined, multiHop: false, provider, body, prev });
  }

  /**
   * 入口のある経路（計画）を確立する（POST）。接続中・遮断中の経路があれば全段を張り直し（位置 1 から）、無ければ外側から確立する。
   */
  async establishRoute(input: { plan: ChainPlan; spec: ChainSpec }): Promise<ExitEstablishResult> {
    const provider = this.deps.activeProvider();
    const { route: prev } = loadRoute();
    const ports = new ExitPorts(this.deps, false);
    const hasPrevious = prev.plan !== undefined && prev.intent !== "disconnected";
    const result = hasPrevious
      ? await new RouteController(ports).reroute(input.plan, 1, { previous: prev.plan as ChainPlan, previouslyConnected: prev.intent === "connected", previousReached: prev.reached, multiHop: { previous: prev.multiHop === true, next: true } })
      : await new RouteController(ports).establish(input.plan, true);
    return this.finish(result, ports, { plan: input.plan, spec: input.spec, multiHop: true, provider, body: { connect: true }, prev });
  }

  /** 接続中の経路を、位置 from から出口まで張り直す（入口 1 段の変更）。接続中でなければ、全段をやり直す。 */
  async reroute(input: { plan: ChainPlan; spec: ChainSpec; from: number }): Promise<ExitEstablishResult> {
    const provider = this.deps.activeProvider();
    const { route: prev } = loadRoute();
    // 入口の段が無くなったら、出口だけの接続として保存する（出口の接続先を引き継ぐ）。
    const { locationId } = input.plan.exit;
    return this.rerouteFrom(prev, input.plan, input.spec, input.from, input.plan.hops.length > 0, { connect: true, ...(locationId === undefined ? {} : { locationId }) }, provider);
  }

  /** 途中の段までで稼働している経路の、残りの段をつなぐ。つながっている段は切らない。 */
  async retry(): Promise<ExitEstablishResult> {
    const { route } = loadRoute();
    if (!hasMultiRoute(route) || route.reached === undefined) throw new ChainRequestError(409, "route-changed", "つなぐ段が残っていません");
    return this.rerouteFrom(route, route.plan, route.spec, route.reached + 1, true, { connect: true });
  }

  // 保存の経路（前）から、新しい計画へ位置 from から張り直す共通の処理。前の計画が無いときは、新しい計画を全段で確立する。
  private async rerouteFrom(prev: RouteRecord, plan: ChainPlan, spec: ChainSpec, from: number, multiHop: boolean, body: ConnectionPutBody, providerOverride?: Provider): Promise<ExitEstablishResult> {
    const provider = providerOverride ?? this.deps.activeProvider();
    const ports = new ExitPorts(this.deps, false);
    const previous = prev.plan as ChainPlan | undefined;
    const result = previous === undefined
      ? await new RouteController(ports).establish(plan)
      : await new RouteController(ports).reroute(plan, Math.min(from, (prev.reached ?? from) + 1), { previous, previouslyConnected: prev.intent === "connected", previousReached: prev.reached, multiHop: { previous: prev.multiHop === true, next: multiHop } });
    return this.finish(result, ports, { plan, spec, multiHop, provider, body, prev });
  }

  // 多段の経路がつながらなかったとき、通信を止めずに切断へ戻すか（Kill Switch が切で、遮断が残っていないとき）。
  private releases(result: { blocked: boolean }, multiHop: boolean): boolean {
    return multiHop && !this.killSwitch() && !result.blocked;
  }

  // 確立・張り直しの結果を保存し、観測を更新する（成功・失敗の共通の後始末）。
  // 失敗のとき、以前が遮断（または多段の経路が保存されている）なら遮断を保つ。多段の経路の保存は、単段の記録で上書きしない。
  private async finish(
    result: RouteResult,
    ports: ExitPorts,
    outcome: { plan: ChainPlan; spec: ChainSpec | undefined; multiHop: boolean; provider: Provider; body: ConnectionPutBody; prev: RouteRecord },
  ): Promise<ExitEstablishResult> {
    const wasBlocked = outcome.prev.intent === "blocked";
    const prevMulti = hasMultiRoute(outcome.prev);
    if (result.ok) {
      this.observation.hops.clear();
      if (outcome.multiHop && outcome.spec !== undefined) {
        saveRoute(multiRecord("connected", withAutoPlaces(outcome.plan, ports), outcome.spec, ports.exitStatus, result.partial?.reached));
      } else if (!ports.persist) {
        // 段数 1 の経路を、多段の経路の保存の後に作り直したとき（接続処理は保存しないため、ここで保存する）。
        saveRoute(singleExitRoute("connected", { provider: outcome.provider.id, deviceId: outcome.plan.exit.deviceId, ...(outcome.body.locationId === undefined ? {} : { locationId: outcome.body.locationId }), ...(ports.exitStatus?.location === undefined ? {} : { name: ports.exitStatus.location }), ...(ports.exitStatus?.country === undefined ? {} : { country: ports.exitStatus.country }) }));
      }
      return { ok: true, status: partialStatus(loadRoute().route) ?? ports.exitStatus ?? ports.status ?? { status: "connected" } };
    }
    // 新しい要求が多段なら、失敗しても多段の計画を保ち、遮断の意図にする（単段の意図の切断で上書きすると、後の送り直しが off になるため）。
    // 以前が遮断、または多段の経路が保存されていた場合も遮断を保つ（多段の保存は単段の記録で上書きしない）。
    // Kill Switch が切で、多段の経路が 1 段もつながらなかったときは、通信を止めずに切断へ戻す。
    if (!this.releases(result, outcome.multiHop || prevMulti) && (outcome.multiHop || result.blocked || wasBlocked || prevMulti)) {
      if (outcome.multiHop && outcome.spec !== undefined) {
        saveRoute(multiRecord("blocked", outcome.plan, outcome.spec, ports.exitStatus));
      } else if (prevMulti) {
        saveRoute({ ...outcome.prev, intent: "blocked" });
      } else {
        saveBlocked(outcome.provider.id, outcome.body.locationId);
      }
    } else {
      saveRoute({ version: 1, intent: "disconnected" });
    }
    // 確立の最初の段なし off で遮断が外れていることがあるため、保存の意図に従う内容を送り直す（Kill Switch が入なら遮断）。
    await this.settle();
    // 多段でつながらなければ、設定に従って出口だけでつなぐ。
    const fallback = await this.fallbackToExit(outcome.plan, result.failure.position);
    if (fallback !== undefined) return { ok: true, status: fallback };
    const error = ports.failed ? ports.error : toError(result.failure.reason);
    return { ok: false, reason: result.failure.reason, position: result.failure.position, error };
  }

  /**
   * 出口のログアウトの前に、同じ提供元の多段の経路（接続中・遮断中）を遮断にして全段を待機に戻す。計画は残す（切断の意図にしない）。
   * 単段の経路と、別の提供元の経路には何もしない（従来どおり、ログアウトの後に接続の保存を消す）。失敗は例外で投げる（ログアウトは行わない）。
   */
  async blockForLogout(): Promise<void> {
    const provider = this.deps.activeProvider();
    const { route: prev } = loadRoute();
    if (!hasMultiRoute(prev) || prev.plan?.exit.provider !== provider.id) return;
    const ports = new ExitPorts(this.deps, false);
    const teardown = await new RouteController(ports).disconnect(disconnectStages(provider), "blocked");
    const done = !ports.failed && !ports.chainFailed && teardown.returnedToIdle && teardown.blocked;
    saveRoute({ ...prev, intent: "blocked" });
    await this.settle();
    // CLI の出力（秘密を含みうる）は外へ出さず、固定の理由と 502 にする。
    if (!done) throw new ChainRequestError(502, "disconnect-failed", "経路を切断できませんでした");
  }

  /**
   * 経路を切断し、通信を止めて待機に戻す。対象は保存済みの全段（無ければ出口 1 段）。
   * 失敗（段の切断、通信を止める適用、待機への戻し）は例外で投げ、呼び出し元は状態を変えない。
   */
  async disconnect(provider: Provider = this.deps.activeProvider()): Promise<ConnectionStatus> {
    const { route: prev } = loadRoute();
    // つなぎ直しの待ちの間と、やめた後は、段はもう切断して待機に戻してある。予定と記録を消すだけにする。
    if (prev.reconnect !== undefined && prev.intent !== "connected") {
      saveRoute({ version: 1, intent: "disconnected" });
      await this.settle();
      return { status: "disconnected" };
    }
    if (hasMultiRoute(prev)) {
      // 多段の経路の後処理は、Kill Switch に関わらず遮断を送る。切断が確定するまで遮断の意図のままにし、失敗したら遮断のまま失敗にする（off を送らない）。
      const ports = new ExitPorts(this.deps, false);
      const teardown = await new RouteController(ports).disconnect(disconnectStages(provider), "blocked");
      const done = !ports.failed && !ports.chainFailed && teardown.returnedToIdle && teardown.blocked;
      if (!done) {
        saveRoute({ ...prev, intent: "blocked" });
        await this.settle();
        // CLI の出力（秘密を含みうる）は外へ出さず、固定の理由と 502 にする。
        throw new ChainRequestError(502, "disconnect-failed", "経路を切断できませんでした");
      }
      saveRoute({ version: 1, intent: "disconnected" });
      await this.settle();
      return ports.exitStatus ?? ports.status ?? { status: "disconnected" };
    }
    // 段数 1 の経路の切断。通信は Kill Switch の設定に任せる（遮断が残ったときは遮断の意図にする）。
    const ports = new ExitPorts(this.deps, true);
    const teardown = await new RouteController(ports).disconnect(disconnectStages(provider));
    if (teardown.blocked) {
      saveBlocked(provider.id, prev.plan?.exit.provider === provider.id ? prev.plan.exit.locationId : undefined);
    }
    if (ports.failed) throw ports.error;
    if (ports.chainFailed || !teardown.returnedToIdle || teardown.blocked) throw toError("chain-apply-failed");
    // 遮断の意図も含め、切断に成功したら経路の意図を切断に戻す。
    saveRoute({ version: 1, intent: "disconnected" });
    await this.settle();
    return ports.exitStatus ?? ports.status ?? { status: "disconnected" };
  }
}
