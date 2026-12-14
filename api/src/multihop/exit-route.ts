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
import { appendRouteAudit } from "./route-audit.js";
import type { ExitEstablishResult } from "./chain-service.js";
import { loadRoute, saveRoute, singleExitRoute } from "./route-store.js";
import { NotAttemptedError, RouteController, type RouteChainRequest, type RouteChainOutcome, type RouteFailureReason, type RoutePorts, type RouteStage, type RouteStageCheck } from "./route-controller.js";
import type { SlotRequest } from "./slot-request.js";

// 出口の段コンテナに対する外の口。試験では偽の常駐処理と偽の proxy を入れる。
export interface ExitRouteDeps {
  slot: Pick<SlotRequest, "place">;
  applyChain: (input: ChainApplyInput) => Promise<ChainApplyOutcome>;
  checkStage: (provider: Provider, stage: RouteStage) => Promise<RouteStageCheck>;
  activeProvider: () => Provider;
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
      if (!outcome.ok) this.chainFailed = true;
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
  constructor(private readonly deps: ExitRouteDeps) {}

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
    return reconcileLocation(provider.id, parseConnectionOutput(profile.outputFormat, result.stdout, profile.output), deviceId);
  }

  /** 出口の 1 段の経路を確立する。失敗は今と同じ種類のエラーで投げる。 */
  async connect(body: ConnectionPutBody): Promise<ConnectionStatus> {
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
    if (result.ok) return { ok: true, status: ports.status ?? { status: "connected" } };
    if (result.blocked || wasBlocked) {
      // 確立の最初の段なし off で遮断が外れているため、失敗のあとで遮断を送り直す（送れなくても遮断の意図は残す。監視が送り直す）。
      if (!result.blocked) await this.deps.applyChain({ stages: [], length: 1, traffic: "blocked" }).catch(() => undefined);
      saveBlocked(provider.id, body.locationId);
    } else {
      saveRoute({ version: 1, intent: "disconnected" });
    }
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
    return ports.status ?? { status: "disconnected" };
  }
}
