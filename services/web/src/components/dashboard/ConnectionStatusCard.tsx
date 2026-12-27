// 責務: 現在の接続状態（接続済み/未接続/取得中/エラー）の表示のみを行う。業務ロジックは持たない。
// 外枠（.card）は持たず、内容のみを返す。稼働状況・接続/切断ボタンと同じカードに
// まとめるため、外枠はApp側で1つにまとめて持つ。枠色の判定は`connectionCardClassName`を使う。
import { useEffect, useState, type ReactNode } from "react";
import type { ConnectionState } from "../../hooks/useDashboardPolling";

interface Props {
  connection: ConnectionState | undefined;
  isLoading: boolean;
  error: string | undefined;
  // 状態の下に添える文（通す VPN の数、接続できない理由など）。
  note?: ReactNode;
  // 接続・つなぎ直し・切断の途中のとき、その題名と、今していること。
  work?: { title: string; detail: string };
}

/** 途中の状況。何をしているかと、始めてからの秒数を出す（秒数は読み上げない）。 */
function WorkSummary({ title, detail }: { title: string; detail: string }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const startedAt = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - startedAt) / 1000)), 1000);
    return () => clearInterval(timer);
  }, []);
  return (
    <div className="connection-summary">
      <strong className="connection-label connection-working"><span className="list-loading-spinner" aria-hidden="true" />{title}</strong>
      <span className="connection-place hint" aria-hidden="true">{seconds}秒</span>
      <div className="hint" role="status">{detail}</div>
    </div>
  );
}

/**
 * 目的: 接続状態に応じた外枠の色分けクラス名を返す（従来ConnectionStatusCard内部が持っていた判定）。
 * 入力: connection(接続状態。未取得ならundefined), isLoading(取得中か), error(取得失敗の理由。あれば優先)。
 * 出力: 外枠へ付けるクラス名（"card card-danger"等）。
 * 例: connectionCardClassName(undefined, true, undefined) // => "card"
 */
export function connectionCardClassName(connection: ConnectionState | undefined, isLoading: boolean, error: string | undefined): string {
  if (error) return "card card-danger";
  if (isLoading || !connection) return "card";
  return `card card-${connection.status}`;
}

export function ConnectionStatusCard({ connection, isLoading, error, note, work }: Props) {
  if (work) return <WorkSummary {...work} />;

  if (error) {
    return (
      <div role="alert">
        <strong>接続状態を取得できませんでした</strong>
        <p>{error}</p>
      </div>
    );
  }

  if (isLoading || !connection) {
    return <p>接続状態を取得中...</p>;
  }

  const place = connection.status === "connected" && connection.country ? [connection.country.toUpperCase(), connection.location].filter(Boolean).join(" / ") : undefined;
  return (
    <div className="connection-summary">
      <strong className="connection-label">{connection.status === "connected" ? "接続済み" : "未接続"}</strong>
      {place ? <span className="connection-place">{place}</span> : null}
      {note ? <div className="hint">{note}</div> : null}
    </div>
  );
}
