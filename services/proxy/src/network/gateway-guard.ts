// 責務: Gateway guard の状態遷移を 1 か所（commitState）に集め、設定反映・遮断中の印・健康の回復・lease 更新を管理する。遮断中の印があるときは、設定に関わらず BLOCK を保つ。BLOCK の要求より前に発行された書き込みは、遅れて実行されても BLOCK に戻す。

import {
  buildGuardLeaseRefreshBatch,
  buildGuardStateBatch,
  GUARD_LEASE_TIMEOUT_SECONDS,
  type GuardState,
} from "./guard-ruleset.js";
import type { BlockedMarkerStore } from "./blocked-marker.js";
import { runNftScript, type NftResult } from "./nft-client.js";
import { settleWithin } from "./settle-within.js";

export type GatewayGuardState = GuardState | "UNKNOWN";

export interface GatewayGuardSettings {
  killSwitch: boolean;
  transparentGatewayEnabled: boolean;
}

export interface GatewayGuardStatus {
  state: GatewayGuardState;
  healthy: boolean;
  leaseValid: boolean;
  lastUpdatedAt: string | null;
}

export interface GatewayGuardOptions {
  intervalMs?: number;
  now?: () => Date;
  listenerAvailable?: boolean;
  onEvent?: (event: Record<string, unknown>) => void;
  // 遮断中の印の読み取り。印があれば、設定に関わらず BLOCK を保つ。省略時は印が無いものとして扱う。
  blockedMarker?: Pick<BlockedMarkerStore, "isBlocked">;
  // 印の読み取りの期限（ミリ秒）。期限までに返らなければ、読み取り不能として「印あり」にする。
  markerReadTimeoutMs?: number;
}

// 印の読み取りの結果。読み取りに失敗・期限切れのものは「印あり」と同じ扱い（unknown は遮断側へ倒す）。
type MarkerReading = "marked" | "clear" | "unknown";

// commitState の結果。wanted は要求が決めた状態、written は実際に nft に書けた状態（LEASE の要求が BLOCK に落ちる・無効化で BLOCK に戻ることがある）。
interface CommitResult {
  wanted: GuardState;
  written: GuardState;
}

// commitState の指定。decide は印の読み取り結果から書く状態を決める（undefined なら何も書かない）。
interface CommitSpec {
  decide: (marked: boolean) => GuardState | undefined;
  // 要求の時点の世代。途中で失敗が通知されていたら、LEASE は書かない。
  generation: number;
  // 要求の時点の BLOCK 要求の番号（epoch）。要求の後に BLOCK が発行されていたら、OFF/LEASE は書かず BLOCK にする。
  epoch: number;
  // 要求の途中で一度でも「印あり・読み取り不能」と判断したなら true。以後の印の読み取りの結果で、BLOCK の要求を緩めない。
  requireBlock?: boolean;
  // LEASE を書くときの batch（省略時は状態の batch）。
  leaseBatch?: string;
  // 停止中でも書く（停止時の lease 失効だけが使う）。
  allowWhileStopping?: boolean;
  events: { ok: string; error: string };
}

const LEASE_REFRESH_INTERVAL_MS = 1000;
const MARKER_READ_TIMEOUT_MS = 1000;

export class GatewayGuard {
  private state: GatewayGuardState = "UNKNOWN";
  private healthy = false;
  private listenerAvailable: boolean;
  private settings: GatewayGuardSettings | undefined;
  private lastUpdatedAt: string | null = null;
  private leaseExpiryTimer: ReturnType<typeof setTimeout> | undefined;
  private queue: Promise<void> = Promise.resolve();
  private stopping = false;
  // 健康を失った回数。回復の要求より後に失敗が通知されたことを、後から走る操作の時点で見分けるために使う。
  private healthGeneration = 0;
  // BLOCK の要求の番号。BLOCK の要求（印の保存を伴う遮断の入口・強制の遮断・無効化）のたびに増える。要求より前の OFF/LEASE/再評価は、この番号が変わったら無効。
  private blockEpoch = 0;
  // 保持中の BLOCK。BLOCK の要求（遮断の入口・強制の遮断・起動時の印あり）が成功したら立つ。印の消去の後の再評価でだけ下ろす。
  // 立っている間は、印の読み取り結果に関わらず BLOCK 以外を書かない（印と同じ扱い）。保存が終わる前に BLOCK が確認された場合の穴を塞ぐ。
  private heldBlock = false;
  // 結果が不明（実行の例外）の書き込みが、まだ確認されていないか。初期の状態（何も書いていない）とは区別する。
  private unknownWrite = false;
  // タイマー由来の lease 更新が、待機中または実行中である（同種の処理を積み増さない。完了時に必ず下ろす）。
  private refreshInFlight = false;
  // 直近の nft 書き込みの失敗の標準エラー（停止時の失効の失敗を、原因つきで返すために使う）。
  private lastWriteError = "";
  private readonly blockedMarker: Pick<BlockedMarkerStore, "isBlocked"> | undefined;
  private readonly interval: ReturnType<typeof setInterval>;
  private readonly options: Required<Pick<GatewayGuardOptions, "intervalMs" | "now" | "markerReadTimeoutMs">> & Pick<GatewayGuardOptions, "onEvent">;

