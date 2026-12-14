// 責務: 明示的プロキシの試験（gateway 群）。要件 7.1〜7.3 の多段対応での扱い。
// 多段の設計では、明示的プロキシは起動しないままにする（design の Non-Goals）。設定を有効にしても、
// 稼働（active）にならず、待受ポートに LAN の端末から届かないことを確かめる。
// 直列に実行する。

import { test, expect } from "@playwright/test";
import { apiClient } from "../../fixtures/stack";
import { ECHO_URL, GATEWAY_LAN_IP, ensureAdminLogin, lanFetch, loginVpn, patchConfig } from "../../fixtures/gateway";

/** 明示的プロキシの待受ポート（proxy/src/server.ts の EXPLICIT_HTTP_PORT の既定値）。 */
const EXPLICIT_HTTP_PORT = 3128;

test.describe.serial("明示的プロキシ（gateway）", () => {
  test.describe.configure({ timeout: 5 * 60 * 1000 });
  const client = apiClient();

  test.beforeAll(async () => {
    await ensureAdminLogin(client);
    await loginVpn(client);
    // 設定は有効にし、許可の CIDR も入れる。起動しないことを、有効な設定の下で確かめる
    await patchConfig(client, {
      transparentGatewayEnabled: false,
      dnsRelayEnabled: false,
      explicitProxyEnabled: true,
      explicitProxyAllowedCidrs: ["192.168.50.0/24"],
    });
  });

  test("7.1: 設定を有効にしても、明示的プロキシは起動しない", async () => {
    // 起動の遅れがあっても起動しないことを確かめるため、少し待ってから状態を見る
    await new Promise((resolve) => setTimeout(resolve, 10_000));
    const res = await client.get<{ explicitProxy: { state: string; httpPort?: number } }>("/v1/connection/gateway");
    expect(res.ok, "ゲートウェイの状態が取得できない").toBe(true);
    // 起動していない（stopped）であることを確かめる。error や crashLoop（起動に失敗した状態）では通さない
    expect(res.ok && res.body.explicitProxy.state, JSON.stringify(res.ok ? res.body : {})).toBe("stopped");
    expect(res.ok && res.body.explicitProxy.httpPort).toBeUndefined();
  });

  test("7.2: 設定を有効にしても、LAN の端末はプロキシの待受ポートに届かない", async () => {
    const res = await lanFetch(ECHO_URL, ["-x", `http://${GATEWAY_LAN_IP}:${EXPLICIT_HTTP_PORT}`]);
    expect(res.ok, "起動しないはずのプロキシが応答した").toBe(false);
  });
});
