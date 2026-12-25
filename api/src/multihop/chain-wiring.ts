// 責務: 本番の経路サービスと監視を組み立てる。段ごとの計画（候補の取得・計画器・登録の確認）、段コンテナへの配置（常駐処理）、経路の適用（proxy）、ログイン確認、段の状態の問い合わせは本番の口を使い、試験では一部の口を差し替えられる。

import { getActiveProvider } from "../providers/active-provider-store.js";
import { findProvider, type Provider } from "../providers/provider-registry.js";
import { stripAnsi } from "../lib/strip-ansi.js";
import { isCommandSuccess } from "../profile/command-success.js";
import { resolveArgv } from "../profile/placeholder-resolver.js";
import { parseConnectionOutput } from "../profile/response-parser.js";
import { applyChain, executeVendorCommand, requestStageTunnel } from "../proxy-client/proxy-client.js";
import { getSettings } from "../settings/settings-store.js";
import { ChainService, type PlanFailure, type PlanFunction } from "./chain-service.js";
import { ChainObservation, chainObservation, ConnectionMonitor } from "./connection-monitor.js";
import { ExitRoute, type ExitRouteDeps } from "./exit-route.js";
import { type DeviceService, deviceIdFor, productionSlotRequest } from "./device-service.js";
import { createProductionDeviceService } from "./device-wiring.js";
import { evaluateCapabilities } from "../capabilities/capability-evaluator.js";
import { evaluateAccountOutput } from "../session/session-probe.js";
import { checkLoginOutput } from "./login-check.js";
import { planChain, type ChainPlan } from "./chain-planner.js";
import { err, ok, type Result } from "./result.js";
import { routeQueue } from "./operation-queue.js";
import type { RouteStage, RouteStageCheck } from "./route-controller.js";
import { loadRoute } from "./route-store.js";

/** 出口の段コンテナで、ログインとプランを確かめる。account が無いベンダーは確かめられないため、ログイン済みとして扱う（今と同じ）。段の提供元は、段ごとに呼び分ける。 */
export async function checkExitLogin(provider: Provider, stage: RouteStage): Promise<RouteStageCheck> {
  const { profile } = provider;
  const account = profile.actions.account;
  if (account === undefined) return { login: "loggedIn", restricted: false };
  const result = await executeVendorCommand(provider.id, {
    vendor: profile.vendor,
    binary: profile.binary,
    resolvedArgv: resolveArgv(profile, "account", {}),
    timeoutMs: account.timeoutMs,
  }, stage.deviceId);
  const output = stripAnsi(`${result.stdout}\n${result.stderr}`);
  const exitCode = result.exitCode ?? -1;
  // プランの判定は今の画面の実行可否と同じ計算を使う。実行失敗から学習した制限は別のアカウントの段のものかもしれないため、含めない。
  const capabilities = evaluateCapabilities(profile, evaluateAccountOutput(account, exitCode, output), new Map());
  return { login: checkLoginOutput(profile, exitCode, output), restricted: capabilities.connectToLocation.reason === "planRestricted" };
}

/**
 * 段の接続を、段の番号で status を実行して確かめる。「接続していない」は disconnected、確かめられない（失敗・解析できない）は例外。
 * CLI が接続中でも、段のトンネルの実状態（stage/status の tunnelIface）が無ければ未接続とする（CLI は落ちたトンネルを報告しないことがあるため）。
 */
export async function queryStageStatus(stage: RouteStage): Promise<"connected" | "disconnected"> {
  const provider = findProvider(stage.provider);
  if (provider === undefined) throw new Error("unknown provider");
  const { profile } = provider;
  const result = await executeVendorCommand(provider.id, {
    vendor: profile.vendor,
    binary: profile.binary,
    resolvedArgv: resolveArgv(profile, "status", {}),
    timeoutMs: profile.actions.status.timeoutMs,
  }, stage.deviceId);
  if (!isCommandSuccess(profile.actions.status, result)) throw new Error("status command failed");
  const cliStatus = parseConnectionOutput(profile.outputFormat, result.stdout, profile.output).status;
  if (cliStatus === "disconnected") return "disconnected";
  // CLI が接続中と言っても、段のトンネルが実際に無ければ未接続（ベンダー名は使わず、提供元の番号と段の番号で問い合わせる）
  const tunnel = await requestStageTunnel(provider.id, stage.deviceId);
  return tunnel === null ? "disconnected" : "connected";
}

// 登録済みの入口の段（待機に戻す対象の候補）。位置は使わないため 0 にする。
async function registeredHopStages(): Promise<RouteStage[]> {
  const devices = await createProductionDeviceService().listDevices();
  return devices.filter((device) => device.role === "hop").map((device) => ({ position: 0, deviceId: device.deviceId, provider: device.provider, hopId: device.hopId }));
}

