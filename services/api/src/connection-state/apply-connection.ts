// 責務: 接続/切断の実行そのもの（接続先の解決・CLI実行・成否判定・永続化）を行う。
// `PUT /v1/connection`ルートと、起動時の接続復元（restore-connection.ts）の両方から呼ばれるため、
// 元々ルートハンドラに書かれていたこの処理を切り出した。

import { isCommandSuccess } from "../profile/command-success.js";
import { resolveArgv, PlaceholderValidationError } from "../profile/placeholder-resolver.js";
import { requireAction } from "../profile/require-action.js";
import { parseConnectionOutput } from "../profile/response-parser.js";
import { executeVendorCommand, requestConnectionCheck, type ExecInput } from "../proxy-client/proxy-client.js";
import { CommandExecutionError } from "../errors.js";
import { throwCommandFailure } from "../capabilities/restriction-learner.js";
import type { OperationKey } from "../capabilities/operations.js";
import { pickFailureOutput } from "../lib/failure-output.js";
import { appendAuditLog } from "../audit-log/audit-log-store.js";
import { clearConnectedLocation, saveConnectedLocation } from "./connection-state-store.js";
import { fetchLocations } from "../locations/location-fetcher.js";
import { saveLastLocationId } from "../locations/last-location-store.js";
import type { ParsedLocation } from "../locations/location-list-parser.js";
import type { Provider } from "../providers/provider-registry.js";
import type { ConnectionPutBody, ConnectionStatus } from "../schemas/connection.js";
import { resolveConnectTarget, UnknownConnectTargetError } from "../locations/location-target.js";
import { readCityList, saveCityList } from "../locations/city-cache-store.js";
import { availableServers } from "../locations/server-catalog.js";
import { readStageServers } from "../locations/location-catalog.js";
import { deviceIdFor } from "../multihop/device-service.js";
import { parseCityList } from "../locations/city-list-parser.js";
import { readFavoriteLocations, removeFavoriteLocation } from "../locations/favorite-locations-store.js";
import { toLocationId } from "../locations/location-id.js";

/**
 * 目的: 接続先の指定有無に応じてコマンドを解決し、実行し、結果を永続化する。
 * 入力: provider(対象のベンダー), body(`connect`=trueなら接続/変更、falseなら切断。`locationId`任意)、
 *      deviceId(対象の段コンテナの番号。省略時は出口の既存ランナー。段の接続・切断・一覧取得はこの番号のコンテナで行う)。
 *      options.persist(偽なら接続状態・最後の接続先を保存も消去もしない。多段の経路は経路の保存を経路サービスが書くため偽にする。省略時は真)。
 * 出力: 実行後の接続状態（接続なら`country`・`locationId`を含む）。
 * 失敗時の方針: 呼び出し元（ルートハンドラ）と同じ例外をそのまま投げる（PlaceholderValidationError・
 *              OperationUnsupportedError・CommandExecutionError・OperationRestrictedError等）。
 *              呼び出し側で`assertNotSwitching()`等の前提を確認済みであることを要求する（ここでは確認しない）。
 * 副作用: そのベンダーのランナー上でCLIを1回実行し、監査ログに記録し、ネットワークコンテナへ再確認を依頼する
 *        （失敗しても無視）。成功時は接続先・「最後に接続した接続先」を永続化し（切断・失敗時は接続先を消去）する。
 */
