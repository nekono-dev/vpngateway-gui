// 責務: 多段の経路で段（VPN接続の1本分）が切断されたことを、新しい切断ごとに1回だけ通知する。

import { useEffect, useRef } from "react";
import { useToast } from "../notifications/ToastProvider";
import type { ChainState } from "./useDashboardPolling";

/**
 * 目的: 経路の状態の「直近の切断」が変わったら通知する。
 * 入力: chain(最新の経路の状態。未取得・取得失敗ならundefined)。
 * 副作用: 新しい切断があればエラーの通知を出す。画面を開いた時点で既にあった切断は通知しない（接続ログで確認できる）。
 */
export function useChainDropNotice(chain: ChainState | undefined): void {
  const { notifyError } = useToast();
  // 最後に見た切断の時刻。undefinedは経路の状態をまだ一度も取得していないこと、""は切断が無いことを表す。
  const seen = useRef<string>();

  useEffect(() => {
    if (chain === undefined) return;
    const drop = chain.lastDrop;
    const isNew = drop !== undefined && seen.current !== undefined && seen.current !== drop.at;
    seen.current = drop?.at ?? "";
    if (!isNew) return;
    const outcome = drop.action === "continued" ? "この段を外して接続を続けています" : "通信を遮断しました";
    notifyError({ summary: `経路の${drop.position}段目が切断されたため、${outcome}` });
  }, [chain, notifyError]);
}
