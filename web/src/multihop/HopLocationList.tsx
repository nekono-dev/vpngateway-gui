// 責務: 1 つの段の接続先の一覧（おまかせ・ランダム・都市）の取得・絞り込み・選択。

import { useCallback, useEffect, useState, type ReactNode } from "react";
import { ListLoading } from "../components/dashboard/ListLoading";
import type { ErrorContent } from "../notifications/describe-api-error";
import type { HopDevices, HopLocation } from "./useHopDevices";
import type { HopDraft } from "./route-draft";

interface Props {
  deviceId: string;
  devices: HopDevices;
  hop: HopDraft;
  // 隣の段か出口が使っている接続先（同じ所には続けてつなげない）。値は表示する理由。
  taken: ReadonlyMap<string, string>;
  // 接続中の接続先。
  currentId?: string;
  disabled: boolean;
  // 絞り込み欄の右に並べる操作。
  actions: ReactNode;
  // 一覧の末尾に置く操作。
  footer: ReactNode;
  onSelect: (choice: { selection: "provider" | "random" } | { locationId: string }) => void;
}

const AUTOMATIC = [
  { selection: "provider", title: "おまかせ", note: "最も速い、または空いている接続先" },
  { selection: "random", title: "ランダム", note: "つなぐたびに選び直す" },
] as const;

export function HopLocationList({ deviceId, devices, hop, taken, currentId, disabled, onSelect, actions, footer }: Props) {
  const { cachedLocations, loadLocations } = devices;
  const [locations, setLocations] = useState<HopLocation[] | undefined>(() => cachedLocations(deviceId));
  const [error, setError] = useState<ErrorContent>();
  const [query, setQuery] = useState("");
  const [attempt, setAttempt] = useState(0);

  const needsLoad = locations === undefined;
  useEffect(() => {
    if (!needsLoad) return;
    let stopped = false;
    void loadLocations(deviceId).then((result) => {
      if (stopped) return;
      if (result.ok) setLocations(result.value);
      else setError(result.error);
    });
    return () => {
      stopped = true;
    };
  }, [needsLoad, attempt, deviceId, loadLocations]);
  const retry = useCallback(() => {
    setError(undefined);
    setAttempt((current) => current + 1);
  }, []);

  const word = query.trim().toLocaleLowerCase();
  const visible = locations?.filter((item) => `${item.countryName} ${item.country} ${item.city ?? ""}`.toLocaleLowerCase().includes(word)) ?? [];

  return (
    <div className="location-list">
      <div className="location-filter-row">
        <input type="search" aria-label="段の接続先を絞り込み" placeholder="国名・都市名で絞り込み" value={query} onChange={(event) => setQuery(event.target.value)} />
        {actions}
      </div>
      <div className="location-scroll">
        <ul role="radiogroup" aria-label="段の接続先" className="location-items">
          {word ? null : AUTOMATIC.map((item) => {
            const checked = hop.selection === item.selection;
            return (
              <li key={item.selection} className={checked ? "location-item location-selected" : "location-item"}>
                <label className="location-row">
                  <input type="radio" name="hop-location" className="visually-hidden" checked={checked} disabled={disabled} onChange={() => onSelect({ selection: item.selection })} />
                  <span className="location-name">
                    <span className="location-title"><strong>{item.title}</strong></span>
                    <span className="location-sub">{item.note}</span>
                  </span>
                </label>
              </li>
            );
          })}
          {visible.map((item) => {
            const checked = hop.selection === "manual" && hop.manualLocationId === item.id;
            const reason = taken.get(item.id);
            return (
              <li key={item.id} className={`location-item${checked ? " location-selected" : ""}${reason ? " location-taken" : ""}`}>
                <label className="location-row">
                  <input type="radio" name="hop-location" className="visually-hidden" checked={checked} disabled={disabled || reason !== undefined} onChange={() => onSelect({ locationId: item.id })} />
                  <span className="location-iso">{item.country.toUpperCase()}</span>
                  <span className="location-name">
                    <span className="location-title">
                      <strong>{item.city ?? item.countryName}</strong>
                      {currentId === item.id ? <span className="badge badge-ok">接続中</span> : null}
                      {reason ? <span className="badge badge-muted">{reason}</span> : null}
                    </span>
                    {item.city ? <span className="location-sub">{item.countryName}</span> : null}
                  </span>
                  {item.pingMs === undefined ? null : <span className="location-ping">{item.pingMs} ms</span>}
                </label>
              </li>
            );
          })}
        </ul>
        {error ? (
          <div role="alert" className="location-error">
            {error.summary}
            <button type="button" onClick={retry}>もう一度取得</button>
          </div>
        ) : locations === undefined ? <ListLoading label="段の接続先を取得中..." />
          : visible.length === 0 ? <p className="hint">{word ? "該当する接続先がありません。" : "接続先がありません。"}</p> : null}
        {footer}
      </div>
    </div>
  );
}
