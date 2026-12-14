// 責務: 本番の経路サービスを組み立てる。出口の段コンテナへの配置（常駐処理）、経路の適用（proxy）、ログイン確認は本番の口を使い、試験では一部の口を差し替えられる。

import { getActiveProvider } from "../providers/active-provider-store.js";
import type { Provider } from "../providers/provider-registry.js";
import { stripAnsi } from "../lib/strip-ansi.js";
import { resolveArgv } from "../profile/placeholder-resolver.js";
import { applyChain, executeVendorCommand } from "../proxy-client/proxy-client.js";
import { ChainService } from "./chain-service.js";
import { ExitRoute, type ExitRouteDeps } from "./exit-route.js";
import { productionSlotRequest } from "./device-service.js";
import { checkLoginOutput } from "./login-check.js";
import type { RouteStage, RouteStageCheck } from "./route-controller.js";

/** 出口の段コンテナで、ログインとプランを確かめる。account が無いベンダーは確かめられないため、ログイン済みとして扱う（今と同じ）。 */
async function checkExitLogin(provider: Provider, stage: RouteStage): Promise<RouteStageCheck> {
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
  // プラン制限（restricted）の判定は未実装のため false（接続先の指定を制限しない）。
  return { login: checkLoginOutput(profile, result.exitCode ?? -1, output), restricted: false };
}

/** 経路サービスを作る。overrides で口を差し替えられる（試験用）。 */
export function createChainService(overrides: Partial<ExitRouteDeps> = {}): ChainService {
  const deps: ExitRouteDeps = {
    slot: productionSlotRequest(),
    applyChain: (input) => applyChain(input),
    checkStage: checkExitLogin,
    activeProvider: getActiveProvider,
    ...overrides,
  };
  return new ChainService(new ExitRoute(deps));
}

/** 本番の経路サービスを作る。 */
export function createProductionChainService(): ChainService {
  return createChainService();
}
