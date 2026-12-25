import { useMemo, useReducer, useState } from "react";
import type {
  GetV1ConnectionFavorites200Item,
  GetV1ConnectionLocations200Item,
  GetV1ConnectionLocationsCountryCities200Item,
  GetV1ConnectionLocationsCityIdServers200Item,
} from "../../generated/api/endpoints.schemas";
import { useSwipeBack } from "../../hooks/useSwipeBack";
import { LocationBackBar } from "../../locations/LocationBackBar";
import { formatDistance } from "../../locations/format-distance";
import { createLocationBrowserState, locationBrowserReducer, type LocationBrowserScreen } from "../../locations/location-browser-state";
import { CityList } from "./CityList";
import { ListLoading } from "./ListLoading";
import { ServerList } from "./ServerList";
import type { ErrorContent } from "../../notifications/describe-api-error";

interface Props {
  countries: GetV1ConnectionLocations200Item[];
  favorites: GetV1ConnectionFavorites200Item[];
  cities: GetV1ConnectionLocationsCountryCities200Item[];
  servers: GetV1ConnectionLocationsCityIdServers200Item[];
  // 国の一覧の取得中。
  isCountriesLoading: boolean;
  // 国の一覧の再計測中（一覧は残したまま取り直す）。
  isCountriesRefreshing: boolean;
  onRefreshCountries: () => void;
  // 都市の一覧の取得中。
  isLoading: boolean;
  isServersLoading: boolean;
  serverError?: ErrorContent;
  isRefreshing: boolean;
  cityError: ErrorContent | undefined;
  cityTab: "fastest" | "select";
  hasServerSelection: boolean;
  disabled: boolean;
  // 接続先として選んだとき（接続は［接続］で行う）。
  onSelect: (locationId: string) => void;
  // 選ばれている接続先のID（都市かサーバの接続先ID）。
  selectedId?: string;
  // 現在接続中の接続先ID（都市の行の「接続済み」の表示に使う）。
  currentId?: string;
  onToggleCityFavorite: (cityId: string, favorite: boolean) => void;
  onToggleServerFavorite: (serverName: string, favorite: boolean) => void;
  onRefresh: () => void;
  onCityTabChange: (tab: "fastest" | "select") => void;
  // 国の一覧で国を開いたとき・国の一覧へ戻ったとき（未選択はundefined）。親は都市の一覧を取得する対象にする。
  onCountryChange: (country: string | undefined) => void;
  // 都市を開いたとき・都市の一覧へ戻ったとき（未選択はundefined）。親はサーバの一覧を取得する対象にする。
  onCityChange: (cityId: string | undefined) => void;
}

type Country = GetV1ConnectionLocations200Item;

/** 都市が複数ある国の2行目。都市名だけが絞り込みに一致したときは、一致した都市名を出す。 */
function describeCities(item: Country, query: string): string {
  const cities = item.cities ?? [];
  const word = query.toLocaleLowerCase();
  const matched = cities.filter((name) => name.toLocaleLowerCase().includes(word));
  if (word && !`${item.countryName} ${item.country}`.toLocaleLowerCase().includes(word) && matched.length > 0) return `一致: ${matched.join("、")}`;
  return `${cities.length}都市`;
}

/** 国の行の2行目。距離は国名の幅を狭めないよう、都市名や都市数の後ろに続ける。 */
function withDistance(text: string | undefined, distanceKm: number | undefined): string {
  return [text, distanceKm === undefined ? undefined : `約 ${formatDistance(distanceKm)}`].filter((part) => part !== undefined).join("・");
}

interface SingleCityRowProps {
  item: Country;
  city: NonNullable<Country["singleCity"]>;
  checked: boolean;
  connected: boolean;
  disabled: boolean;
  onSelect: (cityId: string) => void;
  onToggleFavorite: (cityId: string, favorite: boolean) => void;
  onOpenServers: (cityId: string) => void;
}

