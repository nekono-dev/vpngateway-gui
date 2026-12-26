// 責務: 段ごとの接続先を、選び方（ランダム・プロバイダ選択・手動選択）から決める。副作用を持たない（乱数は注入する）。
// プロバイダ選択の規則（比較する値）はベンダーの宣言（hopSelection）から受け取り、本体にベンダーの分岐を書かない。

import type { HopSpec } from "./chain-spec.js";
import { err, ok, type Result } from "./result.js";

export interface LocationCandidate {
  locationId: string;
  provider: string;
  // 規則が参照する値（例: ping・Score）。値の無い候補は、規則による比較の対象外になる。
  values: Readonly<Record<string, number>>;
  // 接続名と国。計画と保存に引き継ぐ（無い候補は undefined のまま）。
  name?: string;
  country?: string;
  // 画面の一覧に出す国名と都市名。
  countryName?: string;
  city?: string;
}

export interface HopSelectionContext {
  // 出口の接続先の提供元（hop.provider が "exit" のときに使う）。
  exitProvider: string;
  // この段の候補（段の提供元の候補。提供元の絞り込みは本関数で行う）。
  candidates: ReadonlyArray<LocationCandidate>;
  // 乱数（0 以上 1 未満）。試験で固定できるよう注入する。
  rng: () => number;
  // 提供元の選ぶ規則（profile の hopSelection の value）。宣言が無い提供元は undefined。
  ruleFor: (provider: string) => { value: string } | undefined;
  // 経路の中で使用済みの接続先（destinationKey の形）。自動の選び方（ランダム・プロバイダ選択）はこれを候補から除く。手動選択は除かない。
  used: ReadonlySet<string>;
}

// 接続先を一意に表す鍵（提供元と接続先 ID の組）。同じ接続先 ID でも提供元が違えば別の接続先になる。
export function destinationKey(provider: string, locationId: string): string {
  return `${provider}/${locationId}`;
}

export type HopSelectionError =
  | { kind: "no-candidate" }
  | { kind: "rule-missing"; provider: string };

export function resolveHop(hop: HopSpec, context: HopSelectionContext): Result<LocationCandidate, HopSelectionError> {
  if (hop.selection === "manual") {
    const found = context.candidates.find((candidate) => candidate.locationId === hop.manualLocationId);
    return found ? ok(found) : err({ kind: "no-candidate" });
  }

  const provider = hop.provider === "exit" ? context.exitProvider : hop.provider;
  // 自動の選び方は、同じ提供元の候補のうち使用済みの接続先を除いてから選ぶ。
  const pool = context.candidates.filter(
    (candidate) => candidate.provider === provider && !context.used.has(destinationKey(candidate.provider, candidate.locationId)),
  );

  if (hop.selection === "random") {
    if (pool.length === 0) return err({ kind: "no-candidate" });
    const index = Math.min(pool.length - 1, Math.floor(context.rng() * pool.length));
    return ok(pool[index]);
  }

  // プロバイダ選択: 提供元の規則で最小の値を持つ候補を選ぶ。
  const rule = context.ruleFor(provider);
  if (!rule) return err({ kind: "rule-missing", provider });
  let best: LocationCandidate | undefined;
  for (const candidate of pool) {
    const value = candidate.values[rule.value];
    if (value === undefined) continue;
    if (best === undefined || value < (best.values[rule.value] as number)) best = candidate;
  }
  return best ? ok(best) : err({ kind: "no-candidate" });
}
