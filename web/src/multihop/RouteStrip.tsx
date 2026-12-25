// 責務: 経路を入口から出口まで横一列に並べて表示し、押した段を選択として親へ伝える。

import { Fragment, useEffect, useRef } from "react";
import { HorizontalScroll } from "../components/HorizontalScroll";

export type StopTone = "ok" | "warn" | "danger" | "muted";
export interface RouteStop {
  // 段の名前。出口は "exit"。
  id: string;
  title: string;
  destination: string;
  // 接続・ログインの状態。特に示すことが無ければ省略する。
  status?: { label: string; tone: StopTone };
}

interface Props {
  stops: RouteStop[];
  selectedId: string;
  onSelect: (id: string) => void;
  // 段を追加できるか（接続中・処理中は追加できない）。
  canAdd: boolean;
  onAdd: () => void;
  onOpenSaved: () => void;
}

export function RouteStrip({ stops, selectedId, onSelect, canAdd, onAdd, onOpenSaved }: Props) {
  const widths = stops.map((stop) => `${stop.destination}${stop.status?.label ?? ""}`).join();
  const selected = useRef<HTMLButtonElement>(null);
  // 選んだ段や表示の幅が変わって、選んだ段が横スクロールの外にあれば、見える位置まで動かす。
  useEffect(() => {
    selected.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [selectedId, widths]);

  return (
    <div className="route-bar">
      <HorizontalScroll className="route-strip">
        {stops.map((stop, index) => (
          <Fragment key={stop.id}>
            {index > 0 ? <span className="route-arrow" aria-hidden="true">→</span> : null}
            <button type="button" ref={stop.id === selectedId ? selected : undefined} className="route-stop" aria-pressed={stop.id === selectedId} onClick={() => onSelect(stop.id)}>
              <span className="route-stop-title">
                {stop.title}
                {stop.status ? <span className={`route-stop-status route-tone-${stop.status.tone}`}>・{stop.status.label}</span> : null}
              </span>
              <strong>{stop.destination}</strong>
            </button>
          </Fragment>
        ))}
        {canAdd ? <button type="button" className="route-side-button" aria-label="段を追加" onClick={onAdd}>＋</button> : null}
      </HorizontalScroll>
      <button type="button" className="route-side-button route-saved-button" onClick={onOpenSaved}>保存した<br />経路</button>
    </div>
  );
}
