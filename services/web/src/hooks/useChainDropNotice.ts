// 責務: 経路の段（VPN接続の1本分）が切断されたことと、自動のつなぎ直しをやめたことを、1回だけ通知する。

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
    const outcome = drop.action === "continued" ? `${drop.position - 1}段目から通信を続けています` : "通信を遮断しました";
    notifyError({ summary: `経路の${drop.position}段目が切断されたため、${outcome}` });
  }, [chain, notifyError]);

  // 最後に見たつなぎ直しの状況。undefinedは経路の状態をまだ取得していないこと、""はつなぎ直しが無いことを表す。
  const seenReconnect = useRef<string>();
  useEffect(() => {
    if (chain === undefined) return;
    const { reconnect } = chain;
    // 多段の経路の切断は、上の「直近の切断」で知らせているため、待っていることは重ねて知らせない。
    const current = reconnect === undefined || (reconnect.nextAt !== undefined && chain.lastDrop !== undefined) ? "" : reconnect.nextAt === undefined ? "stopped" : "waiting";
    const previous = seenReconnect.current;
    seenReconnect.current = current;
    if (previous === undefined || previous === current || current === "") return;
    notifyError({ summary: current === "waiting" ? "VPN が切れたため、自動でつなぎ直します" : "VPN が切れ、自動ではつなぎ直せませんでした" });
  }, [chain, notifyError]);
}
