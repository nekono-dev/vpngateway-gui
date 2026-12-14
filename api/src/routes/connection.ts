// 責務: 現在の接続状態取得（GET）と接続/切断の制御（PUT）。`GET/PUT /v1/connection`に対応する。接続と切断は経路サービス（出口の段コンテナ）へ渡し、順番待ちはそこで行う。

import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import type { Provider } from "../providers/provider-registry.js";
import {
  ConnectionStatusSchema,
  ConnectionPutBodySchema,
  ErrorResponseSchema,
  type ConnectionPutBody,
  type ConnectionStatus,
} from "../schemas/connection.js";

/** 今の接続系の操作を担う経路サービス（出口の段コンテナに対して行う）。 */
export interface ConnectionRouteService {
  exitStatus(): Promise<ConnectionStatus>;
  exitConnect(body: ConnectionPutBody): Promise<ConnectionStatus>;
  exitDisconnect(): Promise<ConnectionStatus>;
  disconnectOf(provider: Provider): Promise<void>;
}

export const registerConnectionRoute: FastifyPluginAsyncTypebox<{ service: ConnectionRouteService }> = async (fastify, options) => {
  fastify.get(
    "/v1/connection",
    {
      schema: {
        response: {
          200: ConnectionStatusSchema,
          502: ErrorResponseSchema,
          504: ErrorResponseSchema,
        },
      },
    },
    async () => options.service.exitStatus(),
  );

  fastify.put(
    "/v1/connection",
    {
      schema: {
        body: ConnectionPutBodySchema,
        response: {
          200: ConnectionStatusSchema,
          400: ErrorResponseSchema,
          403: ErrorResponseSchema,
          422: ErrorResponseSchema,
          501: ErrorResponseSchema,
          502: ErrorResponseSchema,
          504: ErrorResponseSchema,
        },
      },
    },
    async (request) => (request.body.connect ? options.service.exitConnect(request.body) : options.service.exitDisconnect()),
  );
};
