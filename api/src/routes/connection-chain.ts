// 責務: 多段経路の接続・切断・状態・段変更要求を HTTP API として公開する。

import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ChainChangeSchema, ChainPositionParamsSchema, ChainRequestSchema, ChainStatusSchema } from "../schemas/connection-chain.js";
import { ErrorResponseSchema } from "../schemas/connection.js";
import type { ChainSpec } from "../multihop/chain-spec.js";
import type { ChainStatus } from "../multihop/chain-state-store.js";

export interface ChainRouteService {
  connect(spec: ChainSpec): Promise<{ status: ChainStatus }>;
  disconnect(): Promise<ChainStatus>;
  status(): Promise<ChainStatus>;
  changeHop(position: number, selection: "random" | "provider" | "manual"): Promise<never>;
}

export const registerConnectionChainRoute: FastifyPluginAsyncTypebox<{ service: ChainRouteService }> = async (fastify, options) => {
  fastify.get("/v1/connection/chain", { schema: { response: { 200: ChainStatusSchema, 502: ErrorResponseSchema } } }, async () => { const status = await options.service.status(); return { ...status, hops: [...status.hops] }; });
  fastify.post("/v1/connection/chain", { schema: { body: ChainRequestSchema, response: { 200: ChainStatusSchema, 400: ErrorResponseSchema, 409: ErrorResponseSchema, 422: ErrorResponseSchema, 502: ErrorResponseSchema, 504: ErrorResponseSchema } } }, async (request) => { const status = (await options.service.connect(request.body)).status; return { ...status, hops: [...status.hops] }; });
  fastify.delete("/v1/connection/chain", { schema: { response: { 200: ChainStatusSchema, 409: ErrorResponseSchema, 502: ErrorResponseSchema } } }, async () => { const status = await options.service.disconnect(); return { ...status, hops: [...status.hops] }; });
  fastify.patch("/v1/connection/chain/hops/:position", { schema: { params: ChainPositionParamsSchema, body: ChainChangeSchema, response: { 200: ChainStatusSchema, 404: ErrorResponseSchema, 409: ErrorResponseSchema } } }, async (request) => options.service.changeHop(request.params.position, request.body.selection));
};
