// 責務: 接続・つなぎ直し・切断の途中の状況を、段の表示と説明の文に変える。

import type { ChainProgress } from "../hooks/useLiveChain";
import type { RouteStop } from "./RouteMap";

type StepState = ChainProgress[number]["state"];

const LABELS: Record<StepState, NonNullable<RouteStop["status"]>> = {
  waiting: { label: "順番待ち", tone: "muted" },
  preparing: { label: "準備中", tone: "muted", busy: true },
  connecting: { label: "つないでいます", tone: "warn", busy: true },
  retrying: { label: "再試行中", tone: "warn", busy: true },
  connected: { label: "接続中", tone: "ok" },
  disconnecting: { label: "切断しています", tone: "warn", busy: true },
  disconnected: { label: "切断", tone: "muted" },
  failed: { label: "つながりません", tone: "danger" },
};

/** 途中の状況を、段の表示に重ねる。状況に無い段は、元の表示のままにする。 */
export function withProgress(stops: RouteStop[], progress: ChainProgress | undefined): RouteStop[] {
  if (!progress) return stops;
  return stops.map((stop) => {
    const hop = progress.find((item) => item.hopId === stop.id);
    return hop ? { ...stop, status: LABELS[hop.state] } : stop;
  });
}

/** 今どの段で何をしているかの文。 */
export function describeProgress(stops: readonly RouteStop[], progress: ChainProgress): string {
  if (progress.length === 0) return "接続先を確認しています";
  const nameOf = (state: StepState): string | undefined => {
    const hop = progress.find((item) => item.state === state);
    if (!hop) return undefined;
    const stop = stops.find((item) => item.id === hop.hopId);
    const title = hop.hopId === "exit" ? "出口" : `${hop.position}段目`;
    return stop ? `${title}（${stop.destination}）` : title;
  };
  const failed = nameOf("failed");
  if (failed) return `${failed}につながらないため、経路を閉じています`;
  const disconnecting = nameOf("disconnecting");
  if (disconnecting) return `${disconnecting}を切断しています`;
  const retrying = nameOf("retrying");
  if (retrying) return `${retrying}につながらず、もう一度試しています`;
  const connecting = nameOf("connecting");
  if (connecting) return `${connecting}につないでいます`;
  if (progress.every((item) => item.state === "connected")) return "通信を通しています";
  if (progress.every((item) => item.state === "connected" || item.state === "disconnected")) return "経路を閉じています";
  return "段を準備しています";
}
