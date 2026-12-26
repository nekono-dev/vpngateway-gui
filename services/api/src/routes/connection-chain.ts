// 責務: 多段経路の接続・切断・状態・入口 1 段の変更と追加・段の並べ替えと削除を HTTP API として公開する。業務の判断は経路サービスに委ねる。

import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ChainArrangeSchema, ChainChangeSchema, ChainErrorResponseSchema, ChainPositionParamsSchema, ChainRequestSchema, ChainStatusSchema, type ChainChange, type ChainStatus } from "../schemas/connection-chain.js";
import { HopSpecSchema, type ChainSpec, type HopSpec } from "../multihop/chain-spec.js";

export interface ChainRouteService {
  connect(spec: ChainSpec): Promise<ChainStatus>;
  disconnect(): Promise<ChainStatus>;
  status(): Promise<ChainStatus>;
  changeHop(position: number, change: ChainChange): Promise<ChainStatus>;
  addHop(hop: HopSpec): Promise<ChainStatus>;
  retry(): Promise<ChainStatus>;
  arrangeHops(from: readonly string[], to: readonly string[]): Promise<ChainStatus>;
}

export const registerConnectionChainRoute: FastifyPluginAsyncTypebox<{ service: ChainRouteService }> = async (fastify, options) => {
  fastify.get(
    "/v1/connection/chain",
    { schema: { response: { 200: ChainStatusSchema, 502: ChainErrorResponseSchema } } },
    async () => options.service.status(),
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
          502: ChainErrorResponseSchema,
        },
      },
    },
    async (request) => options.service.connect(request.body),
  );

  fastify.delete(
    "/v1/connection/chain",
    { schema: { response: { 200: ChainStatusSchema, 502: ChainErrorResponseSchema } } },
    async () => options.service.disconnect(),
  );

  // 途中の段までで稼働している経路の、残りの段をつなぐ。
  fastify.post(
    "/v1/connection/chain/retry",
    { schema: { response: { 200: ChainStatusSchema, 409: ChainErrorResponseSchema, 422: ChainErrorResponseSchema, 502: ChainErrorResponseSchema } } },
    async () => options.service.retry(),
  );

  // 接続中の経路の、出口のすぐ手前に段を 1 つ加える。加えた段と出口だけをつなぎ直す。
  fastify.post(
    "/v1/connection/chain/hops",
    {
      schema: {
        body: HopSpecSchema,
        response: {
          200: ChainStatusSchema,
          400: ChainErrorResponseSchema,
          409: ChainErrorResponseSchema,
          422: ChainErrorResponseSchema,
          502: ChainErrorResponseSchema,
        },
      },
    },
    async (request) => options.service.addHop(request.body),
  );

  // 接続中の経路の段を並べ替える・外す。最初に変わる段から出口までをつなぎ直す。
  fastify.put(
    "/v1/connection/chain/hops",
    {
      schema: {
        body: ChainArrangeSchema,
        response: {
          200: ChainStatusSchema,
          400: ChainErrorResponseSchema,
          409: ChainErrorResponseSchema,
          422: ChainErrorResponseSchema,
          502: ChainErrorResponseSchema,
        },
      },
    },
    async (request) => options.service.arrangeHops(request.body.from, request.body.to),
  );

  // 入口 1 段の指定の置き換え。接続中なら位置から出口まで張り直す。拒否の理由（error）と位置（position）は、サービスが返す。
  fastify.patch(
    "/v1/connection/chain/hops/:position",
    {
      schema: {
        params: ChainPositionParamsSchema,
        body: ChainChangeSchema,
        response: {
          200: ChainStatusSchema,
          400: ChainErrorResponseSchema,
          404: ChainErrorResponseSchema,
          409: ChainErrorResponseSchema,
          422: ChainErrorResponseSchema,
          502: ChainErrorResponseSchema,
        },
      },
    },
    async (request) => options.service.changeHop(request.params.position, request.body),
  );
};
