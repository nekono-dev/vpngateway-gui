// 責務: ログイン・状態・ログアウトを、対象のデバイス（段コンテナ）を引数にして実行する。今の画面の操作は、選択中の提供元の出口デバイスを対象にする。ログイン状態の結果の保持はデバイスごとに分ける。HTTP の形式は持たない（ルートが行う）。

import type { SessionInfo } from "../capabilities/capability-evaluator.js";
import { clearLearnedRestrictions } from "../capabilities/restriction-learner.js";
import { appendAuditLog } from "../audit-log/audit-log-store.js";
import { clearConnectedLocation } from "../connection-state/connection-state-store.js";
import { CommandExecutionError } from "../errors.js";
import { pickFailureOutput } from "../lib/failure-output.js";
import { redactSecrets } from "../lib/redact.js";
import { stripAnsi } from "../lib/strip-ansi.js";
import { deviceIdFor } from "../multihop/device-service.js";
import type { Provider } from "../providers/provider-registry.js";
import { PlaceholderValidationError, resolveArgv, resolveStdin } from "../profile/placeholder-resolver.js";
import { requireAction } from "../profile/require-action.js";
import { extractLoginUrl } from "../profile/response-parser.js";
import type { SessionLoginBody, SessionResponse } from "../schemas/session.js";
import { executeVendorCommand, requestConnectionCheck } from "../proxy-client/proxy-client.js";
import { getSessionInfo, invalidateSessionInfo } from "./session-probe.js";

/** 操作の対象。deviceId が、CLI を実行する段コンテナを指す。 */
export interface SessionTarget {
  provider: Provider;
  deviceId: string;
}

/** 今の画面の対象（選択中の提供元の出口デバイス）。 */
export function exitTarget(provider: Provider): SessionTarget {
  return { provider, deviceId: deviceIdFor({ provider: provider.id, role: "exit" }) };
}

// ログイン・ログアウトの成功後に、対象のデバイスのログイン状態を破棄し、提供元の学習した制限を消す（プランが変わりうるため）。
function resetSessionDerivedState(target: SessionTarget): void {
  invalidateSessionInfo(target.deviceId);
  clearLearnedRestrictions(target.provider.id);
}

/**
 * 目的: 対象のデバイスで、ログイン状態・プランを取得する。
 * 入力: target(対象のデバイス)。
 * 出力: SessionInfo。未ログインの出力なら loggedIn=false（再ログインが必要）。判定できなければ空（不明）。
 */
export function sessionStatus(target: SessionTarget): Promise<SessionInfo> {
  return getSessionInfo(target.provider, target.deviceId);
}

/**
 * 目的: 対象のデバイスでログインする。認証 URL 型はログイン URL を返し、認証情報型は入力を標準入力にだけ渡す。
 * 入力: target(対象のデバイス)、body(認証情報型のユーザー名・パスワード。URL 型では無し・null）。
 * 出力: ログインの応答。
 * 副作用: CLI を対象のデバイスで 1 回実行する。成功時はログイン状態を破棄する。監査ログにパスワードは残さない。
 */
