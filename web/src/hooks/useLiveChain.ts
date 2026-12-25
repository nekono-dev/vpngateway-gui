// 責務: 経路の状態だけを短い間隔で取得し、接続・つなぎ直し・切断の途中の状況と、経路の変化を知らせる。
// 接続状態などの取得は処理の終わりを待つため、途中の状況は、待たずに返る経路の状態から取る。

import { useEffect, useRef, useState } from "react";
import { getV1ConnectionChain } from "../generated/api/default/default";
import type { ChainState } from "./useDashboardPolling";
import { usePolling } from "./usePolling";

const BUSY_INTERVAL_MS = 700;
const IDLE_INTERVAL_MS = 2500;

export type ChainProgress = NonNullable<ChainState["progress"]>;

/** 途中の経路の状態（段ごとの状況と、通信の扱い）。 */
export type LiveChain = ChainState & { progress: ChainProgress };

/**
 * 目的: 経路の途中の状況を提供する。
 * 入力: operating(この画面から操作している間は真), onChange(経路の状態が変わったとき、または途中の処理が終わったときに呼ぶ)。
 * 出力: 途中の経路の状態（途中でなければ undefined）。ほかの画面からの操作や、段が切れたときの自動の処理も含む。
 */
export function useLiveChain(operating: boolean, onChange: () => void): LiveChain | undefined {
  // 途中の間だけ間隔を縮める。最初の 1 回は、次の取得までに状況が分かればよい。
  const busy = useRef(false);
  const live = usePolling(async () => {
    const response = await getV1ConnectionChain();
    if (response.status !== 200) throw new Error(`経路の状態の取得に失敗しました (status: ${response.status})`);
    return response.data;
  }, operating || busy.current ? BUSY_INTERVAL_MS : IDLE_INTERVAL_MS);
  // この画面からの操作が終わったら、終わる前に取った途中の状況は使わない。
  const [wasOperating, setWasOperating] = useState(false);
  const [outdated, setOutdated] = useState<ChainState>();
  if (wasOperating !== operating) {
    setWasOperating(operating);
    setOutdated(operating ? undefined : live.data);
  }
  const progress = live.error === undefined && live.data !== outdated ? live.data?.progress : undefined;
  busy.current = progress !== undefined;

  const latest = useRef(onChange);
  latest.current = onChange;
  // 途中でないときの経路の内容。通信の最大サイズなど、画面に出さないものは比べない。
  const settled = live.data === undefined || live.data.progress !== undefined ? undefined : JSON.stringify([live.data.state, live.data.traffic, live.data.hops, live.data.reached, live.data.lastDrop, live.data.reconnect]);
  const seen = useRef<string>();
  useEffect(() => {
    if (settled === undefined) {
      // 途中を見たら、終わったときに必ず知らせる（途中から開いた画面や、元と同じ状態に戻ったときも含む）。
      if (progress !== undefined) seen.current = "";
      return;
    }
    if (seen.current !== undefined && seen.current !== settled) latest.current();
    seen.current = settled;
  }, [settled, progress]);
  return live.data && progress ? { ...live.data, progress } : undefined;
}
