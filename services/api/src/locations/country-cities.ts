// 責務: 国の一覧の各行に付ける都市名と、都市が1つだけの国の都市の情報を作る。新しいコマンドは実行しない。

import type { Provider } from "../providers/provider-registry.js";
import { readCityList } from "./city-cache-store.js";
import { toLocationId } from "./location-id.js";
import type { ParsedLocation } from "./location-list-parser.js";
import { availableServers } from "./server-catalog.js";

export interface CountryCities {
  cities?: string[];
  singleCity?: { id: string; city: string; pingMs?: number; favorite: boolean };
}

/** サーバ一覧のキャッシュから国ごとの都市名を集める。読めないときは空（都市が分からない扱い）にする。 */
function citiesFromCatalog(provider: Provider): Map<string, Set<string>> {
  const result = new Map<string, Set<string>>();
  const declaration = provider.profile.serverCatalog;
  if (!declaration) return result;
  try {
    for (const server of availableServers(provider.id, declaration)) {
      result.set(server.country, (result.get(server.country) ?? new Set<string>()).add(server.city));
    }
  } catch {
    // 都市が分からない国は、今までどおり都市の一覧を開いて選べる。
    return new Map();
  }
  return result;
}

/**
 * 目的: 国コードから、その国の都市名と唯一の都市を返す関数を作る。
 * 入力: provider(選択中のベンダー), locations(接続先一覧。都市の列があればそれを使う), favoriteCityIds(お気に入りの都市のID)。
 * 出力: 国コード（小文字）を受け取る関数。都市が分からない国には空のオブジェクトを返す。
 *       都市の列が無い一覧では、保存済みの都市一覧、サーバ一覧のキャッシュの順に使う。
 */
export function createCountryCities(
  provider: Provider,
  locations: readonly ParsedLocation[],
  favoriteCityIds: ReadonlySet<string>,
): (country: string) => CountryCities {
  const hasCityRows = locations.some((location) => location.city !== undefined);
  const catalog = hasCityRows ? undefined : citiesFromCatalog(provider);
  return (country) => {
    const rows = locations.filter((location) => location.country === country && location.city !== undefined);
    const names = hasCityRows ? rows.map((row) => row.city!) : readCityList(provider.id, country) ?? [...(catalog?.get(country) ?? [])];
    const cities = [...new Set(names)];
    if (cities.length === 0 || cities.includes("")) return {};
    if (cities.length > 1) return { cities };
    const city = cities[0];
    const id = toLocationId(country, city);
    const pingMs = rows[0]?.pingMs;
    return { cities, singleCity: { id, city, ...(pingMs === undefined ? {} : { pingMs }), favorite: favoriteCityIds.has(id) } };
  };
}