export async function sessionLogin(target: SessionTarget, body: SessionLoginBody | null | undefined): Promise<SessionResponse> {
  const { provider, deviceId } = target;
  const { profile } = provider;
  const loginAction = requireAction(profile, "login");

  if (profile.loginMethod === "credentials") {
    if (!body) {
      throw new PlaceholderValidationError("username and password are required");
    }
    // ユーザー名はargvへ、パスワード・2FAコードは`login.stdin`のテンプレートに従って標準入力へ渡す。
    const secretValues = { PASSWORD: body.password, TWO_FACTOR_CODE: body.twoFactorCode };
    const stdin = resolveStdin(profile, "login", secretValues);
    const argv = resolveArgv(profile, "login", { USERNAME: body.username });
    const result = await executeVendorCommand(provider.id, {
      vendor: profile.vendor,
      binary: profile.binary,
      resolvedArgv: argv,
      timeoutMs: loginAction.timeoutMs,
      stdin,
    }, deviceId);
    const exitCode = result.exitCode ?? -1;
    // 監査ログにはユーザー名のみ記録し、パスワード・2FAコードは残さない。
    appendAuditLog({ action: "login", provider: provider.id, input: { username: body.username }, exitCode });
    if (exitCode !== 0) {
      // CLIが入力を出力へ反映した場合の保険として、秘密を伏字にしてから応答へ入れる。
      const secrets = [body.password, body.twoFactorCode ?? ""];
      throw new CommandExecutionError(
        "login command failed",
        exitCode,
        redactSecrets(pickFailureOutput(result.stderr, result.stdout), secrets),
      );
    }
    resetSessionDerivedState(target);
    return { message: "ログインしました。" };
  }

  const result = await executeVendorCommand(provider.id, {
    vendor: profile.vendor,
    binary: profile.binary,
    resolvedArgv: resolveArgv(profile, "login", {}),
    timeoutMs: loginAction.timeoutMs,
    completionPattern: loginAction.completionPattern,
  }, deviceId);
  // exitCode=nullは「completionPatternに一致し応答した時点ではプロセスが実行継続中」を表す。
  // 監査ログのexitCodeは実際の終了コードのみを記録する数値項目のため、その場合は記録しない。
  appendAuditLog({ action: "login", provider: provider.id, exitCode: result.exitCode ?? undefined });
  if (result.exitCode === null) {
    // completionPattern（ログインURLの出力パターン）に一致した時点。CLIプロセスはプロキシ側で認証待ちを継続する。
    return {
      loginUrl: extractLoginUrl(result.stdout),
      message: "表示されたURLをブラウザで開いてログインを完了してください。",
    };
  }
  if (result.exitCode !== 0) {
    throw new CommandExecutionError("login command failed", result.exitCode, pickFailureOutput(result.stderr, result.stdout));
  }
  // completionPatternに一致せずプロセスが正常終了した場合（既にログイン済み等）。
  resetSessionDerivedState(target);
  const message = stripAnsi(result.stdout).trim();
  return { message: message.length > 0 ? message : "既にログインしています。" };
}

/**
 * 目的: 対象のデバイスからログアウトする。
 * 入力: target(対象のデバイス)。
 * 副作用: CLI を対象のデバイスで 1 回実行し、ゲートウェイの再構成を依頼する。成功時はそのデバイスのログイン状態を破棄する。
 *        出口のログアウトでは、保存した接続先も消す（CLI による接続の終了に合わせる）。
 */
export async function sessionLogout(target: SessionTarget): Promise<SessionResponse> {
  const { provider, deviceId } = target;
  const { profile } = provider;
  const logoutAction = requireAction(profile, "logout");
  const result = await executeVendorCommand(provider.id, {
    vendor: profile.vendor,
    binary: profile.binary,
    resolvedArgv: resolveArgv(profile, "logout", {}),
    timeoutMs: logoutAction.timeoutMs,
  }, deviceId);
  const exitCode = result.exitCode ?? -1;
  appendAuditLog({ action: "logout", provider: provider.id, exitCode });
  // ログアウトでVPNも終了しうる（CLIによる）ため、ゲートウェイルールの再構成を依頼する。
  await requestConnectionCheck();
  if (exitCode !== 0) {
    throw new CommandExecutionError("logout command failed", exitCode, pickFailureOutput(result.stderr, result.stdout));
  }
  // 保存した接続先は出口の接続のものなので、出口のログアウトのときだけ消す。
  if (deviceId === exitTarget(provider).deviceId) clearConnectedLocation(provider.id);
  resetSessionDerivedState(target);
  const message = stripAnsi(result.stdout).trim();
  return { message: message.length > 0 ? message : "ログアウトしました。" };
}