/** 出口の段コンテナに対する経路の口の既定。overrides で差し替えられる（試験用）。観測と Kill Switch は、指定が無ければ新しい入れ物と全体の設定。 */
function exitDeps(overrides: Partial<ExitRouteDeps>): ExitRouteDeps {
  const observation = overrides.observation ?? new ChainObservation();
  const killSwitch = overrides.killSwitch ?? (() => getSettings().killSwitch);
  return {
    slot: productionSlotRequest(),
    applyChain: (input) => applyChain(input),
    checkStage: checkExitLogin,
    queryStage: queryStageStatus,
    activeProvider: getActiveProvider,
    registeredHops: registeredHopStages,
    ...overrides,
    observation,
    killSwitch,
  };
}

/**
 * 本番の計画を作る。段ごとの候補はその段のデバイスで取り（失敗は位置つき）、登録の有無を見て、計画器で段ごとの接続先を決める。
 * 候補の取得に失敗した段は、ログインが切れていれば relogin-required、プランが接続先の指定を制限していれば plan-unavailable、それ以外は candidate-fetch-failed にする（取得は順番待ちの中で行われる）。
 */
export function createHopPlanner(devices: DeviceService): PlanFunction {
  return async (spec, pinned): Promise<Result<ChainPlan, PlanFailure>> => {
    const exitProvider = spec.exit.provider ?? getActiveProvider().id;
    const candidates = await devices.hopCandidates({ exitProvider, hops: spec.hops.map((hop) => ({ provider: hop.provider, hopId: hop.hopId })) });
    if (!candidates.ok) {
      const { position, reason } = candidates.error;
      if (reason === "device") return err({ reason: "not-prepared", position });
      // 取得の失敗が、ログインの切れやプランの制限によるかを確かめる。確かめられなければ取得の失敗とする。
      const hop = spec.hops[position - 1];
      const hopProvider = hop === undefined ? undefined : findProvider(hop.provider === "exit" ? exitProvider : hop.provider);
      if (hop !== undefined && hopProvider !== undefined) {
        const stage: RouteStage = { position, deviceId: deviceIdFor({ provider: hopProvider.id, role: "hop", hopId: hop.hopId }), provider: hopProvider.id, hopId: hop.hopId };
        const login = await checkExitLogin(hopProvider, stage).catch(() => undefined);
        if (login?.login === "notLoggedIn") return err({ reason: "relogin-required", position });
        if (login?.restricted === true) return err({ reason: "plan-unavailable", position });
      }
      return err({ reason: "candidate-fetch-failed", position });
    }
    const registered = new Set((await devices.listDevices()).map((device) => device.deviceId));
    const deviceFor = ({ hopId, provider }: { hopId: string; provider: string }): string | undefined => {
      const deviceId = hopId === "exit" ? deviceIdFor({ provider, role: "exit" }) : deviceIdFor({ provider, role: "hop", hopId });
      return registered.has(deviceId) ? deviceId : undefined;
    };
    const planned = planChain(spec, {
      exitProvider,
      candidates: candidates.value,
      rng: Math.random,
      ruleFor: (provider) => findProvider(provider)?.profile.hopSelection,
      supports: (provider) => findProvider(provider)?.profile.slotRuntime !== undefined,
      deviceFor,
      pinned,
    });
    if (planned.ok) return ok(planned.value);
    const { error } = planned;
    if (error.kind === "no-candidate") return err({ reason: "no-candidate", position: error.hopIndex + 1 });
    if (error.kind === "adjacent-same-location") return err({ reason: "adjacent-same-location", position: error.hopIndex + 1 });
    if (error.reason === "device") return err({ reason: "not-prepared", position: error.hopIndex + 1 });
    return err({ reason: "plan-unavailable", position: error.hopIndex + 1 });
  };
}

// 本番の計画の口。段コンテナの本番の DeviceService を、呼ばれたときに使う。
const productionPlan: PlanFunction = (spec, pinned) => createHopPlanner(createProductionDeviceService())(spec, pinned);

/** 経路サービスを作る。overrides で出口の口を差し替えられる（試験用）。計画は指定が無ければ本番の計画。 */
export function createChainService(overrides: Partial<ExitRouteDeps> = {}, plan: PlanFunction = productionPlan): ChainService {
  const deps = exitDeps(overrides);
  return new ChainService(new ExitRoute(deps), { observation: deps.observation, killSwitch: deps.killSwitch, plan });
}

/** 本番の経路サービスを作る。観測は監視と共有する。 */
export function createProductionChainService(): ChainService {
  return createChainService({ observation: chainObservation });
}

/** 本番の監視を作る。切断の処理（段の位置つき）は経路サービスと同じ口を使う。開始は起動の順番（API の再起動後の引き継ぎ）の中で行う。 */
export function createProductionChainMonitor(): ConnectionMonitor {
  const exit = new ExitRoute(exitDeps({ observation: chainObservation }));
  return new ConnectionMonitor({
    loadRoute: () => loadRoute().route,
    killSwitch: () => getSettings().killSwitch,
    queryStage: queryStageStatus,
    applyChain: (request) => applyChain(request),
    handleDisconnected: (positions) => exit.handleDisconnected(positions),
    run: (task) => routeQueue.run(task),
  }, { observation: chainObservation });
}
