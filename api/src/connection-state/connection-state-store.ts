// 責務: 既存接続状態の読み書きを経路の保存（route.json）へ委譲し、既存形式への互換変換を行う。
// 実CLIの`status`は国コードではなく都市名しか出力しないため（例: "Connected to TOKYO in TUN mode"）、
// APIが接続成功時に要求した接続先を保存し、`GET /v1/connection`で返す。
// Web UIのリロード・別端末からの閲覧でも接続先を表示できるよう、クライアントではなくAPI側（データボリューム）に保存する。
// 切断で消える「現在の接続先」であり、切断後も残る「最後に接続した接続先」は locations/last-location-store.ts が担う。
// 単一JSONファイルへのread-modify-write（低頻度更新のため。settings-store.tsと同方針で競合は考慮しない）。
// 【Phase 16】接続先を指定しない接続（自動接続。接続先を選べないプラン等）でも、国・接続先IDを持たない空の内容
// （`{}`）で保存する。「接続中であったこと自体」が、起動時の接続復元（restore-connection.ts）が
// 再接続すべきかを判定する唯一の手がかりになるため。

import { deviceIdFor } from "../multihop/device-service.js";
import { loadRoute, saveRoute, singleExitRoute, type RouteRecord } from "../multihop/route-store.js";
import type { ConnectionStatus } from "../schemas/connection.js";

type ExitPlan = NonNullable<RouteRecord["plan"]>["exit"];

/** 接続中の出口の段を返す。deviceId を指定したときは、その番号の段だけ。接続中でなければ undefined。 */
function storedExit(providerId: string, deviceId?: string): ExitPlan | undefined {
  const { route } = loadRoute();
  if (route.intent !== "connected" || route.plan === undefined) return undefined;
  const exit = route.plan.exit;
  if (exit.provider !== providerId) return undefined;
  if (deviceId !== undefined && exit.deviceId !== deviceId) return undefined;
  return exit;
}

export interface StoredConnection {
  // 接続時に要求した国コード。自動接続（接続先を指定しない）で保存した場合はundefined。
  country?: string;
  // 接続先ID（locations/location-id.ts）。Phase 8より前に保存されたファイル・自動接続には無い。
  locationId?: string;
  // 接続成功時にCLIが報告した接続先の都市名。読み取れなかった場合はundefined。
  location?: string;
}

/**
 * 目的: 保存済みの接続情報を読み出す。
 * 入力: providerId(対象のベンダーID)。
 * 出力: 保存内容。未保存・破損（JSON不正・形状不正）の場合はundefined（国を表示しないだけで動作は継続する）。
 * 用途: `reconcileLocation`（このファイル内）に加え、起動時の接続復元（restore-connection.ts、Phase 16）が
 *      「直前のプロセス終了時点で接続中だった接続先」を読み出すために使う。
 */
export function getStoredConnection(providerId: string): StoredConnection | undefined {
  const exit = storedExit(providerId);
  if (!exit) return undefined;
  return { country: exit.country, location: exit.name, locationId: exit.locationId };
}

/**
 * 目的: 接続成功時に、要求した接続先（ID・国コード。自動接続なら空）と、CLIが報告した都市名を保存する。
 * 入力: providerId(対象のベンダーID), requested(接続時に要求した接続先の`{ locationId, country }`。
 *       自動接続で接続先を指定していない場合は空オブジェクト), location(CLIが報告した都市名。不明ならundefined)。
 * 副作用: ベンダー別の保存ファイルへ書き込む（ディレクトリが無ければ作成）。
 * 例: saveConnectedLocation("vendora", { locationId: "jp-tokyo", country: "jp" }, "TOKYO")
 *     saveConnectedLocation("vendorb", {}, undefined) // 自動接続（接続先の指定なし）
 */
export function saveConnectedLocation(
  providerId: string,
  requested: { locationId?: string; country?: string },
  location: string | undefined,
  deviceId?: string,
): void {
  saveRoute(singleExitRoute("connected", {
    provider: providerId,
    deviceId: deviceId ?? deviceIdFor({ provider: providerId, role: "exit" }),
    ...(requested.locationId ? { locationId: requested.locationId } : {}),
    ...(requested.country ? { country: requested.country } : {}),
    ...(location ? { name: location } : {}),
  }));
}

/**
 * 目的: 保存済みの接続情報を消去する（切断時・切断の観測時・接続先の不一致時）。
 * 入力: providerId(対象のベンダーID)。
 * 副作用: ベンダー別の保存ファイルを削除する。無ければ何もしない。
 */
export function clearConnectedLocation(providerId: string): void {
  const { route } = loadRoute();
  // 遮断の意図は消さない（接続状態の観測で遮断を解かないため。遮断を解くのは利用者の切断）。
  if (route.intent !== "connected" || route.plan?.exit.provider !== providerId) return;
  saveRoute({ version: 1, intent: "disconnected" });
}

/**
 * 目的: CLIから観測した接続状態に、保存済みの国コード・接続先IDを突き合わせて付与する。
 * 入力: providerId(対象のベンダーID), observed(`status`コマンド出力から得た接続状態)。
 * 出力: 接続中かつ保存済みの接続先と整合すれば`country`（と、保存されていれば`locationId`）を付与した状態。
 *       それ以外は付与なし。
 * 副作用（整合性維持）: 接続先の都市名が保存時と異なる（別経路で再接続された）場合は、古い接続先を返し続けないよう
 *   保存内容を消去する（切断の観測では消さない）。都市名がどちらかで不明な場合は判定できないため
 *   保存内容を信頼する。
 * 例: reconcileLocation("vendora", { status: "connected", location: "TOKYO" })
 *     // => { status: "connected", location: "TOKYO", country: "jp", locationId: "jp-tokyo" }
 */
export function reconcileLocation(providerId: string, observed: ConnectionStatus, deviceId?: string): ConnectionStatus {
  // 切断の観測では保存内容（経路の計画）を消さない。切断した段の位置を状態に返すため、切断の処理は出口の切断の処理（監視・状態取得と共通）が行う。
  if (observed.status !== "connected") return observed;
  const exit = storedExit(providerId, deviceId);
  if (!exit) return observed;
  const stored = { country: exit.country, location: exit.name, locationId: exit.locationId };
  if (stored.location && observed.location && stored.location !== observed.location) {
    clearConnectedLocation(providerId);
    return observed;
  }
  return {
    ...observed,
    ...(stored.country ? { country: stored.country } : {}),
    ...(stored.locationId ? { locationId: stored.locationId } : {}),
  };
}
