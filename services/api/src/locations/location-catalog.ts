// 責務: 提供元ごとの接続先候補を作り、宣言された一覧値を付与して返す。段ごとの候補は、その段のデバイスで一覧と宣言されたキャッシュを読んで作る。

import { readFileSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { Provider } from "../providers/provider-registry.js";
import type { LocationCandidate } from "../multihop/hop-selector.js";
import { deviceIdFor } from "../multihop/device-service.js";
import { readStageCacheFile } from "../proxy-client/proxy-client.js";
import { fetchLocations } from "./location-fetcher.js";
import { toLocationId } from "./location-id.js";
import { parseServers, type ServerRecord } from "./server-catalog.js";
import type { ParsedLocation } from "./location-list-parser.js";

export type LocationCatalog = Readonly<Record<string, ReadonlyArray<LocationCandidate>>>;

// 宣言されたキャッシュ（プロファイルの hopSelection の source が cacheFile のもの）。
type CacheFileDeclaration = Extract<NonNullable<Provider["profile"]["hopSelection"]>, { source: "cacheFile" }>;

// キャッシュから読んだ値。byLocation は国と都市の組ごと（都市単位の候補）、byCountry は国ごとの最小（国単位の候補、段の取得だけが使う）。
interface DeclaredValues {
  byLocation: ReadonlyMap<string, number>;
  byCountry: ReadonlyMap<string, number>;
}

type ScoreCacheEntry = { modifiedAt: number; values: DeclaredValues };
const scoreCache = new Map<string, ScoreCacheEntry>();
const noDeclaredValues: DeclaredValues = { byLocation: new Map(), byCountry: new Map() };

/**
 * 目的: 宣言されたキャッシュの中身（JSON の文字列）から、国と都市の組ごとの値（Score など）と、国ごとの最小の値を読む。
 * 入力: raw（キャッシュファイルの中身）、declaration（宣言。一覧の名前と列の名前を含む）。
 * 出力: byLocation（キー「国（小文字）と都市」）と byCountry（キー「国（小文字）」、同じ国の有限な値の最小）。値が数値でない行は含めない。
 * 失敗時の方針: JSON や一覧・行・国の形が想定と違うときは例外にする。
 */
function parseDeclaredValues(raw: string, declaration: CacheFileDeclaration): DeclaredValues {
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("invalid catalog file structure");
  const rows = (parsed as Record<string, unknown>)[declaration.list];
  if (!Array.isArray(rows)) throw new Error("invalid catalog list structure");
  const byLocation = new Map<string, number>();
  const byCountry = new Map<string, number>();
  for (const row of rows) {
    if (typeof row !== "object" || row === null || Array.isArray(row)) throw new Error("invalid catalog row structure");
    const item = row as Record<string, unknown>;
    const country = item[declaration.country];
    const city = declaration.city === undefined ? undefined : item[declaration.city];
    const value = item[declaration.value];
    if (typeof country !== "string" || (declaration.city !== undefined && typeof city !== "string")) throw new Error("invalid catalog location structure");
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    const countryKey = country.toLowerCase();
    byLocation.set(`${countryKey}\u0000${city ?? ""}`, value);
    byCountry.set(countryKey, Math.min(value, byCountry.get(countryKey) ?? Number.POSITIVE_INFINITY));
  }
  return { byLocation, byCountry };
}

function readDeclaredValues(provider: Provider): DeclaredValues {
  const declaration = provider.profile.hopSelection;
  if (declaration?.source !== "cacheFile") return noDeclaredValues;

  const cacheRoot = realpathSync(resolve(process.env.PROVIDER_CACHE_DIR ?? "/var/lib/vpngwgui-provider-cache"));
  const providerDir = resolve(cacheRoot, provider.id);
  const declaredFile = resolve(providerDir, declaration.file);
  if (!declaredFile.startsWith(`${providerDir}${sep}`)) throw new Error("declared catalog file is outside provider cache directory");
  const file = realpathSync(declaredFile);
  if (!file.startsWith(`${cacheRoot}${sep}`)) throw new Error("declared catalog file is outside provider cache directory");

  const stat = statSync(file);
  const cached = scoreCache.get(file);
  if (cached?.modifiedAt === stat.mtimeMs) return cached.values;

  const values = parseDeclaredValues(readFileSync(file, "utf8"), declaration);
  scoreCache.set(file, { modifiedAt: stat.mtimeMs, values });
  return values;
}

// 一覧の接続先に、宣言された値（ping・Score）を付けて候補にする。countryFallback が true のとき（段の取得）は、都市のない国単位の候補に同じ国の最小の値を当てる。
function toCandidates(provider: Provider, locations: ReadonlyArray<ParsedLocation>, declared: DeclaredValues, countryFallback: boolean): LocationCandidate[] {
  const declaration = provider.profile.hopSelection;
  return locations.map((location) => {
    const values: Record<string, number> = {};
    if (declaration?.source === "listLocations" && declaration.value === "ping" && location.pingMs !== undefined) {
      values[declaration.value] = location.pingMs;
    }
    if (declaration?.source === "cacheFile") {
      const score = declared.byLocation.get(`${location.country.toUpperCase()}\u0000${location.city ?? ""}`) ??
        declared.byLocation.get(`${location.country}\u0000${location.city ?? ""}`) ??
        (countryFallback && location.city === undefined ? declared.byCountry.get(location.country) : undefined);
      if (score !== undefined) values[declaration.value] = score;
    }
    return {
      locationId: location.id, provider: provider.id, values, country: location.country, countryName: location.countryName,
      ...(location.city === undefined ? {} : { city: location.city }),
    };
  });
}

/** 提供元ごとに一覧を取得し、空の一覧も空配列として保持する。 */
export async function buildLocationCatalog(providers: ReadonlyArray<Provider>): Promise<LocationCatalog> {
  const entries = await Promise.all(providers.map(async (provider) => {
    const locations = await fetchLocations(provider, deviceIdFor({ provider: provider.id, role: "exit" }));
    return [provider.id, toCandidates(provider, locations, readDeclaredValues(provider), false)] as const;
  }));
  return Object.fromEntries(entries);
}

/** 段のデバイスのサーバ一覧（宣言されたキャッシュ）から、有効な通常サーバを読む。宣言が無い提供元は空。 */
export async function readStageServers(provider: Provider, deviceId: string): Promise<ServerRecord[]> {
  const declaration = provider.profile.serverCatalog;
  if (declaration === undefined) return [];
  return parseServers(JSON.parse(await readStageCacheFile(provider.id, deviceId, declaration.file)), declaration);
}

// サーバの一覧から、国の一覧にある国の都市ごとに候補を作る。比較の値は、その都市で最も小さい Score。
function cityCandidates(provider: Provider, countries: ReadonlyArray<ParsedLocation>, servers: ReadonlyArray<ServerRecord>, valueName: string): LocationCandidate[] {
  const names = new Map(countries.map((country) => [country.country, country.countryName]));
  const result = new Map<string, LocationCandidate>();
  // servers は Score の昇順なので、都市ごとに最初の 1 台が最小になる。
  for (const { country, city, score } of servers) {
    const countryName = names.get(country);
    const locationId = toLocationId(country, city);
    if (countryName === undefined || city === "" || result.has(locationId)) continue;
    result.set(locationId, { locationId, provider: provider.id, values: { [valueName]: score }, country, countryName, city });
  }
  return [...result.values()];
}

/**
 * 目的: 段のデバイス（deviceId の段コンテナ）で、その提供元の接続先候補と比較の値を取る。
 * 入力: provider（段の提供元）、deviceId（段のデバイスの番号。待機の位置で呼ぶ前提）。
 * 出力: 候補の配列。値は hopSelection の宣言に従う（listLocations の ping、cacheFile の Score）。
 * 失敗時の方針: 一覧コマンドの失敗、段のキャッシュの読み取りの失敗、形の不正は例外にする（位置は呼び出し側が付ける）。
 * 副作用: 段のデバイスで一覧コマンドを 1 回実行し、宣言があれば段のキャッシュを 1 回読む。他の段や出口には触れない。
 */
export async function fetchHopCandidates(provider: Provider, deviceId: string): Promise<LocationCandidate[]> {
  const locations = await fetchLocations(provider, deviceId);
  const declaration = provider.profile.hopSelection;
  const serverCatalog = provider.profile.serverCatalog;
  if (declaration?.source === "cacheFile" && serverCatalog !== undefined && locations.every((location) => location.city === undefined)) {
    // 国単位の一覧しか持たない提供元。接続は都市単位で指定するため、段のサーバ一覧から都市ごとの候補を作る。
    return cityCandidates(provider, locations, await readStageServers(provider, deviceId), declaration.value);
  }
  const declared = declaration?.source === "cacheFile"
    ? parseDeclaredValues(await readStageCacheFile(provider.id, deviceId, declaration.file), declaration)
    : noDeclaredValues;
  return toCandidates(provider, locations, declared, true);
}

/** テスト用: Score の読み取りキャッシュを破棄する。 */
export function resetLocationCatalogCacheForTest(): void {
  scoreCache.clear();
}
