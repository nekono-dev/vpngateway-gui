// 責務: 多段接続の経路の下書きを保持し、接続中の経路の内容と、ブラウザへの保存に合わせる。

import { useCallback, useEffect, useRef, useState } from "react";
import type { ChainState } from "../hooks/useDashboardPolling";
import { hopsFromChain, loadDraft, relayHops, storeDraft, type RouteDraft } from "./route-draft";

/**
 * 目的: 経路の下書きを提供する。
 * 入力: chain(経路の状態。未取得なら undefined), exitProvider(選択中のベンダー)。
 * 出力: 下書きと、一部を書き換える操作。
 * 副作用: 接続中の経路の中身が変わったら（別の画面からの変更を含む）下書きを合わせる。
 *         段が切れて外れたときは合わせない（元の段を残し、つなぎ直すと戻せるようにするため）。
 */
export function useRouteDraft(chain: ChainState | undefined, exitProvider: string | undefined) {
  const [draft, setDraft] = useState<RouteDraft>(loadDraft);
  const update = useCallback((change: Partial<RouteDraft> | ((current: RouteDraft) => Partial<RouteDraft>)) => {
    setDraft((current) => ({ ...current, ...(typeof change === "function" ? change(current) : change) }));
  }, []);
  useEffect(() => storeDraft(draft), [draft]);

  // 最後に下書きへ合わせた経路の内容。
  const synced = useRef("");
  useEffect(() => {
    if (!chain || !exitProvider) return;
    if (chain.state !== "connected") {
      synced.current = "";
      return;
    }
    if (relayHops(chain).length === 0 || chain.lastDrop?.action === "continued") return;
    const signature = JSON.stringify(chain.hops.map(({ hopId, provider, selection, onFailure, locationId }) => [hopId, provider, selection, onFailure, locationId]));
    if (signature === synced.current) return;
    synced.current = signature;
    const exit = chain.hops.find((hop) => hop.hopId === "exit");
    update((current) => ({ enabled: true, hops: hopsFromChain(chain, current.hops, exitProvider), exit: { provider: exitProvider, locationId: exit?.locationId } }));
  }, [chain, exitProvider, update]);

  return { draft, update };
}
