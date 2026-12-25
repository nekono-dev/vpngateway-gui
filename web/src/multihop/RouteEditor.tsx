// 責務: 段の並べ替えと削除をまとめて行う、経路図の編集の表示。決めた並びを親へ渡す（反映の方法は知らない）。

import { useState } from "react";
import type { RouteStop } from "./RouteMap";

interface Props {
  // 入口から出口の順。最後は出口（動かせない）。
  stops: RouteStop[];
  // 出口のすぐ手前から動かせない段（接続中に足した、まだ経路に加えていない段）。
  fixedId?: string;
  // 決めるボタンの名前と、その説明。
  submitLabel: string;
  hint?: string;
  onSubmit: (ids: string[]) => void;
  onCancel: () => void;
}

export function RouteEditor({ stops, fixedId, submitLabel, hint, onSubmit, onCancel }: Props) {
  const exit = stops[stops.length - 1];
  const hops = stops.slice(0, -1);
  const [ids, setIds] = useState(() => hops.map((stop) => stop.id));
  const rows = ids.flatMap((id) => hops.filter((stop) => stop.id === id));
  const isChanged = ids.length !== hops.length || ids.some((id, index) => id !== hops[index].id);

  /** index の段を、1 つ出口側の段と入れ替える。 */
  function swapWithNext(index: number): void {
    setIds((current) => current.map((id, position) => (position === index ? current[index + 1] : position === index + 1 ? current[index] : id)));
  }

  return (
    <>
      <div className="route-heading"><h2>段の並べ替えと削除</h2></div>
      <ol className="route-map" aria-label="経路図の編集">
        <li className="route-end">家の機器</li>
        {rows.map((stop, index) => {
          const canMoveDown = index < rows.length - 1 && stop.id !== fixedId && rows[index + 1].id !== fixedId;
          const canMoveUp = index > 0 && stop.id !== fixedId;
          return (
            <li key={stop.id}>
              <div className="route-stop">
                <span className="route-stop-text">
                  <strong>{stop.destination}</strong>
                  <span className="route-stop-title">{[`${index + 1}段目`, stop.providerName].filter(Boolean).join("・")}</span>
                </span>
                <button type="button" aria-label={`${stop.destination}を入口側へ`} disabled={!canMoveUp} onClick={() => swapWithNext(index - 1)}>↑</button>
                <button type="button" aria-label={`${stop.destination}を出口側へ`} disabled={!canMoveDown} onClick={() => swapWithNext(index)}>↓</button>
                <button type="button" className="danger" aria-label={`${stop.destination}を削除`} onClick={() => setIds((current) => current.filter((id) => id !== stop.id))}>削除</button>
              </div>
            </li>
          );
        })}
        <li>
          <div className="route-stop">
            <span className="route-stop-text">
              <strong>{exit.destination}</strong>
              <span className="route-stop-title">{[exit.title, exit.providerName].filter(Boolean).join("・")}</span>
            </span>
          </div>
        </li>
        <li className="route-end">インターネット</li>
      </ol>
      <div className="route-editor-actions">
        <button type="button" onClick={onCancel}>やめる</button>
        <button type="button" className="primary" disabled={!isChanged} onClick={() => onSubmit(ids)}>{submitLabel}</button>
      </div>
      {hint ? <p className="hint">{hint}</p> : null}
    </>
  );
}
