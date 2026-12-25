// 責務: 名前を付けて保存した多段の経路の一覧・保存・削除の HTTP API。

import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ErrorResponseSchema } from "../schemas/connection.js";
import { SavedRouteNameQuerySchema, SavedRouteSchema, SavedRoutesSchema } from "../schemas/saved-routes.js";
import { readSavedRoutes, removeSavedRoute, SavedRouteError, saveSavedRoute } from "../multihop/saved-routes-store.js";

export const registerSavedRoutesRoute: FastifyPluginAsyncTypebox = async (fastify) => {
  fastify.get("/v1/saved-routes", { schema: { response: { 200: SavedRoutesSchema } } }, async () => readSavedRoutes());

  // 同じ名前があれば置き換える。応答は保存後の一覧。
  fastify.put(
    "/v1/saved-routes",
    { schema: { body: SavedRouteSchema, response: { 200: SavedRoutesSchema, 400: ErrorResponseSchema } } },
    async (request, reply) => {
      try {
        return saveSavedRoute(request.body);
      } catch (error) {
        if (!(error instanceof SavedRouteError)) throw error;
        return reply.code(400).send({ error: "invalid_input", message: error.message });
      }
    },
  );

  // 名前は日本語や記号を含むため、パスではなく問い合わせ文字列で受け取る。
  fastify.delete(
    "/v1/saved-routes",
    { schema: { querystring: SavedRouteNameQuerySchema, response: { 200: SavedRoutesSchema } } },
    async (request) => removeSavedRoute(request.query.name),
  );
};
