// 責務: 試験用の経路サービスを作る。常駐処理の配置・proxy の経路の適用・ログイン確認だけを偽にし、CLI の呼び出しは実物の処理（proxy-client の模擬の上）で行う。

import { createChainService } from "./chain-wiring.js";
import type { ChainService } from "./chain-service.js";
import type { ExitRouteDeps } from "./exit-route.js";

/** 試験用の経路サービス。段の配置は即座に成功し、経路の適用は成功し、ログインは確認済みとする。overrides で個別の口を差し替えられる。 */
export function createTestChainService(overrides: Partial<ExitRouteDeps> = {}): ChainService {
  return createChainService({
    slot: { place: async () => ({ status: "done" as const }) },
    applyChain: async () => ({ ok: true as const }),
    checkStage: async () => ({ login: "loggedIn" as const, restricted: false }),
    ...overrides,
  });
}
