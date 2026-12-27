// 責務: 設定の書き出し（GET）・読み込み前の検査（POST …/check）・読み込み（PUT）の HTTP API。`/v1/settings-backup` に対応する。
// 認可は既定の preHandler（運用者のセッション）に任せる。

import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { FavoriteLocationsError } from "../locations/favorite-locations-store.js";
import { SavedRouteError } from "../multihop/saved-routes-store.js";
import { ErrorResponseSchema } from "../schemas/connection.js";
import { SettingsBackupResultSchema, SettingsBackupSchema } from "../schemas/settings-backup.js";
import { checkSettingsBackup, exportSettingsBackup, importSettingsBackup, SettingsBackupError } from "../settings-backup/settings-backup-service.js";
import { SettingsProxyApplyError } from "../settings/apply-settings.js";
import { SettingsQueueWaitTimeoutError } from "../settings/settings-notification-queue.js";
import { SettingsValidationError } from "../settings/settings-store.js";

/** ファイルの内容の不正なら、利用者へ返す説明を返す。それ以外の失敗は undefined。 */
function invalidReason(error: unknown): string | undefined {
  return error instanceof SettingsValidationError || error instanceof FavoriteLocationsError || error instanceof SettingsBackupError || error instanceof SavedRouteError ? error.message : undefined;
}

export const registerSettingsBackupRoute: FastifyPluginAsyncTypebox = async (fastify) => {
  fastify.get("/v1/settings-backup", { schema: { response: { 200: SettingsBackupSchema, 401: ErrorResponseSchema } } }, async () => exportSettingsBackup());

  fastify.post(
    "/v1/settings-backup/check",
    { schema: { body: SettingsBackupSchema, response: { 200: SettingsBackupResultSchema, 400: ErrorResponseSchema, 401: ErrorResponseSchema } } },
    async (request, reply) => {
      try {
        return checkSettingsBackup(request.body);
      } catch (error) {
        const message = invalidReason(error);
        if (message === undefined) throw error;
        return reply.code(400).send({ error: "invalid_input", message });
      }
    },
  );

  fastify.put(
    "/v1/settings-backup",
    { schema: { body: SettingsBackupSchema, response: { 200: SettingsBackupResultSchema, 400: ErrorResponseSchema, 401: ErrorResponseSchema, 503: ErrorResponseSchema } } },
    async (request, reply) => {
      try {
        return await importSettingsBackup(request.body, (error) => request.log.warn({ error }, "failed to notify settings to proxy"));
      } catch (error) {
        const message = invalidReason(error);
        if (message !== undefined) return reply.code(400).send({ error: "invalid_input", message });
        if (error instanceof SettingsProxyApplyError || error instanceof SettingsQueueWaitTimeoutError) {
          return reply.code(503).send({ error: "gateway_setting_not_applied", message: "ゲートウェイに反映できなかったため、何も変更していません。" });
        }
        throw error;
      }
    },
  );
};
