// 責務: 経路の段の状態を 10 秒ごとに確かめ、今の意図から決まる内容を proxy に送り直す。切断を検知したら、切れた段の位置を切断の処理に渡す。通信を止めるかは全体の Kill Switch の設定に従う。つなぎ直しは、予定の時刻が来たら呼び出す。観測の結果（段の状態・通信の扱い）は ChainObservation に残し、経路の状態の応答に使う。

import { GatewayUnreachableError } from "../errors.js";
import type { ChainStatus } from "../schemas/connection-chain.js";
import type { RouteChainOutcome, RouteChainRequest, RouteProgressHop, RouteStage } from "./route-controller.js";
import type { RouteRecord } from "./route-store.js";
import { allowsPartial, type KillSwitchMode } from "../settings/settings-store.js";

/** 経路の通信の扱い（API の表記）。 */
export type ChainTraffic = ChainStatus["traffic"];

const DEFAULT_INTERVAL_MS = 10_000;
// コマンドの失敗や時間切れは、この回数だけ続けたら切断とする（「接続していない」は 1 回で切断。Gateway に届かない間は数えない）。
const FAILURES_TO_DISCONNECT = 2;
// 段のトンネルが残っていれば、コマンドの失敗が続いても、この時間までは接続中とみなす。
const TUNNEL_GRACE_MS = 120_000;

/** 監視が観測した経路の状態。段の状態（確認できたものだけ）と、最後に proxy が受け入れた通信の扱い。 */
export class ChainObservation {
  traffic: ChainTraffic | undefined = undefined;
  // 最後に通信を開いたときの通信の最大サイズ（開いていないときは undefined）。
  mtu: number | undefined = undefined;
  // LAN の通信を出している段の位置（VPN から出していないときは undefined）。
  egress: number | undefined = undefined;
  readonly hops = new Map<number, "connected" | "disconnected">();
  // 接続・つなぎ直し・切断の途中の、段ごとの状況。途中でなければ undefined、接続先を決めている間は空。
  progress: RouteProgressHop[] | undefined = undefined;

  /** proxy へ送った内容と結果から、通信の扱いを更新する。送れなかったときは、遮断を確認できた場合だけ遮断にする。 */
  applied(request: RouteChainRequest, outcome: RouteChainOutcome, mode: KillSwitchMode): void {
    if (!outcome.ok && !outcome.blocked) return;
    this.traffic = outcome.ok ? apiTraffic(request.traffic, mode) : "blocked";
    // 通信サイズと段の位置は、通信を開いたときの値だけを残す（閉じたら消す）。
    const open = outcome.ok && request.traffic === "open";
    this.mtu = open ? outcome.mtu : undefined;
    this.egress = open ? request.openTo ?? request.length : undefined;
  }
}

/** 監視と経路操作が共有する観測の既定の入れ物（本番は 1 つだけ使う）。 */
export const chainObservation = new ChainObservation();

/** 経路の段（計画の段を入口から出口の順に）。 */
export function planStages(route: RouteRecord): RouteStage[] {
  if (route.plan === undefined) return [];
  return [...route.plan.hops, route.plan.exit].map((hop) => ({ position: hop.position, deviceId: hop.deviceId, provider: hop.provider, hopId: hop.hopId }));
}

/** つながっているはずの段（途中の段までの稼働なら、その段まで）。 */
export function liveStages(route: RouteRecord): RouteStage[] {
  return planStages(route).slice(0, route.reached);
}

/** 段の位置（計画のすべての段）。切断の観測を全段に付けるために使う。 */
export function planPositions(route: RouteRecord): number[] {
  return planStages(route).map((stage) => stage.position);
}

/**
 * 今の意図から、proxy へ送る内容を決める。
 * 接続中は全段を段数つきで open。遮断の意図は、多段（入口のある計画）なら段なしの blocked、段数 1（出口だけ）なら段なしの off（通信の扱いは全体の Kill Switch の設定で決まる）。切断は段なしの off。
 * 途中の段までの稼働は、その段から出す。全段か出口だけしか許さない設定なら、遮断する。Kill Switch が切なら、遮断の意図でも通信を止めない。
 */
export function routeContent(route: RouteRecord, killSwitch: KillSwitchMode): RouteChainRequest {
  if (route.intent === "connected" && route.plan !== undefined) {
    if (route.reached !== undefined && !allowsPartial(killSwitch)) return { stages: [], length: 1, traffic: "blocked" };
    const stages = liveStages(route);
    return { stages: stages.map((stage) => ({ deviceId: stage.deviceId, provider: stage.provider })), length: route.stageCount ?? stages.length, traffic: "open", ...(route.reached === undefined ? {} : { openTo: route.reached }) };
  }
  // 多段かどうかは、段を外した後も残る多段の要求のフラグで決める（段数 1 になった多段の要求も遮断は段なしの blocked）。
  const multiHop = route.multiHop === true;
  if (route.intent === "blocked" && multiHop && killSwitch !== "off") return { stages: [], length: 1, traffic: "blocked" };
  return { stages: [], length: 1, traffic: "off" };
}

// 送った内容を API の通信の扱いへ写す。off は全体の Kill Switch が入なら遮断、切なら直接（VPN を通さない）。
function apiTraffic(mode: RouteChainRequest["traffic"], killSwitch: KillSwitchMode): ChainTraffic {
  if (mode === "open") return "open";
  if (mode === "blocked") return "blocked";
  return killSwitch === "off" ? "direct" : "blocked";
}

