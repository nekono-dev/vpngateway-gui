// 責務: 名前を付けて保存した多段の経路（`/v1/saved-routes`）の TypeBox スキーマ定義。ログイン情報は含めない。

import { Type, type Static } from "@sinclair/typebox";
import { ChainSpecSchema } from "../multihop/chain-spec.js";

export const MAX_SAVED_ROUTES = 50;

export const SavedRouteSchema = Type.Object({
  // 前後の空白を除いた名前。同じ名前は 1 つだけ。
  name: Type.String({ minLength: 1, maxLength: 30, pattern: "^\\S(.*\\S)?$" }),
  // 経路の指定（接続の要求と同じ形）。出口の提供元を必ず持つ。
  route: ChainSpecSchema,
});
export type SavedRoute = Static<typeof SavedRouteSchema>;

export const SavedRoutesSchema = Type.Array(SavedRouteSchema, { maxItems: MAX_SAVED_ROUTES });
export const SavedRouteNameQuerySchema = Type.Object({ name: Type.String({ minLength: 1, maxLength: 30 }) });
