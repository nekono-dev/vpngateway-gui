// 責務: 1 つの段コンテナで、ログインとプラン（接続先を指定できるか）を確かめる。

import { evaluateCapabilities } from "../capabilities/capability-evaluator.js";
import { stripAnsi } from "../lib/strip-ansi.js";
import { resolveArgv } from "../profile/placeholder-resolver.js";
import type { Provider } from "../providers/provider-registry.js";
import { executeVendorCommand } from "../proxy-client/proxy-client.js";
import { evaluateAccountOutput } from "../session/session-probe.js";
import type { StageAccount } from "./device-service.js";
import { checkLoginOutput } from "./login-check.js";

/** 段コンテナ（deviceId）で、ログインとプランを確かめる。account が無いベンダーは確かめられないため、ログイン済みとして扱う。 */
export async function checkStageAccount(provider: Provider, deviceId: string): Promise<StageAccount> {
  const { profile } = provider;
  const account = profile.actions.account;
  if (account === undefined) return { login: "loggedIn", restricted: false };
  const result = await executeVendorCommand(provider.id, {
    vendor: profile.vendor,
    binary: profile.binary,
    resolvedArgv: resolveArgv(profile, "account", {}),
    timeoutMs: account.timeoutMs,
  }, deviceId);
  const output = stripAnsi(`${result.stdout}\n${result.stderr}`);
  const exitCode = result.exitCode ?? -1;
  // プランの判定は今の画面の実行可否と同じ計算を使う。実行失敗から学習した制限は別のアカウントの段のものかもしれないため、含めない。
  const capabilities = evaluateCapabilities(profile, evaluateAccountOutput(account, exitCode, output), new Map());
  return { login: checkLoginOutput(profile, exitCode, output), restricted: capabilities.connectToLocation.reason === "planRestricted" };
}
