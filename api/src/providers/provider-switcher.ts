// 責務: 使うベンダーの切替の手順。経路の操作と同じ順番待ち（routeQueue）の中で、接続中なら現在のベンダーの出口の段コンテナを切断してから
// 選択中のベンダーを更新し、監査ログに残し、ネットワークコンテナへ接続状態の再確認を依頼する。
// 切替中は、セッション（ログイン）系の操作を409で拒否する（切替前後のどちらのベンダーへ作用するか曖昧になるのを避けるため）。
// 接続系の操作は拒否せず、切替の順番待ちの後に実行する。

import { appendAuditLog } from "../audit-log/audit-log-store.js";
import { ProviderSwitchingError, ProxyTimeoutError, ProxyUnavailableError } from "../errors.js";
import { PlaceholderValidationError, resolveArgv } from "../profile/placeholder-resolver.js";
import { parseConnectionOutput } from "../profile/response-parser.js";
import { executeVendorCommand, checkRunnerHealth, requestConnectionCheck } from "../proxy-client/proxy-client.js";
import { getActiveProvider, saveActiveProviderId } from "./active-provider-store.js";
import { findProvider, type Provider } from "./provider-registry.js";
import { getChainStatus } from "../multihop/chain-state-store.js";
import { routeQueue } from "../multihop/operation-queue.js";
import { deviceIdFor } from "../multihop/device-service.js";

// 切替の最中かどうか。セッション系の操作を拒否するために使う（接続系は順番待ちで扱う）。
let switching = false;

/**
 * 目的: ベンダーの切替中でないことを確認する。セッション（ログイン・ログアウト）系の変更操作の先頭で呼ぶ。
 * 入力: なし。
 * 出力: なし。
 * 失敗時の方針: 切替中ならProviderSwitchingError（HTTP 409）を投げる。
 */
export function assertNotSwitching(): void {
  if (switching) {
    throw new ProviderSwitchingError("a provider switch is in progress; retry after it completes");
  }
}

/**
 * 目的: 現在のベンダーの出口の段コンテナがVPNに接続中かを確かめる（切断はしない）。
 * 入力: current(現在のベンダー)。
 * 出力: 接続中なら true。
 * 失敗時の方針:
 *   - 現在のランナーが応答しない（ProxyUnavailableError/ProxyTimeoutError）場合は、接続していないとみなす
 *     （止まったランナーに縛られて他のベンダーへ切り替えられなくならないため）。
 *   - `status`が非ゼロ終了（未ログイン等）の場合は、接続していないとみなす。
 * 副作用: 現在のベンダーの出口の段コンテナ上でCLIの status を1回実行する。
 */
async function isExitConnected(current: Provider): Promise<boolean> {
  const { profile } = current;
  const exitDevice = deviceIdFor({ provider: current.id, role: "exit" });
  try {
    const status = await executeVendorCommand(current.id, {
      vendor: profile.vendor,
      binary: profile.binary,
      resolvedArgv: resolveArgv(profile, "status", {}),
      timeoutMs: profile.actions.status.timeoutMs,
    }, exitDevice);
    if ((status.exitCode ?? -1) !== 0) return false;
    return parseConnectionOutput(profile.outputFormat, status.stdout, profile.output).status === "connected";
  } catch (error) {
    if (error instanceof ProxyUnavailableError || error instanceof ProxyTimeoutError) return false;
    throw error;
  }
}

/**
 * 目的: 使うベンダーを切り替える。経路の操作と同じ順番待ちの後に行う。
 * 入力: providerId(切替先のベンダーID)。
 * 出力: 切替後に選択中となったProvider。選択中と同じIDなら何もせずそのProvider。
 * 失敗時の方針: 無効・未知のIDはPlaceholderValidationError（400）。切替先のランナーが利用不可ならProxyUnavailableError（502）。
 *              入口のある経路が接続中、または切断されて遮断中なら ProviderSwitchingError（409）。現在のVPNの切断失敗はCommandExecutionError（422）で、
 *              その場合は選択を変えない。
 * 副作用: 選択の永続化、監査ログ（switch-provider）、ネットワークコンテナへの`POST /connection-checks`（失敗は無視）。
 * 例: await switchProvider("vendorb")
 */
export async function switchProvider(providerId: string, disconnectRoute: (provider: Provider) => Promise<void>): Promise<Provider> {
  const target = findProvider(providerId);
  if (!target) {
    throw new PlaceholderValidationError(`unknown or disabled provider: ${providerId}`);
  }
  return routeQueue.run(async () => {
    const chainStatus = getChainStatus();
    if (chainStatus && chainStatus.hops.length >= 2 && (chainStatus.state === "connected" || chainStatus.state === "blocked")) {
      throw new ProviderSwitchingError("the provider cannot be switched while a multihop route is connected; disconnect the route first");
    }
    const current = getActiveProvider();
    if (current.id === target.id) return target;
    switching = true;
    try {
      if (!(await checkRunnerHealth(target.id, deviceIdFor({ provider: target.id, role: "exit" })))) {
        throw new ProxyUnavailableError(`the runner for "${target.id}" is not available`);
      }
      // 旧出口の経路を解除してから、提供元の選択を更新する。解除に失敗したら選択は変えない。
      if (await isExitConnected(current)) await disconnectRoute(current);
      saveActiveProviderId(target.id);
      appendAuditLog({ action: "switch-provider", provider: target.id, input: { from: current.id, to: target.id }, exitCode: 0 });
    } finally {
      switching = false;
    }
    // ルールの反映は接続監視ループもいずれ追従するため、失敗しても切替は成功とする。
    await requestConnectionCheck();
    return target;
  });
}