  constructor(
    private readonly lanIface: string,
    private readonly runNft: (script: string) => Promise<NftResult> = runNftScript,
    options: GatewayGuardOptions = {},
  ) {
    this.options = {
      intervalMs: options.intervalMs ?? LEASE_REFRESH_INTERVAL_MS,
      now: options.now ?? (() => new Date()),
      markerReadTimeoutMs: options.markerReadTimeoutMs ?? MARKER_READ_TIMEOUT_MS,
      onEvent: options.onEvent,
    };
    this.listenerAvailable = options.listenerAvailable ?? true;
    this.blockedMarker = options.blockedMarker;
    // 初回 settings 前は timer が動いても何も適用せず、既存 guard state に触れない。
    this.interval = setInterval(() => {
      if (this.stopping || this.refreshInFlight) return;
      this.refreshInFlight = true;
      void this.enqueue(async () => {
        try {
          await this.refreshLease();
        } finally {
          this.refreshInFlight = false;
        }
      });
    }, this.options.intervalMs);
  }

  /**
   * 目的: 起動時、または遮断の入口で、遮断中の印があれば BLOCK を確認する（印が無ければ何もしない）。
   * 入力: なし（印は blockedMarker から読む）。
   * 出力: BLOCK を確認できたら true。印が無ければ nft に触らず false。
   * 失敗時の方針: 印を読めないときは遮断中として扱う。BLOCK の適用に失敗したら false を返し、健康ではないとする。
   */
  holdBlockedIfMarked(): Promise<boolean> {
    // BLOCK の要求は、要求より前の OFF/LEASE/再評価を無効にする（キューに入る前に番号を進める）。
    this.blockEpoch += 1;
    const epoch = this.blockEpoch;
    return this.enqueue(async () => {
      const result = await this.commitState({ decide: (marked) => (marked ? "BLOCK" : undefined), generation: this.healthGeneration, epoch, events: HOLD_EVENTS });
      if (result?.written === "BLOCK") this.heldBlock = true;
      return result?.written === "BLOCK";
    });
  }

  /**
   * 目的: 印の有無に関わらず BLOCK を適用する（保存できなかった遮断の失敗時に使う。fail-closed）。
   * 入力: なし。
   * 出力: BLOCK を適用し確認できたら true。
   * 失敗時の方針: 適用に失敗したら false（健康ではないとする）。
   */
  holdBlocked(): Promise<boolean> {
    this.blockEpoch += 1;
    const epoch = this.blockEpoch;
    return this.enqueue(async () => {
      const result = await this.commitState({ decide: () => "BLOCK", generation: this.healthGeneration, epoch, events: HOLD_EVENTS });
      if (result?.written === "BLOCK") this.heldBlock = true;
      return result?.written === "BLOCK";
    });
  }

  /**
   * 目的: いま guard が BLOCK か（最後に確定した書き込みが BLOCK）。遮断の応答を返す直前の確認に使う。保持フラグ（heldBlock）は書き込みの判断に使い、ここでは読まない（健康が失われた後の BLOCK の再適用も含めるため）。
   * 入力: なし（メモリ上の値だけを読む）。
   * 出力: 保持中なら true。
   */
  holdsBlock(): boolean {
    return this.state === "BLOCK";
  }

