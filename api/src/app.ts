// 責務: Fastifyアプリケーションの構築。ルート登録、OpenAPI仕様生成、エラーハンドリングの一元化を行う。

import Fastify, { type FastifyServerOptions } from "fastify";
import fastifySwagger from "@fastify/swagger";
import { TypeBoxTypeProvider } from "@fastify/type-provider-typebox";
import { registerConnectionLocationsRoute } from "./routes/connection-locations.js";
import { registerConnectionCityTabRoute } from "./routes/connection-city-tab.js";
import { registerConnectionServersRoute } from "./routes/connection-servers.js";
import { registerConnectionCitiesRoute } from "./routes/connection-cities.js";
import { registerConnectionRoute, type ConnectionRouteService } from "./routes/connection.js";
import { registerConnectionCapabilitiesRoute } from "./routes/connection-capabilities.js";
import { registerConnectionAvailableLocationsRoute } from "./routes/connection-available-locations.js";
import { registerConnectionConfigRoute } from "./routes/connection-config.js";
import { registerConnectionGatewayRoute } from "./routes/connection-gateway.js";
import { registerConnectionLogRoute } from "./routes/connection-log.js";
import { registerProvidersRoute } from "./routes/providers.js";
import { registerSessionRoute } from "./routes/session.js";
import { registerOperatorRoute } from "./routes/operator.js";
import { registerOperatorSessionRoute } from "./routes/operator-session.js";
import { registerVerificationsRoute } from "./routes/verifications.js";
import { registerGatewayRebootRoute } from "./routes/gateway-reboot.js";
import { registerUiPreferencesRoute } from "./routes/ui-preferences.js";
import { registerSavedRoutesRoute } from "./routes/saved-routes.js";
import { registerSettingsBackupRoute } from "./routes/settings-backup.js";
import { registerUserLocationRoute } from "./routes/user-location.js";
import { requireOperatorSession } from "./auth/require-operator-session.js";
import { registerConnectionChainRoute, type ChainRouteService } from "./routes/connection-chain.js";
import { createProductionChainService } from "./multihop/chain-wiring.js";
import { registerConnectionChainDeviceRoute } from "./routes/connection-chain-devices.js";
import { createProductionDeviceService } from "./multihop/device-wiring.js";
import { redactCliOutput } from "./lib/redact-cli-output.js";
import type { DeviceService } from "./multihop/device-service.js";
import { PlaceholderValidationError } from "./profile/placeholder-resolver.js";
import { SettingsValidationError } from "./settings/settings-store.js";
import { FavoriteLocationsError } from "./locations/favorite-locations-store.js";
import {
  ProxyUnavailableError,
  ProxyTimeoutError,
  GatewayProtectionMismatchError,
  CommandExecutionError,
  OperationRestrictedError,
  OperationUnsupportedError,
  ProviderSwitchingError,
  UnauthenticatedError,
  OperatorAlreadyConfiguredError,
  OperatorValidationError,
  RateLimitedError,
  VerificationRunningError,
  HostControlUnavailableError,
  RebootAlreadyRequestedError,
} from "./errors.js";

/**
 * 目的: Fastifyのスキーマ検証（body・params等）が失敗して投げられたエラーかを判定する。
 * 入力: error(エラーハンドラへ渡された値。unknown)。期待する形状: 検証失敗時は`validation`配列を持つオブジェクト。
 * 出力: スキーマ検証エラーなら true。
 */
function isSchemaValidationError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "validation" in error;
}

/**
 * 目的: Fastifyアプリケーションのインスタンスを構築する（listenはしない）。
 * 入力: options.webHttpsEnabled（HTTPS設定。trueの場合のみsession CookieへSecure属性を付ける）。
 * 出力: ルート登録・エラーハンドラ設定済みのFastifyインスタンス。
 * 例: const app = buildApp(); await app.listen({ port: 3000 });
 */
