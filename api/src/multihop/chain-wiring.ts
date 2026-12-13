// 責務: 本番の API に結び付ける経路サービスを作る。proxy の制御口と段コンテナの依頼はまだ API から接続していないため、接続の要求は 501 で拒否する。切断は、保存済みの経路があれば 501、経路がなければ 200（切断の状態）を返す。状態の取得は保存内容を返す。

import { ChainService } from "./chain-service.js";

/** 本番の経路サービスを作る。制御口を接続するまでは、接続系の要求を 501 とする。 */
export function createProductionChainService(): ChainService {
  return new ChainService();
}