/**
 * 今の意図と Kill Switch から決まる内容を proxy に送る。通信の観測を更新する。
 * 送れなければ false を返す（次の判定で再び送る）。例外は投げない。
 */
export async function sendRouteContent(
  route: RouteRecord,
  killSwitch: KillSwitchMode,
  apply: (request: RouteChainRequest) => Promise<RouteChainOutcome>,
  observation: ChainObservation,
): Promise<boolean> {
  const request = routeContent(route, killSwitch);
  let outcome: RouteChainOutcome;
  try {
    outcome = await apply(request);
  } catch {
    return false;
  }
  observation.applied(request, outcome, killSwitch);
  return outcome.ok;
}

/** 監視が外の世界へ使う口。試験では偽を入れる。 */
export interface MonitorPorts {
  loadRoute(): RouteRecord;
  killSwitch(): KillSwitchMode;
  /** 家の回線が外へ通じているか。通じていない間は、つなぎ直しを試さない（回数にも数えない）。省略時は通じているとみなす。 */
  uplink?(): Promise<boolean>;
  /** 段の接続を確かめる。「接続していない」は disconnected、確かめられない（失敗・時間切れ）は例外で知らせる。 */
  queryStage(stage: RouteStage): Promise<"connected" | "disconnected">;
  /** コマンドで確かめられないとき、段のトンネルが残っているかを確かめる。確かめられなければ例外。省略時は残っていないとみなす。 */
  hasTunnel?(stage: RouteStage): Promise<boolean>;
  applyChain(request: RouteChainRequest): Promise<RouteChainOutcome>;
  /** 切断を検知したときの処理。引数は切れた段の位置（入口から 1 始まり）。切れていない段から通信を続けるか、止めるかは、呼び出し先が決める。経路の操作と同じ順番待ちの中で呼ばれる。 */
  handleDisconnected(positions: number[]): Promise<void>;
  /** 切れた経路か、途中の段までの経路の残りを、1 回つなぎ直す（次の予定は呼び出し先が保存する）。 */
  reconnect?(): Promise<void>;
  /** 経路の操作と直列にするための口（本番は routeQueue）。 */
  run<T>(task: () => Promise<T>): Promise<T>;
}

export interface MonitorOptions {
  observation?: ChainObservation;
  intervalMs?: number;
}

export class ConnectionMonitor {
  private readonly observation: ChainObservation;
  private readonly intervalMs: number;
  // 段ごとの連続した失敗の数と、最初の失敗の時刻（位置をキーにする）。
  private readonly failures = new Map<number, { count: number; since: number }>();
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;

  constructor(private readonly ports: MonitorPorts, options: MonitorOptions = {}) {
    this.observation = options.observation ?? new ChainObservation();
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
  }

  /** 間隔ごとの判定を始める。二重に呼んでも一つだけ動く。 */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule();
  }

  /** 判定を止め、待っているタイマーを消す。 */
  stop(): void {
    this.running = false;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
  }

  /** 1 回の判定と送り直し。経路の操作と直列に行う。 */
  tick(): Promise<void> {
    return this.ports.run(() => this.check());
  }

  // 前の判定が終わってから次を予約する（判定が重ならない）。
  private schedule(): void {
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.tick().catch(() => undefined).finally(() => {
        if (this.running) this.schedule();
      });
    }, this.intervalMs);
  }

  private async check(): Promise<void> {
    const route = this.ports.loadRoute();
    if (route.intent === "connected" && route.plan !== undefined) {
      const stages = liveStages(route);
      const states = await Promise.all(stages.map((stage) => this.inquire(stage)));
      const lost = stages.filter((_, index) => states[index] === "disconnected").map((stage) => stage.position);
      if (lost.length > 0) {
        // 切断の処理は呼び出し先が行う。次の判定から、保存された内容を送り直す。
        await this.ports.handleDisconnected(lost);
        this.failures.clear();
        return;
      }
    }
    if (route.intent !== "connected") this.failures.clear();
    const due = route.reconnect?.nextAt;
    if (due !== undefined && Date.now() >= Date.parse(due) && ((await this.ports.uplink?.()) ?? true)) {
      await this.ports.reconnect?.();
      return;
    }
    await sendRouteContent(route, this.ports.killSwitch(), (request) => this.ports.applyChain(request), this.observation);
  }

  // 段を 1 回確かめる。1 回目の失敗は未確認として状態を変えず、続けて失敗したら切断として扱う。ただし、トンネルが残っている間は一定の時間まで未確認のままにする。
  private async inquire(stage: RouteStage): Promise<"connected" | "disconnected" | "unknown"> {
    try {
      const state = await this.ports.queryStage(stage);
      this.failures.delete(stage.position);
      this.observation.hops.set(stage.position, state);
      return state;
    } catch (error) {
      // Gateway に届かない（再起動中など）ときは、段の状態を何も示さないため、段の失敗には数えない。
      if (error instanceof GatewayUnreachableError) return "unknown";
      const failure = this.failures.get(stage.position) ?? { count: 0, since: Date.now() };
      failure.count += 1;
      this.failures.set(stage.position, failure);
      if (failure.count < FAILURES_TO_DISCONNECT) return "unknown";
      if (Date.now() - failure.since < TUNNEL_GRACE_MS && (await this.ports.hasTunnel?.(stage).catch(() => false))) return "unknown";
      this.observation.hops.set(stage.position, "disconnected");
      return "disconnected";
    }
  }
}
