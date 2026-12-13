// 責務: 経路の要求（接続・切断・状態・段変更の拒否）を受け付ける。いまは状態の取得と、要求の検査・拒否だけを行う。接続の実行は proxy と段コンテナの制御口を接続する後続の作業で追加する。HTTP の形式は持たない。

import type { ChainSpec } from "./chain-spec.js";
import { getChainStatus, type ChainStatus } from "./chain-state-store.js";

/** 経路 API が HTTP の応答へ写す失敗。statusCode と機械可読な error の種別を持つ。hopIndex は段の指定の並び（0 が出口の 1 つ前）。 */
export class ChainRequestError extends Error {
  constructor(readonly statusCode: number, readonly error: string, message: string, readonly hopIndex?: number) {
    super(message);
    this.name = "ChainRequestError";
  }
}

function assertUniqueHopIds(spec: ChainSpec): void {
  if (new Set(spec.hops.map((hop) => hop.hopId)).size !== spec.hops.length) {
    throw new ChainRequestError(400, "invalid_input", "段の名前（hopId）が重複しています");
  }
}

/** 保存された経路の状態を返す。保存が無ければ切断を返す。 */
function storedStatus(): ChainStatus {
  return getChainStatus() ?? { state: "disconnected", hops: [] };
}

export class ChainService {
  /** 経路の接続を要求する。段名を検査したうえで、制御口が未接続のため 501 を返し、何も始めない。 */
  async connect(spec: ChainSpec): Promise<ChainStatus> {
    assertUniqueHopIds(spec);
    throw new ChainRequestError(501, "chain_control_unavailable", "経路の接続を行う制御口がまだ接続されていません");
  }

  /** 接続中の経路の切断を要求する。接続済みの経路がなければ切断の状態を返す。ある場合は制御口が未接続のため 501 を返し、保存された状態は変えない。 */
  async disconnect(): Promise<ChainStatus> {
    const current = storedStatus();
    const idle = current.state === "disconnected" && current.hops.length === 0;
    if (idle) return { state: "disconnected", hops: [] };
    throw new ChainRequestError(501, "chain_control_unavailable", "経路の切断を行う制御口がまだ接続されていません");
  }

  /** 経路の状態を保存された内容のまま返す。proxy には問い合わせない。 */
  async status(): Promise<ChainStatus> {
    return storedStatus();
  }

  /**
   * 段の変更を要求する。ランダム・プロバイダ選択の段は読み取り専用として拒否し、理由を返す（要件 2.5）。
   * 手動選択の段の変更は、経路の再接続（POST）で行う。この口では受け付けない。
   */
  async changeHop(position: number, _selection: "random" | "provider" | "manual"): Promise<never> {
    const hop = getChainStatus()?.hops.find((item) => item.position === position);
    if (!hop) throw new ChainRequestError(404, "hop_not_found", "段が見つかりません");
    if (hop.selection !== "manual") {
      throw new ChainRequestError(409, "hop_read_only", "ランダムまたはプロバイダ選択で決まった段の接続先は変更できません");
    }
    throw new ChainRequestError(409, "chain_reconnect_required", "手動選択の段を変えるには、経路を接続し直してください");
  }
}
