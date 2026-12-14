// 責務: 経路の要求（接続・切断・状態・段変更の拒否）と、今の接続系の操作（出口の段コンテナに対する接続・切断・状態）を受け付ける。接続状態の持ち主であり、経路の操作と提供元の切替は 1 本の順番待ち（routeQueue）で直列に実行する。HTTP の形式は持たない。

import type { Provider } from "../providers/provider-registry.js";
import type { ConnectionPutBody, ConnectionStatus } from "../schemas/connection.js";
import { getChainStatus, type ChainStatus } from "./chain-state-store.js";
import type { ChainSpec } from "./chain-spec.js";
import { routeQueue, type OperationQueue } from "./operation-queue.js";

/** 経路 API が HTTP の応答へ写す失敗。statusCode と機械可読な error の種別を持つ。hopIndex は段の指定の並び（0 が入口）。 */
export class ChainRequestError extends Error {
  constructor(readonly statusCode: number, readonly error: string, message: string, readonly hopIndex?: number) {
    super(message);
    this.name = "ChainRequestError";
  }
}

/** 出口の段コンテナに対する今の接続系の操作。実体は ExitRoute（試験では偽を入れる）。 */
export interface ExitOperations {
  status(): Promise<ConnectionStatus>;
  connect(body: ConnectionPutBody): Promise<ConnectionStatus>;
  disconnect(provider?: Provider): Promise<ConnectionStatus>;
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
  /** exit が無ければ今の接続系の操作は 501（制御口が未接続）。queue は既定で経路と切替の共通の順番待ち。 */
  constructor(private readonly exit?: ExitOperations, private readonly queue: OperationQueue = routeQueue) {}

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

  /** 出口の接続状態を、順番待ちの後に出口の段コンテナで取得する。 */
  exitStatus(): Promise<ConnectionStatus> {
    return this.queue.run(() => this.requireExit().status());
  }

  /** 出口の接続（段数 1 の経路の確立）を、順番待ちの後に行う。 */
  exitConnect(body: ConnectionPutBody): Promise<ConnectionStatus> {
    return this.queue.run(() => this.requireExit().connect(body));
  }

  /** 出口の切断（経路全体の切断）を、順番待ちの後に行う。 */
  exitDisconnect(): Promise<ConnectionStatus> {
    return this.queue.run(() => this.requireExit().disconnect());
  }

  /**
   * 指定の提供元の経路を切断する（提供元の切替の中で使う）。順番待ちの中から呼ぶため、ここでは順番待ちに入れない。
   * 失敗は例外で投げ、呼び出し元は提供元の選択を変えない。
   */
  async disconnectOf(provider: Provider): Promise<void> {
    await this.requireExit().disconnect(provider);
  }

  private requireExit(): ExitOperations {
    if (this.exit === undefined) throw new ChainRequestError(501, "chain_control_unavailable", "経路の操作を行う制御口がまだ接続されていません");
    return this.exit;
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
