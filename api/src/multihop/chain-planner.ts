// 責務: 経路の指定（ChainSpec）を、入口から出口の順に並んだ計画（ChainPlan）へ変換する。副作用を持たない。
// 段ごとの候補・提供元の利用可否・デバイスは入力として受け取り、ここでは取得しない。ログインは確かめない（接続の前に別に確かめる）。

import type { ChainSpec, HopFailurePolicy } from "./chain-spec.js";
import { resolveHop, type HopSelectionError, type LocationCandidate } from "./hop-selector.js";
import { err, ok, type Result } from "./result.js";

export interface HopPlan {
  // 入口からの位置（入口が 1）。出口は段の数の次の位置になる。
  position: number;
  // 出口の接続先を省略したときは undefined（自動接続）。段の接続先は必ず決まる。
  locationId?: string;
  // 接続名と国。候補から引き継ぐ（出口は候補を使わないため、指定がなければ undefined）。
  name?: string;
  country?: string;
  provider: string;
  hopId: string;
  deviceId: string;
  selection: "random" | "provider" | "manual";
  onFailure: HopFailurePolicy;
}

export interface ChainPlan {
  // 入口から出口の順。出口は含まない。段数 1 のときは空。
  hops: ReadonlyArray<HopPlan>;
  exit: HopPlan;
}

// hopIndex は spec.hops の並び（0 が入口）。出口の失敗は hops の数（出口の位置の 1 つ前の並び）で返す。
export type ChainError =
  | { kind: "no-candidate"; hopIndex: number }
  | { kind: "plan-unavailable"; hopIndex: number; reason: "plan" | "rule-missing" | "device" };

export interface PlanInput {
  // 選択中の提供元。出口の指定で提供元を省略したときに使う。
  exitProvider: string;
  // 段ごとの候補。spec.hops と同じ並び（入口から）で、各段の提供元の候補だけを入れる。
  candidates: ReadonlyArray<ReadonlyArray<LocationCandidate>>;
  rng: () => number;
  ruleFor: (provider: string) => { value: string } | undefined;
  // 提供元のプランで、多段接続に使えるか。
  supports: (provider: string) => boolean;
  // 段位置・hopId・提供元から段専用デバイスを解決する。未登録なら undefined。
  deviceFor: (hop: { hopId: string; position: number; provider: string }) => string | undefined;
}

function toChainError(error: HopSelectionError, hopIndex: number): ChainError {
  if (error.kind === "no-candidate") return { kind: "no-candidate", hopIndex };
  return { kind: "plan-unavailable", hopIndex, reason: "rule-missing" };
}

export function planChain(spec: ChainSpec, input: PlanInput): Result<ChainPlan, ChainError> {
  const exitProvider = spec.exit.provider ?? input.exitProvider;
  const exitPosition = spec.hops.length + 1;
  const exitDevice = input.deviceFor({ hopId: "exit", position: exitPosition, provider: exitProvider });
  const usedDeviceIds = new Set<string>(exitDevice === undefined ? [] : [exitDevice]);

  const planned: HopPlan[] = [];
  for (let hopIndex = 0; hopIndex < spec.hops.length; hopIndex += 1) {
    const hop = spec.hops[hopIndex];
    const declared = hop.provider === "exit" ? exitProvider : hop.provider;
    if (!input.supports(declared)) return err({ kind: "plan-unavailable", hopIndex, reason: "plan" });

    const selected = resolveHop(hop, {
      exitProvider,
      candidates: input.candidates[hopIndex] ?? [],
      rng: input.rng,
      ruleFor: input.ruleFor,
    });
    if (!selected.ok) return err(toChainError(selected.error, hopIndex));

    // 手動選択の候補は段の提供元と違うことがあるので、選ばれた候補の提供元も同じ検査を受ける。
    const provider = selected.value.provider;
    if (!input.supports(provider)) return err({ kind: "plan-unavailable", hopIndex, reason: "plan" });
    const deviceId = input.deviceFor({ hopId: hop.hopId, position: hopIndex + 1, provider });
    if (deviceId === undefined || usedDeviceIds.has(deviceId)) return err({ kind: "plan-unavailable", hopIndex, reason: "device" });
    usedDeviceIds.add(deviceId);
    planned.push({
      position: hopIndex + 1,
      locationId: selected.value.locationId,
      name: selected.value.name,
      country: selected.value.country,
      provider,
      hopId: hop.hopId,
      deviceId,
      selection: hop.selection,
      onFailure: hop.onFailure,
    });
  }

  if (exitDevice === undefined) return err({ kind: "plan-unavailable", hopIndex: spec.hops.length, reason: "device" });
  return ok({
    hops: planned,
    exit: {
      position: exitPosition,
      locationId: spec.exit.locationId,
      provider: exitProvider,
      hopId: "exit",
      deviceId: exitDevice,
      selection: "manual",
      onFailure: "blockAll",
    },
  });
}
