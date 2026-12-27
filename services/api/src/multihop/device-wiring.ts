// 責務: 本番の DeviceService を組み立てる。段コンテナの依頼の口、ログイン・状態・ログアウト（session-service）、経路の使用中の判定（保存された経路）、段コンテナ操作の順番待ち（経路と共通の routeQueue）を繋ぐ。

import { join } from "node:path";
import { fetchHopCandidates } from "../locations/location-catalog.js";
import { findProvider, getProviders } from "../providers/provider-registry.js";
import { stateDir } from "../providers/provider-state-paths.js";
import { sessionLogin, sessionLogout, sessionStatus } from "../session/session-service.js";
import { DeviceRegistry } from "./device-registry.js";
import { DeviceService, productionSlotRequest } from "./device-service.js";
import { routeQueue } from "./operation-queue.js";
import { loadRoute } from "./route-store.js";
import { checkStageAccount } from "./stage-account.js";

/** 接続中・遮断中の経路が使っている段の番号。切断済みの経路と、途中の段までの稼働でつながっていない段は使用中ではない（ログインし直せるように）。 */
function usedDeviceIds(): Set<string> {
  const { route } = loadRoute();
  if (route.intent === "disconnected" || route.plan === undefined) return new Set();
  return new Set([...route.plan.hops, route.plan.exit].slice(0, route.reached).map((stage) => stage.deviceId));
}

/** 接続中・遮断中の多段の経路が使っている段の番号（段数 1 の経路は含まない）。起動時の出口の準備は、これを待機へ置き直さない。 */
export function multiHopDeviceIds(): Set<string> {
  const { route } = loadRoute();
  if (route.multiHop !== true || route.intent === "disconnected" || route.plan === undefined) return new Set();
  return new Set([...route.plan.hops, route.plan.exit].map((stage) => stage.deviceId));
}

// 本番の DeviceService は 1 つだけ作る。起動時の出口の準備と HTTP API が、同じ登録（devices.json の内容）を共有するため。別々に持つと、後から書いた側が先の登録を消す。
let shared: DeviceService | undefined;

/** 本番の DeviceService を返す（同じ instance を返す）。 */
export function createProductionDeviceService(): DeviceService {
  shared ??= buildProductionDeviceService();
  return shared;
}

function buildProductionDeviceService(): DeviceService {
  return new DeviceService({
    registry: new DeviceRegistry(join(stateDir(), "devices.json")),
    slot: productionSlotRequest(),
    providerIds: () => getProviders().map((provider) => provider.id),
    findProvider,
    session: { status: sessionStatus, login: sessionLogin, logout: sessionLogout },
    usedDeviceIds,
    exclusive: (task) => routeQueue.run(task),
    fetchCandidates: fetchHopCandidates,
    checkAccount: checkStageAccount,
    keptDeviceIds: multiHopDeviceIds,
  });
}