  /**
   * 目的: 要求より前に発行された OFF/LEASE/再評価の書き込みを無効にする（期限切れの後始末で使う）。無効になった書き込みは、実行前なら BLOCK に、実行後なら BLOCK に戻す。
   * 入力: なし。
   * 出力: なし（即時。書き込みは直列の処理の中で判断される）。
   */
  invalidatePendingWrites(): void {
    this.blockEpoch += 1;
  }

  /**
   * 目的: Gateway ruleset を適用し、成功したときだけ guard の状態を設定から決めて反映する。遮断中の印があれば、先に BLOCK を確認する。
   * 入力: settings（ユーザ向け設定）、applyGatewayRuleset（Gateway 規則の適用。成功なら true）。
   * 出力: 設定どおりの状態を適用し健康なら true（印による BLOCK も、適用できたなら true。API の応答を 503 にしない）。
   * 失敗時の方針: BLOCK や Gateway 規則が失敗したら、開放側の規則は入れずに false を返す。途中で失敗・BLOCK が通知されたら健康にしない。
   */
  applySettings(settings: GatewayGuardSettings, applyGatewayRuleset: () => Promise<boolean>): Promise<boolean> {
    if (this.stopping) return Promise.resolve(false);
    // 要求の時点の BLOCK 番号。Gateway 規則の適用の前後で BLOCK が割り込んだら、設定どおりの状態は書かない。
    const epoch = this.blockEpoch;
    return this.enqueue(async () => {
      if (this.stopping) return false;
      // 反映の途中で失敗が通知されたかを、この操作の終わりに確かめるための世代。
      const generation = this.healthGeneration;
      const decide = (marked: boolean): GuardState => (marked ? "BLOCK" : settledStateFor(settings));
      const applyGateway = async (): Promise<boolean> => {
        try {
          if (await applyGatewayRuleset()) return true;
        } catch (error) {
          this.emit({
            event: "gateway_guard_gateway_apply_error",
            state: this.state,
            lastUpdatedAt: this.lastUpdatedAt,
            message: error instanceof Error ? error.message : String(error),
          });
        }
        this.loseHealth();
        this.emit({ event: "gateway_guard_gateway_apply_failed", state: this.state, lastUpdatedAt: this.lastUpdatedAt });
        return false;
      };

      // Gateway 規則の適用（設定側の nft）の直前に、印と BLOCK 番号を確かめる。印があるか、BLOCK が割り込んでいれば、
      // BLOCK を確認してから Gateway 規則を適用する（設定側の nft と BLOCK の要求を直列に並べる）。
      // 読み取りは非同期。読んだ後に、印なし・番号が要求の時点のまま・保持中の BLOCK が無いことを確かめる（読む前の比較では足りない）。
      const reading = await this.readMarker();
      const ready = reading === "clear" && epoch === this.blockEpoch && !this.heldBlock;
      let result: CommitResult | undefined;
      if (!ready) {
        result = await this.commitState({ decide, generation, epoch: this.blockEpoch, requireBlock: true, events: APPLY_EVENTS });
        if (result === undefined || !(await applyGateway())) return false;
      } else {
        if (!(await applyGateway())) return false;
        result = await this.commitState({ decide, generation, epoch, events: APPLY_EVENTS });
      }
      if (result === undefined) return false;
      this.settings = settings;
      return result.wanted === result.written && generation === this.healthGeneration && (this.healthy || result.written === "BLOCK");
    });
  }

  /**
   * 目的: 遮断中の印が消えた後などに、保存された設定から状態を決め直して適用する。
   * 入力: なし（設定は直近に成功した applySettings の値、印は blockedMarker から読む）。
   * 出力: 設定どおりの状態を適用し健康なら true。設定がまだ無いとき・印が残るとき・失敗のときは false。
   * 失敗時の方針: nft の失敗は不健康にして false を返す。LEASE は listener と世代と BLOCK 番号を確かめてから書く。
   */
  reconcileBlockedMarker(): Promise<boolean> {
    if (this.stopping) return Promise.resolve(false);
    // 回復と同じく、要求の時点の世代と BLOCK 番号で始める。要求の後に失敗・BLOCK が通知されていたら、nft に入れずに false を返す。
    const generation = this.healthGeneration;
    const epoch = this.blockEpoch;
    return this.enqueue(async () => {
      if (this.stopping || this.settings === undefined || generation !== this.healthGeneration) return false;
      const settings = this.settings;
      // 印の消去の後の再評価を始めるときだけ、保持中の BLOCK を下ろす（それ以外の経路では下ろさない）。
      this.heldBlock = false;
      const result = await this.commitState({
        decide: (marked) => (marked ? "BLOCK" : settledStateFor(settings)),
        generation,
        epoch,
        events: RECONCILE_EVENTS,
      });
      const released = result !== undefined && result.wanted === result.written && result.written !== "BLOCK" && this.healthy;
      this.heldBlock = !released;
      return result !== undefined && result.wanted === result.written && this.healthy;
    });
  }

