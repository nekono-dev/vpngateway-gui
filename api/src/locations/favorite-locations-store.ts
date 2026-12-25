// 責務: 表示名を含むお気に入りをプロバイダ別のJSONファイルへ永続化する。
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { matchesPattern } from "../lib/regex-match.js";
import { providerStatePath } from "../providers/provider-state-paths.js";
import { LOCATION_ID_PATTERN } from "./location-id.js";

export const MAX_FAVORITE_LOCATIONS = 200;
export const FAVORITES_VERSION = 2;
export type FavoriteLocation = {
  id: string;
  kind: "city";
  country: string;
  countryName: string;
  city: string;
} | {
  id: string;
  kind: "server";
  country: string;
  countryName: string;
  city: string;
  serverName: string;
};
export class FavoriteLocationsError extends Error {}

function favoritesFile(providerId: string): string {
  return providerStatePath(providerId, "favorite-locations.json");
}

export function isFavoriteLocation(value: unknown): value is FavoriteLocation {
  if (typeof value !== "object" || value === null) return false;
  const item = value as Record<string, unknown>;
  return typeof item.id === "string" && matchesPattern(item.id, LOCATION_ID_PATTERN)
    && (item.kind === "city" || item.kind === "server")
    && typeof item.country === "string" && item.country.length > 0
    && typeof item.countryName === "string" && item.countryName.length > 0
    && typeof item.city === "string" && item.city.length > 0
    && (item.kind === "server"
      ? typeof item.serverName === "string" && item.serverName.length > 0
      : item.serverName === undefined);
}

export function readFavoriteLocations(providerId: string): FavoriteLocation[] {
  const file = favoritesFile(providerId);
  if (!existsSync(file)) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
    if (typeof parsed !== "object" || parsed === null) return [];
    const data = parsed as Record<string, unknown>;
    if (data.version !== FAVORITES_VERSION || !Array.isArray(data.items)) return [];
    return data.items.filter(isFavoriteLocation);
  } catch {
    return [];
  }
}

// 既存の読み手との互換 API。表示名を必要とする処理は readFavoriteLocations を使う。
export function readFavoriteLocationIds(providerId: string): string[] {
  return readFavoriteLocations(providerId).map(({ id }) => id);
}

export function addFavoriteLocationItem(providerId: string, item: FavoriteLocation): void {
  if (!isFavoriteLocation(item)) throw new FavoriteLocationsError("invalid favorite location");
  const items = readFavoriteLocations(providerId);
  const index = items.findIndex(({ id }) => id === item.id);
  if (index >= 0) items[index] = item;
  else {
    if (items.length >= MAX_FAVORITE_LOCATIONS) {
      throw new FavoriteLocationsError(`too many favorite locations (max ${MAX_FAVORITE_LOCATIONS})`);
    }
    items.push(item);
  }
  writeFavorites(providerId, items);
}

export function removeFavoriteLocation(providerId: string, locationId: string): void {
  const items = readFavoriteLocations(providerId);
  const filtered = items.filter(({ id }) => id !== locationId);
  if (filtered.length !== items.length) writeFavorites(providerId, filtered);
}

/** お気に入りの一覧を丸ごと置き換える（設定の読み込みで使う）。1 件でも不正・重複・上限超過なら書き込まずに失敗する。 */
export function replaceFavoriteLocations(providerId: string, items: FavoriteLocation[]): void {
  assertFavoriteLocations(items);
  writeFavorites(providerId, items);
}

/** お気に入りの一覧の形・重複・件数を確かめる。 */
export function assertFavoriteLocations(items: FavoriteLocation[]): void {
  if (!items.every(isFavoriteLocation)) throw new FavoriteLocationsError("invalid favorite location");
  if (new Set(items.map(({ id }) => id)).size !== items.length) throw new FavoriteLocationsError("duplicate favorite location");
  if (items.length > MAX_FAVORITE_LOCATIONS) throw new FavoriteLocationsError(`too many favorite locations (max ${MAX_FAVORITE_LOCATIONS})`);
}

function writeFavorites(providerId: string, items: FavoriteLocation[]): void {
  const file = favoritesFile(providerId);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ version: FAVORITES_VERSION, items }));
}
