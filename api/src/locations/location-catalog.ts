// 責務: 提供元ごとの接続先候補を作り、宣言された一覧値を付与して返す。

import { readFileSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { Provider } from "../providers/provider-registry.js";
import type { LocationCandidate } from "../multihop/hop-selector.js";
import { deviceIdFor } from "../multihop/device-service.js";
import { fetchLocations } from "./location-fetcher.js";

export type LocationCatalog = Readonly<Record<string, ReadonlyArray<LocationCandidate>>>;

type ScoreCacheEntry = { modifiedAt: number; values: ReadonlyMap<string, number> };
const scoreCache = new Map<string, ScoreCacheEntry>();

function readDeclaredValues(provider: Provider): ReadonlyMap<string, number> {
  const declaration = provider.profile.hopSelection;
  if (declaration?.source !== "cacheFile") return new Map();

  const cacheRoot = realpathSync(resolve(process.env.PROVIDER_CACHE_DIR ?? "/var/lib/vpngwgui-provider-cache"));
  const providerDir = resolve(cacheRoot, provider.id);
  const declaredFile = resolve(providerDir, declaration.file);
  if (!declaredFile.startsWith(`${providerDir}${sep}`)) throw new Error("declared catalog file is outside provider cache directory");
  const file = realpathSync(declaredFile);
  if (!file.startsWith(`${cacheRoot}${sep}`)) throw new Error("declared catalog file is outside provider cache directory");

  const stat = statSync(file);
  const cached = scoreCache.get(file);
  if (cached?.modifiedAt === stat.mtimeMs) return cached.values;

  const parsed: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) throw new Error("invalid catalog file structure");
  const rows = (parsed as Record<string, unknown>)[declaration.list];
  if (!Array.isArray(rows)) throw new Error("invalid catalog list structure");
  const values = new Map<string, number>();
  for (const row of rows) {
    if (typeof row !== "object" || row === null || Array.isArray(row)) throw new Error("invalid catalog row structure");
    const item = row as Record<string, unknown>;
    const country = item[declaration.country];
    const city = declaration.city === undefined ? undefined : item[declaration.city];
    const value = item[declaration.value];
    if (typeof country !== "string" || (declaration.city !== undefined && typeof city !== "string")) throw new Error("invalid catalog location structure");
    if (typeof value !== "number" || !Number.isFinite(value)) continue;
    values.set(`${country.toLowerCase()}\u0000${city ?? ""}`, value);
  }
  scoreCache.set(file, { modifiedAt: stat.mtimeMs, values });
  return values;
}

/** 提供元ごとに一覧を取得し、空の一覧も空配列として保持する。 */
export async function buildLocationCatalog(providers: ReadonlyArray<Provider>): Promise<LocationCatalog> {
  const entries = await Promise.all(providers.map(async (provider) => {
    const locations = await fetchLocations(provider, deviceIdFor({ provider: provider.id, role: "exit" }));
    const declaration = provider.profile.hopSelection;
    const declaredValues = readDeclaredValues(provider);
    const candidates = locations.map((location) => {
      const values: Record<string, number> = {};
      if (declaration?.source === "listLocations" && declaration.value === "ping" && location.pingMs !== undefined) {
        values[declaration.value] = location.pingMs;
      }
      if (declaration?.source === "cacheFile") {
        const score = declaredValues.get(`${location.country.toUpperCase()}\u0000${location.city ?? ""}`) ??
          declaredValues.get(`${location.country}\u0000${location.city ?? ""}`);
        if (score !== undefined) values[declaration.value] = score;
      }
      return { locationId: location.id, provider: provider.id, values };
    });
    return [provider.id, candidates] as const;
  }));
  return Object.fromEntries(entries);
}

/** テスト用: Score の読み取りキャッシュを破棄する。 */
export function resetLocationCatalogCacheForTest(): void {
  scoreCache.clear();
}