export async function applyConnectionChange(provider: Provider, body: ConnectionPutBody, deviceId?: string, options?: { persist?: boolean }): Promise<ConnectionStatus> {
  const { profile } = provider;
  // 対象の段コンテナ（番号）が指定されていれば、そのコンテナのランナーで実行する。
  const runOn = (input: ExecInput) => executeVendorCommand(provider.id, input, deviceId);
  const actionName = body.connect ? "connect" : "disconnect";
  let target: ParsedLocation | undefined;
  let resolvedConnectName: string | undefined;
  let argv: string[];
  let executed: { action: { timeoutMs: number; restrictedPattern?: string; successPattern?: string }; operation: OperationKey | undefined };
  if (body.connect && body.locationId) {
    const connectAction = requireAction(profile, "connect");
    const declaration = profile.serverCatalog;
    // 入口の段は、出口とは別のログイン・別のサーバ一覧を持つため、その段の一覧を読む。
    const isHop = deviceId !== undefined && deviceId !== deviceIdFor({ provider: provider.id, role: "exit" });
    const loadAllServers = async () => isHop ? readStageServers(provider, deviceId) : declaration ? availableServers(provider.id, declaration) : [];
    const favorites = readFavoriteLocations(provider.id);
    const isServerId = body.locationId.startsWith("srv-");
    if (isServerId) {
      try {
        const targetResult = await resolveConnectTarget(profile, body.locationId, { locations: [], cities: [], servers: await loadAllServers(), favorites });
        if (targetResult.kind === "favoriteUnavailable") throw new PlaceholderValidationError("favorite location is no longer available");
        if (targetResult.kind === "countryFallback") {
          target = { id: body.locationId, country: targetResult.country, countryName: targetResult.country, connectName: targetResult.connectName };
        } else {
          target = { id: body.locationId, country: targetResult.country, countryName: targetResult.country, connectName: targetResult.connectName };
        }
        resolvedConnectName = targetResult.connectName;
      } catch (error) {
        if (error instanceof UnknownConnectTargetError) throw new PlaceholderValidationError(error.message);
        throw error;
      }
    } else {
    const locations = await fetchLocations(provider, deviceId);
    const cities: { country: string; cities: string[] }[] = [];
    const cityLocations = [...locations];
    for (const location of locations) {
      if (!location.city) continue;
      const group = cities.find((item) => item.country === location.country);
      if (group) { if (!group.cities.includes(location.city)) group.cities.push(location.city); }
      else cities.push({ country: location.country, cities: [location.city] });
    }
    for (const location of locations) {
      if (location.city) continue;
      const countryCode = location.country.toLowerCase();
      if (countryCode !== body.locationId.split("-")[0]?.toLowerCase()) continue;
      let countryCities = readCityList(provider.id, countryCode);
      if (!countryCities && profile.actions.listCities) {
        const action = profile.actions.listCities;
        const cityArgv = resolveArgv(profile, "listCities", { LOCATION: location.country.toUpperCase() }, { LOCATION: [location.country.toUpperCase()] });
        const result = await runOn({ vendor: profile.vendor, binary: profile.binary, resolvedArgv: cityArgv, timeoutMs: action.timeoutMs });
        if (result.exitCode !== 0) throwCommandFailure(provider.id, "city list command failed", result.exitCode ?? -1, pickFailureOutput(result.stderr, result.stdout), { pattern: connectAction.restrictedPattern, operation: "connectToLocation" });
        countryCities = parseCityList(result.stdout, action.table);
        saveCityList(provider.id, countryCode, countryCities);
      }
      if (countryCities) {
        const group = cities.find((item) => item.country === location.country);
        if (group) group.cities.push(...countryCities.filter((city) => !group.cities.includes(city)));
        else cities.push({ country: location.country, cities: countryCities });
        for (const city of countryCities) cityLocations.push({ id: toLocationId(location.country, city), country: location.country, countryName: location.countryName, city, connectName: city });
      }
    }
    let connectTarget;
    try {
      connectTarget = await resolveConnectTarget(profile, body.locationId, { locations: cityLocations, cities, servers: await loadAllServers(), favorites });
    } catch (error) {
      if (error instanceof UnknownConnectTargetError) throw new PlaceholderValidationError(error.message);
      throw error;
    }
    if (connectTarget.kind === "favoriteUnavailable") throw new PlaceholderValidationError("favorite location is no longer available");
    target = cityLocations.find((location) => location.id === body.locationId);
    if (!target) target = { id: body.locationId, country: connectTarget.country, countryName: connectTarget.country, connectName: connectTarget.connectName };
    resolvedConnectName = connectTarget.kind === "cityByName" ? target.connectName : connectTarget.connectName;
    }
    argv = resolveArgv(
      profile,
      "connect",
      { LOCATION: resolvedConnectName },
      { LOCATION: [resolvedConnectName] },
    );
    executed = { action: connectAction, operation: "connectToLocation" };
  } else if (body.connect) {
    if (profile.actions.connectAuto === undefined) {
      throw new PlaceholderValidationError("locationId is required when connect=true");
    }
    argv = resolveArgv(profile, "connectAuto", {});
    executed = { action: profile.actions.connectAuto, operation: "connectAuto" };
  } else {
    argv = resolveArgv(profile, "disconnect", {});
    executed = { action: profile.actions.disconnect, operation: undefined };
  }

  const fallbackFavoriteId = body.connect && body.locationId?.startsWith("srv-") && profile.locationTarget?.unavailableFavorite === "countryFallback" && target && !target.city && readFavoriteLocations(provider.id).some((favorite) => favorite.id === body.locationId) ? body.locationId : undefined;
  if (fallbackFavoriteId) {
    const statusAction = requireAction(profile, "status");
    const statusResult = await runOn({ vendor: profile.vendor, binary: profile.binary, resolvedArgv: resolveArgv(profile, "status", {}), timeoutMs: statusAction.timeoutMs });
    if (isCommandSuccess(statusAction, statusResult) && parseConnectionOutput(profile.outputFormat, statusResult.stdout, profile.output).status === "connected") {
      const disconnectAction = requireAction(profile, "disconnect");
      const disconnected = await runOn({ vendor: profile.vendor, binary: profile.binary, resolvedArgv: resolveArgv(profile, "disconnect", {}), timeoutMs: disconnectAction.timeoutMs });
      if (!isCommandSuccess(disconnectAction, disconnected)) throw new CommandExecutionError("disconnect command failed", disconnected.exitCode ?? -1, pickFailureOutput(disconnected.stderr, disconnected.stdout));
    }
  }

  const result = await runOn({
    vendor: profile.vendor,
    binary: profile.binary,
    resolvedArgv: argv,
    timeoutMs: executed.action.timeoutMs,
  });

  const exitCode = result.exitCode ?? -1;
  appendAuditLog({ action: actionName, provider: provider.id, input: body, exitCode });
  await requestConnectionCheck();

  if (!isCommandSuccess(executed.action, result)) {
    const output = pickFailureOutput(result.stderr, result.stdout);
    if (executed.operation === undefined) {
      throw new CommandExecutionError(`${actionName} command failed`, exitCode, output);
    }
    throwCommandFailure(provider.id, `${actionName} command failed`, exitCode, output, {
      pattern: executed.action.restrictedPattern,
      operation: executed.operation,
    });
  }
  if (fallbackFavoriteId) removeFavoriteLocation(provider.id, fallbackFavoriteId);
  const status = parseConnectionOutput(profile.outputFormat, result.stdout, profile.output);
  // 多段の経路の段は、経路の保存（route.json）を経路サービスが書くため、ここでは保存しない（persist が偽）。
  const persist = options?.persist !== false;
  if (status.status === "connected") {
    // 接続先を指定した接続に加え、自動接続（target無し。接続先を選べないプラン等）でも空の内容で保存する
    // （「接続中であったこと自体」が起動時の接続復元の手がかりになるため）。
    if (persist) saveConnectedLocation(provider.id, target ? { locationId: target.id, country: target.country } : {}, status.location, deviceId);
    if (target) {
      if (persist) saveLastLocationId(provider.id, target.id);
      return { ...status, country: target.country, locationId: target.id };
    }
    return status;
  }
  if (persist) clearConnectedLocation(provider.id);
  return status;
}
