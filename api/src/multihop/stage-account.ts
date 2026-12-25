// 責務: 1 つの段コンテナで、ログインとプラン（接続先を指定できるか）を確かめる。

import { evaluateCapabilities } from "../capabilities/capability-evaluator.js";
import type { Provider } from "../providers/provider-registry.js";
import { getSessionInfo } from "../session/session-probe.js";
import type { StageAccount } from "./device-service.js";

// ログイン済みの結果を使い回す時間。計画のときの確認を、段を配置した後の接続の直前の確認でも使えるようにする。
const LOGGED_IN_MAX_AGE_MS = 180_000;

/** 段コンテナ（deviceId）で、ログインとプランを確かめる。account が無いベンダーは確かめられないため、ログイン済みとして扱う。 */
export async function checkStageAccount(provider: Provider, deviceId: string): Promise<StageAccount> {
  const { profile } = provider;
  if (profile.actions.account === undefined) return { login: "loggedIn", restricted: false };
  const info = await getSessionInfo(provider, deviceId, LOGGED_IN_MAX_AGE_MS);
  // 実行失敗から学習した制限は別のアカウントの段のものかもしれないため、含めない。
  const { connectToLocation } = evaluateCapabilities(profile, info, new Map());
  return { login: info.loggedIn === undefined ? "unknown" : info.loggedIn ? "loggedIn" : "notLoggedIn", restricted: connectToLocation.reason === "planRestricted" };
}
