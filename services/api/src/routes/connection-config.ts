// 責務: ユーザ向け設定の取得・更新。`GET/PUT /v1/connection/config`に対応する。
// 更新後にプロキシの内部エンドポイント`POST /settings`へ最新の設定全体を通知し、
// nftables等への実反映（透過ゲートウェイ・Kill Switch）を即時に要求する。

import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { SettingsApplyErrorResponseSchema, UserSettingsSchema, UserSettingsPatchSchema } from "../schemas/settings.js";
import { ErrorResponseSchema } from "../schemas/connection.js";
import { getSettings, SettingsValidationError } from "../settings/settings-store.js";
import { applySettingsPatch, SettingsProxyApplyError } from "../settings/apply-settings.js";
import { SettingsQueueWaitTimeoutError } from "../settings/settings-notification-queue.js";

export const registerConnectionConfigRoute: FastifyPluginAsyncTypebox = async (fastify) => {
  fastify.get(
    "/v1/connection/config",
    { schema: { response: { 200: UserSettingsSchema } } },
    async () => getSettings(),
  );

  fastify.put(
    "/v1/connection/config",
    {
      schema: {
        body: UserSettingsPatchSchema,
        response: { 200: UserSettingsSchema, 400: ErrorResponseSchema, 500: ErrorResponseSchema, 503: SettingsApplyErrorResponseSchema },
      },
    },
    async (request, reply) => {
      try {
        return await applySettingsPatch(request.body, (error) => request.log.warn({ error }, "failed to notify settings to proxy"));
      } catch (error) {
        if (error instanceof SettingsProxyApplyError) {
          return reply.code(503).send({ error: error.code });
        }
        if (error instanceof SettingsQueueWaitTimeoutError) {
          return reply.code(503).send({ error: error.errorCode ?? "gateway_setting_not_applied" });
        }
        if (error instanceof SettingsValidationError) {
          return reply.code(400).send({ error: "invalid_input", message: error.message });
        }
        request.log.error({ error }, "failed to persist settings");
        return reply.code(500).send({ error: "internal_error" });
      }
    },
  );
};