/** 都市が1つだけの国の行。行を押すとその都市を選ぶ。サーバを選べるベンダーでは、右端からサーバの一覧へ進む。 */
function SingleCityRow({ item, city, checked, connected, disabled, onSelect, onToggleFavorite, onOpenServers }: SingleCityRowProps) {
  return <li className={checked ? "location-item location-selected" : "location-item"}>
    <label className="location-row">
      <input type="radio" name="country-city" className="visually-hidden" checked={checked} disabled={disabled} onChange={() => onSelect(city.id)} />
      <span className="location-iso">{item.country.toUpperCase()}</span>
      <span className="location-name">
        <span className="location-title"><strong>{item.countryName}</strong>{connected ? <span className="badge badge-ok">接続済み</span> : null}{item.lastConnected && !connected ? <span className="badge badge-muted">前回</span> : null}</span>
        <span className="location-sub">{withDistance(city.city, item.distanceKm)}</span>
      </span>
      {city.pingMs === undefined ? null : <span className="location-ping">{city.pingMs} ms</span>}
    </label>
    <button type="button" className="star" aria-pressed={city.favorite} aria-label={city.favorite ? `${city.city}のお気に入りを解除` : `${city.city}をお気に入りに追加`} onClick={() => onToggleFavorite(city.id, !city.favorite)}>{city.favorite ? "★" : "☆"}</button>
    {item.hasServerStage ? <button type="button" className="location-open-servers" aria-label={`${city.city}のサーバを選ぶ`} disabled={disabled} onClick={() => onOpenServers(city.id)}><span className="location-chevron" aria-hidden="true" /></button> : null}
  </li>;
}