  /** 現在の guard 状態を status endpoint 用に読み取る。 */
  getStatus(): GatewayGuardStatus {
    return {
      state: this.state,
      healthy: this.healthy,
      // 健康でない lease は有効と見せない（healthy=false かつ leaseValid=true の状態を作らない）。
      leaseValid: this.state === "LEASE" && this.healthy && this.lastUpdatedAt !== null &&
        this.options.now().getTime() < Date.parse(this.lastUpdatedAt) + GUARD_LEASE_TIMEOUT_SECONDS * 1000,
      lastUpdatedAt: this.lastUpdatedAt,
    };
  }

  /** Gateway ruleset の検証失敗など、外部で健康条件を失ったとき lease 更新を止める。 */
  markUnhealthy(reason: string): void {
    if (this.stopping) return;
    // 健康が既に失われていても、待機中の回復は失敗より前の要求として無効にする。
    this.healthGeneration += 1;
    if (!this.healthy) return;
    this.healthy = false;
    this.emit({ event: "gateway_guard_unhealthy", state: this.state, lastUpdatedAt: this.lastUpdatedAt, reason });
    this.scheduleLeaseExpiryEvent();
  }

  /** listener 稼働状態を Gateway reconcile とは独立した健康条件として反映する。 */
  setListenerAvailable(available: boolean): void {
    if (this.stopping || this.listenerAvailable === available) return;
    this.listenerAvailable = available;
    if (!available) {
      this.markUnhealthy("gateway_listener_unavailable");
      return;
    }
    if (this.settings !== undefined) this.handleGatewayReconcileResult(true);
  }

  /** Gateway の再構成結果を受け、失敗時は停止し、回復成功時は guard と lease を再適用する。 */
  handleGatewayReconcileResult(ok: boolean, error?: string): void {
    if (this.stopping) return;
    if (!ok) {
      this.markUnhealthy(error ?? "gateway_reconcile_failed");
      return;
    }
    if (this.healthy || this.settings === undefined) return;

    // 回復は要求の時点の世代と BLOCK 番号で始める。キューで待つ間や nft の実行中に失敗・BLOCK が通知されたら、回復は健康に戻さない。
    const generation = this.healthGeneration;
    const epoch = this.blockEpoch;
    void this.enqueue(async () => {
      if (this.stopping || this.healthy || !this.listenerAvailable || this.settings === undefined) return;
      if (generation !== this.healthGeneration) return;
      const settings = this.settings;
      await this.commitState({
        decide: (marked) => (marked ? "BLOCK" : settledStateFor(settings)),
        generation,
        epoch,
        events: RECOVERY_EVENTS,
      });
    });
  }

  /** timer を停止する。プロセスの signal と server close の順序は停止 guard が管理する。 */
  close(): void {
    clearInterval(this.interval);
    this.clearLeaseExpiryTimer();
  }

  /** 新しい guard 操作を止め、すでに開始した直列処理が終わるまで待つ。 */
  beginShutdown(): Promise<void> {
    this.stopping = true;
    clearInterval(this.interval);
    this.clearLeaseExpiryTimer();
    return this.queue;
  }

  /** 通常停止時に lease を即時失効させる。OFF/BLOCK では nft state を変更しない。 */
  async expireLeaseForShutdown(): Promise<void> {
    await this.beginShutdown();
    await this.enqueue(async () => {
      this.clearLeaseExpiryTimer();
      // lease が残りうる状態（LEASE・結果不明）のときだけ BLOCK を試行する。BLOCK と OFF は lease を残さない。
      if (this.state !== "LEASE" && !this.unknownWrite) return;
      const result = await this.commitState({
        decide: () => "BLOCK",
        generation: this.healthGeneration,
        epoch: this.blockEpoch,
        allowWhileStopping: true,
        events: SHUTDOWN_EVENTS,
      });
      if (result?.written !== "BLOCK") throw new Error(this.lastWriteError || "gateway guard lease expiration failed");
    });
  }

