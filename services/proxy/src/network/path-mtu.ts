// 責務: 出口の段コンテナから分割禁止の ping で経路の実効上限を二分探索し、出口のトンネルの MTU を設定する（測れないときは 1280 にして警告を記録する）。

import { logAuditEvent } from "../lib/audit-event.js";
import type { StageClient, StageRef, TimeBudget } from "./stage-client.js";

// 測れないときに設定する値（安全側の固定値）。
export const PATH_MTU_FALLBACK = 1280;
// 測定の前に設定するトンネルの上限（Ethernet の標準）。
const TUNNEL_MTU_MAX = 1500;
// IP ヘッダー 20 + ICMP ヘッダー 8。ping のペイロードから MTU を求めるときに足す。
const IP_ICMP_OVERHEAD = 28;
// 探索の範囲（ペイロード）。下限は 1280 の MTU、上限は 1500 の MTU に当たる。
const PAYLOAD_MIN = PATH_MTU_FALLBACK - IP_ICMP_OVERHEAD;
const PAYLOAD_MAX = TUNNEL_MTU_MAX - IP_ICMP_OVERHEAD;

// 段コンテナの ping と MTU の設定だけを使う（試験では偽に差し替える）。
export type PathMtuStage = Pick<StageClient, "probeMtu" | "setMtu">;

export interface MtuSearchResult {
  payloadMax: number;
  firstFailingPayload: number;
}

// 段コンテナの応答が取れなかったことを、探索の中から外へ伝える（測れなかったこととして扱う）。
class ProbeUnavailableError extends Error {}

/**
 * 目的: 通る最大のペイロードを二分探索する。下限が通らなければ探索できない。上限まで通れば、上限を最大とする。
 * 入力: probe（そのペイロードが通るか）、bounds（探索の範囲。省略時は 0〜65507）。
 * 出力: 通った最大（payloadMax）と最初に失敗する値（firstFailingPayload）。上限まで通った場合の firstFailingPayload は上限の次の値（範囲の外）。探索できなければ undefined。
 */
export async function findPathMtu(
  probe: (payload: number) => Promise<boolean>,
  bounds: { min?: number; max?: number } = {},
): Promise<MtuSearchResult | undefined> {
  const min = bounds.min ?? 0;
  const max = bounds.max ?? 65507;
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max <= min) return undefined;
  if (!(await probe(min))) return undefined;
  if (await probe(max)) return { payloadMax: max, firstFailingPayload: max + 1 };

  let passed = min;
  let failed = max;
  while (failed - passed > 1) {
    const middle = Math.floor((passed + failed) / 2);
    if (await probe(middle)) passed = middle;
    else failed = middle;
  }
  return { payloadMax: passed, firstFailingPayload: failed };
}

/**
 * 目的: 出口のトンネルを 1500 にしてから、出口の段コンテナで経路の実効上限を測り、トンネルの MTU（ペイロード + 28）を返す。
 * 入力: stage（段コンテナへの要求）、ref（出口の段）、budget（残り時間）。
 * 出力: 測れたときの MTU。測れなければ（1500 の設定に失敗・ping が応答できない・下限 1280 が通らない）undefined。
 * 失敗時の方針: 測定の失敗は例外にしない（呼び出し側が 1280 を使う）。残り時間の例外は、そのまま上へ伝える。
 */
export async function measureExitMtu(stage: PathMtuStage, ref: StageRef, budget?: TimeBudget): Promise<number | undefined> {
  if (!(await stage.setMtu(ref, TUNNEL_MTU_MAX, budget)).ok) return undefined;
  try {
    const found = await findPathMtu(
      async (payload) => {
        const probe = await stage.probeMtu(ref, payload, budget);
        if (!probe.ok) throw new ProbeUnavailableError();
        return probe.passed;
      },
      { min: PAYLOAD_MIN, max: PAYLOAD_MAX },
    );
    return found === undefined ? undefined : found.payloadMax + IP_ICMP_OVERHEAD;
  } catch (error) {
    if (error instanceof ProbeUnavailableError) return undefined;
    throw error;
  }
}

/**
 * 目的: 出口のトンネルの MTU を測って設定する。測れなければ 1280 を設定し、警告を記録する。
 * 入力: stage・ref・budget（measureExitMtu と同じ）、warn（警告の記録先。省略時は監査ログ）。
 * 出力: 設定した MTU と、測れたかどうか。設定に失敗したら undefined（適用の失敗として呼び出し側が扱う）。
 */
export async function applyExitPathMtu(
  stage: PathMtuStage,
  ref: StageRef,
  budget?: TimeBudget,
  warn: (event: Record<string, unknown>) => void = logAuditEvent,
): Promise<{ mtu: number; measured: boolean } | undefined> {
  const measured = await measureExitMtu(stage, ref, budget);
  const mtu = measured ?? PATH_MTU_FALLBACK;
  if (measured === undefined) warn({ event: "path_mtu_fallback", mtu, message: "経路の実効上限を測れなかったため、出口のトンネルの MTU を 1280 にした" });
  const result = await stage.setMtu(ref, mtu, budget);
  return result.ok ? { mtu, measured: measured !== undefined } : undefined;
}
