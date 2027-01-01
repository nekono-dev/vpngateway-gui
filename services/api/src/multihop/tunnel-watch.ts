// 責務: つながっている段ごとに、トンネルを通る通信に応答があるかを短い間隔で確かめ、応答が無くなった段を切断の処理へ渡す。家の回線が外へ通じていない間は、切断としない。

import { liveStages, type ChainObservation } from "./connection-monitor.js";
import { appendUplinkAudit, type DropCause } from "./route-audit.js";
import type { RouteStage } from "./route-controller.js";
import type { RouteRecord } from "./route-store.js";

const INTERVAL_MS = 2_000;
// 応答が無かった後は、間隔を縮めて確かめ直す。
const RETRY_INTERVAL_MS = 500;
// この回数だけ続けて応答が無ければ、切断とする。
const FAILURES_TO_DROP = 2;

/** 確認が外の世界へ使う口。試験では偽を入れる。 */
export interface TunnelWatchPorts {
  loadRoute(): RouteRecord;
  /** 段のトンネルを通る通信に応答があるか。確かめられなければ例外（応答なしには数えない）。 */
  probe(stage: RouteStage): Promise<boolean>;
  /** 家の回線が外へ通じているか。 */
  uplink(): Promise<boolean>;
  handleDisconnected(positions: number[], cause: DropCause): Promise<void>;
  /** 経路の操作と直列にするための口（本番は routeQueue）。 */
  run<T>(task: () => Promise<T>): Promise<T>;
}

// 確認の対象が変わったかを見分ける印（つなぎ直し・段の変更・途中の段までの稼働）。
function routeKey(route: RouteRecord): string {
  return JSON.stringify([route.intent, route.reached, route.plan]);
}

export class TunnelWatch {
  private key = "";
  // 今の経路になってから応答があった段。一度も応答が無い段は、確認の通信を通さない VPN かもしれないため、切断としない。
  private readonly answered = new Set<number>();
  private readonly failures = new Map<number, number>();
  private uplinkLost = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private running = false;

  constructor(private readonly ports: TunnelWatchPorts, private readonly observation: Pick<ChainObservation, "progress">) {}

  /** 確認を始める。二重に呼んでも一つだけ動く。 */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(INTERVAL_MS);
  }

  /** 確認を止める。 */
  stop(): void {
    this.running = false;
    if (this.timer !== undefined) clearTimeout(this.timer);
  }

  private schedule(delay: number): void {
    this.timer = setTimeout(() => {
      void this.tick().catch(() => undefined).finally(() => {
        if (this.running) this.schedule(this.failures.size > 0 ? RETRY_INTERVAL_MS : INTERVAL_MS);
      });
    }, delay);
    this.timer.unref?.();
  }

  /** 全段を 1 回確かめ、応答が無くなった段があれば切断の処理へ渡す。 */
  async tick(): Promise<void> {
    const route = this.ports.loadRoute();
    const key = routeKey(route);
    if (key !== this.key) this.reset(key);
    // 経路の操作の途中は、段が切れているのが正しいため確かめない。
    if (route.intent !== "connected" || this.observation.progress !== undefined) {
      this.failures.clear();
      return;
    }
    await Promise.all(liveStages(route).map((stage) => this.check(stage)));
    if (this.failures.size === 0) {
      this.setUplinkLost(false);
      return;
    }
    // 手前の段が切れると先の段も応答しなくなる。手前の段がまだ数え途中なら、原因を取り違えないよう次の確認を待つ。
    const positions = [...this.failures.keys()].sort((a, b) => a - b);
    if ((this.failures.get(positions[0]) ?? 0) < FAILURES_TO_DROP) return;
    if (!(await this.ports.uplink())) {
      this.setUplinkLost(true);
      return;
    }
    this.setUplinkLost(false);
    await this.ports.run(async () => {
      if (this.observation.progress !== undefined || routeKey(this.ports.loadRoute()) !== key) return;
      await this.ports.handleDisconnected(positions, "no-response");
    });
    this.failures.clear();
  }

  private async check(stage: RouteStage): Promise<void> {
    const alive = await this.ports.probe(stage).catch(() => undefined);
    if (alive === undefined) return;
    if (alive) {
      this.answered.add(stage.position);
      this.failures.delete(stage.position);
    } else if (this.answered.has(stage.position)) {
      this.failures.set(stage.position, (this.failures.get(stage.position) ?? 0) + 1);
    }
  }

  private reset(key: string): void {
    this.key = key;
    this.answered.clear();
    this.failures.clear();
  }

  private setUplinkLost(lost: boolean): void {
    if (this.uplinkLost === lost) return;
    this.uplinkLost = lost;
    appendUplinkAudit(!lost);
  }
}
