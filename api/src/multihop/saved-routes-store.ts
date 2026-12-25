// 責務: 名前を付けて保存した多段の経路を、1 つの JSON ファイルへ保存する。接続中の経路（route.json）とは別に持つ。

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { Value } from "@sinclair/typebox/value";
import { stateDir } from "../providers/provider-state-paths.js";
import { ChainSpecSchema } from "./chain-spec.js";
import { MAX_SAVED_ROUTES, SavedRouteSchema, type SavedRoute } from "../schemas/saved-routes.js";

export class SavedRouteError extends Error {}

function routesFile(): string {
  return join(stateDir(), "saved-routes.json");
}

/** 保存済みの経路を返す。ファイルが無い・壊れているときは空、形の合わない項目は除く。 */
export function readSavedRoutes(): SavedRoute[] {
  if (!existsSync(routesFile())) return [];
  try {
    const parsed: unknown = JSON.parse(readFileSync(routesFile(), "utf8"));
    return Array.isArray(parsed) ? parsed.filter((item): item is SavedRoute => Value.Check(SavedRouteSchema, item)) : [];
  } catch {
    return [];
  }
}

/** 経路の一覧を検査する。出口の提供元が無い・段が無い・名前の重複・件数の超過は SavedRouteError にする。 */
export function assertSavedRoutes(routes: readonly SavedRoute[]): void {
  if (routes.length > MAX_SAVED_ROUTES) throw new SavedRouteError(`保存できる経路は${MAX_SAVED_ROUTES}件までです`);
  if (new Set(routes.map(({ name }) => name)).size !== routes.length) throw new SavedRouteError("経路の名前が重複しています");
  for (const { name, route } of routes) {
    if (!Value.Check(ChainSpecSchema, route)) throw new SavedRouteError(`経路「${name}」の段の指定が正しくありません`);
    if (route.exit.provider === undefined || route.hops.length === 0) throw new SavedRouteError(`経路「${name}」に出口のベンダーか段がありません`);
  }
}

/** 一覧を丸ごと置き換える。途中で止まっても前の内容が残るよう、別名で書いてから置き換える。 */
export function replaceSavedRoutes(routes: readonly SavedRoute[]): void {
  assertSavedRoutes(routes);
  const file = routesFile();
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(`${file}.tmp`, JSON.stringify(routes));
  renameSync(`${file}.tmp`, file);
}

/** 経路を保存する。同じ名前があれば置き換える。 */
export function saveSavedRoute(route: SavedRoute): SavedRoute[] {
  const routes = readSavedRoutes();
  const index = routes.findIndex(({ name }) => name === route.name);
  if (index >= 0) routes[index] = route;
  else routes.push(route);
  replaceSavedRoutes(routes);
  return routes;
}

/** 経路を削除する。無い名前なら何もしない。 */
export function removeSavedRoute(name: string): SavedRoute[] {
  const routes = readSavedRoutes().filter((route) => route.name !== name);
  replaceSavedRoutes(routes);
  return routes;
}
