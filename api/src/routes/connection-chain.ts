// 責務: 多段経路の接続・切断・状態・段変更要求を HTTP API として公開する。業務の判断は経路サービスに委ねる。

import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ChainChangeSchema, ChainErrorResponseSchema, ChainPositionParamsSchema, ChainRequestSchema, ChainStatusSchema } from "../schemas/connection-chain.js";
import type { ChainSpec } from "../multihop/chain-spec.js";
import type { ChainStatus } from "../multihop/chain-state-store.js";

export interface ChainRouteService {
  connect(spec: ChainSpec): Promise<ChainStatus>;
  disconnect(): Promise<ChainStatus>;
  status(): Promise<ChainStatus>;
  changeHop(position: number, selection: "random" | "provider" | "manual"): Promise<never>;
}

/** 保存値の readonly 配列を、応答の型（可変配列）へ写す。 */
function toResponse(status: ChainStatus): { state: ChainStatus["state"]; hops: ChainStatus["hops"][number][]; exitMtu?: number } {
  return { ...status, hops: [...status.hops] };
}

export const registerConnectionChainRoute: FastifyPluginAsyncTypebox<{ service: ChainRouteService }> = async (fastify, options) => {
  fastify.get(
    "/v1/connection/chain",
    { schema: { response: { 200: ChainStatusSchema, 502: ChainErrorResponseSchema } } },
    async () => toResponse(await options.service.status()),
  );

  fastify.post(
    "/v1/connection/chain",
    {
      schema: {
        body: ChainRequestSchema,
        response: {
          200: ChainStatusSchema,
          400: ChainErrorResponseSchema,
          409: ChainErrorResponseSchema,
          422: ChainErrorResponseSchema,
          501: ChainErrorResponseSchema,
          502: ChainErrorResponseSchema,
        },
      },
    },
    async (request) => toResponse(await options.service.connect(request.body)),
  );

  fastify.delete(
    "/v1/connection/chain",
    { schema: { response: { 200: ChainStatusSchema, 501: ChainErrorResponseSchema, 502: ChainErrorResponseSchema } } },
    async () => toResponse(await options.service.disconnect()),
  );

  // 段の変更は、読み取り専用の段を含め受け付けない。拒否の理由は、サービスが error と message で返す。
  fastify.patch(
    "/v1/connection/chain/hops/:position",
    {
      schema: {
        params: ChainPositionParamsSchema,
        body: ChainChangeSchema,
        response: { 404: ChainErrorResponseSchema, 409: ChainErrorResponseSchema },
      },
    },
    async (request) => options.service.changeHop(request.params.position, request.body.selection),
  );
};
