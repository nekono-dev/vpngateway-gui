// 責務: 透過ゲートウェイの動作確認（gateway 群）。接続中、LAN クライアント（名前空間 lan）の通信が VPN の出口から出ることを確かめる。

import { test, expect } from "@playwright/test";
import { apiClient } from "../../fixtures/stack";
import { ECHO_URL, VPN_EGRESS_IP, networkDump, connectVpn, disconnectVpn, ensureAdminLogin, lanFetch, loginVpn, patchConfig } from "../../fixtures/gateway";

test("接続中、LAN クライアントの通信の送信元は VPN 出口の IP になる", async () => {
  test.setTimeout(5 * 60 * 1000);
  const client = apiClient();
  await ensureAdminLogin(client);
  await loginVpn(client);
  await patchConfig(client, {
    transparentGatewayEnabled: true,
    killSwitch: true,
    explicitProxyEnabled: false,
    dnsRelayEnabled: false,
    excludedDomains: [],
  });
  try {
    await connectVpn(client);
    const res = await lanFetch(ECHO_URL);
    expect(res.ok, res.ok ? "" : `${res.error}\n${await networkDump()}`).toBe(true);
    expect(res.ok && res.body, await networkDump()).toBe(VPN_EGRESS_IP);
  } finally {
    await disconnectVpn(client).catch(() => undefined);
  }
});
