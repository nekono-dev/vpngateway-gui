// 責務: 経路の下書き（出口と、入口側から順に並べた段の指定）の型・変換・表示名・ブラウザへの保存。画面部品や通信は持たない。

import type { ChainState } from "../hooks/useDashboardPolling";
import type { PostV1ConnectionChainBodyHopsItem } from "../generated/api/endpoints.schemas";

// 段（出口の手前で経由する VPN 接続の 1 本分）の指定。API に送る形をそのまま使う。
export type HopDraft = PostV1ConnectionChainBodyHopsItem;
export type FailurePolicy = HopDraft["onFailure"];

export interface ExitDraft {
  provider?: string;
  locationId?: string;
}

export interface RouteDraft {
  exit: ExitDraft;
  // 入口から出口の順。出口は含まない。空なら出口だけの経路。
  hops: HopDraft[];
}

const STORAGE_KEY = "vpngateway-gui.route-draft";
export const EMPTY_DRAFT: RouteDraft = { exit: {}, hops: [] };

/** 段の「出口と同じ」というベンダーの指定を、出口のベンダーに直す（画面では実際のベンダーだけを扱う）。 */
export function resolveHopProviders(hops: readonly HopDraft[], exitProvider: string | undefined): HopDraft[] {
  return hops.map((hop) => (hop.provider === "exit" && exitProvider !== undefined ? { ...hop, provider: exitProvider } : hop));
}

/** ブラウザに保存した下書きを読む。無い・壊れている・保存が使えないときは空の下書きを返す。 */
export function loadDraft(): RouteDraft {
  try {
    const parsed = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? "null") as (Partial<RouteDraft> & { enabled?: boolean }) | null;
    if (!parsed || !Array.isArray(parsed.hops) || !parsed.hops.every((hop) => typeof hop?.hopId === "string" && typeof hop.provider === "string")) return EMPTY_DRAFT;
    const exit = parsed.exit ?? {};
    // 以前の画面で多段を切っていた下書きは、段の無い経路として読む。
    return { exit, hops: parsed.enabled === false ? [] : resolveHopProviders(parsed.hops, exit.provider) };
  } catch {
    return EMPTY_DRAFT;
  }
}

/** 下書きをブラウザに保存する。保存できない環境では何もしない（画面を開いている間は使える）。 */
export function storeDraft(draft: RouteDraft): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(draft));
  } catch {
    // 保存できなくても、操作は続けられる。
  }
}

/**
 * 目的: 新しい段の指定を作る。
 * 入力: hops(今の段), provider(段のベンダー)。
 * 出力: 名前が `hop-1` `hop-2` …の使っていない最小の番号の段。ログインは段の名前とベンダーの組に結び付くため、番号を使い回すとログインも使い回せる。
 */
export function newHop(hops: readonly HopDraft[], provider: string): HopDraft {
  let number = 1;
  while (hops.some((hop) => hop.hopId === `hop-${number}`)) number += 1;
  return { hopId: `hop-${number}`, provider, selection: "provider", onFailure: "blockAll" };
}

/** 段の実際のベンダー（「出口と同じ」を出口のベンダーに直したもの）。 */
export function hopProvider(hop: HopDraft, exitProvider: string | undefined): string | undefined {
  return hop.provider === "exit" ? exitProvider : hop.provider;
}

/** 手動で選んだ接続先のID。おまかせ・ランダムなら undefined。 */
export function hopLocationId(hop: HopDraft): string | undefined {
  return hop.selection === "manual" ? hop.manualLocationId : undefined;
}

/** 段の接続先の指定だけを替える。choice は接続先のID、または "provider"（おまかせ）・"random"。 */
export function withDestination(hop: HopDraft, choice: { selection: "provider" | "random" } | { locationId: string }): HopDraft {
  const base = { hopId: hop.hopId, provider: hop.provider, onFailure: hop.onFailure };
  return "locationId" in choice ? { ...base, selection: "manual", manualLocationId: choice.locationId } : { ...base, selection: choice.selection };
}

type RunningHop = ChainState["hops"][number];

/** 接続中の経路の段（出口を除く）。 */
export function relayHops(chain: ChainState | undefined): RunningHop[] {
  return chain?.hops.filter((hop) => hop.hopId !== "exit") ?? [];
}

/** 下書きの段が、接続中の段と同じ指定か（違えば「反映」が必要）。 */
export function matchesRunning(hop: HopDraft, running: RunningHop, exitProvider: string | undefined): boolean {
  return hop.selection === running.selection && hop.onFailure === running.onFailure
    && hopProvider(hop, exitProvider) === running.provider
    && (hop.selection !== "manual" || hop.manualLocationId === running.locationId);
}

/** 接続中の経路から下書きの段を作る。 */
export function hopsFromChain(chain: ChainState): HopDraft[] {
  return relayHops(chain).map((running) => {
    const base = { hopId: running.hopId, provider: running.provider, onFailure: running.onFailure };
    if (running.selection === "manual") return { ...base, selection: "manual", manualLocationId: running.locationId ?? "" };
    return { ...base, selection: running.selection };
  });
}

/**
 * 目的: 接続先のIDから表示名を作る（一覧を取得していない接続先の表示に使う）。
 * 例: formatLocationId("us-las-vegas") // => "Las Vegas"、formatLocationId("srv-us-il-834") // => "US-IL-834"、formatLocationId("jp") // => "JP"
 */
export function formatLocationId(id: string): string {
  if (id.startsWith("srv-")) return id.slice(4).toUpperCase();
  const [country, ...city] = id.split("-");
  if (city.length === 0) return country.toUpperCase();
  return city.map((word) => word.charAt(0).toUpperCase() + word.slice(1)).join(" ");
}

/** 段の接続先の表示名。 */
export function describeHopDestination(hop: HopDraft): string {
  if (hop.selection === "manual") return formatLocationId(hop.manualLocationId);
  return hop.selection === "random" ? "ランダム" : "おまかせ";
}

/** 接続中の段の接続先の表示名。自動接続の段は、つながった接続先を添える。どちらも無ければ fallback。 */
export function describeRunningDestination(running: RunningHop, fallback: string): string {
  if (running.locationId) return formatLocationId(running.locationId);
  // 「サーバ名 in 地名」の形なら地名だけにする（狭い幅でも場所が読めるように）。
  return running.location ? `${running.location.split(" in ").at(-1)}（自動）` : fallback;
}
