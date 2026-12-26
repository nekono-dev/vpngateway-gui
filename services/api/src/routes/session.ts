// 責務: VPNクライアントのセッション（ログイン状態の取得・ログイン・ログアウト）のHTTP API。`GET/POST/DELETE /v1/session` に対応する。対象の段（選択中の提供元の出口デバイス）と処理は経路の session-service に委ねる。出口のログアウトは、経路の順番待ちの中で、多段の経路を遮断にしてから行う（chain）。
// ログイン方式はプロファイルの`loginMethod`で切り替える:
// - deviceUrl: ブラウザでの認証完了を待つ長時間処理のため、ログインURLが出力された時点で応答を返し、
//   認証待ちのCLIプロセスはプロキシコンテナ側でバックグラウンド実行を継続させる
// - credentials: ユーザー名・パスワード（・2FAコード）を受け取り、パスワード等はCLIの標準入力にのみ渡す
//   （コマンド引数・監査ログ・エラー応答・APIのログに残さない）。
import type { FastifyPluginAsyncTypebox } from "@fastify/type-provider-typebox";
import { SessionLoginBodySchema, SessionResponseSchema, SessionStateSchema, type SessionState } from "../schemas/session.js";
import type { SessionInfo } from "../capabilities/capability-evaluator.js";
import type { Provider } from "../providers/provider-registry.js";
import { Nullable } from "../lib/typebox-nullable.js";
import { ErrorResponseSchema } from "../schemas/connection.js";
import { getActiveProvider } from "../providers/active-provider-store.js";
import { assertNotSwitching } from "../providers/provider-switcher.js";
import { exitTarget, sessionLogin, sessionLogout, sessionStatus } from "../session/session-service.js";

/** 提供元のログイン状態を、`GET /v1/session` の応答の形にする。経路のデバイス API も同じ形を返す。 */
export function sessionStateOf(provider: Provider, info: SessionInfo): SessionState {
  return {
    loginMethod: provider.profile.loginMethod,
    ...(info.loggedIn === undefined ? {} : { loggedIn: info.loggedIn }),
    ...(info.plan === undefined
      ? {}
      : {
          plan: {
            id: info.plan.id,
            label: info.plan.label,
            ...(info.plan.usageNote === undefined ? {} : { usageNote: info.plan.usageNote }),
            ...(info.plan.restricts.includes("connectToLocation") ? { locationRestriction: info.plan.restrictionMessage ?? "このプランでは接続先を選べません。自動で接続します。" } : {}),
          },
        }),
  };
}

/** セッションの経路の口。出口のログアウトを、経路の操作と直列に行う（多段の経路を先に遮断する）。実体は経路サービス。 */
export interface SessionRouteOptions {
  chain: { exitLogout<T>(logout: () => Promise<T>): Promise<T> };
}

export const registerSessionRoute: FastifyPluginAsyncTypebox<SessionRouteOptions> = async (fastify, options) => {
  fastify.get(
    "/v1/session",
    { schema: { response: { 200: SessionStateSchema } } },
    async () => {
      const provider = getActiveProvider();
      return sessionStateOf(provider, await sessionStatus(exitTarget(provider)));
    },
  );

  fastify.post(
    "/v1/session",
    {
      schema: {
        // ボディ無し（URL提示型）とnull（生成クライアントがボディ引数にnullを渡す場合）を許す。
        // Type.Optionalではボディ無しのリクエストが「body must be object」で400になるため、null許容にする
        // （`Type.Union([schema, Type.Null()])`はOpenAPI 3.0の`type: "null"`非対応でswagger schema
        // validationに失敗するため使わない。`Nullable`は`nullable: true`で表現する）。
        body: Nullable(SessionLoginBodySchema),
        response: {
          200: SessionResponseSchema,
          400: ErrorResponseSchema,
          422: ErrorResponseSchema,
          501: ErrorResponseSchema,
          502: ErrorResponseSchema,
          504: ErrorResponseSchema,
        },
      },
    },
    async (request) => {
      assertNotSwitching();
      return sessionLogin(exitTarget(getActiveProvider()), request.body);
    },
  );

  fastify.delete(
    "/v1/session",
    {
      schema: {
        response: {
          200: SessionResponseSchema,
          422: ErrorResponseSchema,
          501: ErrorResponseSchema,
          502: ErrorResponseSchema,
          504: ErrorResponseSchema,
        },
      },
    },
    async () => {
      assertNotSwitching();
      const provider = getActiveProvider();
      return options.chain.exitLogout(() => sessionLogout(exitTarget(provider)));
    },
  );
};
