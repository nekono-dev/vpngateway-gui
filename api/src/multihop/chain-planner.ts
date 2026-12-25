// 責務: 経路の指定（ChainSpec）を、入口から出口の順に並んだ計画（ChainPlan）へ変換する。副作用を持たない。
// 段ごとの候補・提供元の利用可否・デバイスは入力として受け取り、ここでは取得しない。ログインは確かめない（接続の前に別に確かめる）。

import type { ChainSpec, HopFailurePolicy } from "./chain-spec.js";
import { destinationKey, resolveHop, type HopSelectionError, type LocationCandidate } from "./hop-selector.js";
import { err, ok, type Result } from "./result.js";

export interface HopPlan {
  // 入口からの位置（入口が 1）。出口は段の数の次の位置になる。
  position: number;
  // 自動接続なら undefined（接続先を省略した出口と、プランが接続先の指定を制限する段）。
  locationId?: string;
  // 接続名と国。候補から引き継ぐ。自動接続なら、つながった後に接続の結果から入れる。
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
  hops: HopPlan[];
  exit: HopPlan;
}

// hopIndex は spec.hops の並び（0 が入口）。出口の失敗は hops の数（出口の位置の 1 つ前の並び）で返す。
// adjacent-same-location は、隣り合う段（出口を含む）が同じ接続先の組のうち内側の段の位置。内側の段の接続が実機で失敗するため、接続の前に拒否する。
export type ChainError =
  | { kind: "no-candidate"; hopIndex: number }
  | { kind: "plan-unavailable"; hopIndex: number; reason: "plan" | "rule-missing" | "device" }
  | { kind: "adjacent-same-location"; hopIndex: number };

export interface PlanInput {
  // 選択中の提供元。出口の指定で提供元を省略したときに使う。
  exitProvider: string;
  // 段ごとの候補。spec.hops と同じ並び（入口から）で、各段の提供元の候補だけを入れる。
  candidates: ReadonlyArray<ReadonlyArray<LocationCandidate>>;
  // 段ごとの、プランが接続先の指定を制限するか（spec.hops と同じ並び）。制限する段は自動接続にする。
  restricted?: ReadonlyArray<boolean>;
  rng: () => number;
  ruleFor: (provider: string) => { value: string } | undefined;
  // 提供元のプランで、多段接続に使えるか。
  supports: (provider: string) => boolean;
  // 段位置・hopId・提供元から段専用デバイスを解決する。未登録なら undefined。
  deviceFor: (hop: { hopId: string; position: number; provider: string }) => string | undefined;
  // 変えない段の既存の計画（spec.hops と同じ並び。変えない段だけ入れ、変える段は undefined）。ある段は選び直さずこの接続先を使い、使用済みとして後ろの自動の段の候補から除く（選び方の変更で他の段を保つため）。
  pinned?: ReadonlyArray<HopPlan | undefined>;
}

function toChainError(error: HopSelectionError, hopIndex: number): ChainError {
  if (error.kind === "no-candidate") return { kind: "no-candidate", hopIndex };
  return { kind: "plan-unavailable", hopIndex, reason: "rule-missing" };
}

export function planChain(spec: ChainSpec, input: PlanInput): Result<ChainPlan, ChainError> {
  const exitProvider = spec.exit.provider ?? input.exitProvider;
  const exitPosition = spec.hops.length + 1;

  // 手動の段と出口の接続先は、最初から使用済みとして扱う（自動の段の候補から除く）。出口は接続先を省略すると未定なので使用済みに入れない。
  // 隣り合う組（出口を含む）が同じ接続先なら、内側の段の位置で拒否する。自動の段は使用済みを除くので、この検査の対象は手動どうし・手動と出口だけになる。
  const pins = input.pinned ?? [];
  const fixed: Array<string | undefined> = [
    ...spec.hops.map((hop, hopIndex) => {
      const pin = pins[hopIndex];
      if (pin !== undefined && pin.locationId !== undefined) return destinationKey(pin.provider, pin.locationId);
      return hop.selection === "manual" ? destinationKey(hop.provider === "exit" ? exitProvider : hop.provider, hop.manualLocationId) : undefined;
    }),
    spec.exit.locationId === undefined ? undefined : destinationKey(exitProvider, spec.exit.locationId),
  ];
  for (let index = 1; index < fixed.length; index += 1) {
    const inner = fixed[index];
    if (inner !== undefined && inner === fixed[index - 1]) return err({ kind: "adjacent-same-location", hopIndex: index });
  }
  const used = new Set<string>(fixed.filter((key): key is string => key !== undefined));

  const exitDevice = input.deviceFor({ hopId: "exit", position: exitPosition, provider: exitProvider });
  const usedDeviceIds = new Set<string>(exitDevice === undefined ? [] : [exitDevice]);

  const planned: HopPlan[] = [];
  for (let hopIndex = 0; hopIndex < spec.hops.length; hopIndex += 1) {
    const hop = spec.hops[hopIndex];
    const declared = hop.provider === "exit" ? exitProvider : hop.provider;
    if (!input.supports(declared)) return err({ kind: "plan-unavailable", hopIndex, reason: "plan" });
    // 未準備（段のデバイスが未登録）は、候補の有無より先に拒否する。未準備かつ候補が空の段を no-candidate にしない。
    if (input.deviceFor({ hopId: hop.hopId, position: hopIndex + 1, provider: declared }) === undefined) {
      return err({ kind: "plan-unavailable", hopIndex, reason: "device" });
    }

    // 変えない段は、既存の接続先をそのまま使う（選び直さない）。プランが接続先の指定を制限する段は、接続先を決めない（自動接続）。
    const pinned = pins[hopIndex];
    const restricted = pinned === undefined && input.restricted?.[hopIndex] === true;
    if (restricted && hop.selection === "manual") return err({ kind: "plan-unavailable", hopIndex, reason: "plan" });
    const selected: Result<Omit<LocationCandidate, "locationId"> & { locationId?: string }, HopSelectionError> = restricted
      ? ok({ provider: declared, values: {} })
      : pinned !== undefined
      ? ok({ locationId: pinned.locationId, provider: pinned.provider, values: {}, name: pinned.name, country: pinned.country })
      : resolveHop(hop, {
        exitProvider,
        candidates: input.candidates[hopIndex] ?? [],
        rng: input.rng,
        ruleFor: input.ruleFor,
        used,
      });
    if (!selected.ok) return err(toChainError(selected.error, hopIndex));

    // 手動選択の候補は段の提供元と違うことがあるので、選ばれた候補の提供元も同じ検査を受ける。
    const provider = selected.value.provider;
    if (!input.supports(provider)) return err({ kind: "plan-unavailable", hopIndex, reason: "plan" });
    const deviceId = input.deviceFor({ hopId: hop.hopId, position: hopIndex + 1, provider });
    if (deviceId === undefined || usedDeviceIds.has(deviceId)) return err({ kind: "plan-unavailable", hopIndex, reason: "device" });
    usedDeviceIds.add(deviceId);
    // 先に決めた段の接続先は、後ろの自動の段の候補から除く。
    if (selected.value.locationId !== undefined) used.add(destinationKey(provider, selected.value.locationId));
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
