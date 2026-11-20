// 責務: DF 付き ICMP 探索で経路の実効 MTU を測り、成功時だけ出口のトンネル MTU を更新する。

import { runCommand, type CommandResult } from "../exec/command-runner.js";

export type PathMtuResult =
  | { ok: true; value: { payloadMax: number; tunnelMtu: number } }
  | { ok: false; error: "unreachable" };

export type PathMtuCommand = (args: string[]) => Promise<CommandResult>;

export interface MtuSearchResult {
  payloadMax: number;
  firstFailingPayload: number;
}

/** ICMP 応答があった最大ペイロードと、最初に失敗するペイロードを二分探索する。 */
export async function findPathMtu(
  probe: (payload: number) => Promise<boolean>,
  bounds: { min?: number; max?: number } = {},
): Promise<MtuSearchResult | undefined> {
  const min = bounds.min ?? 0;
  const max = bounds.max ?? 65507;
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 0 || max <= min) return undefined;
  if (!(await probe(min)) || (await probe(max))) return undefined;

  let passed = min;
  let failed = max;
  while (failed - passed > 1) {
    const middle = Math.floor((passed + failed) / 2);
    if (await probe(middle)) passed = middle;
    else failed = middle;
  }
  return { payloadMax: passed, firstFailingPayload: failed };
}

/** DF 付き ping を出口コンテナ内で実行する。コマンド実行関数は試験時に差し替えられる。 */
export async function measureExitMtu(
  exitContainer: string,
  target: string,
  run: PathMtuCommand = (args) => runCommand("docker", args, 5000),
  bounds: { min?: number; max?: number } = {},
): Promise<PathMtuResult> {
  if (!exitContainer || !target) return { ok: false, error: "unreachable" };
  const result = await findPathMtu(async (payload) => {
    const command = await run(["exec", exitContainer, "ping", "-4", "-M", "do", "-c", "1", "-W", "1", "-s", String(payload), target]);
    return command.exitCode === 0;
  }, bounds);
  if (!result) return { ok: false, error: "unreachable" };
  return { ok: true, value: { payloadMax: result.payloadMax, tunnelMtu: result.payloadMax + 28 } };
}

/** 測定済み MTU を出口コンテナの指定インターフェースに適用する。 */
export async function applyExitMtu(
  exitContainer: string,
  tunnelInterface: string,
  tunnelMtu: number,
  run: PathMtuCommand = (args) => runCommand("docker", args, 5000),
): Promise<void> {
  if (!exitContainer || !/^[a-zA-Z0-9_.:-]+$/.test(tunnelInterface) || !Number.isInteger(tunnelMtu) || tunnelMtu < 576) {
    throw new Error("出口 MTU の指定が不正です");
  }
  const result = await run(["exec", exitContainer, "ip", "link", "set", "dev", tunnelInterface, "mtu", String(tunnelMtu)]);
  if (result.exitCode !== 0) throw new Error("出口トンネル MTU を設定できませんでした");
}

/** 探索失敗時は既存設定に触れず、成功した測定値だけ適用する。 */
export async function measureAndApplyExitMtu(
  exitContainer: string,
  tunnelInterface: string,
  target: string,
  run: PathMtuCommand = (args) => runCommand("docker", args, 5000),
  bounds: { min?: number; max?: number } = {},
): Promise<PathMtuResult> {
  const measured = await measureExitMtu(exitContainer, target, run, bounds);
  if (!measured.ok) return measured;
  await applyExitMtu(exitContainer, tunnelInterface, measured.value.tunnelMtu, run);
  return measured;
}