/** 国・都市・サーバを切り替える。取得と接続要求は親から受け取る。 */
export function LocationBrowser({ countries, favorites, cities, servers, isCountriesLoading, isCountriesRefreshing, onRefreshCountries, isLoading, isServersLoading, serverError, isRefreshing, cityError, cityTab, hasServerSelection, disabled, onSelect, selectedId, currentId, onToggleCityFavorite, onToggleServerFavorite, onRefresh, onCityTabChange, onCountryChange, onCityChange }: Props) {
  const [state, dispatch] = useReducer(locationBrowserReducer, undefined, () => createLocationBrowserState("server-selection", cityTab));
  const [query, setQuery] = useState("");
  const countryId = state.screen.type === "cities" || state.screen.type === "servers" ? state.screen.countryId : undefined;
  const cityId = state.screen.type === "servers" ? state.screen.cityId : undefined;
  const fromCountries = state.screen.type === "servers" && state.screen.fromCountries === true;
  const city = cityId === undefined ? undefined : cities.find((item) => item.id === cityId);
  // 絞り込みの語は今の一覧のもの。スワイプ中に下に見せる国の一覧は、戻った後と同じく絞り込まない。
  const countryQuery = state.screen.type === "countries" ? query : "";
  const visibleCountries = useMemo(() => countries.filter((item) =>
    (state.countryTab === "all" || item.favorite) && [item.countryName, item.country, ...(item.cities ?? [])].join(" ").toLocaleLowerCase().includes(countryQuery.toLocaleLowerCase())), [countries, state.countryTab, countryQuery]);
  const visibleFavorites = favorites.filter((item) => item.kind === "city" || item.kind === "server");

  /** 1 つ前の一覧へ戻る。 */
  function goBack(): void {
    if (state.screen.type === "cities") setQuery("");
    if (state.screen.type === "cities" || fromCountries) onCountryChange(undefined);
    onCityChange(undefined);
    dispatch({ type: "back" });
  }
  const swipe = useSwipeBack<HTMLDivElement>(state.screen.type === "countries" ? undefined : goBack);

  function renderCountries() {
    const showingFavorites = state.countryTab === "favorites";
    return <>
      <LocationBackBar screen={{ type: "countries" }} onBack={goBack}>
        <div role="tablist" aria-label="国の表示" className="location-tabs">
          <button type="button" role="tab" aria-selected={!showingFavorites} className={!showingFavorites ? "tab-active" : undefined} onClick={() => dispatch({ type: "set-country-tab", tab: "all" })}>すべて</button>
          <button type="button" role="tab" aria-selected={showingFavorites} className={showingFavorites ? "tab-active" : undefined} onClick={() => dispatch({ type: "set-country-tab", tab: "favorites" })}>お気に入り</button>
        </div>
      </LocationBackBar>
      <div className="location-filter-row">
        <input type="search" aria-label="国・都市を絞り込み" placeholder="国名・都市名で絞り込み" value={countryQuery} onChange={(event) => setQuery(event.target.value)} />
        {countries.some((item) => item.singleCity?.pingMs !== undefined) ? <button type="button" disabled={disabled || isCountriesRefreshing} onClick={onRefreshCountries}>{isCountriesRefreshing ? "計測中..." : "再計測"}</button> : null}
      </div>
      <div className="location-scroll">
        {showingFavorites
          ? visibleFavorites.length === 0 ? <p className="hint">お気に入りはまだありません。</p> : null
          : isCountriesLoading ? <ListLoading label="接続先を取得中..." />
          : visibleCountries.length === 0 ? <p className="hint">{countryQuery ? "該当する国がありません。" : "接続先がありません。"}</p> : null}
        {showingFavorites ? <ul role="radiogroup" aria-label="お気に入り" className="location-items">
          {visibleFavorites.map((favorite) => <li className="location-item" key={`${favorite.kind}:${favorite.id}`}>
            <label className="location-row">
              <input type="radio" name="favorite" className="visually-hidden" checked={selectedId === favorite.id} disabled={disabled} onChange={() => onSelect(favorite.id)} />
              <span className="location-iso">{favorite.country.toUpperCase()}</span>
              <span className="location-name"><span className="location-title"><strong>{favorite.kind === "city" ? favorite.city : favorite.serverName}</strong></span></span>
              {favorite.kind === "server" ? <span>{favorite.serverName}</span> : null}
            </label>
          </li>)}
        </ul> : <ul aria-label="国" className="location-items">
          {visibleCountries.map((item) => item.singleCity
            ? <SingleCityRow key={item.id} item={item} city={item.singleCity} checked={selectedId === item.singleCity.id} connected={currentId === item.singleCity.id} disabled={disabled}
              onSelect={onSelect} onToggleFavorite={onToggleCityFavorite}
              onOpenServers={(openCityId) => { setQuery(""); onCountryChange(item.country); onCityChange(openCityId); dispatch({ type: "open-servers", countryId: item.id, cityId: openCityId }); }} />
            : <li key={item.id} className="location-item">
              <button type="button" className="location-row location-open" disabled={disabled} onClick={() => { setQuery(""); onCountryChange(item.country); dispatch({ type: "select-country", countryId: item.id }); }}>
                <span className="location-iso">{item.country.toUpperCase()}</span>
                <span className="location-name">
                  <span className="location-title"><strong>{item.countryName}</strong>{item.lastConnected ? <span className="badge badge-muted">前回</span> : null}</span>
                  {item.cities || item.distanceKm !== undefined ? <span className="location-sub">{withDistance(item.cities ? describeCities(item, countryQuery) : undefined, item.distanceKm)}</span> : null}
                </span>
                <span className="location-chevron" aria-hidden="true" />
              </button>
            </li>)}
        </ul>}
      </div>
    </>;
  }

  const renderCities = () => <CityList
      cities={cities.filter((item) => `${item.city} ${item.countryName}`.toLocaleLowerCase().includes(query.toLocaleLowerCase()))}
      isLoading={isLoading} isRefreshing={isRefreshing} error={cityError} tab={cityTab}
      hasServerSelection={hasServerSelection} countryId={countryId} onBack={goBack}
      disabled={disabled} onTabChange={onCityTabChange} onSelect={onSelect}
      onSelectCity={(selectedCityId) => { onCityChange(selectedCityId); dispatch({ type: "select-city", cityId: selectedCityId }); }}
      onToggleFavorite={onToggleCityFavorite} onRefresh={onRefresh} selectedId={selectedId} currentId={currentId}
      query={query} onQueryChange={setQuery}
    />;

  const renderServers = () => <>
    <LocationBackBar screen={state.screen} parentName={city?.city} onBack={goBack}>
      {fromCountries ? <strong className="location-back-title">{countries.find((item) => item.id === countryId)?.singleCity?.city}</strong> : null}
    </LocationBackBar>
    <ServerList servers={servers} isLoading={isServersLoading} error={serverError} disabled={disabled} onSelect={onSelect} onToggleFavorite={onToggleServerFavorite} selectedId={selectedId} />
  </>;

  const screens: Record<LocationBrowserScreen["type"], () => JSX.Element> = { countries: renderCountries, cities: renderCities, servers: renderServers };
  const current = state.screen.type;
  const previous = current === "cities" || fromCountries ? "countries" : "cities";
  // スワイプで戻る間は、前の一覧を下に描き、今の一覧を上に重ねて動かす。
  return <div className={`location-list screen-stack${swipe.peeking ? " screen-peeking" : ""}${current === "countries" ? "" : " swipe-back"}`} {...swipe.handlers}>
    {(swipe.peeking ? [previous, current] as const : [current]).map((type) => (
      <div key={type} ref={type === current ? swipe.screenRef : undefined} className={swipe.peeking && type === current ? "location-list screen-over" : "location-list"}>{screens[type]()}</div>
    ))}
  </div>;
}
