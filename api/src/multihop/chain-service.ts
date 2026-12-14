// 責務: 経路の要求（接続・切断・状態・段変更）と、今の接続系の操作（出口の段コンテナに対する接続・切断・状態）を受け付ける。状態は保存された経路（route.json）から返し、接続状態の唯一の持ち主として、経路の操作と提供元の切替を 1 本の順番待ち（routeQueue）で直列に実行する。HTTP の形式は持たない。

import type { Provider } from "../providers/provider-registry.js";
import type { ConnectionPutBody, ConnectionStatus } from "../schemas/connection.js";
import type { ChainHopStatus, ChainStatus } from "../schemas/connection-chain.js";
import type { ChainSpec } from "./chain-spec.js";
import { routeQueue, type OperationQueue } from "./operation-queue.js";
import type { RouteFailureReason } from "./route-controller.js";
import { loadRoute, type RouteRecord } from "./route-store.js";
import { ChainObservation } from "./connection-monitor.js";
import { getSettings } from "../settings/settings-store.js";

/** 経路サービスの任意の設定。順番待ち・観測・Kill Switch の設定は、本番では共有の入れ物を使い、試験では個別に差し替える。 */
export interface ChainServiceOptions {
  queue?: OperationQueue;
  observation?: ChainObservation;
  killSwitch?: () => boolean;
}

/** 経路 API が HTTP の応答へ写す失敗。statusCode と機械可読な error の種別を持つ。hopIndex は段の指定の並び（0 が入口）。 */
export class ChainRequestError extends Error {
  constructor(readonly statusCode: number, readonly error: string, message: string, readonly hopIndex?: number) {
    super(message);
    this.name = "ChainRequestError";
  }
}

/** 出口の段コンテナに対する今の接続系の操作。実体は ExitRoute（試験では偽を入れる）。 */
export interface ExitOperations {
  /** 選択中の提供元の番号（ID）。 */
  providerId(): string;
  status(): Promise<ConnectionStatus>;
  connect(body: ConnectionPutBody): Promise<ConnectionStatus>;
  /** 出口の接続を、失敗の理由（固定の語）つきで返す。経路 API の接続はこちらを使う。 */
  establish(body: ConnectionPutBody): Promise<ExitEstablishResult>;
  disconnect(provider?: Provider): Promise<ConnectionStatus>;
  /** 起動時の引き継ぎ（保存の経路に従って、接続のまま・張り直し・遮断の継続のいずれかにする）。 */
  resume(): Promise<void>;
}

/** 出口の接続の結果。失敗は固定の理由（段の位置は出口の 1 つ）と、今の接続系と同じ種類の元の例外を持つ。 */
export type ExitEstablishResult =
  | { ok: true; status: ConnectionStatus }
  | { ok: false; reason: RouteFailureReason; error: unknown };

// 失敗の理由ごとの HTTP の状態と、利用者に返す固定の文言（ベンダーの出力は含めない）。
const routeFailureStatus: Record<RouteFailureReason, { statusCode: number; message: string }> = {
  "relogin-required": { statusCode: 422, message: "ログインが必要です" },
  "login-unknown": { statusCode: 422, message: "ログインの状態を確認できませんでした" },
  "plan-unavailable": { statusCode: 422, message: "プランでは選べない接続先です" },
  "placement-failed": { statusCode: 502, message: "出口の段コンテナを準備できませんでした" },
  "chain-apply-failed": { statusCode: 502, message: "通信の経路を適用できませんでした" },
  "connect-failed": { statusCode: 422, message: "接続に失敗しました" },
};

type PlanHop = NonNullable<RouteRecord["plan"]>["exit"];

function assertUniqueHopIds(spec: ChainSpec): void {
  if (new Set(spec.hops.map((hop) => hop.hopId)).size !== spec.hops.length) {
    throw new ChainRequestError(400, "invalid_input", "段の名前（hopId）が重複しています");
  }
}

function toHopStatus(hop: PlanHop, state: "connected" | "disconnected"): ChainHopStatus {
  return {
    position: hop.position,
    hopId: hop.hopId,
    deviceId: hop.deviceId,
    provider: hop.provider,
    selection: hop.selection,
    onFailure: hop.onFailure,
    ...(hop.locationId === undefined ? {} : { locationId: hop.locationId }),
    ...(hop.country === undefined ? {} : { country: hop.country }),
    state,
  };
}

/**
 * 保存された経路と監視の観測値を、API の状態（ChainStatus）へ写す。
 * 段の状態と通信の扱いは、監視（または経路の操作）が観測した値を優先し、無いときは保存の意図から決める（接続中は接続・open、多段の遮断は blocked、それ以外は Kill Switch に従い blocked か direct。段数 1 の遮断も Kill Switch に従う）。
 */
