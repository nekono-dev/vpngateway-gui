// 責務: 有効なベンダーの一覧の取得と、使うベンダーの切替。
//`GET /v1/providers`・`PUT /v1/providers/active`に対応する。
import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { ErrorResponseSchema } from "../schemas/connection.js";
import { ActiveProviderBodySchema, ActiveProviderSchema, ProvidersResponseSchema } from "../schemas/providers.js";
import { getActiveProvider } from "../providers/active-provider-store.js";
import { getProviders } from "../providers/provider-registry.js";
import { switchProvider } from "../providers/provider-switcher.js";
import type { Provider } from "../providers/provider-registry.js";
import { checkRunnerHealth } from "../proxy-client/proxy-client.js";
import { deviceIdFor } from "../multihop/device-service.js";

export const registerProvidersRoute: FastifyPluginAsyncTypebox<{ disconnectRoute: (provider: Provider) => Promise<void> }> = async (fastify, options) => {
  fastify.get(
    "/v1/providers",
    { schema: { response: { 200: ProvidersResponseSchema } } },
    async () => {
      const activeId = getActiveProvider().id;
      // 各ランナーへの問い合わせは並行して行う（一覧の応答を、停止したランナー1つのタイムアウトで遅くしないため）。
      return Promise.all(
        getProviders().map(async (provider) => {
          // 利用可否は、そのベンダーの出口デバイスの応答で判定する。
          const available = await checkRunnerHealth(provider.id, deviceIdFor({ provider: provider.id, role: "exit" }));
          return {
            id: provider.id,
            displayName: provider.displayName,
            active: provider.id === activeId,
            available,
            ...(available ? {} : { unavailableReason: "ランナーが起動していません" }),
          };
        }),
      );
    },
  );

  fastify.put(
    "/v1/providers/active",
    {
      schema: {
        body: ActiveProviderBodySchema,
        response: {
          200: ActiveProviderSchema,
          400: ErrorResponseSchema,
          409: ErrorResponseSchema,
          422: ErrorResponseSchema,
          502: ErrorResponseSchema,
          504: ErrorResponseSchema,
        },
      },
    },
    async (request) => {
      const provider = await switchProvider(request.body.providerId, options.disconnectRoute);
      return { id: provider.id, displayName: provider.displayName };
    },
  );
};
