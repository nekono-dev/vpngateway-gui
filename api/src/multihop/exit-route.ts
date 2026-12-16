// 責務: 今の接続系の操作（状態・接続・切断）を、経路として出口の段コンテナに対して行う。呼び出し先は提供元の出口デバイスの番号。接続は段数 1 の経路（RouteController.establish）、切断は保存済みの全段（保存が無ければ出口 1 段）を対象にした経路の切断（RouteController.disconnect）。失敗は今と同じ種類のエラーへ写す。

import { randomUUID } from "node:crypto";
import { applyConnectionChange } from "../connection-state/apply-connection.js";
import { reconcileLocation } from "../connection-state/connection-state-store.js";
import { CommandExecutionError, OperationRestrictedError, OperationUnsupportedError, ProxyUnavailableError } from "../errors.js";
import { pickFailureOutput } from "../lib/failure-output.js";
import type { Provider } from "../providers/provider-registry.js";
import { isCommandSuccess } from "../profile/command-success.js";
import { PlaceholderValidationError, resolveArgv } from "../profile/placeholder-resolver.js";
import { parseConnectionOutput } from "../profile/response-parser.js";
import { executeVendorCommand, type ChainApplyInput, type ChainApplyOutcome } from "../proxy-client/proxy-client.js";
import type { ConnectionPutBody, ConnectionStatus } from "../schemas/connection.js";
import type { ChainPlan, HopPlan } from "./chain-planner.js";
import { deviceIdFor, macFor } from "./device-service.js";
import { appendAuditLog } from "../audit-log/audit-log-store.js";
import { appendRouteAudit } from "./route-audit.js";
import type { ExitEstablishResult } from "./chain-service.js";
import { ChainObservation, planPositions, planStages, sendRouteContent } from "./connection-monitor.js";
import { getSettings } from "../settings/settings-store.js";
import { loadRoute, saveRoute, singleExitRoute } from "./route-store.js";
import { NotAttemptedError, RouteController, type RouteChainRequest, type RouteChainOutcome, type RouteFailureReason, type RoutePorts, type RouteStage, type RouteStageCheck } from "./route-controller.js";
import type { SlotRequest } from "./slot-request.js";

// 出口の段コンテナに対する外の口。試験では偽の常駐処理と偽の proxy を入れる。
export interface ExitRouteDeps {
  slot: Pick<SlotRequest, "place">;
  applyChain: (input: ChainApplyInput) => Promise<ChainApplyOutcome>;
  checkStage: (provider: Provider, stage: RouteStage) => Promise<RouteStageCheck>;
  // 段の接続を確かめる（起動時の引き継ぎが使う）。確かめられなければ例外。
  queryStage: (stage: RouteStage) => Promise<"connected" | "disconnected">;
  activeProvider: () => Provider;
  // 観測の入れ物（通信の扱いと段の状態）。既定は新しい入れ物。本番は監視と共有する。
  observation?: ChainObservation;
  // 全体の Kill Switch の設定。既定は設定の保存を読む。
  killSwitch?: () => boolean;
}

/** 1 回の操作の中で使う、RouteController の口。接続と切断の結果（最後の状態）と、最初の失敗を覚える。 */
class ExitPorts implements RoutePorts {
  status: ConnectionStatus | undefined;
  failed = false;
  error: unknown;
  // 経路の適用（proxy）が失敗したか。後始末で通信を止められたかの確認に使う。
  chainFailed = false;

  constructor(private readonly provider: Provider, private readonly deps: ExitRouteDeps) {}

  async place(stage: RouteStage, placement: { position: number; length: number } | undefined, options: { restart: boolean }) {
    return this.deps.slot.place({
      requestId: randomUUID(),
      deviceId: stage.deviceId,
      provider: this.provider.id,
      role: stage.hopId === "exit" ? "exit" : "hop",
      mac: macFor(stage.deviceId),
      ...(placement === undefined ? {} : { placement }),
      restart: options.restart,
    });
  }

  checkStage(stage: RouteStage): Promise<RouteStageCheck> {
    return this.deps.checkStage(this.provider, stage);
  }

