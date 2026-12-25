import type { GetV1ConnectionLocationsCountryCities200Item } from "../../generated/api/endpoints.schemas";
import type { ErrorContent } from "../../notifications/describe-api-error";
import { LocationBackBar } from "../../locations/LocationBackBar";
import { formatDistance } from "../../locations/format-distance";
import { ListLoading } from "./ListLoading";
import type { CityTab } from "../../locations/location-browser-state";

interface Props {
  cities: GetV1ConnectionLocationsCountryCities200Item[];
  isLoading: boolean;
  isRefreshing: boolean;
  error: ErrorContent | undefined;
  tab: CityTab;
  hasServerSelection: boolean;
  countryId?: string;
  onBack?: () => void;
  disabled: boolean;
  onTabChange: (tab: CityTab) => void;
  // 「最速サーバ」のタブで都市を選んだとき（接続先として選ぶ。接続は［接続］で行う）。
  onSelect: (cityId: string) => void;
  // 「サーバを選択」のタブで都市を選んだとき（サーバの一覧へ進む）。
  onSelectCity: (cityId: string) => void;
  selectedId?: string;
  // 現在接続中の接続先ID（その行に「接続済み」を出す）。
  currentId?: string;
  onToggleFavorite: (cityId: string, favorite: boolean) => void;
  onRefresh: () => void;
  query?: string;
  onQueryChange?: (query: string) => void;
}

/** 都市一覧のタブ、都市行、取得エラーを表示する。データ取得と遷移は親に委ねる。 */
export function CityList({ cities, isLoading, isRefreshing, error, tab, hasServerSelection, countryId, onBack = () => {}, disabled, onTabChange, onSelect, onSelectCity, selectedId, currentId, onToggleFavorite, onRefresh, query, onQueryChange }: Props) {
  // 上部の操作は、取得中・失敗・取得済みのどれでも同じ並びにする（1行目: 戻る・タブ、2行目: 絞り込み・再計測）。
  const header = (
    <>
      <LocationBackBar screen={{ type: "cities", countryId: countryId ?? cities[0]?.country ?? "" }} onBack={onBack}>
        <div role="tablist" aria-label="都市の接続方法" className="location-tabs">
          <button type="button" role="tab" aria-selected={tab === "fastest"} className={tab === "fastest" ? "tab-active" : undefined} onClick={() => onTabChange("fastest")}>最速サーバ</button>
          {hasServerSelection ? <button type="button" role="tab" aria-selected={tab === "select"} className={tab === "select" ? "tab-active" : undefined} onClick={() => onTabChange("select")}>サーバを選択</button> : null}
        </div>
      </LocationBackBar>
      <div className="location-filter-row">
        {onQueryChange ? <input type="search" aria-label="都市を絞り込み" placeholder="都市名で絞り込み" value={query ?? ""} onChange={(event) => onQueryChange(event.target.value)} /> : null}
        {error ? null : <button type="button" disabled={disabled || isLoading || isRefreshing} onClick={onRefresh}>{isRefreshing && !isLoading ? "計測中..." : "再計測"}</button>}
      </div>
    </>
  );

  if (isLoading) return <div className="location-list">{header}<div className="location-scroll"><ListLoading label="都市を取得中..." /></div></div>;

  if (error) {
    return (
      <div className="location-list">
        {header}
        <div role="alert" className="location-error">
          <strong>{error.summary}</strong>
          {error.detail ? <details><summary>詳細</summary><pre>{error.detail}</pre></details> : null}
          <button type="button" disabled={isRefreshing} onClick={onRefresh}>{isRefreshing ? "取得中..." : "再取得"}</button>
        </div>
      </div>
    );
  }

  const showFavorite = !hasServerSelection || tab === "fastest";
  return (
    <div className="location-list">
      {header}
      <div className="location-scroll">
        {isRefreshing ? <ListLoading label="計測中..." /> : null}
        {cities.length === 0 ? (isRefreshing ? null : <p className="hint">{query ? "該当する都市がありません。" : "都市がありません。"}</p>) : (
          <ul role="radiogroup" aria-label="都市" className="location-items">
            {cities.map((city) => (
              <li key={city.id} className={selectedId === city.id ? "location-item location-selected" : "location-item"}>
                <label className="location-row">
                  <input type="radio" name="city" className="visually-hidden" checked={selectedId === city.id} disabled={disabled} onChange={() => tab === "fastest" ? onSelect(city.id) : onSelectCity(city.id)} />
                  <span className="location-iso">{city.country.toUpperCase()}</span>
                  <span className="location-name"><span className="location-title"><strong>{city.city}</strong>{city.id === currentId ? <span className="badge badge-ok">接続済み</span> : null}{city.lastConnected ? <span className="badge badge-muted">前回</span> : null}</span></span>
                  {city.pingMs === undefined ? null : <span className="location-ping">{city.pingMs} ms</span>}
                  {city.distanceKm === undefined ? null : <span className="location-distance">約 {formatDistance(city.distanceKm)}</span>}
                </label>
                {showFavorite ? <button type="button" className="star" aria-pressed={city.favorite} aria-label={city.favorite ? `${city.city}のお気に入りを解除` : `${city.city}をお気に入りに追加`} onClick={() => onToggleFavorite(city.id, !city.favorite)}>{city.favorite ? "★" : "☆"}</button> : null}
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  );
}
