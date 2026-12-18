// 責務: プロファイルの既存 account 判定を使い、段のログイン状態を判定する。

import type { VendorProfile } from "../profile/profile.schema.js";
import { evaluateAccountOutput } from "../session/session-probe.js";

export type LoginCheckResult = "loggedIn" | "notLoggedIn" | "unknown";

/** 出力から段のログイン状態を判定し、判定不能を unknown として明示する。 */
export function checkLoginOutput(profile: VendorProfile, exitCode: number, output: string): LoginCheckResult {
  const account = profile.actions.account;
  if (account === undefined) return "unknown";
  const result = evaluateAccountOutput(account, exitCode, output);
  if (result.loggedIn === false) return "notLoggedIn";
  if (exitCode !== 0) return "unknown";
  return result.loggedIn ? "loggedIn" : "unknown";
}