  async applyChain(request: RouteChainRequest): Promise<RouteChainOutcome> {
    try {
      const outcome = await this.deps.applyChain(request);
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
    try {
      const status = await applyConnectionChange(this.provider, { connect: true, ...(stage.locationId === undefined ? {} : { locationId: stage.locationId }) }, stage.deviceId);
      if (status.status !== "connected") throw new CommandExecutionError("connect command did not connect", -1, "");
      this.status = status;
    } catch (error) {
      this.remember(error);
      // 接続先の検査など、命令を実行する前の失敗は、この段を切断の対象にしない（今と同じく CLI を呼ばない）。
      const beforeCommand = error instanceof PlaceholderValidationError || error instanceof OperationUnsupportedError;
      throw beforeCommand ? new NotAttemptedError("the connect target was rejected before the command") : error;
    }
  }

  async disconnect(stage: RouteStage): Promise<void> {
    try {
      this.status = await applyConnectionChange(this.provider, { connect: false }, stage.deviceId);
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

// 出口の段（段数 1 の経路）の計画。接続先が無ければ自動接続。
function exitPlan(providerId: string, locationId: string | undefined): ChainPlan {
  const exit: HopPlan = {
    position: 1,
    deviceId: deviceIdFor({ provider: providerId, role: "exit" }),
    provider: providerId,
    hopId: "exit",
    selection: locationId === undefined ? "random" : "manual",
    onFailure: "blockAll",
    ...(locationId === undefined ? {} : { locationId }),
  };
  return { hops: [], exit };
}

// 切断の対象の段。保存済みの経路（同じ提供元の出口を含む計画）があれば全段、無ければ（保存が無い・読めない・別の提供元）出口 1 段。
function disconnectStages(provider: Provider): RouteStage[] {
  const exitStage: RouteStage = { position: 1, deviceId: deviceIdFor({ provider: provider.id, role: "exit" }), provider: provider.id, hopId: "exit" };
  const { route } = loadRoute();
  if (route.plan === undefined || route.plan.exit.provider !== provider.id) return [exitStage];
  const toStage = (hop: HopPlan): RouteStage => ({ position: hop.position, deviceId: hop.deviceId, provider: hop.provider, hopId: hop.hopId });
  return [...route.plan.hops.map(toStage), toStage(route.plan.exit)];
}

// 通信が遮断のまま残ったことを、出口 1 段の経路の意図（遮断）として保存する。接続先の指定は残す。
function saveBlocked(providerId: string, locationId: string | undefined): void {
  saveRoute(singleExitRoute("blocked", { provider: providerId, deviceId: deviceIdFor({ provider: providerId, role: "exit" }), ...(locationId === undefined ? {} : { locationId }) }));
}

/** 今の接続系の操作を、出口の段コンテナに対して行う。 */
export class ExitRoute {
  private readonly observation: ChainObservation;
  private readonly killSwitch: () => boolean;

  constructor(private readonly deps: ExitRouteDeps) {
    this.observation = deps.observation ?? new ChainObservation();
    this.killSwitch = deps.killSwitch ?? (() => getSettings().killSwitch);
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
    const observed = reconcileLocation(provider.id, parseConnectionOutput(profile.outputFormat, result.stdout, profile.output), deviceId);
    // 状態の取得が先に切断を見つけた場合も、監視と同じ切断の処理を行う（順番待ちの中で呼ばれる）。
    if (observed.status === "disconnected") await this.handleDisconnected();
    return observed;
  }

  /**
   * 出口の切断を検知したときの処理（監視と状態の取得が、順番待ちの中で同じものを使う）。
   * 保存の意図が接続中の場合だけ行い、計画の段を切断して出口を待機へ戻し、意図を切断にして内容を送る（後始末で遮断が残れば遮断）。
   * 計画は残す（切断した段の位置を状態に返すため）。自動では再接続しない。
   */
  async handleDisconnected(): Promise<void> {
    const { route } = loadRoute();
    if (route.intent !== "connected" || route.plan === undefined) return;
    const provider = this.deps.activeProvider();
    const teardown = await new RouteController(new ExitPorts(provider, this.deps)).disconnect(disconnectStages(provider));
    // 切断の後始末の中で意図の記録が消えうるため、最初に読んだ計画を戻して意図だけを書き換える。
    saveRoute({ ...route, intent: teardown.blocked ? "blocked" : "disconnected" });
    await this.settle();
    // 段の観測は、送った後に切断として記録する（settle は切断の意図の段の観測を消すため、順番を守る）。
    for (const position of planPositions(route)) this.observation.hops.set(position, "disconnected");
  }

  /**
   * 起動時の引き継ぎ（要件 9）。保存の意図に従う。
   * 接続中: 段の接続を確かめ、未接続の段があれば保存の計画の接続先で張り直す。全段が接続中（または確かめられない）なら接続の命令は出さず、内容を送って監視に任せる。
   * 張り直しに失敗したら、状態を切断にして意図を遮断にする（遮断を送る）。
   * 遮断・切断: 接続せず、保存の内容を送る。
   */
  async resume(): Promise<void> {
    const { route } = loadRoute();
    if (route.intent !== "connected" || route.plan === undefined) {
      await this.settle();
      return;
    }
    const stages = planStages(route);
    const states = await Promise.all(stages.map((stage) => this.deps.queryStage(stage).catch(() => "unknown" as const)));
    if (!states.includes("disconnected")) {
      // 接続のまま（確かめられない段は監視の判定に任せる）。接続の命令は出さない。
      for (const [index, state] of states.entries()) {
        if (state === "connected") this.observation.hops.set(stages[index].position, "connected");
      }
      await this.settle();
      return;
    }
    const provider = this.deps.activeProvider();
    const result = await new RouteController(new ExitPorts(provider, this.deps)).establish(route.plan);
    if (!result.ok) {
      // 張り直せなかった。状態は切断、意図は遮断（計画は残す）。遮断の内容を送る。
      saveRoute({ ...route, intent: "blocked" });
    }
    await this.settle();
  }

  /** 出口の 1 段の経路を確立する。失敗は今と同じ種類のエラーで投げる。 */
  async connect(body: ConnectionPutBody): Promise<ConnectionStatus> {
    // 接続先の指定が要る提供元で指定が無い要求は、経路に触る前に拒否する（確立は先に遮断・切断を送るため、後から拒否すると接続中の経路を落とす）
    if (body.locationId === undefined && this.deps.activeProvider().profile.actions.connectAuto === undefined) {
      throw new PlaceholderValidationError("locationId is required when connect=true");
    }
    const result = await this.establish(body);
    if (result.ok) return result.status;
    throw result.error;
  }

  /**
   * 出口の 1 段の経路を確立し、結果を理由つきで返す（例外は投げない）。
   * 失敗のあとは、proxy が確定した状態に保存の経路を合わせる。遮断が残ったときと、以前が遮断だったときは遮断、それ以外は切断（通信は直接）。
   */
  async establish(body: ConnectionPutBody): Promise<ExitEstablishResult> {
    const provider = this.deps.activeProvider();
    const ports = new ExitPorts(provider, this.deps);
    const wasBlocked = loadRoute().route.intent === "blocked";
    const result = await new RouteController(ports).establish(exitPlan(provider.id, body.locationId));
    if (result.ok) {
      this.observation.traffic = "open";
      this.observation.hops.clear();
      return { ok: true, status: ports.status ?? { status: "connected" } };
    }
    if (result.blocked || wasBlocked) {
      saveBlocked(provider.id, body.locationId);
    } else {
      saveRoute({ version: 1, intent: "disconnected" });
    }
    // 確立の最初の段なし off で遮断が外れていることがあるため、保存の意図に従う内容を送り直す（Kill Switch が入なら遮断）。
    await this.settle();
    const error = ports.failed ? ports.error : toError(result.failure.reason);
    return { ok: false, reason: result.failure.reason, error };
  }

  /**
   * 経路を切断し、通信を止めて待機に戻す。対象は保存済みの全段（無ければ出口 1 段）。
   * 失敗（段の切断、通信を止める適用、待機への戻し）は例外で投げ、呼び出し元は状態を変えない。
   */
  async disconnect(provider: Provider = this.deps.activeProvider()): Promise<ConnectionStatus> {
    const ports = new ExitPorts(provider, this.deps);
    const teardown = await new RouteController(ports).disconnect(disconnectStages(provider));
    if (teardown.blocked) {
      const { route } = loadRoute();
      saveBlocked(provider.id, route.plan?.exit.provider === provider.id ? route.plan.exit.locationId : undefined);
    }
    if (ports.failed) throw ports.error;
    if (ports.chainFailed || !teardown.returnedToIdle || teardown.blocked) throw toError("chain-apply-failed");
    // 遮断の意図も含め、切断に成功したら経路の意図を切断に戻す。
    saveRoute({ version: 1, intent: "disconnected" });
    await this.settle();
    return ports.status ?? { status: "disconnected" };
  }
}
