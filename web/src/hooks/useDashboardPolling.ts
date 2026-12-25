// 責務: ダッシュボードが表示する「接続状態」「透過ゲートウェイ稼働状況」「ログイン状態」「操作ごとの実行可否」を、
// 5秒ごとに取得する。接続の直後に数秒かかるログイン状態と実行可否は、他の表示を待たせないよう別に取得する。
// API呼び出しは生成クライアントのみを使う。

import { useMemo } from "react";
import {
  getV1Connection,
  getV1ConnectionCapabilities,
  getV1ConnectionChain,
  getV1ConnectionGateway,
  getV1Providers,
  getV1Session,
} from "../generated/api/default/default";
import type {
  GetV1Connection200,
  GetV1ConnectionCapabilities200,
  GetV1ConnectionChain200,
  GetV1ConnectionGateway200,
  GetV1Providers200Item,
  GetV1Session200,
} from "../generated/api/endpoints.schemas";
import { usePolling } from "./usePolling";

export type ConnectionState = GetV1Connection200;
export type GatewayStatus = GetV1ConnectionGateway200;
export type SessionState = GetV1Session200;
export type ChainState = GetV1ConnectionChain200;
export type ProviderItem = GetV1Providers200Item;
export type CapabilitiesState = GetV1ConnectionCapabilities200["capabilities"];

type AccountState = Pick<DashboardState, "session" | "capabilities">;

export interface DashboardState {
  // 各部分は独立に成否を持つ。片方の取得失敗で、もう片方の表示（および古い値の残存）に影響させないため。
  connection: ConnectionState | undefined;
  connectionError: string | undefined;
  gateway: GatewayStatus | undefined;
  gatewayError: string | undefined;
  // ログイン方式・ログイン状態・プラン。取得失敗時はundefined（ログイン導線は従来どおりの表示になる）。
  session: SessionState | undefined;
  // 操作ごとの実行可否。取得失敗時はundefined（判定できないことを理由に操作を塞がない）。
  capabilities: CapabilitiesState | undefined;
  // 有効なVPNベンダーの一覧（選択中・利用可否つき）。取得失敗時はundefined（選択部品を出さず従来どおり動作する）。
  providers: ProviderItem[] | undefined;
  // 多段の経路の状態（段の切断の通知に使う）。取得失敗時はundefined。
  chain: ChainState | undefined;
}

/**
 * 目的: 1回のポーリングで、APIレスポンス（成功/非200/通信失敗）を「値かエラー文言のどちらか」へ正規化する。
 * 入力: request(生成クライアントの呼び出し), failureMessage(非200時の文言を作る関数。引数はHTTPステータス)。
 * 出力: 成功なら`{ value }`、失敗なら`{ error }`。throwしない。
 */
async function settle<T>(
  request: () => Promise<{ status: number; data: unknown }>,
  failureMessage: (status: number, data?: unknown) => string,
): Promise<{ value: T; error: undefined } | { value: undefined; error: string }> {
  try {
    const response = await request();
    return response.status === 200
      ? { value: response.data as T, error: undefined }
      : { value: undefined, error: failureMessage(response.status, response.data) };
  } catch (caughtError) {
    return { value: undefined, error: caughtError instanceof Error ? caughtError.message : String(caughtError) };
  }
}

/**
 * 目的: 接続状態・稼働状況・有効なベンダーの一覧・経路の状態を並行取得する。
 * 入力: なし。
 * 出力: DashboardStateのうち、ログイン状態と実行可否を除いたもの。失敗はthrowせず、接続状態・稼働状況はエラー文言（connectionError/gatewayError）へ格納する。
 */
async function fetchRouteState(): Promise<Omit<DashboardState, keyof AccountState>> {
  const [connection, gateway, providers, chain] = await Promise.all([
    settle<ConnectionState>(
      () => getV1Connection(),
      (status) => `接続状態の取得に失敗しました (status: ${status})`,
    ),
    settle<GatewayStatus>(
      () => getV1ConnectionGateway(),
      (status, data) => {
        if (typeof data === "object" && data !== null && "error" in data && data.error === "gateway_protection_mismatch") {
          return "API と Gateway の通信保護設定が一致しません";
        }
        return `稼働状況の取得に失敗しました (status: ${status})`;
      },
    ),
    settle<ProviderItem[]>(
      () => getV1Providers(),
      (status) => `ベンダー一覧の取得に失敗しました (status: ${status})`,
    ),
    settle<ChainState>(
      () => getV1ConnectionChain(),
      (status) => `経路の状態の取得に失敗しました (status: ${status})`,
    ),
  ]);
  return {
    connection: connection.value,
    connectionError: connection.error,
    gateway: gateway.value,
    gatewayError: gateway.error,
    providers: providers.value,
    chain: chain.value,
  };
}

/**
 * 目的: ログイン状態と操作の実行可否を並行取得する。
 * 出力: 失敗時は値をundefinedにするだけで、利用者向けのエラーは出さない（補助情報であり、取得できなくても操作は従来どおり行えるため）。
 */
async function fetchAccountState(): Promise<AccountState> {
  const [session, capabilities] = await Promise.all([
    settle<SessionState>(
      () => getV1Session(),
      (status) => `ログイン状態の取得に失敗しました (status: ${status})`,
    ),
    settle<GetV1ConnectionCapabilities200>(
      () => getV1ConnectionCapabilities(),
      (status) => `操作の実行可否の取得に失敗しました (status: ${status})`,
    ),
  ]);
  return { session: session.value, capabilities: capabilities.value?.capabilities };
}

/**
 * 目的: ダッシュボード表示用の状態を5秒間隔で取得するフック。
 * 入力: intervalMs(ポーリング間隔。省略時は`usePolling`の既定5000ms)。
 * 出力: 最新のDashboardState（最初は全ての取得が終わるまでundefined）・ローディング状態・エラーメッセージ・即時再取得関数。
 * 例: const { data, refresh } = useDashboardPolling();
 */
export function useDashboardPolling(intervalMs?: number) {
  const route = usePolling(fetchRouteState, intervalMs);
  const account = usePolling(fetchAccountState, intervalMs);
  const data = useMemo<DashboardState | undefined>(() => (route.data && account.data ? { ...route.data, ...account.data } : undefined), [route.data, account.data]);
  return {
    data,
    isLoading: route.isLoading || account.isLoading,
    error: route.error ?? account.error,
    refresh: () => {
      route.refresh();
      account.refresh();
    },
  };
}