export function buildApp(options: { webHttpsEnabled?: boolean; logger?: FastifyServerOptions["logger"]; chainService?: ChainRouteService; chainDevices?: DeviceService; connectionService?: ConnectionRouteService } = {}) {
  const app = Fastify({ logger: options.logger ?? true }).withTypeProvider<TypeBoxTypeProvider>();
  const secureSessionCookies = options.webHttpsEnabled === true;

  app.register(fastifySwagger, {
    openapi: {
      info: { title: "VPNGateway-GUI API", version: "0.1.0" },
    },
  });

  //に基づくエラー種別→HTTPステータスのマッピング。
  app.setErrorHandler((error, request, reply) => {
    // 経路 API の失敗は、段の位置（position）があれば併せて返す。
    const chainError = error as Error & { statusCode?: number; error?: string; position?: number };
    if (chainError.statusCode !== undefined && chainError.error !== undefined) {
      reply.code(chainError.statusCode).send({
        error: chainError.error,
        message: chainError.message,
        ...(chainError.position === undefined ? {} : { position: chainError.position }),
      });
      return;
    }
    // スキーマ検証（body・パスパラメータ）の失敗もFastifyが`validation`を付けて渡す。入力エラーとして400にする。
    if (
      error instanceof PlaceholderValidationError ||
      error instanceof SettingsValidationError ||
      error instanceof FavoriteLocationsError ||
      error instanceof OperatorValidationError ||
      isSchemaValidationError(error)
    ) {
      reply.code(400).send({ error: "invalid_input", message: (error as Error).message });
      return;
    }
    // 未認証（セッションCookie欠如・不正・期限切れ、またはPUT /v1/operatorの現在パスワード不一致）。
    if (error instanceof UnauthenticatedError) {
      reply.code(401).send({ error: "unauthenticated", message: error.message });
      return;
    }
    // アカウントが既に作成済みの状態でPOST /v1/operatorが呼ばれた。
    if (error instanceof OperatorAlreadyConfiguredError) {
      reply.code(409).send({ error: "already_configured", message: error.message });
      return;
    }
    // ログイン試行・パスワード変更のレート制限超過。
    if (error instanceof RateLimitedError) {
      reply.code(429).send({ error: "too_many_requests", message: error.message });
      return;
    }
    if (error instanceof ProxyUnavailableError) {
      reply.code(502).send({ error: "proxy_unavailable", message: error.message });
      return;
    }
    if (error instanceof GatewayProtectionMismatchError) {
      request.log.error({ event: "protection_mode_mismatch", err: error });
      reply.code(502).send({ error: "gateway_protection_mismatch", message: error.message, protectionModeMismatch: true });
      return;
    }
    if (error instanceof ProxyTimeoutError) {
      reply.code(504).send({ error: "proxy_timeout", message: error.message });
      return;
    }
    // プラン制限による失敗（restrictedPattern一致）は通常の実行失敗（422）と区別して403で通知する。
    if (error instanceof OperationRestrictedError) {
      reply
        .code(403)
        .send({ error: "operation_restricted", message: error.message, exitCode: error.exitCode, stderr: error.stderr });
      return;
    }
    // プロファイルがその操作に対応するアクションを持たない（プロバイダ非対応）。
    if (error instanceof OperationUnsupportedError) {
      reply.code(501).send({ error: "operation_unsupported", message: error.message });
      return;
    }
    // 設定の動作検証の実行中に、別の検証の開始が要求された。
    if (error instanceof VerificationRunningError) {
      reply.code(409).send({ error: "verification_running", message: error.message });
      return;
    }
    // ゲートウェイ機の再起動: ホスト側の仕組みが未導入（503）・すでに依頼済み（409）。
    if (error instanceof HostControlUnavailableError) {
      reply.code(503).send({ error: "host_control_unavailable", message: error.message });
      return;
    }
    if (error instanceof RebootAlreadyRequestedError) {
      reply.code(409).send({ error: "reboot_already_requested", message: error.message });
      return;
    }
    if (error instanceof ProviderSwitchingError) {
      reply.code(409).send({ error: "provider_switching", message: error.message });
      return;
    }
    if (error instanceof CommandExecutionError) {
      reply.code(422).send({ error: "command_failed", exitCode: error.exitCode, stderr: error.stderr === undefined ? undefined : redactCliOutput(error.stderr) });
      return;
    }
    request.log.error(error);
    reply.code(500).send({ error: "internal_error" });
  });

  app.get("/openapi.json", async () => app.swagger());

  // 全`/v1/*`ルートへのセッションCookie認可（GET/POST /v1/operator・POST /v1/operator/sessionを除く）。
  app.addHook("preHandler", requireOperatorSession);

  app.register(registerConnectionLocationsRoute);
  app.register(registerConnectionCityTabRoute);
  app.register(registerConnectionServersRoute);
  app.register(registerConnectionCitiesRoute);
  const connectionService = options.connectionService ?? createProductionChainService();
  app.register(registerConnectionRoute, { service: connectionService });
  app.register(registerConnectionChainRoute, { service: options.chainService ?? createProductionChainService() });
  app.register(registerConnectionChainDeviceRoute, { devices: options.chainDevices ?? createProductionDeviceService() });
  app.register(registerConnectionCapabilitiesRoute);
  app.register(registerConnectionAvailableLocationsRoute);
  app.register(registerConnectionConfigRoute);
  app.register(registerConnectionLogRoute);
  app.register(registerConnectionGatewayRoute);
  // 出口のログアウトは、経路の操作と同じ順番待ちの中で行う（多段の経路を遮断にしてから、ログアウトする）。
  app.register(registerSessionRoute, { chain: createProductionChainService() });
  app.register(registerProvidersRoute, { disconnectRoute: (provider) => connectionService.disconnectOf(provider) });
  app.register(registerOperatorRoute, { secureSessionCookies });
  app.register(registerOperatorSessionRoute, { secureSessionCookies });
  app.register(registerVerificationsRoute);
  app.register(registerGatewayRebootRoute);
  app.register(registerUiPreferencesRoute);
  app.register(registerUserLocationRoute);
  app.register(registerSettingsBackupRoute);
  app.register(registerSavedRoutesRoute);

  return app;
}
