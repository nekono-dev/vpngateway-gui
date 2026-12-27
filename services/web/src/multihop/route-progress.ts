// 責務: 接続・つなぎ直し・切断の途中の状況を、段の表示と説明の文に変える。

import type { ChainProgress } from "../hooks/useLiveChain";
import type { ChainState } from "../hooks/useDashboardPolling";
import type { RouteStop } from "./RouteMap";

type StepState = ChainProgress[number]["state"];

const LABELS: Record<StepState, NonNullable<RouteStop["status"]>> = {
  waiting: { label: "順番待ち", tone: "muted" },
  preparing: { label: "準備中", tone: "muted", busy: true },
  connecting: { label: "接続中", tone: "warn", busy: true },
  retrying: { label: "再試行中", tone: "warn", busy: true },
  connected: { label: "接続済み", tone: "ok" },
  disconnecting: { label: "切断しています", tone: "warn", busy: true },
  disconnected: { label: "切断", tone: "muted" },
  failed: { label: "つながりません", tone: "danger" },
};

/**
 * 目的: 途中の状況を、段の表示に重ねる。
 * 出力: つなぎ直した後の並びと番号にした段。経路から外している段は、元の位置に「外しています」と出す。
 */
export function withProgress(stops: RouteStop[], progress: ChainProgress | undefined): RouteStop[] {
  if (!progress || progress.length === 0) return stops;
  const result = progress.flatMap((hop): RouteStop[] => {
    const stop = stops.find((item) => item.id === hop.hopId);
    return stop ? [{ ...stop, title: hop.hopId === "exit" ? stop.title : `${hop.position}段目`, status: LABELS[hop.state] }] : [];
  });
  stops.forEach((stop, index) => {
    if (progress.some((hop) => hop.hopId === stop.id)) return;
    result.splice(index, 0, stop.status?.tone === "ok" ? { ...stop, title: "外す段", status: { label: "外しています", tone: "muted" } } : stop);
  });
  return result;
}

/** 途中の間、家の機器の通信をどう扱っているかの文。 */
export function describeTraffic(chain: Pick<ChainState, "traffic" | "egress">): string {
  if (chain.traffic === "blocked") return "通信は止めています";
  return chain.traffic === "open" && chain.egress !== undefined ? `通信は${chain.egress}段目から出しています` : "通信は VPN を通さずに出しています";
}

/** 今どの段で何をしているかの文。 */
export function describeProgress(stops: readonly RouteStop[], progress: ChainProgress): string {
  if (progress.length === 0) return "接続先を確認しています";
  const nameOf = (state: StepState): string | undefined => {
    const hop = progress.find((item) => item.state === state);
    if (!hop) return undefined;
    const stop = stops.find((item) => item.id === hop.hopId);
    return stop ? `${stop.title}（${stop.destination}）` : `${hop.position}段目`;
  };
  const failed = nameOf("failed");
  if (failed) return `${failed}につながらないため、経路を閉じています`;
  const disconnecting = nameOf("disconnecting");
  if (disconnecting) return `${disconnecting}を切断しています`;
  const retrying = nameOf("retrying");
  if (retrying) return `${retrying}につながらず、もう一度試しています`;
  const connecting = nameOf("connecting");
  if (connecting) return `${connecting}に接続中です`;
  if (progress.every((item) => item.state === "connected")) return "通信を通しています";
  if (progress.every((item) => item.state === "connected" || item.state === "disconnected")) return "経路を閉じています";
  return "段を準備しています";
}