export function toChainStatus(route: RouteRecord, observation: ChainObservation, killSwitch: boolean): ChainStatus {
  const connected = route.intent === "connected";
  const multiHopBlocked = route.intent === "blocked" && (route.plan?.hops.length ?? 0) > 0;
  const intentTraffic = connected ? "open" : multiHopBlocked || killSwitch ? "blocked" : "direct";
  const traffic = observation.traffic ?? intentTraffic;
  const hops = route.plan === undefined ? [] : [...route.plan.hops, route.plan.exit].map((hop) => toHopStatus(hop, observation.hops.get(hop.position) ?? (connected ? "connected" : "disconnected")));
  return {
    state: connected ? "connected" : "disconnected",
    traffic,
    hops,
    ...(route.lastDrop === undefined ? {} : { lastDrop: route.lastDrop }),
  };
}

export class ChainService {
  private readonly queue: OperationQueue;
  private readonly observation: ChainObservation;
  private readonly killSwitch: () => boolean;

  /** 既定は経路と切替の共通の順番待ち、観測は新しい入れ物、Kill Switch は全体の設定。 */
  constructor(private readonly exit: ExitOperations, options: ChainServiceOptions = {}) {
    this.queue = options.queue ?? routeQueue;
    this.observation = options.observation ?? new ChainObservation();
    this.killSwitch = options.killSwitch ?? (() => getSettings().killSwitch);
  }

  /**
   * 経路の接続を要求する。入口のある指定は、出口の操作の前に未対応として 422 で拒否する（入口の接続は後の作業）。
   * 入口の無い指定は、選択中の提供元の出口を、接続先の指定（無ければ自動接続）で接続する。保存される経路は接続の処理が書く。
   */
  async connect(spec: ChainSpec): Promise<ChainStatus> {
    assertUniqueHopIds(spec);
    if (spec.hops.length > 0) throw new ChainRequestError(422, "unsupported_hops", "入口を含む経路は、まだ接続できません");
    if (spec.exit.provider !== undefined && spec.exit.provider !== this.exit.providerId()) {
      throw new ChainRequestError(422, "unsupported_exit_provider", "選択中の提供元と違う出口は、まだ接続できません");
    }
    const body = { connect: true, ...(spec.exit.locationId === undefined ? {} : { locationId: spec.exit.locationId }) };
    const result = await this.queue.run(() => this.exit.establish(body));
    if (!result.ok) {
      const { statusCode, message } = routeFailureStatus[result.reason];
      // 段の位置は出口の 1 つ（入口がないため hopIndex は 0）。
      throw new ChainRequestError(statusCode, result.reason, message, 0);
    }
    return this.status();
  }

  /** 経路の切断を要求する。経路が切断の意図なら何もせず切断を返す。それ以外（接続中・遮断中）は出口の切断を行う。 */
  async disconnect(): Promise<ChainStatus> {
    if (loadRoute().route.intent !== "disconnected") await this.exitDisconnect();
    return this.status();
  }

  /** 経路の状態を、保存された経路から返す。proxy には問い合わせない。 */
  async status(): Promise<ChainStatus> {
    return toChainStatus(loadRoute().route, this.observation, this.killSwitch());
  }

  /** 出口の接続状態を、順番待ちの後に出口の段コンテナで取得する。 */
  exitStatus(): Promise<ConnectionStatus> {
    return this.queue.run(() => this.exit.status());
  }

  /** 出口の接続（段数 1 の経路の確立）を、順番待ちの後に行う。 */
  exitConnect(body: ConnectionPutBody): Promise<ConnectionStatus> {
    return this.queue.run(() => this.exit.connect(body));
  }

  /** 起動時の引き継ぎを、順番待ちの中で行う（監視の開始より前に呼ぶ）。 */
  resume(): Promise<void> {
    return this.queue.run(() => this.exit.resume());
  }

  /** 出口の切断（経路全体の切断）を、順番待ちの後に行う。 */
  exitDisconnect(): Promise<ConnectionStatus> {
    return this.queue.run(() => this.exit.disconnect());
  }

  /**
   * 指定の提供元の経路を切断する（提供元の切替の中で使う）。順番待ちの中から呼ぶため、ここでは順番待ちに入れない。
   * 失敗は例外で投げ、呼び出し元は提供元の選択を変えない。
   */
  async disconnectOf(provider: Provider): Promise<void> {
    await this.exit.disconnect(provider);
  }

  /**
   * 段の変更を要求する。ランダム・プロバイダ選択の段は読み取り専用として拒否し、理由を返す（要件 2.5）。
   * 手動選択の段の変更は、経路の再接続（POST）で行う。この口では受け付けない。
   */
  async changeHop(position: number, _selection: "random" | "provider" | "manual"): Promise<never> {
    const hop = (await this.status()).hops.find((item) => item.position === position);
    if (!hop) throw new ChainRequestError(404, "hop_not_found", "段が見つかりません");
    if (hop.selection !== "manual") {
      throw new ChainRequestError(409, "hop_read_only", "ランダムまたはプロバイダ選択で決まった段の接続先は変更できません");
    }
    throw new ChainRequestError(409, "chain_reconnect_required", "手動選択の段を変えるには、経路を接続し直してください");
  }
}