  private enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation, operation);
    this.queue = result.then(() => undefined, () => undefined);
    return result;
  }

  // 健康を失ったことを記録する（待機中の回復を無効にするため、世代も進める）。
  private loseHealth(): void {
    this.healthGeneration += 1;
    this.healthy = false;
  }

  /**
   * 目的: guard の nft 書き込みの唯一の入口。順序: 停止の確認 → 印の読み取り → 世代・BLOCK 番号・listener・停止の再検査 → 書き込み →
   *      書き込み後の検査（LEASE の世代、OFF/LEASE の BLOCK 番号）→ 状態・健康・時刻・イベント・timer の更新。
   * 入力: spec（印から書く状態を決める関数・要求時の世代と BLOCK 番号・イベント名）。
   * 出力: 決めた状態と実際に書いた状態。何も書かなかった・書けなかったときは undefined。
   * 失敗時の方針: OFF/LEASE は、要求の後に BLOCK が発行されていれば書かず BLOCK にする。LEASE は listener 有効・世代が要求時のまま・
   *      印なし・停止中でないときだけ書く。書いたあとで無効化・世代の変化があれば、同じ直列の処理の中で BLOCK に戻す。
   */
  private async commitState(spec: CommitSpec): Promise<CommitResult | undefined> {
    if (this.stopping && !spec.allowWhileStopping) return undefined;
    // 印の読み取りは非同期。読んでいる間に失敗・停止・BLOCK の発行が起きうるので、読んだ後に確かめ直す。印ありは要求で緩めない。
    const reading = await this.readMarker();
    const marked = spec.requireBlock === true || this.heldBlock || reading !== "clear";
    const wanted = spec.decide(marked);
    if (wanted === undefined) return undefined;
    if (this.stopping && !spec.allowWhileStopping) return undefined;

    // P1: 要求の後に BLOCK が発行されていたら、OFF/LEASE は書かず BLOCK にする（要求の結果は wanted のまま残し、呼び出し側は不一致で失敗と見る）。
    let state: GuardState = wanted === "BLOCK" || spec.epoch === this.blockEpoch ? wanted : "BLOCK";
    // listener 停止中・不健康（世代の変化）の間は、設定がどうであれ BLOCK 以外を書かない（OFF も同じ）。
    if (state !== "BLOCK" && (!this.listenerAvailable || spec.generation !== this.healthGeneration)) state = "BLOCK";
    const batch = state === "LEASE" && spec.leaseBatch !== undefined ? spec.leaseBatch : buildGuardStateBatch(state, this.lanIface);
    const result = await this.runBatch(batch);
    if (result.exitCode !== 0) {
      this.lastWriteError = result.stderr.trim();
      this.loseHealth();
      // 実行の例外（-1）は、適用されたかどうか分からない（UNKNOWN）。明確な失敗（非 0）は適用されていないので、直前の状態を保つ。
      if (result.exitCode === -1) {
        this.state = "UNKNOWN";
        this.unknownWrite = true;
      }
      this.emit({ event: spec.events.error, state: this.state, lastUpdatedAt: this.lastUpdatedAt, message: result.stderr.trim() });
      this.scheduleLeaseExpiryEvent();
      // 結果が不明な非 BLOCK の書き込みの後は、健康・listener・割り込みの有無に関わらず、同じ直列の処理の中で BLOCK を試行する（開いたままにしない）。
      if (result.exitCode === -1 && state !== "BLOCK") {
        await this.commitState({ decide: () => "BLOCK", generation: this.healthGeneration, epoch: this.blockEpoch, allowWhileStopping: true, events: INTERRUPTED_EVENTS });
      }
      return undefined;
    }

    // 書き込みの最中に失敗（世代）や BLOCK の要求（番号）が起きた。LEASE・OFF は BLOCK に戻して外す（同じ直列の処理の中で）。
    // 健康が失われた（世代が変わった）場合も含む。OFF でも、健康でない間は開放を確定させない。
    const interrupted = state !== "BLOCK" && (spec.generation !== this.healthGeneration || spec.epoch !== this.blockEpoch);
    if (interrupted) {
      // 書き込みは成功している。状態は書いた値（実際の適用）にする。BLOCK の再適用に成功したときだけ BLOCK になる。
      this.state = state;
      this.healthy = false;
      await this.commitState({ decide: () => "BLOCK", generation: this.healthGeneration, epoch: this.blockEpoch, allowWhileStopping: true, events: INTERRUPTED_EVENTS });
      return undefined;
    }

    this.state = state;
    this.unknownWrite = false;
    this.healthy = state !== "BLOCK" && this.listenerAvailable && spec.generation === this.healthGeneration;
    this.lastUpdatedAt = this.options.now().toISOString();
    this.clearLeaseExpiryTimer();
    this.emit({ event: spec.events.ok, state, wanted, healthy: this.healthy, lastUpdatedAt: this.lastUpdatedAt });
    return { wanted, written: state };
  }

  // 印の読み取り（期限つき）。期限切れ・例外は unknown（遮断側）。
  private async readMarker(): Promise<MarkerReading> {
    const store = this.blockedMarker;
    if (store === undefined) return "clear";
    const read = await settleWithin(() => store.isBlocked(), this.options.markerReadTimeoutMs);
    if (read === undefined) return "unknown";
    return read ? "marked" : "clear";
  }

  private async refreshLease(): Promise<void> {
    if (this.stopping) return;
    // 結果が不明のままなら、次の更新の時刻に BLOCK の確認を試行する（不明のまま放置しない）。
    if (this.unknownWrite) {
      await this.commitState({ decide: () => "BLOCK", generation: this.healthGeneration, epoch: this.blockEpoch, events: REFRESH_EVENTS });
      return;
    }
    if (!this.healthy || this.state !== "LEASE") return;
    await this.commitState({
      decide: (marked) => (marked ? "BLOCK" : "LEASE"),
      generation: this.healthGeneration,
      epoch: this.blockEpoch,
      leaseBatch: buildGuardLeaseRefreshBatch(this.lanIface),
      events: REFRESH_EVENTS,
    });
  }

  private emit(event: Record<string, unknown>): void {
    this.options.onEvent?.(event);
  }

  private scheduleLeaseExpiryEvent(): void {
    this.clearLeaseExpiryTimer();
    if (this.state !== "LEASE" || this.lastUpdatedAt === null) return;
    const expiresAt = Date.parse(this.lastUpdatedAt) + GUARD_LEASE_TIMEOUT_SECONDS * 1000;
    this.leaseExpiryTimer = setTimeout(() => {
      this.emit({ event: "gateway_guard_lease_expired", state: this.state, healthy: false, lastUpdatedAt: this.lastUpdatedAt });
      this.leaseExpiryTimer = undefined;
    }, Math.max(0, expiresAt - this.options.now().getTime()));
  }

  private clearLeaseExpiryTimer(): void {
    if (this.leaseExpiryTimer !== undefined) clearTimeout(this.leaseExpiryTimer);
    this.leaseExpiryTimer = undefined;
  }

  private async runBatch(script: string): Promise<NftResult> {
    try {
      return await this.runNft(script);
    } catch (error) {
      return { exitCode: -1, stdout: "", stderr: error instanceof Error ? error.message : String(error) };
    }
  }
}

// 設定から決まる状態（印が無いとき）。Kill Switch と透過ゲートウェイの両方が有効なら LEASE、それ以外は OFF。
function settledStateFor(settings: GatewayGuardSettings): GuardState {
  return settings.killSwitch && settings.transparentGatewayEnabled ? "LEASE" : "OFF";
}

const HOLD_EVENTS = { ok: "gateway_guard_held_blocked", error: "gateway_guard_hold_error" };
const APPLY_EVENTS = { ok: "gateway_guard_state_changed", error: "gateway_guard_apply_error" };
const RECONCILE_EVENTS = { ok: "gateway_guard_state_changed", error: "gateway_guard_reconcile_error" };
const RECOVERY_EVENTS = { ok: "gateway_guard_recovered", error: "gateway_guard_recovery_apply_error" };
const REFRESH_EVENTS = { ok: "gateway_guard_lease_refreshed", error: "gateway_guard_lease_refresh_error" };
const SHUTDOWN_EVENTS = { ok: "gateway_guard_shutdown_lease_expired", error: "gateway_guard_shutdown_expire_error" };
const INTERRUPTED_EVENTS = { ok: "gateway_guard_recovery_lease_dropped", error: "gateway_guard_recovery_lease_dropped" };
